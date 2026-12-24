import { readFileSync } from 'node:fs';
import { beforeAll, expect, it } from 'vitest';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

type App = Awaited<ReturnType<typeof makeApp>>;
const fixture = readFileSync(new URL('./fixtures/trello-beispiel.json', import.meta.url), 'utf8');

dbDescribe('Trello-Import', () => {
  let app: App;
  let owner: Awaited<ReturnType<typeof createUser>>;
  let kollegin: Awaited<ReturnType<typeof createUser>>;
  let fremd: Awaited<ReturnType<typeof createUser>>;

  const upload = (cookie: string, content: string, options: unknown) => {
    const form = new FormData();
    form.set('file', new File([content], 'export.json', { type: 'application/json' }));
    form.set('options', JSON.stringify(options));
    return app.request('/api/import/trello', { method: 'POST', body: form, headers: { cookie, origin: 'http://localhost:3999' } });
  };

  beforeAll(async () => {
    await resetDatabase();
    app = await makeApp();
    owner = await createUser('owner@example.com', { first: true, name: 'Owner' });
    kollegin = await createUser('kollegin@example.com', { name: 'Kollegin' });
    fremd = await createUser('fremd@example.com', { name: 'Fremd' });
    // Owner teilt ein Board mit der Kollegin, nicht mit „Fremd“
    const o = client(app, owner.cookie);
    const b = (await o.post<{ id: string }>('/api/boards', { title: 'Team' })).data.id;
    await o.post(`/api/boards/${b}/members`, { email: 'kollegin@example.com', role: 'editor' });
  });

  it('Kontakte: nur bekannte Personen', async () => {
    const r = await client(app, owner.cookie).get<{ email: string }[]>('/api/import/contacts');
    expect(r.data.map((p) => p.email).sort()).toEqual(['kollegin@example.com', 'owner@example.com']);
  });

  it('Import legt ein vollständiges Board an', async () => {
    const res = await upload(owner.cookie, fixture, {
      title: 'Sommerfest (aus Trello)',
      includeArchived: false,
      includeComments: true,
      memberMap: { aaaaaaaaaaaaaaaaaaaaaaa1: kollegin.id, bbbbbbbbbbbbbbbbbbbbbbb2: null },
    });
    expect(res.status).toBe(201);
    const result = (await res.json()) as { boardId: string; cards: number; comments: number; checklistItems: number };
    expect(result).toMatchObject({ cards: 3, comments: 2, checklistItems: 3 });

    const o = client(app, owner.cookie);
    const snap = (
      await o.get<{
        board: { title: string };
        columns: { id: string; title: string }[];
        labels: { name: string; color: string }[];
        members: { id: string; role: string }[];
        cards: { id: string; title: string; columnId: string; labelIds: string[]; assigneeIds: string[]; ownerId: string | null; completedAt: string | null; dueAt: string | null; checklistTotal: number; checklistDone: number }[];
      }>(`/api/boards/${result.boardId}`)
    ).data;
    expect(snap.board.title).toBe('Sommerfest (aus Trello)');
    expect(snap.columns.map((c) => c.title)).toEqual(['Ideen', 'In Arbeit']);
    expect(snap.labels.map((l) => l.color).sort()).toEqual(['gray', 'green', 'red']);
    expect(snap.members.find((m) => m.id === kollegin.id)?.role).toBe('editor');
    const inArbeit = snap.columns.find((c) => c.title === 'In Arbeit')!.id;
    expect(snap.cards.filter((c) => c.columnId === inArbeit).map((c) => c.title)).toEqual(['Zelt mieten', 'Getränke bestellen']);
    const g = snap.cards.find((c) => c.title === 'Getränke bestellen')!;
    expect(g.labelIds).toHaveLength(2);
    expect(g.assigneeIds).toEqual([kollegin.id]);
    expect(g.ownerId).toBe(kollegin.id);
    expect(g.dueAt).toBe('2026-06-20T10:00:00.000Z');
    expect([g.checklistDone, g.checklistTotal]).toEqual([1, 3]);
    expect(snap.cards.find((c) => c.title === 'Zelt mieten')!.completedAt).not.toBeNull();

    const detail = (await o.get<{ description: string }>(`/api/cards/${g.id}`)).data;
    expect(detail.description).toContain('<strong>Brauerei</strong>');
    expect(detail.description).toContain('<li>');
    expect(detail.description).not.toContain('<script>');
    expect(detail.description).toContain('Anhänge aus Trello');
    const comments = (await o.get<{ comments: { body: string; createdAt: string }[] }>(`/api/cards/${g.id}/comments`)).data.comments;
    expect(comments.map((c) => c.body)).toEqual(expect.arrayContaining(['Brauerei hat zugesagt.', 'Bernd Extern (aus Trello):\nWer kümmert sich?']));
    // Keine Benachrichtigungen durch den Import
    const n = await client(app, kollegin.cookie).get<{ notifications: { boardId: string }[] }>('/api/notifications');
    expect(n.data.notifications.filter((x) => x.boardId === result.boardId)).toHaveLength(0);
    // Originaldatum des Kommentars bleibt erhalten
    expect(comments.find((c) => c.body === 'Brauerei hat zugesagt.')!.createdAt).toBe('2026-04-02T09:00:00.000Z');
  });

  it('Zuordnung zu fremden Personen wird abgelehnt; Unsinn verständlich', async () => {
    expect((await upload(owner.cookie, fixture, { title: 'x', memberMap: { aaaaaaaaaaaaaaaaaaaaaaa1: fremd.id } })).status).toBe(400);
    const bad = await upload(owner.cookie, '{"hallo": 1}', { title: 'x' });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toMatch(/Trello-Export/);
    expect((await upload(owner.cookie, 'kein json', { title: 'x' })).status).toBe(400);
  });

  it('Archivierte Karten auf Wunsch', async () => {
    const res = await upload(owner.cookie, fixture, { title: 'Mit Archiv', includeArchived: true, includeComments: false });
    const r = (await res.json()) as { cards: number; comments: number };
    expect(r).toMatchObject({ cards: 4, comments: 0 });
  });
});

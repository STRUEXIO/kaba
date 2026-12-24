import { beforeAll, expect, it } from 'vitest';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

type Card = { id: string; title: string; dueAt: string | null; version: number; recurrence: { anchorDay?: number } | null; completedAt: string | null; archivedAt: string | null };

/** Prüfbericht 0.63: R01 (Kalenderanker) und R02 (explizites Ausschalten) */
dbDescribe('Wiederholung: Ankertag und Ausschalten', () => {
  let o: ReturnType<typeof client>;
  let board: string;
  let col: string;
  const cards = async () => (await o.get<{ cards: Card[] }>(`/api/boards/${board}`)).data.cards;
  const patch = async (id: string, body: Record<string, unknown>) => {
    const c = (await o.get<Card>(`/api/cards/${id}`)).data;
    const r = await o.patch<Card>(`/api/cards/${id}`, { ...body, expectedVersion: c.version });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    return r.data;
  };
  const newCard = async (title: string) => (await o.post<Card>(`/api/boards/${board}/cards`, { columnId: col, title })).data;

  beforeAll(async () => {
    await resetDatabase();
    const app = await makeApp();
    const owner = await createUser('owner@example.com', { first: true, name: 'Olga' });
    o = client(app, owner.cookie);
    board = (await o.post<{ id: string }>('/api/boards', { title: 'Serien', templateId: 'builtin:empty' })).data.id;
    col = (await o.get<{ columns: { id: string }[] }>(`/api/boards/${board}`)).data.columns[0]!.id;
  });

  it('R01: monatlich ab 31.01.2027 → 28.02. → 31.03. (Anker bleibt)', async () => {
    const c = await newCard('Monatsbericht');
    await patch(c.id, { dueAt: '2027-01-31T00:00:00.000Z', dueHasTime: false });
    const withRec = await patch(c.id, { recurrence: { freq: 'monthly', interval: 1, basis: 'due' } });
    expect(withRec.recurrence?.anchorDay).toBe(31);
    await patch(c.id, { completed: true });
    const feb = (await cards()).find((x) => x.title === 'Monatsbericht' && !x.completedAt)!;
    expect(feb.dueAt).toBe('2027-02-28T00:00:00.000Z');
    expect(feb.recurrence?.anchorDay).toBe(31);
    await patch(feb.id, { completed: true });
    const mar = (await cards()).find((x) => x.title === 'Monatsbericht' && !x.completedAt)!;
    expect(mar.dueAt).toBe('2027-03-31T00:00:00.000Z');
  });

  it('R02: Wiederholung ausschalten und zugleich erledigen – kein Nachfolger', async () => {
    const c = await newCard('Einmalig jetzt');
    await patch(c.id, { dueAt: '2027-05-10T00:00:00.000Z', dueHasTime: false, recurrence: { freq: 'weekly', interval: 1, basis: 'due' } });
    const done = await patch(c.id, { recurrence: null, completed: true });
    expect(done.recurrence).toBeNull();
    expect((await cards()).filter((x) => x.title === 'Einmalig jetzt')).toHaveLength(1);
  });
});

import { beforeAll, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import type { BoardSnapshot, CardDetail, CardSearchResult, CardSummary, ChecklistItem } from '@kaba/shared';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

dbDescribe('Kartenarchiv, zentrale Suche und Checklisten', () => {
  let owner: ReturnType<typeof client>;
  let viewer: ReturnType<typeof client>;
  let outsider: ReturnType<typeof client>;
  let anonymous: ReturnType<typeof client>;
  let viewerId: string;
  let boardId: string;
  let columnId: string;
  const search = (q: string, extra = '') => owner.get<CardSearchResult>(`/api/search/cards?q=${encodeURIComponent(q)}${extra}`);
  const create = async (title: string) => {
    const r = await owner.post<CardSummary>(`/api/boards/${boardId}/cards`, { columnId, title });
    expect(r.status).toBe(201);
    return r.data;
  };
  const checklist = async (id: string) => (await owner.get<CardDetail>(`/api/cards/${id}`)).data.checklist;

  beforeAll(async () => {
    await resetDatabase();
    const app = await makeApp();
    const a = await createUser('owner@example.com', { first: true });
    const b = await createUser('viewer@example.com');
    const x = await createUser('outsider@example.com');
    viewerId = b.id;
    owner = client(app, a.cookie);
    viewer = client(app, b.cookie);
    outsider = client(app, x.cookie);
    anonymous = client(app);
    boardId = (await owner.post<{ id: string }>('/api/boards', { title: 'Suchtest' })).data.id;
    columnId = (await owner.get<BoardSnapshot>(`/api/boards/${boardId}`)).data.columns[0]!.id;
    expect((await owner.post(`/api/boards/${boardId}/members`, { email: b.email, role: 'viewer' })).status).toBe(200);
  });

  it('findet Titel, Beschreibung, Label, Checkliste und Kommentare, auch mit Wörtern aus verschiedenen Feldern', async () => {
    const c = await create('Nadel Titel');
    expect((await owner.patch(`/api/cards/${c.id}`, { description: '<p>Beschreibung Sma<strong>ragd</strong></p><p>Fisch &amp; Chips</p>', expectedVersion: c.version })).status).toBe(200);
    const label = (await owner.post<{ id: string }>(`/api/boards/${boardId}/labels`, { name: 'Saphir', color: 'blue' })).data;
    await owner.patch(`/api/cards/${c.id}/labels`, { add: [label.id] });
    await owner.post(`/api/cards/${c.id}/checklist`, { text: 'Rubin vorbereiten' });
    await owner.post(`/api/cards/${c.id}/comments`, { body: '<p>Bernstein prüfen</p>', format: 2 });
    for (const q of ['NADEL', 'Smaragd', 'Saphir', 'Rubin', 'Bernstein', 'Nadel Smaragd Rubin', 'Fisch & Chips']) {
      const r = await search(q);
      expect(r.status, q).toBe(200);
      expect(r.data.items.map((i) => i.id), q).toContain(c.id);
      expect(r.data.items.find((i) => i.id === c.id)).toMatchObject({ boardTitle: 'Suchtest', columnTitle: expect.any(String) });
    }
    expect((await search('Nadel unmöglich')).data.total).toBe(0);
  });

  it('durchsucht mehrere Boards und behandelt LIKE-Sonderzeichen wörtlich', async () => {
    const second = (await owner.post<{ id: string }>('/api/boards', { title: 'Anderes Board' })).data.id;
    const col = (await owner.get<BoardSnapshot>(`/api/boards/${second}`)).data.columns[0]!.id;
    const c = (await owner.post<CardSummary>(`/api/boards/${second}/cards`, { columnId: col, title: 'Spezial 50%_Rabatt' })).data;
    expect((await search('50%_')).data.items.map((i) => i.id)).toEqual([c.id]);
    expect((await search('50%_', `&boardId=${boardId}`)).data.total).toBe(0);
    expect((await search('50%_', `&boardId=${second}`)).data.total).toBe(1);
  });

  it('ignoriert gelöschte Kommentare und HTML-Attribute', async () => {
    const c = await create('HTML Prüfung');
    expect((await owner.patch(`/api/cards/${c.id}`, { description: '<p><a href="https://versteckterattributfund.example">Sichtbarer Text</a></p>', expectedVersion: c.version })).status).toBe(200);
    const comment = (await owner.post<{ id: string }>(`/api/cards/${c.id}/comments`, { body: 'Gelöschterkommentarfund' })).data;
    expect((await search('Gelöschterkommentarfund')).data.total).toBe(1);
    await owner.del(`/api/comments/${comment.id}`);
    expect((await search('Gelöschterkommentarfund')).data.total).toBe(0);
    expect((await search('versteckterattributfund')).data.total).toBe(0);
    expect((await search('Sichtbarer')).data.items.map((i) => i.id)).toContain(c.id);
  });

  it('prüft Rechte vor Treffern und Zählung, verlangt Anmeldung und verrät fremde Boards nicht', async () => {
    await create('Berechtigungsfund');
    expect((await anonymous.get('/api/search/cards?q=Berechtigungsfund')).status).toBe(401);
    expect((await outsider.get<CardSearchResult>('/api/search/cards?q=Berechtigungsfund')).data).toMatchObject({ items: [], total: 0, hasMore: false });
    expect((await outsider.get(`/api/search/cards?boardId=${boardId}`)).status).toBe(404);
    expect((await viewer.get<CardSearchResult>('/api/search/cards?q=Berechtigungsfund')).data.total).toBe(1);
  });

  it('listet archivierte Karten getrennt, lässt sie wiederherstellen und schützt vor Betrachtern', async () => {
    const c = await create('Archivfund');
    await owner.del(`/api/cards/${c.id}`);
    expect((await search('Archivfund')).data.total).toBe(0);
    const archived = (await search('Archivfund', '&state=archived')).data;
    expect(archived.items).toMatchObject([{ id: c.id, archivedAt: expect.any(String), canRestore: true }]);
    const v = await viewer.get<CardSearchResult>('/api/search/cards?state=archived&q=Archivfund');
    expect(v.data.items[0]!.canRestore).toBe(false);
    expect((await viewer.post(`/api/cards/${c.id}/restore`)).status).toBe(403);
    expect((await owner.post(`/api/cards/${c.id}/restore`)).status).toBe(200);
    expect((await search('Archivfund', '&state=archived')).data.total).toBe(0);
    expect((await search('Archivfund')).data.items[0]!.archivedAt).toBeNull();
  });

  it('berücksichtigt archivierte Boards nur beim Einbeziehen des Archivs', async () => {
    const b = (await owner.post<{ id: string }>('/api/boards', { title: 'Archivboard' })).data.id;
    const col = (await owner.get<BoardSnapshot>(`/api/boards/${b}`)).data.columns[0]!.id;
    const c = (await owner.post<CardSummary>(`/api/boards/${b}/cards`, { columnId: col, title: 'Archivboardfund' })).data;
    await owner.del(`/api/cards/${c.id}`);
    await owner.del(`/api/boards/${b}`);
    expect((await search('Archivboardfund')).data.total).toBe(0);
    expect((await search('Archivboardfund', '&state=all')).data.items[0]).toMatchObject({ boardArchived: true, canRestore: false });
  });

  it('bietet stabile, begrenzte Trefferseiten', async () => {
    for (let n = 0; n < 4; n++) await create(`Seitenfund ${n}`);
    const a = (await search('Seitenfund', '&limit=2')).data;
    const b = (await search('Seitenfund', '&limit=2&offset=2')).data;
    expect(a).toMatchObject({ total: 4, hasMore: true });
    expect(b).toMatchObject({ total: 4, hasMore: false });
    expect(new Set([...a.items, ...b.items].map((i) => i.id)).size).toBe(4);
    expect((await search('', '&limit=101')).status).toBe(400);
    expect((await search('', '&offset=-1')).status).toBe(400);
    expect((await search('a'.repeat(201))).status).toBe(400);
  });

  it('beachtet schreibgeschützte Spalten auch bei der Wiederherstellung', async () => {
    const c = await create('Gesperrterarchivfund');
    await owner.del(`/api/cards/${c.id}`);
    await owner.patch(`/api/boards/${boardId}/members/${viewerId}`, { role: 'editor' });
    const { db, schema } = await import('../src/db/index.js');
    await db.update(schema.column).set({ locked: true }).where(eq(schema.column.id, columnId));
    try {
      expect((await viewer.get<CardSearchResult>('/api/search/cards?q=Gesperrterarchivfund&state=archived')).data.items[0]!.canRestore).toBe(false);
      expect((await viewer.post(`/api/cards/${c.id}/restore`)).status).toBe(403);
      expect((await search('Gesperrterarchivfund', '&state=archived')).data.items[0]!.canRestore).toBe(true);
    } finally {
      await db.update(schema.column).set({ locked: false }).where(eq(schema.column.id, columnId));
      await owner.patch(`/api/boards/${boardId}/members/${viewerId}`, { role: 'viewer' });
    }
  });

  it('benennt Punkte mit Konfliktschutz um und kann dieselbe Änderung erneut übertragen', async () => {
    const c = await create('Checklistenbearbeitung');
    const item = (await owner.post<ChecklistItem>(`/api/cards/${c.id}/checklist`, { text: 'Alt' })).data;
    expect((await owner.patch(`/api/checklist/${item.id}`, { text: 'Neu', expectedText: 'Alt' })).status).toBe(200);
    expect((await owner.patch(`/api/checklist/${item.id}`, { text: 'Neu', expectedText: 'Alt' })).status).toBe(200);
    expect((await owner.patch(`/api/checklist/${item.id}`, { text: 'Veraltet', expectedText: 'Alt' })).status).toBe(409);
    expect((await owner.patch(`/api/checklist/${item.id}`, {})).status).toBe(400);
    expect((await owner.patch(`/api/checklist/${item.id}`, { text: ' ' })).status).toBe(400);
    expect((await viewer.patch(`/api/checklist/${item.id}`, { text: 'Fremd' })).status).toBe(403);
    expect((await checklist(c.id))[0]!.text).toBe('Neu');
  });

  it('ordnet Punkte um, behält Abhakstatus und lehnt fremde oder gelöschte Nachbarn ab', async () => {
    const c = await create('Reihenfolge');
    const add = async (text: string) => (await owner.post<ChecklistItem>(`/api/cards/${c.id}/checklist`, { text })).data;
    const a = await add('A'); const b = await add('B'); const d = await add('C');
    await owner.patch(`/api/checklist/${b.id}`, { done: true });
    const body = { beforeId: null, afterId: a.id };
    expect((await owner.post(`/api/checklist/${b.id}/move`, body)).status).toBe(204);
    expect((await owner.post(`/api/checklist/${b.id}/move`, body)).status).toBe(204);
    expect((await checklist(c.id)).map((i) => i.id)).toEqual([b.id, a.id, d.id]);
    expect((await checklist(c.id))[0]!.done).toBe(true);
    expect((await owner.post(`/api/checklist/${b.id}/move`, { beforeId: d.id, afterId: null })).status).toBe(204);
    expect((await checklist(c.id)).map((i) => i.id)).toEqual([a.id, d.id, b.id]);
    expect((await viewer.post(`/api/checklist/${a.id}/move`, body)).status).toBe(403);
    const other = await create('Andere Checkliste');
    const foreign = (await owner.post<ChecklistItem>(`/api/cards/${other.id}/checklist`, { text: 'Fremd' })).data;
    expect((await owner.post(`/api/checklist/${a.id}/move`, { beforeId: foreign.id, afterId: null })).status).toBe(409);
    expect((await owner.post(`/api/checklist/${a.id}/move`, { beforeId: a.id, afterId: null })).status).toBe(400);
    await owner.del(`/api/checklist/${d.id}`);
    expect((await owner.post(`/api/checklist/${a.id}/move`, { beforeId: null, afterId: d.id })).status).toBe(409);
  });

  it('repariert ältere Positionskollisionen beim Verschieben', async () => {
    const c = await create('Positionskollision');
    const ids: string[] = [];
    for (const text of ['A', 'B', 'C']) ids.push((await owner.post<ChecklistItem>(`/api/cards/${c.id}/checklist`, { text })).data.id);
    const { db, schema } = await import('../src/db/index.js');
    await db.update(schema.checklistItem).set({ position: 'a0' }).where(eq(schema.checklistItem.cardId, c.id));
    const sorted = await checklist(c.id);
    expect((await owner.post(`/api/checklist/${sorted[2]!.id}/move`, { beforeId: sorted[0]!.id, afterId: sorted[1]!.id })).status).toBe(204);
    const moved = await checklist(c.id);
    expect(moved.map((i) => i.id)).toEqual([sorted[0]!.id, sorted[2]!.id, sorted[1]!.id]);
    expect(new Set(moved.map((i) => i.position)).size).toBe(3);
  });
});

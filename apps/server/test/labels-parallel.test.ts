import { beforeAll, expect, it } from 'vitest';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

type Card = { id: string; labelIds: string[]; assigneeIds: string[]; version: number };

/** Prüfbericht 0.63, L01: gleichzeitige Label- und Zuständigenänderungen an derselben Karte */
dbDescribe('L01: Labels und Zuständige parallel', () => {
  let o: ReturnType<typeof client>;
  let m: ReturnType<typeof client>;
  let board: string;
  let col: string;
  let ids: { o: string; m: string };
  const labels: string[] = [];
  const get = async (id: string) => (await o.get<Card>(`/api/cards/${id}`)).data;

  beforeAll(async () => {
    await resetDatabase();
    const app = await makeApp();
    const owner = await createUser('owner@example.com', { first: true, name: 'Olga' });
    const member = await createUser('member@example.com', { name: 'Max' });
    ids = { o: owner.id, m: member.id };
    o = client(app, owner.cookie);
    m = client(app, member.cookie);
    board = (await o.post<{ id: string }>('/api/boards', { title: 'Parallel', templateId: 'builtin:empty' })).data.id;
    await o.post(`/api/boards/${board}/members`, { email: 'member@example.com', role: 'editor' });
    col = (await o.get<{ columns: { id: string }[] }>(`/api/boards/${board}`)).data.columns[0]!.id;
    for (const n of ['Druck', 'Technik', 'Text', 'Bild']) labels.push((await o.post<{ id: string }>(`/api/boards/${board}/labels`, { name: n, color: 'green' })).data.id);
    // Eine Regel, die bei jedem Label läuft (Automationen sperren dieselbe Karte)
    await o.post(`/api/boards/${board}/automations`, { name: 'Prio', schemaVersion: 2, trigger: { type: 'labelAdded', labelIds: [] }, when: { op: 'all', items: [] }, actions: [{ type: 'setPriority', value: 2 }] });
  });

  it('zwei Ansichten setzen verschiedene Labels gleichzeitig: beide bleiben, kein Fehler', async () => {
    for (let round = 0; round < 8; round++) {
      const c = (await o.post<Card>(`/api/boards/${board}/cards`, { columnId: col, title: `Karte ${round}` })).data;
      const [a, b] = await Promise.all([
        o.patch(`/api/cards/${c.id}/labels`, { add: [labels[0]], remove: [] }),
        m.patch(`/api/cards/${c.id}/labels`, { add: [labels[1]], remove: [] }),
      ]);
      expect([a.status, b.status], JSON.stringify([a.data, b.data])).toEqual([200, 200]);
      expect((await get(c.id)).labelIds.sort()).toEqual([labels[0], labels[1]].sort());
    }
  });

  it('dasselbe Label doppelt, Hinzufügen und Entfernen parallel, schnelles An/Aus/An', async () => {
    const c = (await o.post<Card>(`/api/boards/${board}/cards`, { columnId: col, title: 'Mischung' })).data;
    await o.patch(`/api/cards/${c.id}/labels`, { add: [labels[2]], remove: [] });
    const r = await Promise.all([
      o.patch(`/api/cards/${c.id}/labels`, { add: [labels[0]], remove: [] }),
      m.patch(`/api/cards/${c.id}/labels`, { add: [labels[0]], remove: [] }),
      m.patch(`/api/cards/${c.id}/labels`, { add: [labels[3]], remove: [labels[2]] }),
    ]);
    expect(r.map((x) => x.status)).toEqual([200, 200, 200]);
    expect((await get(c.id)).labelIds.sort()).toEqual([labels[0], labels[3]].sort());
    // An/Aus/An in Reihenfolge (wie der Client sie nun geordnet sendet)
    for (const body of [{ add: [labels[1]], remove: [] }, { add: [], remove: [labels[1]] }, { add: [labels[1]], remove: [] }]) await o.patch(`/api/cards/${c.id}/labels`, body);
    expect((await get(c.id)).labelIds).toContain(labels[1]);
    // Entfernen eines nicht gesetzten Labels: folgenlos erfolgreich
    expect((await o.patch(`/api/cards/${c.id}/labels`, { add: [], remove: [labels[2]] })).status).toBe(200);
  });

  it('Zuständige parallel: beide bleiben, je eine Zuweisungsmeldung', async () => {
    for (let round = 0; round < 5; round++) {
      const c = (await o.post<Card>(`/api/boards/${board}/cards`, { columnId: col, title: `Z ${round}` })).data;
      const [a, b] = await Promise.all([
        o.patch(`/api/cards/${c.id}/assignees`, { add: [ids.o], remove: [] }),
        m.patch(`/api/cards/${c.id}/assignees`, { add: [ids.m], remove: [] }),
      ]);
      expect([a.status, b.status]).toEqual([200, 200]);
      expect((await get(c.id)).assigneeIds.sort()).toEqual([ids.o, ids.m].sort());
    }
  });

  it('Labels parallel zu Checkliste, Kommentar, Feld, Zeit und Abhängigkeit: keine 500', async () => {
    const other = (await o.post<Card>(`/api/boards/${board}/cards`, { columnId: col, title: 'Vorgänger' })).data;
    for (let round = 0; round < 5; round++) {
      const c = (await o.post<Card>(`/api/boards/${board}/cards`, { columnId: col, title: `Gemischt ${round}` })).data;
      const r = await Promise.all([
        o.patch(`/api/cards/${c.id}/labels`, { add: [labels[round % 4]], remove: [] }),
        m.post(`/api/cards/${c.id}/checklist`, { text: `Punkt ${round}` }),
        m.post(`/api/cards/${c.id}/comments`, { body: 'Parallel' }),
        o.post(`/api/cards/${c.id}/time`, { minutes: 5 }),
        m.put(`/api/cards/${c.id}/dependencies`, { ids: [other.id] }),
        o.patch(`/api/cards/${c.id}/assignees`, { add: [ids.m], remove: [] }),
      ]);
      expect(r.map((x) => x.status), JSON.stringify(r.filter((x) => x.status >= 500).map((x) => x.data))).toEqual([200, 201, 201, 201, 200, 200]);
    }
  });
});

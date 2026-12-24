import { beforeAll, expect, it } from 'vitest';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

type App = Awaited<ReturnType<typeof makeApp>>;

dbDescribe('Konsistenz (R02, R03, R04)', () => {
  let app: App;
  let o: ReturnType<typeof client>;
  let boardId: string;
  let columns: { id: string; title: string }[];

  beforeAll(async () => {
    await resetDatabase();
    app = await makeApp();
    const owner = await createUser('owner@example.com', { first: true });
    o = client(app, owner.cookie);
    boardId = (await o.post<{ id: string }>('/api/boards', { title: 'K' })).data.id;
    columns = (await o.get<{ columns: { id: string; title: string }[] }>(`/api/boards/${boardId}`)).data.columns;
  });

  const newCard = async (title: string, col = 0) =>
    (await o.post<{ id: string; version: number }>(`/api/boards/${boardId}/cards`, { columnId: columns[col]!.id, title })).data;

  it('R02: zwei parallele Änderungen derselben Version → genau ein Erfolg, ein Konflikt', async () => {
    const card = await newCard('Parallel');
    for (let round = 0; round < 5; round++) {
      const { version } = (await o.get<{ version: number }>(`/api/cards/${card.id}`)).data;
      const res = await Promise.all([
        o.patch(`/api/cards/${card.id}`, { title: `A${round}`, expectedVersion: version }),
        o.patch(`/api/cards/${card.id}`, { title: `B${round}`, expectedVersion: version }),
      ]);
      expect(res.map((r) => r.status).sort()).toEqual([200, 409]);
    }
  });

  it('R02: geschützte Felder ohne Version werden abgelehnt', async () => {
    const card = await newCard('Ohne Version');
    expect((await o.patch(`/api/cards/${card.id}`, { title: 'x' })).status).toBe(400);
    expect((await o.patch(`/api/cards/${card.id}`, { priority: 2 })).status).toBe(200);
  });

  it('R02: gleichzeitiges Erledigen einer wiederkehrenden Karte erzeugt höchstens einen Nachfolger', async () => {
    const card = await newCard('Wöchentlich');
    await o.patch(`/api/cards/${card.id}`, { recurrence: { freq: 'weekly', interval: 1, basis: 'due' } });
    const { version } = (await o.get<{ version: number }>(`/api/cards/${card.id}`)).data;
    await Promise.all(
      Array.from({ length: 4 }, () => o.patch(`/api/cards/${card.id}`, { completed: true, expectedVersion: version })),
    );
    const snap = await o.get<{ cards: { title: string }[] }>(`/api/boards/${boardId}`);
    expect(snap.data.cards.filter((c) => c.title === 'Wöchentlich').length).toBe(2); // Original + 1 Nachfolger
  });

  it('R03: seq folgt der Commit-Reihenfolge, auch wenn die Zeilen-ID älter ist', async () => {
    const { db } = await import('../src/db/index.js');
    const { emitEvent, eventsAfter, lastEventId } = await import('../src/events.js');
    const before = await lastEventId(boardId);
    let releaseFirst!: () => void;
    const firstMayCommit = new Promise<void>((r) => (releaseFirst = r));
    let firstInserted!: () => void;
    const firstHasInserted = new Promise<void>((r) => (firstInserted = r));

    const slow = db.transaction(async (tx) => {
      await emitEvent(tx, { boardId, type: 'board.updated', entityId: 'langsam' });
      firstInserted();
      await firstMayCommit; // committet erst nach der schnellen Transaktion
    });
    await firstHasInserted;
    await db.transaction(async (tx) => {
      await emitEvent(tx, { boardId, type: 'board.updated', entityId: 'schnell' });
    });
    // Der Client hat „schnell“ schon gesehen …
    const seen = await eventsAfter(boardId, before);
    expect(seen.map((e) => e.entityId)).toEqual(['schnell']);
    const cursor = seen[0]!.id;
    releaseFirst();
    await slow;
    // … und bekommt „langsam“ trotzdem nachgeliefert, weil es eine höhere seq hat
    const later = await eventsAfter(boardId, cursor);
    expect(later.map((e) => e.entityId)).toEqual(['langsam']);
  });

  it('R04: Spalte mit nur archivierten Karten löschen – Karten bleiben erhalten und wiederherstellbar', async () => {
    const col = (await o.post<{ id: string }>(`/api/boards/${boardId}/columns`, { title: 'Weg damit' })).data;
    const card = (await o.post<{ id: string }>(`/api/boards/${boardId}/cards`, { columnId: col.id, title: 'Archiviert' })).data;
    await o.post(`/api/cards/${card.id}/checklist`, { text: 'Detail' });
    expect((await o.del(`/api/columns/${col.id}`)).status).toBe(409); // aktive Karte
    await o.del(`/api/cards/${card.id}`); // archivieren
    const res = await o.del<{ archivedMoved: number }>(`/api/columns/${col.id}`);
    expect(res.status).toBe(200);
    expect(res.data.archivedMoved).toBe(1);
    const restored = await o.post(`/api/cards/${card.id}/restore`);
    expect(restored.status).toBe(200);
    const detail = await o.get<{ archivedAt: string | null; checklist: { text: string }[]; columnId: string }>(`/api/cards/${card.id}`);
    expect(detail.data.archivedAt).toBeNull();
    expect(detail.data.checklist.map((i) => i.text)).toEqual(['Detail']);
    expect(columns.map((c) => c.id)).toContain(detail.data.columnId);
  });

  it('R12: Archivieren stoppt Timer; Timerstopp/Kommentar blenden archivierte Karte nicht wieder ein', async () => {
    const { eventsAfter, lastEventId } = await import('../src/events.js');
    const card = await newCard('Mit Timer');
    expect((await o.post(`/api/cards/${card.id}/timer`)).status).toBeLessThan(300);
    const before = await lastEventId(boardId);
    await o.del(`/api/cards/${card.id}`);
    expect((await o.get('/api/me/timer')).data).toBeNull();
    await o.post(`/api/cards/${card.id}/comments`, { body: 'Nach dem Archivieren' });
    const events = await eventsAfter(boardId, before);
    const about = events.filter((e) => e.entityId === card.id && e.type.startsWith('card.'));
    expect(about.length).toBeGreaterThan(0);
    expect(about.every((e) => e.type === 'card.deleted')).toBe(true);
    const snap = await o.get<{ cards: { id: string }[] }>(`/api/boards/${boardId}`);
    expect(snap.data.cards.some((c) => c.id === card.id)).toBe(false);
  });

  it('R06: ganztägige Frist bleibt Kalenderdatum – auch über Wiederholung und alte Clients', async () => {
    const card = await newCard('Ganztag');
    let v = (await o.get<{ version: number }>(`/api/cards/${card.id}`)).data.version;
    // alter Client: lokale Berliner Mitternacht als Zeitpunkt
    await o.patch(`/api/cards/${card.id}`, { dueAt: '2030-03-11T23:00:00.000Z', dueHasTime: false, expectedVersion: v });
    let d = (await o.get<{ dueAt: string; version: number }>(`/api/cards/${card.id}`)).data;
    expect(d.dueAt).toBe('2030-03-12T00:00:00.000Z');
    v = d.version;
    await o.patch(`/api/cards/${card.id}`, { recurrence: { freq: 'monthly', interval: 1, basis: 'due' } });
    await o.patch(`/api/cards/${card.id}`, { completed: true, expectedVersion: v });
    const snap = await o.get<{ cards: { title: string; dueAt: string; completedAt: string | null }[] }>(`/api/boards/${boardId}`);
    const next = snap.data.cards.find((c) => c.title === 'Ganztag' && !c.completedAt)!;
    expect(next.dueAt).toBe('2030-04-12T00:00:00.000Z');
  });
});

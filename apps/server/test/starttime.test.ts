import { beforeAll, expect, it } from 'vitest';
import { allDayIso, timeOf } from '@kaba/shared';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

// Instanz-Zeitzone für Wiederholungen (lokale Uhrzeit über die Zeitumstellung)
process.env.TZ = 'Europe/Berlin';

type Card = { id: string; title: string; version: number; startAt: string | null; startHasTime: boolean; dueAt: string | null; dueHasTime: boolean };

dbDescribe('Startzeit (startHasTime)', () => {
  let o: ReturnType<typeof client>;
  let boardId: string;
  let columnId: string;
  const newCard = async (title: string) => (await o.post<Card>(`/api/boards/${boardId}/cards`, { columnId, title })).data;
  const get = async (id: string) => (await o.get<Card>(`/api/cards/${id}`)).data;

  beforeAll(async () => {
    await resetDatabase();
    const app = await makeApp();
    o = client(app, (await createUser('owner@example.com', { first: true })).cookie);
    boardId = (await o.post<{ id: string }>('/api/boards', { title: 'Start' })).data.id;
    columnId = (await o.get<{ columns: { id: string }[] }>(`/api/boards/${boardId}`)).data.columns[0]!.id;
  });

  it('bestehende und neue Starts sind ganztägig', async () => {
    const c = await newCard('Neu');
    expect(c.startHasTime).toBe(false);
    const r = await o.patch<Card>(`/api/cards/${c.id}`, { startAt: '2026-11-03T15:45:00.000Z', expectedVersion: c.version });
    expect(r.data.startAt).toBe(allDayIso('2026-11-03'));
    expect(r.data.startHasTime).toBe(false);
  });

  it('Start mit Uhrzeit (auch 00:00) bleibt Zeitpunkt; Uhrzeit entfernen ergibt Kalendertag', async () => {
    const c = await newCard('Mit Uhrzeit');
    let r = await o.patch<Card>(`/api/cards/${c.id}`, { startAt: '2026-11-02T23:00:00.000Z', startHasTime: true, expectedVersion: c.version });
    expect(r.status).toBe(200);
    expect(r.data.startAt).toBe('2026-11-02T23:00:00.000Z');
    expect(r.data.startHasTime).toBe(true);
    r = await o.patch<Card>(`/api/cards/${c.id}`, { startHasTime: false, expectedVersion: r.data.version });
    expect(r.data.startHasTime).toBe(false);
    expect(r.data.startAt).toBe(allDayIso('2026-11-03')); // 23:00 UTC = 3.11. 00:00 in Berlin
    r = await o.patch<Card>(`/api/cards/${c.id}`, { startAt: '2026-11-04T08:00:00.000Z', startHasTime: true, expectedVersion: r.data.version });
    r = await o.patch<Card>(`/api/cards/${c.id}`, { startAt: null, expectedVersion: r.data.version });
    expect(r.data.startAt).toBeNull();
    expect(r.data.startHasTime).toBe(false);
  });

  it('Start nach der Frist wird abgelehnt, mit verständlicher Meldung', async () => {
    const c = await newCard('Zeitraum');
    let r = await o.patch<Card>(`/api/cards/${c.id}`, { dueAt: '2026-11-10T12:00:00.000Z', dueHasTime: true, expectedVersion: c.version });
    const bad = await o.patch<{ error: string }>(`/api/cards/${c.id}`, { startAt: '2026-11-10T13:00:00.000Z', startHasTime: true, expectedVersion: r.data.version });
    expect(bad.status).toBe(400);
    expect(bad.data.error).toMatch(/Start liegt nach der Frist/);
    // Gleicher Zeitpunkt ist erlaubt, ganztägiger Start am Fristtag auch
    r = await o.patch<Card>(`/api/cards/${c.id}`, { startAt: '2026-11-10T12:00:00.000Z', startHasTime: true, expectedVersion: r.data.version });
    expect(r.status).toBe(200);
    r = await o.patch<Card>(`/api/cards/${c.id}`, { startAt: allDayIso('2026-11-10'), startHasTime: false, expectedVersion: r.data.version });
    expect(r.status).toBe(200);
    // Frist vor den Start legen geht ebenfalls nicht
    expect((await o.patch(`/api/cards/${c.id}`, { dueAt: allDayIso('2026-11-09'), dueHasTime: false, expectedVersion: r.data.version })).status).toBe(400);
    expect((await get(c.id)).dueAt).toBe('2026-11-10T12:00:00.000Z');
  });

  it('Wiederholung: Start mit Uhrzeit rückt mit, lokale Uhrzeit bleibt über die Zeitumstellung', async () => {
    const c = await newCard('Wöchentlich mit Start');
    // Start Di 23.3.2027 09:30 (MEZ = UTC+1), Frist Mi 24.3.2027 ganztägig
    let r = await o.patch<Card>(`/api/cards/${c.id}`, {
      startAt: '2027-03-23T08:30:00.000Z',
      startHasTime: true,
      dueAt: allDayIso('2027-03-24'),
      dueHasTime: false,
      recurrence: { freq: 'weekly', interval: 1, basis: 'due' },
      expectedVersion: c.version,
    });
    expect(r.status).toBe(200);
    r = await o.patch<Card>(`/api/cards/${c.id}`, { completed: true, expectedVersion: r.data.version });
    const snap = (await o.get<{ cards: Card[] }>(`/api/boards/${boardId}`)).data;
    const next = snap.cards.find((x) => x.title === 'Wöchentlich mit Start' && x.id !== c.id)!;
    expect(next.dueAt).toBe(allDayIso('2027-03-31'));
    expect(next.startHasTime).toBe(true);
    // 30.3.2027 09:30 MESZ = 07:30 UTC
    expect(next.startAt).toBe('2027-03-30T07:30:00.000Z');
    expect(timeOf(next.startAt!)).toBe('09:30');
  });
});

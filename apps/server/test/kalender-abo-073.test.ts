import { beforeAll, expect, it } from 'vitest';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

type App = Awaited<ReturnType<typeof makeApp>>;

/** 0.73: Kalender-Abo wahlweise nur Fristen, Start und Frist einzeln oder Zeitraum als Block */
dbDescribe('Kalender-Abo: Start und Zeitraum (0.73)', () => {
  let app: App;
  let o: ReturnType<typeof client>;
  let boardId: string;

  const ics = async (url: string) => (await app.request(new URL(url).pathname)).text();
  const events = (text: string) =>
    text
      .split('BEGIN:VEVENT')
      .slice(1)
      .map((e) => Object.fromEntries(e.split('\r\n').filter((l) => l.includes(':')).map((l) => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 1)])));

  beforeAll(async () => {
    await resetDatabase();
    app = await makeApp();
    const owner = await createUser('owner@example.com', { first: true, name: 'Olga' });
    o = client(app, owner.cookie);
    boardId = (await o.post<{ id: string }>('/api/boards', { title: 'Einsätze' })).data.id;
    const snap = (await o.get<{ columns: { id: string }[] }>(`/api/boards/${boardId}`)).data;
    const col = snap.columns[0]!.id;
    const card = async (title: string, patch: Record<string, unknown>) => {
      const c = (await o.post<{ id: string; version: number }>(`/api/boards/${boardId}/cards`, { columnId: col, title })).data;
      const r = await o.patch(`/api/cards/${c.id}`, { ...patch, expectedVersion: c.version });
      expect(r.status, JSON.stringify(r.data)).toBe(200);
    };
    await card('Messe', { startAt: '2031-05-12T00:00:00.000Z', startHasTime: false, dueAt: '2031-05-15T00:00:00.000Z', dueHasTime: false });
    await card('Workshop', { startAt: '2031-06-02T07:00:00.000Z', startHasTime: true, dueAt: '2031-06-02T15:00:00.000Z', dueHasTime: true });
    await card('Nur Start', { startAt: '2031-07-01T00:00:00.000Z', startHasTime: false });
    await card('Nur Frist', { dueAt: '2031-07-03T00:00:00.000Z', dueHasTime: false });
  });

  it('Standard: nur Fristen – wie bisher', async () => {
    const f = await o.post<{ url: string; dates: string }>('/api/me/feeds', { boardId });
    expect(f.status).toBe(201);
    expect(f.data.dates).toBe('due');
    const ev = events(await ics(f.data.url));
    expect(ev.map((e) => e.SUMMARY).sort()).toEqual(['Messe', 'Nur Frist', 'Workshop']);
    expect(ev.find((e) => e.SUMMARY === 'Messe')!['DTSTART;VALUE=DATE']).toBe('20310515');
  });

  it('Zeitraum als Block: Messe über vier Tage, Workshop von Start bis Frist; Link bleibt beim Umstellen', async () => {
    const created = await o.post<{ url: string; id: string }>('/api/me/feeds', { boardId });
    const p = await o.patch<{ dates: string }>(`/api/me/feeds/${created.data.id}`, { dates: 'span' });
    expect(p.status).toBe(200);
    expect(p.data.dates).toBe('span');
    const ev = events(await ics(created.data.url));
    const messe = ev.find((e) => e.SUMMARY === 'Messe')!;
    expect(messe['DTSTART;VALUE=DATE']).toBe('20310512');
    expect(messe['DTEND;VALUE=DATE']).toBe('20310516');
    const ws = ev.find((e) => e.SUMMARY === 'Workshop')!;
    expect(ws.DTSTART).toBe('20310602T070000Z');
    expect(ws.DTEND).toBe('20310602T150000Z');
    // Karten mit nur einem Datum erscheinen trotzdem
    expect(ev.map((e) => e.SUMMARY).sort()).toEqual(['Messe', 'Nur Frist', 'Start: Nur Start', 'Workshop']);
    // Neu erzeugen behält die Einstellung
    const again = await o.post<{ url: string; dates: string }>('/api/me/feeds', { boardId });
    expect(again.data.dates).toBe('span');
  });

  it('Start und Frist einzeln: zwei kurze Termine statt Block', async () => {
    const id = (await o.get<{ id: string; boardId: string | null }[]>('/api/me/feeds')).data.find((f) => f.boardId === boardId)!.id;
    await o.patch(`/api/me/feeds/${id}`, { dates: 'separate' });
    const f = await o.post<{ url: string }>('/api/me/feeds', { boardId });
    const ev = events(await ics(f.data.url));
    const start = ev.find((e) => e.SUMMARY === 'Start: Messe')!;
    expect(start['DTSTART;VALUE=DATE']).toBe('20310512');
    expect(start['DTEND;VALUE=DATE']).toBe('20310513');
    expect(ev.find((e) => e.SUMMARY === 'Messe')!['DTSTART;VALUE=DATE']).toBe('20310515');
    expect(new Set(ev.map((e) => e.UID)).size).toBe(ev.length);
    expect(ev).toHaveLength(6);
  });

  it('Ungültige Werte und fremde Abos', async () => {
    const id = (await o.get<{ id: string; boardId: string | null }[]>('/api/me/feeds')).data.find((f) => f.boardId === boardId)!.id;
    expect((await o.patch(`/api/me/feeds/${id}`, { dates: 'alles' })).status).toBe(400);
    const stranger = client(app, (await createUser('fremd@example.com')).cookie);
    expect((await stranger.patch(`/api/me/feeds/${id}`, { dates: 'span' })).status).toBe(404);
  });
});

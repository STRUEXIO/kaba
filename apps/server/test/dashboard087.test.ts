import { beforeAll, expect, it } from 'vitest';
import {
  addDayKeys,
  allDayIso,
  atLocal,
  calendarEvents,
  calendarPeriod,
  localDateKey,
  type Dashboard,
  type DashboardDataResponse,
  type DashFilter,
  type Widget,
  type WidgetData,
} from '@kaba/shared';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

type App = Awaited<ReturnType<typeof makeApp>>;
type Snap = { columns: { id: string; title: string }[] };
type CardRes = { id: string; version: number };

const F = (over: Partial<DashFilter> = {}): DashFilter => ({ boards: { mode: 'all' }, assignees: [], priority: [], due: [], days: 30, ...over });
const W = (type: Widget['type'], config: Record<string, unknown>, filter: Partial<DashFilter> = {}, id = `w_${type}_${Math.random().toString(36).slice(2, 8)}`): Widget =>
  ({ id, type, size: 6, title: null, filter, config }) as Widget;
const CAL = { range: 'week', dates: 'due', look: 'strips', show: ['time', 'board'], color: 'status', done: false, hours: [7, 19] };
const today = localDateKey(new Date());
const day = (n: number) => addDayKeys(today, n);

dbDescribe('Übersicht 0.87: Kalender und Statistiken', () => {
  let app: App;
  let anna: Awaited<ReturnType<typeof createUser>>;
  let ben: Awaited<ReturnType<typeof createUser>>;
  let shared: string;
  let secret: string;
  let cols: Snap['columns'];
  const ids: Record<string, string> = {};
  const A = () => client(app, anna.cookie);
  const B = () => client(app, ben.cookie);

  const data = async (who: ReturnType<typeof client>, filter: DashFilter, widgets: Widget[]) => {
    const r = await who.post<DashboardDataResponse>('/api/dashboard-data', { filter, widgets });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    return r.data;
  };
  const ok = <T extends WidgetData['type']>(res: DashboardDataResponse, i: number, type: T) => {
    const r = res.results[i]!;
    expect(r.status, JSON.stringify(r)).toBe('ok');
    return (r as { data: WidgetData }).data as Extract<WidgetData, { type: T }>;
  };
  const groupItems = async (who: ReturnType<typeof client>, filter: DashFilter, widget: Widget, key: string) => {
    const r = await who.post<{ total: number; items: { id: string; title: string }[] }>('/api/dashboard-data/group-items', { filter, widget, key });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    return r.data;
  };

  beforeAll(async () => {
    await resetDatabase();
    app = await makeApp();
    anna = await createUser('anna@example.com', { first: true, name: 'Anna' });
    ben = await createUser('ben@example.com', { name: 'Ben' });
    shared = (await A().post<{ id: string }>('/api/boards', { title: 'Sommerfest' })).data.id;
    secret = (await A().post<{ id: string }>('/api/boards', { title: 'Geheimprojekt' })).data.id;
    await A().post(`/api/boards/${shared}/members`, { email: 'ben@example.com', role: 'viewer' });
    cols = (await A().get<Snap>(`/api/boards/${shared}`)).data.columns;
    const scol = (await A().get<Snap>(`/api/boards/${secret}`)).data.columns[0]!.id;
    const mk = async (key: string, title: string, col: number, patch: Record<string, unknown> = {}, board = shared, colId?: string) => {
      const c = (await A().post<CardRes>(`/api/boards/${board}/cards`, { columnId: colId ?? cols[col]!.id, title })).data;
      ids[key] = c.id;
      if (Object.keys(patch).length) {
        const r = await A().patch(`/api/cards/${c.id}`, { ...patch, expectedVersion: c.version });
        expect(r.status, JSON.stringify(r.data)).toBe(200);
      }
    };
    await mk('meeting', 'Abstimmung', 1, { startAt: atLocal(today, '09:00'), startHasTime: true, dueAt: atLocal(today, '10:30'), dueHasTime: true, priority: 3, estimateMinutes: 90 });
    await mk('span', 'Aufbau', 0, { startAt: allDayIso(day(-1)), dueAt: allDayIso(day(1)), estimateMinutes: 120 });
    await mk('far', 'Weit weg', 0, { dueAt: allDayIso(day(40)) });
    await mk('late', 'Zu spät erledigt', 1, { dueAt: allDayIso(day(-3)) });
    await mk('punctual', 'Pünktlich erledigt', 1, { dueAt: allDayIso(day(5)) });
    await mk('nodue', 'Ohne Frist erledigt', 1);
    await mk('open', 'Offen ohne Termin', 0);
    await mk('hidden', 'Geheime Karte', 0, { dueAt: allDayIso(today) }, secret, scol);
    for (const k of ['late', 'punctual', 'nodue']) {
      const v = (await A().get<{ version: number }>(`/api/cards/${ids[k]}`)).data.version;
      expect((await A().patch(`/api/cards/${ids[k]}`, { completed: true, expectedVersion: v })).status).toBe(200);
    }
    await A().put(`/api/cards/${ids.meeting}/assignees`, { ids: [anna.id, ben.id] });
    await A().put(`/api/cards/${ids.span}/assignees`, { ids: [ben.id] });
    await A().post(`/api/cards/${ids.meeting}/time`, { minutes: 45 });
    await A().post(`/api/cards/${ids.span}/time`, { minutes: 30 });
  });

  it('Kalender: Zeitraum, Termine je Wahl, erledigte auf Wunsch, Rechte zum Umplanen', async () => {
    const res = await data(A(), F(), [W('calendar', CAL), W('calendar', { ...CAL, dates: 'span', done: true, show: ['assignees'] }), W('calendar', { ...CAL, range: 'month', dates: 'both' })]);
    const week = ok(res, 0, 'calendar');
    const p = calendarPeriod('week', today);
    expect([week.from, week.to, week.anchor]).toEqual([p.from, p.to, today]);
    const titles = week.cards.map((c) => c.title);
    expect(titles).toContain('Abstimmung');
    expect(titles).toContain('Geheime Karte'); // Anna sieht beide Boards
    expect(titles).not.toContain('Weit weg');
    expect(titles).not.toContain('Zu spät erledigt'); // erledigt: nur auf Wunsch
    expect(week.boards.every((b) => b.canEdit)).toBe(true);
    expect(week.cards.find((c) => c.title === 'Abstimmung')!.version).toBeGreaterThan(0);

    const span = ok(res, 1, 'calendar');
    const doneW = W('calendar', { ...CAL, done: true });
    const back = await A().post<Extract<WidgetData, { type: 'calendar' }>>('/api/dashboard-data/calendar', { filter: F(), widget: doneW, anchor: day(-3) });
    expect(back.data.cards.map((c) => c.title)).toContain('Zu spät erledigt');
    expect(back.data.cards.find((c) => c.title === 'Zu spät erledigt')!.completedAt).not.toBeNull();
    expect(Object.values(span.people).sort()).toEqual(['Anna', 'Ben']);
    const evs = calendarEvents(span.cards, 'span', span.from, span.to);
    const meeting = evs.find((e) => e.card.title === 'Abstimmung')!;
    expect([meeting.kind, meeting.timed]).toEqual(['span', true]);

    const month = ok(res, 2, 'calendar');
    expect(month.from <= `${today.slice(0, 7)}-01`).toBe(true);

    // Ben: nur das geteilte Board, als Betrachter ohne Umplanen
    const b = ok(await data(B(), F(), [W('calendar', CAL)]), 0, 'calendar');
    expect(b.cards.map((c) => c.title)).not.toContain('Geheime Karte');
    expect(JSON.stringify(b)).not.toContain('Geheim');
    expect(b.boards).toEqual([{ id: shared, title: 'Sommerfest', canEdit: false }]);
  });

  it('Kalender blättern: anderer Zeitraum über denselben Weg; ungültige Einstellungen abgelehnt', async () => {
    const w = W('calendar', CAL);
    const r = await A().post<Extract<WidgetData, { type: 'calendar' }>>('/api/dashboard-data/calendar', { filter: F(), widget: w, anchor: day(40) });
    expect(r.status).toBe(200);
    expect(r.data.cards.map((c) => c.title)).toEqual(['Weit weg']);
    expect((await A().post('/api/dashboard-data/calendar', { filter: F(), widget: W('tasks', { rows: 5, sort: 'due' }), anchor: today })).status).toBe(400);
    expect((await A().post('/api/dashboard-data/calendar', { filter: F(), widget: w, anchor: '0002-01-01' })).status).toBe(400);
    const d = (await A().post<Dashboard>('/api/dashboards', { template: 'leer' })).data;
    const bad = [W('calendar', { ...CAL, hours: [10, 12] }), W('calendar', { ...CAL, show: ['time', 'time'] }), W('calendar', { ...CAL, range: 'year' })];
    for (const x of bad) expect((await A().put(`/api/dashboards/${d.id}`, { title: 'x', filter: d.filter, widgets: [x], expectedVersion: 1 })).status).toBe(400);
    const plan = (await A().post<Dashboard>('/api/dashboards', { template: 'planung' })).data;
    expect(plan.widgets.map((x) => x.type)).toEqual(['calendar', 'distribution', 'workload', 'trend', 'punctuality']);
    const planData = await data(A(), plan.filter, plan.widgets);
    expect(planData.results.every((r) => r.status === 'ok')).toBe(true);
    const good = [W('calendar', CAL), W('distribution', { by: 'label', chart: 'donut', cards: 'all', rows: 10 }), W('trend', { interval: 'month', stock: false }), W('punctuality', { interval: 'week', groupBy: 'assignee' }), W('workload', { measure: 'estimate', unassigned: false, rows: 5 }), W('timeStats', { people: 'all', groupBy: 'card' })];
    expect((await A().put(`/api/dashboards/${d.id}`, { title: 'x', filter: d.filter, widgets: good, expectedVersion: 1 })).status).toBe(200);
  });

  it('Verteilung: Gruppen und Trefferliste rechnen gleich (A04)', async () => {
    const f = F({ boards: { mode: 'selected', ids: [shared] } });
    const stage = W('distribution', { by: 'stage', chart: 'bars', cards: 'all', rows: 10 });
    const who = W('distribution', { by: 'assignee', chart: 'donut', cards: 'open', rows: 10 });
    const res = await data(A(), f, [stage, who]);
    const st = ok(res, 0, 'distribution');
    expect(st.groups.map((g) => [g.key, g.count])).toEqual([
      ['backlog', 3],
      ['active', 1],
      ['done', 3],
    ]);
    expect(st.total).toBe(7);
    for (const g of st.groups) expect((await groupItems(A(), f, stage, g.key)).total).toBe(g.count);
    const as = ok(res, 1, 'distribution');
    expect(as.overlap).toBe(true);
    expect(as.groups.find((g) => g.label === 'Ben')!.count).toBe(2);
    expect((await groupItems(A(), f, who, ben.id)).items.map((c) => c.title).sort()).toEqual(['Abstimmung', 'Aufbau']);
    expect((await groupItems(A(), f, who, 'none')).total).toBe(as.groups.find((g) => g.key === 'none')!.count);
  });

  it('Neu und erledigt, Termintreue, Auslastung, Zeiterfassung', async () => {
    const f = F({ boards: { mode: 'selected', ids: [shared] } });
    const punct = W('punctuality', { interval: 'week', groupBy: 'board' });
    const load = W('workload', { measure: 'estimate', unassigned: true, rows: 10 });
    const res = await data(A(), f, [W('trend', { interval: 'week', stock: true }), punct, load, W('timeStats', { people: 'all', groupBy: 'person' }), W('timeStats', { people: 'me', groupBy: 'week' })]);
    const tr = ok(res, 0, 'trend');
    expect(tr.created).toBe(7);
    expect(tr.completed).toBe(3);
    expect(tr.buckets.at(-1)).toMatchObject({ partial: true, open: 4 });
    expect(tr.buckets.length).toBe(5);

    const pu = ok(res, 1, 'punctuality');
    expect(pu).toMatchObject({ onTime: 1, late: 1, noDue: 1 });
    expect(pu.lateMedian).toBeGreaterThan(1);
    expect(pu.groups).toEqual([{ key: shared, label: 'Sommerfest', onTime: 1, late: 1 }]);
    expect((await groupItems(A(), f, punct, 'late')).items.map((c) => c.title)).toEqual(['Zu spät erledigt']);

    const wl = ok(res, 2, 'workload');
    expect(wl.people.map((p) => [p.label, p.open, p.estimate])).toEqual([
      ['Ben', 2, 210],
      ['Anna', 1, 90],
      ['Niemand zuständig', 2, 0],
    ]);
    expect(wl.overlap).toBe(true);
    expect((await groupItems(A(), f, load, 'none')).total).toBe(2);
    // Personenfilter: nur diese Person als Zeile
    const only = ok(await data(A(), f, [W('workload', { measure: 'cards', unassigned: true, rows: 10 }, { assignees: ['me'] })]), 0, 'workload');
    expect(only.people.map((p) => p.label)).toEqual(['Anna']);

    const all = ok(res, 3, 'timeStats');
    expect(all.minutes).toBe(75);
    expect(all.groups).toEqual([{ key: anna.id, label: 'Anna', minutes: 75 }]);
    expect(all.estimate).toBeNull(); // keine erledigte Karte mit Schätzung
    const me = ok(res, 4, 'timeStats');
    expect(me.groups.reduce((a, g) => a + g.minutes, 0)).toBe(75);
    // Ben sieht die Zeiten am geteilten Board nur mit „alle“; eigene: keine
    const bt = await data(B(), f, [W('timeStats', { people: 'me', groupBy: 'board' }), W('timeStats', { people: 'all', groupBy: 'board' })]);
    expect(ok(bt, 0, 'timeStats').minutes).toBe(0);
    expect(ok(bt, 1, 'timeStats').minutes).toBe(75);
    // Gruppenliste nur für passende Bausteine
    expect((await A().post('/api/dashboard-data/group-items', { filter: f, widget: W('trend', { interval: 'week', stock: true }), key: 'x' })).status).toBe(404);
  });

  it('Umplanen im Kalender nutzt den normalen Kartenweg mit Versionsprüfung', async () => {
    const res = await data(A(), F(), [W('calendar', CAL)]);
    const c = ok(res, 0, 'calendar').cards.find((x) => x.title === 'Aufbau')!;
    // Viewer Ben darf nicht
    expect((await B().patch(`/api/cards/${c.id}`, { dueAt: allDayIso(day(2)), dueHasTime: false, expectedVersion: c.version })).status).toBe(403);
    expect((await A().patch(`/api/cards/${c.id}`, { dueAt: allDayIso(day(2)), dueHasTime: false, expectedVersion: c.version })).status).toBe(200);
    // Alter Stand → Konflikt
    expect((await A().patch(`/api/cards/${c.id}`, { dueAt: allDayIso(day(3)), dueHasTime: false, expectedVersion: c.version })).status).toBe(409);
  });
});

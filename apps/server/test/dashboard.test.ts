import { beforeAll, expect, it } from 'vitest';
import { allDayIso, localDateKey, type Dashboard, type DashboardDataResponse, type DashFilter, type Widget, type WidgetData } from '@kaba/shared';
import { client, cookieFrom, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

type App = Awaited<ReturnType<typeof makeApp>>;
type Snap = { columns: { id: string; title: string }[] };
type CardRes = { id: string; version: number };

const F = (over: Partial<DashFilter> = {}): DashFilter => ({ boards: { mode: 'all' }, assignees: [], priority: [], due: [], days: 30, ...over });
const W = (type: Widget['type'], config: Record<string, unknown> = {}, filter: Partial<DashFilter> = {}): Widget =>
  ({ id: `w_${type}_${Object.keys(filter).join('')}x`, type, size: 6, title: null, filter, config }) as Widget;
const day = (offset: number) => {
  const d = new Date();
  return allDayIso(localDateKey(new Date(d.getFullYear(), d.getMonth(), d.getDate() + offset)));
};

dbDescribe('Übersichten (Dashboard, 0.36)', () => {
  let app: App;
  let anna: Awaited<ReturnType<typeof createUser>>;
  let ben: Awaited<ReturnType<typeof createUser>>;
  let shared: string;
  let secret: string;
  let cols: Snap['columns'];
  const ids: Record<string, string> = {};
  const A = () => client(app, anna.cookie);
  const B = () => client(app, ben.cookie);

  const data = async (who: ReturnType<typeof client>, filter: DashFilter, widgets: Widget[], recent: string[] = []) => {
    const r = await who.post<DashboardDataResponse>('/api/dashboard-data', { filter, widgets, recentBoardIds: recent });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    return r.data;
  };
  const ok = <T extends WidgetData['type']>(res: DashboardDataResponse, i: number, type: T) => {
    const r = res.results[i]!;
    expect(r.status, JSON.stringify(r)).toBe('ok');
    const d = (r as { data: WidgetData }).data;
    expect(d.type).toBe(type);
    return d as Extract<WidgetData, { type: T }>;
  };
  const items = async (who: ReturnType<typeof client>, filter: DashFilter, set: string) =>
    (await who.post<{ total: number; items: { id: string; title: string }[] }>('/api/dashboard-data/items', { filter, set })).data;

  beforeAll(async () => {
    await resetDatabase();
    app = await makeApp();
    anna = await createUser('anna@example.com', { first: true, name: 'Anna' });
    ben = await createUser('ben@example.com', { name: 'Ben' });
    shared = (await A().post<{ id: string }>('/api/boards', { title: 'Sommerfest' })).data.id;
    secret = (await A().post<{ id: string }>('/api/boards', { title: 'Geheimprojekt' })).data.id;
    await A().post(`/api/boards/${shared}/members`, { email: 'ben@example.com', role: 'editor' });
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
    await mk('over', 'Überfällig', 0, { dueAt: day(-2), dueHasTime: false });
    await mk('today', 'Heute', 1, { dueAt: day(0), dueHasTime: false, priority: 3 });
    await mk('week', 'In drei Tagen', 1, { dueAt: day(3), dueHasTime: false, startAt: day(1), startHasTime: false });
    await mk('none', 'Ohne Frist', 0);
    await mk('lastcol', 'Letzte Spalte ohne Haken', cols.length - 1);
    await mk('done', 'Erledigt', 1, { completed: true, dueAt: day(-1), dueHasTime: false });
    await mk('blocked', 'Blockiert', 1, { blocked: true, blockedReason: 'Wartet auf Freigabe' });
    await mk('pred', 'Vorgänger', 1);
    await mk('waits', 'Wartet', 0);
    await mk('predDone', 'Vorgänger fertig', 1, { completed: true });
    await mk('handover', 'Übergabe', 0);
    await mk('hidden', 'Geheime Karte', 0, { dueAt: day(-1), dueHasTime: false }, secret, scol);
    await A().put(`/api/cards/${ids.waits}/dependencies`, { ids: [ids.pred] });
    await A().put(`/api/cards/${ids.handover}/dependencies`, { ids: [ids.predDone] });
    await A().put(`/api/cards/${ids.today}/assignees`, { ids: [anna.id, ben.id] });
    await A().put(`/api/cards/${ids.week}/assignees`, { ids: [ben.id] });
  });

  it('Anlegen aus Vorlage, Liste, Speichern mit Versionsprüfung, fremde Übersicht nicht erreichbar', async () => {
    const created = await A().post<Dashboard>('/api/dashboards', { template: 'arbeitstag' });
    expect(created.status).toBe(201);
    const d = created.data;
    expect(d.title).toBe('Mein Arbeitstag');
    expect(d.widgets.map((w) => w.type)).toEqual(['deadlines', 'tasks', 'boards', 'blocked', 'ready']);
    expect(d.filter.assignees).toEqual(['me']);
    expect(d.canEdit).toBe(true);
    const list = (await A().get<{ dashboards: { id: string }[] }>('/api/dashboards')).data.dashboards;
    expect(list.map((x) => x.id)).toEqual([d.id]);

    const moved = [...d.widgets].reverse();
    const s1 = await A().put<Dashboard>(`/api/dashboards/${d.id}`, { title: 'Mein Tag', filter: d.filter, widgets: moved, expectedVersion: d.version });
    expect(s1.status).toBe(200);
    expect(s1.data.version).toBe(d.version + 1);
    // Zweites Gerät mit altem Stand: Konflikt mit aktuellem Stand
    const s2 = await A().put<{ error: string; details: { current: Dashboard } }>(`/api/dashboards/${d.id}`, { title: 'Anders', filter: d.filter, widgets: d.widgets, expectedVersion: d.version });
    expect(s2.status).toBe(409);
    expect(s2.data.details.current.title).toBe('Mein Tag');

    expect((await B().get(`/api/dashboards/${d.id}`)).status).toBe(404);
    expect((await B().put(`/api/dashboards/${d.id}`, { title: 'x', filter: d.filter, widgets: [], expectedVersion: 2 })).status).toBe(404);
    expect((await B().del(`/api/dashboards/${d.id}`)).status).toBe(404);

    // Kopie mit neuen Baustein-IDs, Startseite setzen, Löschen
    const copy = (await A().post<Dashboard>('/api/dashboards', { copyOf: d.id })).data;
    expect(copy.title).toBe('Mein Tag (Kopie)');
    expect(copy.widgets.map((w) => w.id)).not.toEqual(s1.data.widgets.map((w) => w.id));
    expect((await A().put('/api/me/dashboard-prefs', { startDashboardId: copy.id })).status).toBe(200);
    expect((await B().put('/api/me/dashboard-prefs', { startDashboardId: copy.id })).status).toBe(404);
    expect((await A().del(`/api/dashboards/${copy.id}`)).status).toBe(204);
    expect((await A().get<{ startDashboardId: string | null }>('/api/me/dashboard-prefs')).data.startDashboardId).toBeNull();
  });

  it('Ungültige Konfiguration wird abgelehnt (keine freien Links, keine Abfragen)', async () => {
    const d = (await A().post<Dashboard>('/api/dashboards', { template: 'leer' })).data;
    const bad = W('links', { items: [{ title: 'Böse', url: 'javascript:alert(1)' }] });
    expect((await A().put(`/api/dashboards/${d.id}`, { title: 'x', filter: d.filter, widgets: [bad], expectedVersion: 1 })).status).toBe(400);
    const sql = { ...W('tasks', { rows: 5, sort: 'due' }), config: { rows: 5, sort: 'due', query: 'select 1' } };
    expect((await A().put(`/api/dashboards/${d.id}`, { title: 'x', filter: d.filter, widgets: [sql], expectedVersion: 1 })).status).toBe(400);
    const good = W('links', { items: [{ title: 'Board', url: `/b/${shared}` }, { title: 'Doku', url: 'https://example.org/x' }] });
    expect((await A().put(`/api/dashboards/${d.id}`, { title: 'x', filter: d.filter, widgets: [good], expectedVersion: 1 })).status).toBe(200);
  });

  it('Fristen: Zahl und Trefferliste stimmen überein; Erledigt = Haken, letzte Spalte zählt offen (A04)', async () => {
    const res = await data(A(), F(), [W('deadlines'), W('tasks', { rows: 20, sort: 'due' })]);
    const dl = ok(res, 0, 'deadlines');
    expect(dl).toMatchObject({ overdue: 2, today: 1, week: 1 });
    expect(res.boards).toBe(2);
    for (const set of ['overdue', 'today', 'week', 'none'] as const) expect((await items(A(), F(), set)).total).toBe(dl[set]);
    const tasks = ok(res, 1, 'tasks');
    const titles = tasks.items.map((c) => c.title);
    expect(titles).toContain('Letzte Spalte ohne Haken');
    expect(titles).not.toContain('Erledigt');
    expect(titles.indexOf('Überfällig')).toBeLessThan(titles.indexOf('Heute'));
    expect(tasks.total).toBe((await items(A(), F(), 'open')).total);
  });

  it('Rechte: Ben sieht nur das geteilte Board; feste Auswahl mit fremdem Board liefert nichts Fremdes (A06)', async () => {
    const res = await data(B(), F(), [W('deadlines'), W('tasks', { rows: 20, sort: 'due' })]);
    expect(res.boards).toBe(1);
    expect(ok(res, 0, 'deadlines').overdue).toBe(1);
    expect(JSON.stringify(res)).not.toContain('Geheim');
    const sel = await data(B(), F({ boards: { mode: 'selected', ids: [secret] } }), [W('deadlines')]);
    expect(ok(sel, 0, 'deadlines')).toMatchObject({ overdue: 0, today: 0, week: 0, none: 0 });
    expect((await items(B(), F({ boards: { mode: 'selected', ids: [secret] } }), 'overdue')).total).toBe(0);
    // Zuständigkeit: Karte mit zwei Zuständigen zählt bei jedem einmal
    const mine = await data(B(), F({ assignees: ['me'] }), [W('tasks', { rows: 20, sort: 'due' })]);
    expect(ok(mine, 0, 'tasks').items.map((c) => c.title).sort()).toEqual(['Heute', 'In drei Tagen']);
    // Abweichender Bausteinfilter überschreibt die Übersicht
    const over = await data(B(), F({ assignees: ['me'] }), [W('tasks', { rows: 20, sort: 'due' }, { assignees: ['none'] })]);
    expect(ok(over, 0, 'tasks').items.map((c) => c.title)).not.toContain('Heute');
    // Bereich, in dem Ben nicht Mitglied ist: eigener Fehlerzustand, keine 0
    const area = await data(B(), F({ boards: { mode: 'area', areaId: '00000000-0000-4000-8000-000000000000' } }), [W('deadlines')]);
    expect(area.results[0]).toMatchObject({ status: 'error' });
  });

  it('Blockaden, Startbereit und Übergaben', async () => {
    const res = await data(A(), F({ boards: { mode: 'selected', ids: [shared] } }), [W('blocked', { rows: 10 }), W('ready', { rows: 20 })]);
    const bl = ok(res, 0, 'blocked');
    expect(bl.manual.map((x) => [x.card.title, x.reason])).toEqual([['Blockiert', 'Wartet auf Freigabe']]);
    expect(bl.manual[0]!.sinceDays).not.toBeNull();
    expect(bl.waiting.map((x) => [x.card.title, x.open.map((p) => p.title)])).toEqual([['Wartet', ['Vorgänger']]]);
    const rd = ok(res, 1, 'ready');
    const titles = rd.items.map((x) => x.card.title);
    expect(titles[0]).toBe('Übergabe'); // belegte Übergabe zuerst
    expect(rd.items[0]!.handoverAt).not.toBeNull();
    expect(titles).toContain('Ohne Frist');
    expect(titles).not.toContain('Wartet');
    expect(titles).not.toContain('Heute'); // in Arbeit, nicht „noch nicht begonnen“
    expect(rd.total).toBe((await items(A(), F({ boards: { mode: 'selected', ids: [shared] } }), 'ready')).total);
  });

  it('Agenda, Boards, Ablauf, Zeiten und Aktivität', async () => {
    await A().put(`/api/boards/${shared}/favorite`, { favorite: true });
    const res = await data(
      A(),
      F({ days: 30 }),
      [
        W('agenda', { days: 7, rows: 10 }),
        W('boards', { source: 'favorites', boardIds: [], rows: 5 }),
        W('boards', { source: 'recent', boardIds: [], rows: 5 }, { priority: [3] }),
        W('flow'),
        W('time'),
        W('activity', { rows: 5 }),
      ],
      [secret, shared],
    );
    const ag = ok(res, 0, 'agenda');
    // Start und Frist derselben Karte: zwei Termine, eine Karte
    expect(ag.events.filter((e) => e.card.title === 'In drei Tagen').map((e) => e.kind)).toEqual(['start', 'due']);
    expect(ag.events.some((e) => e.card.title === 'Überfällig')).toBe(false);
    const fav = ok(res, 1, 'boards');
    expect(fav.items.map((b) => b.title)).toEqual(['Sommerfest']);
    expect(fav.items[0]).toMatchObject({ blocked: 1, overdue: 1 });
    const rec = ok(res, 2, 'boards');
    expect(rec.items.map((b) => b.title)).toEqual(['Geheimprojekt', 'Sommerfest']);
    expect(rec.items[1]!.open).toBe(1); // nur Priorität 3
    const fl = ok(res, 3, 'flow');
    expect(fl.completed).toBe(2);
    expect(fl.cycle.count + fl.cycle.unknown).toBe(2);
    expect(fl.throughput.length).toBeGreaterThanOrEqual(5);
    expect(ok(res, 4, 'time')).toMatchObject({ minutes: 0, running: false });
    const act = ok(res, 5, 'activity');
    expect(act.items.length).toBeGreaterThan(0);
    expect(Object.values(act.people)).toContain('Anna');
    // Ben sieht in „zuletzt geöffnet“ das fremde Board nicht
    const benRec = await data(B(), F(), [W('boards', { source: 'recent', boardIds: [], rows: 5 })], [secret, shared]);
    expect(ok(benRec, 0, 'boards').items.map((b) => b.title)).toEqual(['Sommerfest']);
  });

  it('Gäste über Gastlink haben keine Übersicht', async () => {
    const l = (await A().post<{ url: string }>(`/api/boards/${shared}/share-links`, { name: 'Gast', role: 'viewer', expiresInDays: null })).data;
    const token = new URL(l.url).pathname.split('/').pop()!;
    const res = await client(app).raw('POST', `/api/share/${token}/join`, { name: 'Gustav' });
    const g = client(app, cookieFrom(res));
    expect((await g.get('/api/dashboards')).status).toBe(403);
    expect((await g.post('/api/dashboard-data', { filter: F(), widgets: [] })).status).toBe(403);
  });
});

import { beforeAll, expect, it } from 'vitest';
import { allDayIso, localDateKey, type Dashboard, type DashboardDataResponse, type DashboardListItem, type DashFilter, type Widget, type WidgetData } from '@kaba/shared';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

type App = Awaited<ReturnType<typeof makeApp>>;
type C = ReturnType<typeof client>;
const day = (o: number) => {
  const d = new Date();
  return allDayIso(localDateKey(new Date(d.getFullYear(), d.getMonth(), d.getDate() + o)));
};
const deadlines = { id: 'w_deadlines', type: 'deadlines', size: 12, title: null, filter: {}, config: {} } as Widget;

dbDescribe('Team- und Boardübersichten (0.37)', () => {
  let app: App;
  let A: C;
  let B: C;
  let X: C;
  let teamId: string;
  let tb1: string;
  let tb2: string;
  let teamDash: Dashboard;

  const overdue = async (who: C, filter: DashFilter) => {
    const r = await who.post<DashboardDataResponse>('/api/dashboard-data', { filter, widgets: [deadlines] });
    expect(r.status).toBe(200);
    const res = r.data.results[0]!;
    return res.status === 'ok' ? (res.data as Extract<WidgetData, { type: 'deadlines' }>).overdue : res.message;
  };

  beforeAll(async () => {
    await resetDatabase();
    app = await makeApp();
    const anna = await createUser('anna@example.com', { first: true, name: 'Anna' });
    const ben = await createUser('ben@example.com', { name: 'Ben' });
    const xaver = await createUser('xaver@example.com', { name: 'Xaver' });
    A = client(app, anna.cookie);
    B = client(app, ben.cookie);
    X = client(app, xaver.cookie);
    teamId = (await A.post<{ id: string }>('/api/teams', { name: 'Veranstaltungen' })).data.id;
    await A.post(`/api/teams/${teamId}/invitations`, { email: 'ben@example.com', direct: true });
    tb1 = (await A.post<{ id: string }>('/api/boards', { title: 'Vertraulich', teamId })).data.id;
    tb2 = (await A.post<{ id: string }>('/api/boards', { title: 'Sommerfest', teamId })).data.id;
    await A.post(`/api/boards/${tb2}/members`, { email: 'ben@example.com', role: 'editor' });
    for (const b of [tb1, tb2]) {
      const col = (await A.get<{ columns: { id: string }[] }>(`/api/boards/${b}`)).data.columns[1]!.id;
      const c = (await A.post<{ id: string; version: number }>(`/api/boards/${b}/cards`, { columnId: col, title: `Überfällig in ${b}` })).data;
      await A.patch(`/api/cards/${c.id}`, { dueAt: day(-1), dueHasTime: false, expectedVersion: c.version });
    }
  });

  it('Teamübersicht: Administration legt an, Mitglieder lesen, jede Person sieht nur ihre Boards (A06)', async () => {
    expect((await B.post('/api/dashboards', { template: 'team', teamId })).status).toBe(403);
    const r = await A.post<Dashboard>('/api/dashboards', { template: 'team', teamId });
    expect(r.status).toBe(201);
    teamDash = r.data;
    expect(teamDash).toMatchObject({ scope: 'team', teamId, teamName: 'Veranstaltungen', canEdit: true });
    expect(teamDash.filter.boards).toEqual({ mode: 'team', teamId });

    const list = (await B.get<{ dashboards: DashboardListItem[]; adminTeams: unknown[] }>('/api/dashboards')).data;
    expect(list.dashboards.map((d) => [d.scope, d.teamName])).toEqual([['team', 'Veranstaltungen']]);
    expect(list.adminTeams).toEqual([]);
    const seen = (await B.get<Dashboard>(`/api/dashboards/${teamDash.id}`)).data;
    expect(seen.canEdit).toBe(false);
    expect((await X.get(`/api/dashboards/${teamDash.id}`)).status).toBe(404);

    // Gleiche Konfiguration, persönliche Datensicht
    expect(await overdue(A, seen.filter)).toBe(2);
    expect(await overdue(B, seen.filter)).toBe(1);
    expect(typeof (await overdue(X, seen.filter))).toBe('string'); // kein Teammitglied: Fehlerzustand, keine Zahl
  });

  it('Feste Boardauswahl im Team verrät keine fremden Boards; Mitglieder ändern nichts; Kopie ist persönlich', async () => {
    const cur = (await A.get<Dashboard>(`/api/dashboards/${teamDash.id}`)).data;
    const widgets = [...cur.widgets, { id: 'w_boards_sel', type: 'boards', size: 6, title: null, filter: {}, config: { source: 'selected', boardIds: [tb1, tb2], rows: 5 } } as Widget];
    const saved = await A.put<Dashboard>(`/api/dashboards/${teamDash.id}`, { title: 'Steuerung', filter: { ...cur.filter, boards: { mode: 'selected', ids: [tb1, tb2] } }, widgets, expectedVersion: cur.version });
    expect(saved.status).toBe(200);
    const forBen = (await B.get<Dashboard>(`/api/dashboards/${teamDash.id}`)).data;
    expect(forBen.filter.boards).toEqual({ mode: 'selected', ids: [tb2] });
    expect((forBen.widgets.find((w) => w.id === 'w_boards_sel') as Extract<Widget, { type: 'boards' }>).config.boardIds).toEqual([tb2]);
    expect(JSON.stringify(forBen)).not.toContain(tb1);

    expect((await B.put(`/api/dashboards/${teamDash.id}`, { title: 'x', filter: forBen.filter, widgets: [], expectedVersion: saved.data.version })).status).toBe(403);
    expect((await B.del(`/api/dashboards/${teamDash.id}`)).status).toBe(403);
    // Fremder Bereich bzw. anderes Team nicht erlaubt
    const other = (await A.post<{ id: string }>('/api/teams', { name: 'Anderes' })).data.id;
    const bad = await A.put(`/api/dashboards/${teamDash.id}`, { title: 'x', filter: { ...cur.filter, boards: { mode: 'team', teamId: other } }, widgets: [], expectedVersion: saved.data.version });
    expect(bad.status).toBe(400);

    const copy = await B.post<Dashboard>('/api/dashboards', { copyOf: teamDash.id });
    expect(copy.status).toBe(201);
    expect(copy.data).toMatchObject({ scope: 'personal', title: 'Steuerung (Kopie)', canEdit: true });
    expect(JSON.stringify(copy.data)).not.toContain(tb1);
    // Startseite: Teamübersicht ja
    expect((await B.put('/api/me/dashboard-prefs', { startDashboardId: teamDash.id })).status).toBe(200);
  });

  it('Boardübersicht: beim ersten Abruf angelegt, immer genau dieses Board, ändern nur Besitzer', async () => {
    const b = await B.get<Dashboard>(`/api/boards/${tb2}/dashboard`);
    expect(b.status).toBe(200);
    expect(b.data).toMatchObject({ scope: 'board', boardId: tb2, canEdit: false, title: 'Boardübersicht' });
    expect(b.data.filter.boards).toEqual({ mode: 'selected', ids: [tb2] });
    expect(b.data.widgets.some((w) => w.type === 'boards')).toBe(false);
    expect(await overdue(B, b.data.filter)).toBe(1);
    const a = (await A.get<Dashboard>(`/api/boards/${tb2}/dashboard`)).data;
    expect(a.id).toBe(b.data.id);
    expect(a.canEdit).toBe(true);
    expect((await X.get(`/api/boards/${tb2}/dashboard`)).status).toBe(404);
    expect((await X.get(`/api/dashboards/${a.id}`)).status).toBe(404);

    // Besitzer speichert „alle Boards“ – gespeichert wird trotzdem nur dieses Board
    const r = await A.put<Dashboard>(`/api/dashboards/${a.id}`, { title: 'Festübersicht', filter: { ...a.filter, boards: { mode: 'all' } }, widgets: a.widgets, expectedVersion: a.version });
    expect(r.status).toBe(200);
    expect(r.data.filter.boards).toEqual({ mode: 'selected', ids: [tb2] });
    expect((await B.put(`/api/dashboards/${a.id}`, { title: 'x', filter: a.filter, widgets: [], expectedVersion: r.data.version })).status).toBe(403);
    expect((await B.put('/api/me/dashboard-prefs', { startDashboardId: a.id })).status).toBe(400);
    // Nicht in der Liste der Übersichten
    expect((await A.get<{ dashboards: DashboardListItem[] }>('/api/dashboards')).data.dashboards.some((d) => d.id === a.id)).toBe(false);
  });
});

import { beforeAll, expect, it } from 'vitest';
import type { Dashboard, DashboardDataResponse, DashFilter, FieldCond, Widget, WidgetData } from '@kaba/shared';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

type App = Awaited<ReturnType<typeof makeApp>>;
type C = ReturnType<typeof client>;
const F = (over: Partial<DashFilter> = {}): DashFilter => ({ boards: { mode: 'all' }, assignees: [], priority: [], due: [], days: 30, ...over });
const tasks = { id: 'w_tasks_f', type: 'tasks', size: 6, title: null, filter: {}, config: { rows: 20, sort: 'due' } } as Widget;

dbDescribe('Übersichten: Feldfilter je Board, Personen, Handy-Reihenfolge (0.40)', () => {
  let app: App;
  let A: C;
  let B: C;
  let ben: Awaited<ReturnType<typeof createUser>>;
  let b1: string;
  let b2: string;
  let b3: string;
  let num1: string;
  let num2: string;
  let cur2: string;
  let sel1: string;
  let sel2: string;

  const titles = async (who: C, filter: DashFilter) => {
    const r = await who.post<DashboardDataResponse>('/api/dashboard-data', { filter, widgets: [tasks] });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    const res = r.data.results[0]!;
    return res.status === 'ok' ? (res.data as Extract<WidgetData, { type: 'tasks' }>).items.map((c) => c.title).sort() : res.message;
  };

  beforeAll(async () => {
    await resetDatabase();
    app = await makeApp();
    const anna = await createUser('anna@example.com', { first: true, name: 'Anna' });
    ben = await createUser('ben@example.com', { name: 'Ben' });
    A = client(app, anna.cookie);
    B = client(app, ben.cookie);
    const mk = async (title: string) => {
      const id = (await A.post<{ id: string }>('/api/boards', { title })).data.id;
      const col = (await A.get<{ columns: { id: string }[] }>(`/api/boards/${id}`)).data.columns[0]!.id;
      return { id, col };
    };
    const x1 = await mk('Messe');
    const x2 = await mk('Kongress');
    const x3 = await mk('Ohne Feld');
    [b1, b2, b3] = [x1.id, x2.id, x3.id];
    // Gleichnamige Felder „Budget“ – aber verschiedene Felder
    num1 = (await A.post<{ id: string }>(`/api/boards/${b1}/fields`, { name: 'Budget', type: 'number' })).data.id;
    num2 = (await A.post<{ id: string }>(`/api/boards/${b2}/fields`, { name: 'Budget', type: 'number' })).data.id;
    cur2 = (await A.post<{ id: string }>(`/api/boards/${b2}/fields`, { name: 'Kosten', type: 'currency' })).data.id;
    sel1 = (await A.post<{ id: string }>(`/api/boards/${b1}/fields`, { name: 'Status', type: 'select', options: [{ id: 'frei', label: 'Freigegeben', color: 'green' }, { id: 'offen', label: 'Offen', color: 'gray' }] })).data.id;
    sel2 = (await A.post<{ id: string }>(`/api/boards/${b2}/fields`, { name: 'Phase', type: 'select', options: [{ id: 'ok', label: 'Abgenommen', color: 'green' }] })).data.id;
    const card = async (b: { id: string; col: string }, title: string, vals: [string, unknown][]) => {
      const c = (await A.post<{ id: string }>(`/api/boards/${b.id}/cards`, { columnId: b.col, title })).data;
      for (const [fieldId, value] of vals) expect((await A.put(`/api/cards/${c.id}/fields`, { fieldId, value })).status).toBe(200);
    };
    await card(x1, 'Messe teuer', [[num1, 5000], [sel1, 'frei']]);
    await card(x1, 'Messe günstig', [[num1, 200], [sel1, 'offen']]);
    await card(x2, 'Kongress teuer', [[num2, 8000], [sel2, 'ok']]);
    await card(x2, 'Kongress ohne Budget', []);
    await card(x3, 'Ohne Feld', []);
    await A.post(`/api/boards/${b1}/members`, { email: 'ben@example.com', role: 'viewer' });
  });

  it('Gleichnamige Felder werden nur über die ausdrückliche Zuordnung verbunden (F02)', async () => {
    const budget: FieldCond = { label: 'Budget', op: 'gte', value: 1000, map: [{ boardId: b1, fieldId: num1 }, { boardId: b2, fieldId: num2 }] };
    expect(await titles(A, F({ fields: [budget] }))).toEqual(['Kongress teuer', 'Messe teuer']);
    // Nur ein Board zugeordnet: das andere zählt nicht mit (keine Vermischung nach Namen)
    expect(await titles(A, F({ fields: [{ ...budget, map: [{ boardId: b1, fieldId: num1 }] }] }))).toEqual(['Messe teuer']);
    // Auswahl: Option je Board
    const status: FieldCond = { label: 'Freigabe', op: 'is', value: null, map: [{ boardId: b1, fieldId: sel1, optionId: 'frei' }, { boardId: b2, fieldId: sel2, optionId: 'ok' }] };
    expect(await titles(A, F({ fields: [status] }))).toEqual(['Kongress teuer', 'Messe teuer']);
    expect(await titles(A, F({ fields: [{ ...budget, op: 'empty', value: null }] }))).toEqual(['Kongress ohne Budget']);
  });

  it('Defekte oder ungleichartige Zuordnung: Hinweis statt falscher Zahl (A07)', async () => {
    // Zahl und Betrag nicht zusammen
    const mixed: FieldCond = { label: 'Geld', op: 'gte', value: 1, map: [{ boardId: b1, fieldId: num1 }, { boardId: b2, fieldId: cur2 }] };
    expect(await titles(A, F({ fields: [mixed] }))).toMatch(/nicht gleichartig/);
    // Feld aus falschem Board
    expect(await titles(A, F({ fields: [{ label: 'X', op: 'gte', value: 1, map: [{ boardId: b3, fieldId: num1 }] }] }))).toMatch(/reparieren/);
    // Gelöschte Option
    expect(await titles(A, F({ fields: [{ label: 'Y', op: 'is', value: null, map: [{ boardId: b1, fieldId: sel1, optionId: 'weg' }] }] }))).toMatch(/Option/);
    // Gelöschtes Feld
    await A.del(`/api/fields/${num2}`);
    expect(await titles(A, F({ fields: [{ label: 'Budget', op: 'gte', value: 1, map: [{ boardId: b2, fieldId: num2 }] }] }))).toMatch(/reparieren/);
    // Ben sieht das Kongress-Board nicht: dessen Zuordnung zählt für ihn nicht und wird nicht genannt
    const r = await titles(B, F({ fields: [{ label: 'Budget', op: 'gte', value: 1000, map: [{ boardId: b1, fieldId: num1 }, { boardId: b2, fieldId: cur2 }] }] }));
    expect(r).toEqual(['Messe teuer']);
  });

  it('Auswahlhilfen: Personen aus gemeinsamen Boards, Felder nur zugänglicher Boards', async () => {
    const o = (await B.get<{ people: { id: string; name: string }[]; boards: { id: string; fields: { id: string }[] }[] }>(`/api/dashboard-options?boardIds=${b1},${b2}`)).data;
    expect(o.people.map((p) => p.name).sort()).toEqual(['Anna', 'Ben']);
    expect(o.boards.map((b) => b.id)).toEqual([b1]);
    // Personenfilter mit konkreter ID
    const annaId = o.people.find((p) => p.name === 'Anna')!.id;
    const c = (await A.get<{ columns: { id: string }[] }>(`/api/boards/${b1}`)).data.columns[0]!.id;
    const card = (await A.post<{ id: string }>(`/api/boards/${b1}/cards`, { columnId: c, title: 'Annas Karte' })).data;
    await A.put(`/api/cards/${card.id}/assignees`, { ids: [annaId] });
    expect(await titles(B, F({ assignees: [annaId] }))).toEqual(['Annas Karte']);
  });

  it('Eigene Reihenfolge am Handy je Übersicht', async () => {
    const d = (await A.post<Dashboard>('/api/dashboards', { template: 'arbeitstag' })).data;
    const ids = d.widgets.map((w) => w.id).reverse();
    expect((await A.put('/api/me/dashboard-prefs', { mobileOrder: { dashboardId: d.id, widgetIds: ids } })).status).toBe(200);
    const p = (await A.get<{ mobileOrder: Record<string, string[]> }>('/api/me/dashboard-prefs')).data;
    expect(p.mobileOrder[d.id]).toEqual(ids);
    expect((await B.put('/api/me/dashboard-prefs', { mobileOrder: { dashboardId: d.id, widgetIds: ids } })).status).toBe(404);
    await A.put('/api/me/dashboard-prefs', { mobileOrder: { dashboardId: d.id, widgetIds: [] } });
    expect((await A.get<{ mobileOrder: Record<string, string[]> }>('/api/me/dashboard-prefs')).data.mobileOrder[d.id]).toBeUndefined();
  });
});

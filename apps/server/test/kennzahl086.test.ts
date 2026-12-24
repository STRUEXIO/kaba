import { beforeAll, expect, it } from 'vitest';
import type { CustomField, Widget } from '@kaba/shared';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

type Dash = { id: string; filter: unknown; widgets: Widget[] };
type Metric = Extract<Widget, { type: 'metric' }>;
type Data = { value: number | null; n: number; cards?: number; overlap?: boolean };

/** 0.86: Kennzahlen mit Bezugsmenge, Mehrfachzählung, Trefferliste, Zielrichtung; Vorlagen mit angehefteten Feldern */
dbDescribe('Kennzahlen verständlich (0.86)', () => {
  let o: ReturnType<typeof client>;
  let board: string;
  let dash: Dash;
  const metric = (title: string) => dash.widgets.find((w) => w.title === title) as Metric;
  const data = async (w: Widget) => {
    const r = (await o.post<{ results: { status: string; data: Data }[] }>('/api/dashboard-data', { filter: dash.filter, widgets: [w] })).data.results[0]!;
    expect(r.status).toBe('ok');
    return r.data;
  };

  beforeAll(async () => {
    await resetDatabase();
    const app = await makeApp();
    o = client(app, (await createUser('owner@example.com', { first: true, name: 'Olga' })).cookie);
    board = (await o.post<{ id: string }>('/api/boards', { title: 'Haushalt', templateId: 'builtin:budget', withCards: true })).data.id;
    dash = (await o.get<Dash>(`/api/boards/${board}/dashboard`)).data;
  });

  it('Bezugsmenge: Ausgaben-Ist zählt 2 von 3 Karten mit Wert', async () => {
    const d = await data(metric('Ausgaben – Ist'));
    expect(d.n).toBe(2);
    expect(d.cards).toBe(3);
  });

  it('Trefferliste: dieselben Karten wie die Zahl, mit Wert, Karten ohne Wert am Ende; Gruppe filtert', async () => {
    const w = metric('Ausgaben – Ist');
    const r = await o.post<{ total: number; withValue: number; items: { title: string; value: unknown }[] }>('/api/dashboard-data/metric-items', { filter: dash.filter, widget: w, group: null });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(r.data.total).toBe(3);
    expect(r.data.withValue).toBe(2);
    expect(r.data.items.map((x) => x.title)).toEqual(['Übungsleitungen', 'Versicherungen', 'Hallenmiete']);
    expect(r.data.items[2]!.value).toBeNull();
    const g = await o.post<{ total: number; items: { title: string }[] }>('/api/dashboard-data/metric-items', { filter: dash.filter, widget: w, group: 'Laufend' });
    expect(g.data.items.map((x) => x.title).sort((a, b) => a.localeCompare(b, 'de'))).toEqual(['Übungsleitungen', 'Versicherungen']);
    // Andere Bausteine haben keine Kennzahl-Trefferliste
    expect((await o.post('/api/dashboard-data/metric-items', { filter: dash.filter, widget: dash.widgets.find((x) => x.type !== 'metric') ?? { ...w, type: 'deadlines', config: {} }, group: null })).status).toBe(400);
  });

  it('Mehrfachzählung nach Labels wird gemeldet; Zielrichtung wird gespeichert', async () => {
    const w = { ...metric('Ausgaben – Ist'), config: { ...metric('Ausgaben – Ist').config, groupBy: 'label' as const, target: 10000, targetMode: 'limit' as const } };
    // „Versicherungen“ hat Ausgabe + Über Plan → zählt in zwei Gruppen
    const d = await data(w);
    expect(d.overlap).toBe(true);
    const put = await o.put(`/api/dashboards/${dash.id}`, { title: 'Boardübersicht', filter: dash.filter, widgets: dash.widgets.map((x) => (x.id === w.id ? w : x)), expectedVersion: (dash as unknown as { version: number }).version });
    expect(put.status, JSON.stringify(put.data)).toBe(200);
    const again = (await o.get<Dash>(`/api/boards/${board}/dashboard`)).data;
    expect((again.widgets.find((x) => x.id === w.id) as Metric).config.targetMode).toBe('limit');
  });

  it('Vorlagen heften die wichtigsten Felder an (höchstens drei)', async () => {
    const fields = (await o.get<{ fields: CustomField[] }>(`/api/boards/${board}`)).data.fields;
    expect(fields.filter((f) => f.pinned).map((f) => f.name)).toEqual(['Plan', 'Ist', 'Abweichung']);
    const inv = (await o.post<{ id: string }>('/api/boards', { title: 'Rechnungen', templateId: 'builtin:invoices' })).data.id;
    const f2 = (await o.get<{ fields: CustomField[] }>(`/api/boards/${inv}`)).data.fields;
    expect(f2.filter((f) => f.pinned).map((f) => f.name)).toEqual(['Betrag', 'Sachlich richtig', 'Freigabe']);
    // Export nimmt die Anheftung mit
    const file = (await o.get<{ template: { fields: { name: string; pinned?: boolean }[] } }>(`/api/boards/${inv}/export`)).data;
    expect(file.template.fields.filter((f) => f.pinned).length).toBe(3);
  });
});

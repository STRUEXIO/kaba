import { beforeAll, expect, it } from 'vitest';
import type { DashboardDataResponse, Widget } from '@kaba/shared';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

type Dash = { id: string; filter: unknown; widgets: Widget[] };
type Metric = Extract<Widget, { type: 'metric' }>;
type MetricData = { value: number | null; n: number; onlyLabels?: string[] };

/** 0.84: Kennzahl auf Labels einschränken (je Board), Haushaltsvorlage Fassung 2 */
dbDescribe('Kennzahl mit Labels (0.84)', () => {
  let o: ReturnType<typeof client>;
  let board: string;
  let dash: Dash;
  const run = async (widgets: Widget[]) => (await o.post<DashboardDataResponse>('/api/dashboard-data', { filter: dash.filter, widgets })).data.results;

  beforeAll(async () => {
    await resetDatabase();
    const app = await makeApp();
    o = client(app, (await createUser('owner@example.com', { first: true, name: 'Olga' })).cookie);
    board = (await o.post<{ id: string }>('/api/boards', { title: 'Haushalt', templateId: 'builtin:budget', withCards: true })).data.id;
    dash = (await o.get<Dash>(`/api/boards/${board}/dashboard`)).data;
  });

  it('Vorlage: Einnahmen und Ausgaben getrennt summiert, Labels aufgelöst', async () => {
    const metrics = dash.widgets.filter((w): w is Metric => w.type === 'metric');
    expect(metrics.map((w) => w.title)).toEqual(['Einnahmen – Plan', 'Einnahmen – Ist', 'Ausgaben – Plan', 'Ausgaben – Ist', 'Ausgaben – Abweichung (über Plan positiv)']);
    const snap = (await o.get<{ labels: { id: string; name: string }[] }>(`/api/boards/${board}`)).data;
    const ausgabe = snap.labels.find((l) => l.name === 'Ausgabe')!.id;
    expect(metrics[2]!.config.map[0]!.labelIds).toEqual([ausgabe]);
    const res = await run(metrics);
    const v = res.map((r) => (r.status === 'ok' ? (r.data as unknown as MetricData) : null));
    // Beispielkarten: Einnahmen 18.000 + 5.000 + 2.500; Ausgaben 6.400 + 9.600 + 1.200
    expect(v[0]!.value).toBe(25500);
    expect(v[2]!.value).toBe(17200);
    expect(v[2]!.onlyLabels).toEqual(['Ausgabe']);
    // Abweichung nur Ausgaben mit Ist: (7.200 − 9.600) + (1.340 − 1.200)
    expect(v[4]!.value).toBe(-2260);
  });

  it('Auswahlhilfe liefert Labels; gelöschtes Label → Fehlerzustand statt alles zählen', async () => {
    const opts = (await o.get<{ boards: { id: string; labels: { name: string }[] }[] }>(`/api/dashboard-options?boardIds=${board}`)).data;
    expect(opts.boards[0]!.labels.map((l) => l.name)).toContain('Einnahme');
    const w = dash.widgets.find((x) => x.title === 'Einnahmen – Plan') as Metric;
    await o.del(`/api/labels/${w.config.map[0]!.labelIds![0]}`);
    const [r] = await run([w]);
    expect(r!.status).toBe('error');
  });

  it('Export: Labels als Platzhalter, Import ordnet neu zu', async () => {
    const file = (await o.get<{ template: { overview?: { widgets: Metric[] } } }>(`/api/boards/${board}/export`)).data;
    const exported = file.template.overview!.widgets.find((x) => x.title === 'Ausgaben – Plan')!;
    expect(exported.config.map[0]!.labelIds![0]).toMatch(/^label:\d+$/);
    // Zuordnung mit gelöschtem Label fällt weg (nie still alle Karten zählen)
    expect(file.template.overview!.widgets.find((x) => x.title === 'Einnahmen – Plan')!.config.map).toEqual([]);
    const imp = await o.post<{ id: string }>('/api/import/kaba', { file, title: 'Kopie', withCards: true });
    expect(imp.status, JSON.stringify(imp.data)).toBe(201);
    const d2 = (await o.get<Dash>(`/api/boards/${imp.data.id}/dashboard`)).data;
    const res = (await o.post<DashboardDataResponse>('/api/dashboard-data', { filter: d2.filter, widgets: d2.widgets.filter((x) => x.title === 'Ausgaben – Plan') })).data.results[0]!;
    expect(res.status).toBe('ok');
    expect((res as unknown as { data: MetricData }).data.value).toBe(17200);
  });
});

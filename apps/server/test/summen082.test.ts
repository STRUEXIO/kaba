import { beforeAll, expect, it } from 'vitest';
import type { CustomField, DashboardDataResponse } from '@kaba/shared';
import { DEFAULT_DASH_FILTER } from '@kaba/shared';
import { eq } from 'drizzle-orm';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';
import { db, schema } from '../src/db/index.js';

type Card = { id: string; custom: Record<string, unknown> };
const plus = (a: unknown, b: unknown) => ({ k: 'op', op: '+', a, b });
const ref = (q: string) => ({ k: 'ref', q });

/** 0.82 Paket D: berechnete Felder, Einheiten, Auswertung, Summenlimit, Kennzahl */
dbDescribe('Summen, Einheiten, berechnete Felder (0.82)', () => {
  let o: ReturnType<typeof client>;
  let board: string;
  let board2: string;
  let cols: string[];
  let f: Record<string, string>;
  const create = async (title: string, column = cols[0]) => (await o.post<Card>(`/api/boards/${board}/cards`, { columnId: column, title })).data;
  const custom = async (id: string) => (await db.select({ c: schema.card.custom }).from(schema.card).where(eq(schema.card.id, id)))[0]!.c as Record<string, unknown>;
  const set = (id: string, field: string, value: unknown) => o.put(`/api/cards/${id}/fields`, { fieldId: f[field], value });

  beforeAll(async () => {
    await resetDatabase();
    const app = await makeApp();
    const owner = await createUser('owner@example.com', { first: true, name: 'Olga' });
    o = client(app, owner.cookie);
    board = (await o.post<{ id: string }>('/api/boards', { title: 'Haushalt' })).data.id;
    board2 = (await o.post<{ id: string }>('/api/boards', { title: 'Haushalt CH' })).data.id;
    cols = (await o.get<{ columns: { id: string }[] }>(`/api/boards/${board}`)).data.columns.map((c) => c.id);
    f = {};
    f.Plan = (await o.post<CustomField>(`/api/boards/${board}/fields`, { name: 'Plan', type: 'currency', config: { aggregate: 'sum' } })).data.id;
    f.Ist = (await o.post<CustomField>(`/api/boards/${board}/fields`, { name: 'Ist', type: 'currency', config: { aggregate: 'sum' } })).data.id;
    f.Std = (await o.post<CustomField>(`/api/boards/${board}/fields`, { name: 'Stunden', type: 'number', config: { unit: 'Std.', decimals: 1, aggregate: 'avg' } })).data.id;
  });

  it('Berechnetes Feld: rechnet bei Änderungen, für bestehende Karten, ohne Kreise', async () => {
    const a = await create('Miete');
    await set(a.id, 'Plan', 1200);
    await set(a.id, 'Ist', 1250.5);
    // Feld erst danach anlegen: bestehende Karten werden gleich gerechnet
    const r = await o.post<CustomField>(`/api/boards/${board}/fields`, {
      name: 'Abweichung',
      type: 'formula',
      config: { formula: { expr: { k: 'op', op: '-', a: ref(f.Ist!), b: ref(f.Plan!) }, result: 'currency' }, aggregate: 'sum' },
    });
    expect(r.status, JSON.stringify(r.data)).toBe(201);
    f.Abw = r.data.id;
    expect((await custom(a.id))[f.Abw]).toBe(50.5);
    await set(a.id, 'Ist', 1100);
    expect((await custom(a.id))[f.Abw]).toBe(-100);
    // Fehlender Wert → leer
    await set(a.id, 'Ist', null);
    expect((await custom(a.id))[f.Abw]).toBeUndefined();
    // Von Hand setzen geht nicht
    expect((await set(a.id, 'Abw', 3)).status).toBe(400);
    // Kreis: Formel, die sich über eine zweite Formel selbst nutzt
    const g = await o.post<CustomField>(`/api/boards/${board}/fields`, { name: 'Doppelt', type: 'formula', config: { formula: { expr: plus(ref(f.Abw), ref(f.Abw)), result: 'currency' } } });
    expect(g.status).toBe(201);
    const bad = await o.patch(`/api/fields/${f.Abw}`, { config: { formula: { expr: ref(g.data.id), result: 'currency' } } });
    expect(bad.status).toBe(400);
    // Verweis auf ein Textfeld
    const t = (await o.post<CustomField>(`/api/boards/${board}/fields`, { name: 'Notiz', type: 'text' })).data.id;
    expect((await o.post(`/api/boards/${board}/fields`, { name: 'X', type: 'formula', config: { formula: { expr: ref(t), result: 'number' } } })).status).toBe(400);
    // Formel ändern rechnet alle Karten neu
    await set(a.id, 'Ist', 1300);
    await o.patch(`/api/fields/${f.Abw}`, { config: { formula: { expr: plus(ref(f.Ist!), ref(f.Plan!)), result: 'currency' }, aggregate: 'sum' } });
    expect((await custom(a.id))[f.Abw]).toBe(2500);
    // Feld gelöscht → Formel ohne Wert
    await o.del(`/api/fields/${g.data.id}`);
  });

  it('Summenlimit nur für Zahlenfelder; Vorlage nimmt Formel und Limit mit Platzhaltern mit', async () => {
    expect((await o.patch(`/api/columns/${cols[0]}`, { sumLimit: { fieldId: f.Plan, max: 5000 } })).status).toBe(200);
    const notiz = (await o.get<{ fields: CustomField[] }>(`/api/boards/${board}`)).data.fields.find((x) => x.name === 'Notiz')!.id;
    expect((await o.patch(`/api/columns/${cols[0]}`, { sumLimit: { fieldId: notiz, max: 1 } })).status).toBe(400);
    const file = await o.get<{ template: { columns: { sumLimit?: { fieldId: string } }[]; fields: { name: string; config?: { formula?: { expr: { a: { q: string } } } } }[] } }>(`/api/boards/${board}/export`);
    expect(file.data.template.columns[0]!.sumLimit!.fieldId).toBe('field:0');
    expect(file.data.template.fields.find((x) => x.name === 'Abweichung')!.config!.formula!.expr.a.q).toBe('field:1');
    const imp = await o.post<{ id: string }>('/api/import/kaba', { file: file.data, title: 'Kopie' });
    expect(imp.status, JSON.stringify(imp.data)).toBeLessThan(300);
    const copy = await o.get<{ fields: CustomField[]; cards: Card[] }>(`/api/boards/${imp.data.id}`);
    const byName = (n: string) => copy.data.fields.find((x) => x.name === n)!.id;
    const miete = copy.data.cards.find(() => true)!;
    // Formel rechnet in der Kopie (Ist 1300 + Plan 1200)
    expect(miete.custom[byName('Abweichung')]).toBe(2500);
  });

  it('Kennzahl über zwei Boards: Summe, Aufteilung, Ziel; andere Währung → Fehler statt falscher Zahl', async () => {
    const b = await create('Strom', cols[1]);
    await set(b.id, 'Plan', 300);
    const chf = (await o.post<CustomField>(`/api/boards/${board2}/fields`, { name: 'Plan', type: 'currency', config: { currency: 'CHF' } })).data.id;
    const eur2 = (await o.post<CustomField>(`/api/boards/${board2}/fields`, { name: 'Plan EUR', type: 'currency' })).data.id;
    const c2 = (await o.get<{ columns: { id: string }[] }>(`/api/boards/${board2}`)).data.columns[0]!.id;
    const k = (await o.post<Card>(`/api/boards/${board2}/cards`, { columnId: c2, title: 'Reise' })).data;
    await o.put(`/api/cards/${k.id}/fields`, { fieldId: eur2, value: 99.5 });
    const widget = (map: { boardId: string; fieldId: string }[], groupBy = 'column') => ({
      id: 'metric01',
      type: 'metric',
      size: 6,
      title: null,
      filter: {},
      config: { agg: 'sum', map, groupBy, cards: 'all', target: 2000 },
    });
    const data = async (map: { boardId: string; fieldId: string }[], groupBy?: string) =>
      (await o.post<DashboardDataResponse>('/api/dashboard-data', { filter: { ...DEFAULT_DASH_FILTER }, widgets: [widget(map, groupBy)] })).data.results[0]!;
    const ok = await data([
      { boardId: board, fieldId: f.Plan! },
      { boardId: board2, fieldId: eur2 },
    ]);
    expect(ok.status).toBe('ok');
    const d = (ok as { data: { value: number; n: number; groups: { label: string; value: number }[]; target: number } }).data;
    expect(d.value).toBe(1599.5);
    expect(d.n).toBe(3);
    expect(d.target).toBe(2000);
    expect(d.groups.map((g) => g.value).reduce((a, x) => a + x, 0)).toBe(1599.5);
    const bad = await data([
      { boardId: board, fieldId: f.Plan! },
      { boardId: board2, fieldId: chf },
    ]);
    expect(bad.status).toBe('error');
  });
});

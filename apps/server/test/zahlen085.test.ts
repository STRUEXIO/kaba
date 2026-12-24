import { beforeAll, expect, it } from 'vitest';
import type { CustomField } from '@kaba/shared';
import { eq } from 'drizzle-orm';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';
import { db, schema } from '../src/db/index.js';

type Card = { id: string };
const ref = (q: string) => ({ k: 'ref', q });
const op = (o: string, a: unknown, b: unknown) => ({ k: 'op', op: o, a, b });
const num = (v: number) => ({ k: 'num', v });

/** 0.85: Prüfbericht 0.84.1 Paket A – N01 Freigabe bei Formeländerung, N02 Rechnen, N04 Rechengenauigkeit */
dbDescribe('Zahlenlogik (0.85)', () => {
  let o: ReturnType<typeof client>;
  let a: ReturnType<typeof client>;
  let board: string;
  let col: string;
  const f: Record<string, string> = {};
  const custom = async (id: string) => (await db.select({ c: schema.card.custom }).from(schema.card).where(eq(schema.card.id, id)))[0]!.c as Record<string, unknown>;
  const set = (id: string, field: string, value: unknown) => o.put(`/api/cards/${id}/fields`, { fieldId: f[field], value });
  const create = async (title: string) => (await o.post<Card>(`/api/boards/${board}/cards`, { columnId: col, title })).data;
  const field = async (name: string, type: string, config?: unknown) => {
    const r = await o.post<CustomField>(`/api/boards/${board}/fields`, { name, type, ...(config ? { config } : {}) });
    expect(r.status, JSON.stringify(r.data)).toBe(201);
    f[name] = r.data.id;
  };

  beforeAll(async () => {
    await resetDatabase();
    const app = await makeApp();
    o = client(app, (await createUser('owner@example.com', { first: true, name: 'Olga' })).cookie);
    a = client(app, (await createUser('a@example.com', { name: 'Anna' })).cookie);
    const teamId = (await o.post<{ id: string }>('/api/teams', { name: 'Verein' })).data.id;
    await o.post(`/api/teams/${teamId}/invitations`, { email: 'a@example.com', direct: true });
    board = (await o.post<{ id: string }>('/api/boards', { title: 'Zahlen', teamId })).data.id;
    await o.post(`/api/boards/${board}/members`, { email: 'a@example.com', role: 'editor' });
    col = (await o.get<{ columns: { id: string }[] }>(`/api/boards/${board}`)).data.columns[0]!.id;
    await field('Plan', 'currency');
    await field('Ist', 'currency');
    await field('Abweichung', 'formula', { formula: { expr: op('-', ref(f.Ist!), ref(f.Plan!)), result: 'currency' } });
    await field('Freigabe', 'approval', {
      approval: { approvers: { users: [], groups: [] }, notCreator: true, notAssignee: false, second: null, resetFields: [f.Abweichung], resetFiles: false },
    });
  });

  it('N01: Formel geändert → überwachte Freigabe verfällt; unverändertes Ergebnis → bleibt', async () => {
    const c = await create('Versicherungen');
    await set(c.id, 'Plan', 1200);
    await set(c.id, 'Ist', 1200.1);
    expect((await custom(c.id))[f.Abweichung!]).toBe(0.1);
    expect((await a.post(`/api/cards/${c.id}/approval`, { fieldId: f.Freigabe, decision: 'approve' })).status).toBe(200);
    // Formel so ändern, dass das Ergebnis gleich bleibt ([Ist] - [Plan] + 0) → Freigabe bleibt
    await o.patch(`/api/fields/${f.Abweichung}`, { config: { formula: { expr: op('+', op('-', ref(f.Ist!), ref(f.Plan!)), num(0)), result: 'currency' } } });
    expect((await custom(c.id))[f.Freigabe!]).toBeTruthy();
    // Formel mit anderem Ergebnis → Freigabe verfällt, auch nach Neuladen
    await o.patch(`/api/fields/${f.Abweichung}`, { config: { formula: { expr: op('+', op('-', ref(f.Ist!), ref(f.Plan!)), num(100)), result: 'currency' } } });
    const now = await custom(c.id);
    expect(now[f.Abweichung!]).toBe(100.1);
    expect(now[f.Freigabe!]).toBeUndefined();
    const acts = await db.select().from(schema.cardActivity).where(eq(schema.cardActivity.cardId, c.id));
    expect(acts.some((x) => (x.data as { decision?: string }).decision === 'expired')).toBe(true);
    // Abgleichsstand ist nachgezogen: die nächste echte Änderung sieht keinen „alten“ Formelwert
    const [row] = await db.select({ facts: schema.card.automationFacts }).from(schema.card).where(eq(schema.card.id, c.id));
    expect((row!.facts as { custom: Record<string, unknown> }).custom[f.Abweichung!]).toBe(100.1);
  });

  it('N01: gelöschtes Eingangsfeld lässt die Freigabe ebenfalls verfallen', async () => {
    const c = await create('Strom');
    await set(c.id, 'Plan', 300);
    await set(c.id, 'Ist', 310);
    await a.post(`/api/cards/${c.id}/approval`, { fieldId: f.Freigabe, decision: 'approve' });
    expect((await custom(c.id))[f.Freigabe!]).toBeTruthy();
    // Hilfsformel auf Plan, die gelöscht wird, betrifft Abweichung nicht → Freigabe bleibt
    await field('Plan doppelt', 'formula', { formula: { expr: op('*', ref(f.Plan!), num(2)), result: 'currency' } });
    await o.del(`/api/fields/${f['Plan doppelt']}`);
    expect((await custom(c.id))[f.Freigabe!]).toBeTruthy();
    // Ist gelöscht → Abweichung leer → Freigabe verfällt
    await o.del(`/api/fields/${f.Ist}`);
    const now = await custom(c.id);
    expect(now[f.Abweichung!]).toBeUndefined();
    expect(now[f.Freigabe!]).toBeUndefined();
  });

  it('N02: „Zahl rechnen“ rechnet exakt dezimal wie Formeln (2,01 × 0,5 = 1,01; 0,1 + 0,2 = 0,3)', async () => {
    await field('Gebühr', 'currency');
    await field('Faktor', 'number');
    const rule = (name: string, fieldId: string, opName: string, value: number) =>
      o.post(`/api/boards/${board}/automations`, { name, trigger: { type: 'manual', label: name }, actions: [{ type: 'calcField', fieldId, op: opName, value }] });
    const r1 = (await rule('Halbieren', f.Gebühr!, 'mul', 0.5)).data as { id: string };
    const r2 = (await rule('Plus 0,2', f.Faktor!, 'add', 0.2)).data as { id: string };
    const r3 = (await rule('Halbieren negativ', f.Gebühr!, 'mul', 0.5)).data as { id: string };
    const c = await create('Rechnen');
    await set(c.id, 'Gebühr', 2.01);
    await set(c.id, 'Faktor', 0.1);
    expect((await o.post(`/api/automations/${r1.id}/run`, { cardId: c.id })).status).toBe(200);
    expect((await custom(c.id))[f.Gebühr!]).toBe(1.01);
    await o.post(`/api/automations/${r2.id}/run`, { cardId: c.id });
    expect((await custom(c.id))[f.Faktor!]).toBe(0.3);
    // negativer Halbwert: kaufmännisch weg von null
    await set(c.id, 'Gebühr', -2.01);
    await o.post(`/api/automations/${r3.id}/run`, { cardId: c.id });
    expect((await custom(c.id))[f.Gebühr!]).toBe(-1.01);
    // dieselbe Rechnung als Formel ergibt denselben Wert
    await set(c.id, 'Gebühr', 2.01);
    await field('Gebühr halb', 'formula', { formula: { expr: op('*', ref(f.Gebühr!), num(0.5)), result: 'currency' } });
    expect((await custom(c.id))[f['Gebühr halb']!]).toBe(1.01);
  });

  it('N04: Nachkommastellen sind Anzeige; Runden nur ausdrücklich', async () => {
    await field('Teile', 'number');
    await field('Drittel', 'formula', { decimals: 0, formula: { expr: op('/', ref(f.Teile!), num(3)), result: 'number' } });
    await field('Mal drei', 'formula', { decimals: 3, formula: { expr: op('*', ref(f.Drittel!), num(3)), result: 'number' } });
    const c = await create('Drittel');
    await set(c.id, 'Teile', 1);
    let v = await custom(c.id);
    // genau weitergerechnet, obwohl „Drittel“ mit 0 Stellen angezeigt wird
    expect(v[f.Drittel!]).toBe(0.3333333333);
    expect(v[f['Mal drei']!]).toBe(0.9999999999);
    // ausdrücklich runden: „Drittel“ vor dem Weiterrechnen auf 0 Stellen
    await o.patch(`/api/fields/${f.Drittel}`, { config: { decimals: 0, formula: { expr: op('/', ref(f.Teile!), num(3)), result: 'number', round: 0 } } });
    v = await custom(c.id);
    expect(v[f.Drittel!]).toBe(0);
    expect(v[f['Mal drei']!]).toBe(0);
  });
});

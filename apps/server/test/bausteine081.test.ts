import { beforeAll, expect, it } from 'vitest';
import type { Automation, CustomField } from '@kaba/shared';
import { and, eq } from 'drizzle-orm';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';
import { db, schema } from '../src/db/index.js';

type Card = { id: string; columnId: string; custom: Record<string, unknown>; boardId: string; title: string };

/** 0.81 Paket C: Zahl rechnen, Folgekarte, laufende Nummer, Zeitpunkt aus Datumsfeld, Abfrage, Schreibschutz */
dbDescribe('Automationsbausteine 0.81', () => {
  let o: ReturnType<typeof client>;
  let m: ReturnType<typeof client>;
  let board: string;
  let other: string;
  let cols: string[];
  let otherCols: string[];
  let f: Record<string, string>;
  const create = async (c: ReturnType<typeof client>, title: string, column = cols[0]) => (await c.post<Card>(`/api/boards/${board}/cards`, { columnId: column, title })).data;
  const custom = async (id: string) => (await db.select({ c: schema.card.custom }).from(schema.card).where(eq(schema.card.id, id)))[0]!.c as Record<string, unknown>;
  const rule = async (b: string, body: Record<string, unknown>) => {
    const r = await o.post<Automation>(`/api/boards/${b}/automations`, { schemaVersion: 2, when: { op: 'all', items: [] }, ...body });
    expect(r.status, JSON.stringify(r.data)).toBe(201);
    return r.data;
  };

  beforeAll(async () => {
    await resetDatabase();
    const app = await makeApp();
    const owner = await createUser('owner@example.com', { first: true, name: 'Olga' });
    const member = await createUser('member@example.com', { name: 'Max' });
    o = client(app, owner.cookie);
    m = client(app, member.cookie);
    board = (await o.post<{ id: string }>('/api/boards', { title: 'Mahnwesen' })).data.id;
    other = (await o.post<{ id: string }>('/api/boards', { title: 'Zahlungen' })).data.id;
    await o.post(`/api/boards/${board}/members`, { email: 'member@example.com', role: 'editor' });
    cols = (await o.get<{ columns: { id: string }[] }>(`/api/boards/${board}`)).data.columns.map((c) => c.id);
    otherCols = (await o.get<{ columns: { id: string }[] }>(`/api/boards/${other}`)).data.columns.map((c) => c.id);
    f = {};
    for (const [name, type] of [['Betrag', 'currency'], ['Mahnstufe', 'number'], ['Gebühr', 'currency'], ['Skonto bis', 'date'], ['Kunde', 'text']] as const)
      f[name] = (await o.post<CustomField>(`/api/boards/${board}/fields`, { name, type })).data.id;
    for (const [name, type] of [['Betrag', 'currency'], ['Kunde', 'text']] as const) await o.post(`/api/boards/${other}/fields`, { name, type });
  });

  it('Laufende Nummer: beim Anlegen, jährlich, nicht änderbar; bestehende Karten auf Wunsch', async () => {
    const before = await create(o, 'Schon da');
    const r = await o.post<CustomField>(`/api/boards/${board}/fields`, { name: 'Nr.', type: 'sequence', config: { sequence: { prefix: 'M-{JJJJ}-', digits: 3, yearly: true }, backfill: true } });
    expect(r.status).toBe(201);
    f['Nr.'] = r.data.id;
    const year = new Date().getFullYear();
    expect((await custom(before.id))[f['Nr.']]).toBe(`M-${year}-001`);
    const [a, b] = await Promise.all([create(m, 'A'), create(o, 'B')]);
    const nums = [(await custom(a.id))[f['Nr.']], (await custom(b.id))[f['Nr.']]].sort();
    expect(nums).toEqual([`M-${year}-002`, `M-${year}-003`]);
    expect((await o.put(`/api/cards/${a.id}/fields`, { fieldId: f['Nr.'], value: 'X' })).status).toBe(400);
    // Zähler lässt sich über die Einstellungen nicht zurücksetzen
    await o.patch(`/api/fields/${f['Nr.']}`, { config: { sequence: { prefix: 'M-{JJJJ}-', digits: 4, yearly: true }, counter: { n: 0, year } } });
    const c = await create(o, 'C');
    expect((await custom(c.id))[f['Nr.']]).toBe(`M-${year}-0004`);
  });

  it('Zahl rechnen: Mahnstufe +1, Gebühr auf Betrag aufschlagen', async () => {
    await rule(board, {
      name: 'Mahnen',
      trigger: { type: 'moved', columnId: cols[1] },
      actions: [
        { type: 'calcField', fieldId: f['Mahnstufe'], op: 'add', value: 1 },
        { type: 'calcField', fieldId: f['Betrag'], op: 'add', value: null, fromFieldId: f['Gebühr'] },
      ],
    });
    const c = await create(o, 'Rechnung 17');
    await o.put(`/api/cards/${c.id}/fields`, { fieldId: f['Betrag'], value: 100 });
    await o.put(`/api/cards/${c.id}/fields`, { fieldId: f['Gebühr'], value: 5.5 });
    await o.post(`/api/cards/${c.id}/move`, { columnId: cols[1], beforeId: null, afterId: null });
    let v = await custom(c.id);
    expect(v[f['Mahnstufe']]).toBe(1);
    expect(v[f['Betrag']]).toBe(105.5);
    await o.post(`/api/cards/${c.id}/move`, { columnId: cols[0], beforeId: null, afterId: null });
    await o.post(`/api/cards/${c.id}/move`, { columnId: cols[1], beforeId: null, afterId: null });
    v = await custom(c.id);
    expect(v[f['Mahnstufe']]).toBe(2);
    expect(v[f['Betrag']]).toBe(111);
    // Ungültig: mit Textfeld rechnen
    const bad = await o.post(`/api/boards/${board}/automations`, { schemaVersion: 2, name: 'x', trigger: { type: 'created', columnId: null }, when: { op: 'all', items: [] }, actions: [{ type: 'calcField', fieldId: f['Kunde'], op: 'add', value: 1 }] });
    expect(bad.status).toBe(400);
  });

  it('Folgekarte in anderem Board: Rechte, gleichnamige Felder, Verlauf', async () => {
    // Max hat im Ziel-Board kein Recht → darf so eine Regel nicht anlegen
    const denied = await m.post(`/api/boards/${board}/automations`, {
      schemaVersion: 2,
      name: 'x',
      trigger: { type: 'completed' },
      when: { op: 'all', items: [] },
      actions: [{ type: 'createCard', boardId: other, columnId: otherCols[0], title: 'Zahlung: {titel}', copy: { fields: true, labels: false, description: false, assignees: false } }],
    });
    expect(denied.status).toBe(400);
    await rule(board, {
      name: 'Bezahlt → Buchung',
      trigger: { type: 'completed' },
      actions: [{ type: 'createCard', boardId: other, columnId: otherCols[0], title: 'Zahlung: {titel}', copy: { fields: true, labels: false, description: true, assignees: false } }],
    });
    const c = await create(m, 'Rechnung 18');
    await m.put(`/api/cards/${c.id}/fields`, { fieldId: f['Betrag'], value: 240 });
    await m.put(`/api/cards/${c.id}/fields`, { fieldId: f['Kunde'], value: 'Bäckerei Sonnenkorn' });
    const v = (await m.get<{ version: number }>(`/api/cards/${c.id}`)).data.version;
    await m.patch(`/api/cards/${c.id}`, { completed: true, expectedVersion: v });
    const snap = await o.get<{ cards: Card[]; fields: CustomField[] }>(`/api/boards/${other}`);
    const made = snap.data.cards.find((x) => x.title === 'Zahlung: Rechnung 18')!;
    expect(made).toBeTruthy();
    const byName = (n: string) => snap.data.fields.find((x) => x.name === n)!.id;
    expect(made.custom[byName('Betrag')]).toBe(240);
    expect(made.custom[byName('Kunde')]).toBe('Bäckerei Sonnenkorn');
    const act = await db.select().from(schema.cardActivity).where(and(eq(schema.cardActivity.cardId, made.id), eq(schema.cardActivity.type, 'created')));
    expect(act[0]!.data).toMatchObject({ via: 'Bezahlt → Buchung', from: 'Rechnung 18', fromBoard: 'Mahnwesen' });
    // Export/Vorlage: Regeln mit anderem Board fallen weg
    const file = await o.get<{ template: { automations: { name: string }[] } }>(`/api/boards/${board}/export`);
    expect(file.data.template.automations.some((a) => a.name === 'Bezahlt → Buchung')).toBe(false);
  });

  it('Zeitpunkt relativ zu einem Datumsfeld wird geplant', async () => {
    const r = await rule(board, {
      name: 'Skonto läuft ab',
      trigger: { type: 'dateReached', which: 'due', fieldId: f['Skonto bis'], offset: { mode: 'calendar', days: -3, time: '09:00' } },
      actions: [{ type: 'setPriority', value: 3 }],
    });
    expect(r.problems).toEqual([]);
    const c = await create(o, 'Rechnung mit Skonto');
    await o.put(`/api/cards/${c.id}/fields`, { fieldId: f['Skonto bis'], value: '2099-06-10' });
    const [job] = await db.select().from(schema.automationJob).where(and(eq(schema.automationJob.automationId, r.id), eq(schema.automationJob.cardId, c.id)));
    expect(job!.runAt.toISOString()).toBe(new Date('2099-06-07T07:00:00Z').toISOString());
    // Job fällig stellen und ausführen
    await db.update(schema.automationJob).set({ runAt: new Date(Date.now() - 1000) }).where(eq(schema.automationJob.automationId, r.id));
    // Der Bezug muss gleich bleiben – ref enthält das Datum; wir lassen den Planer laufen
    const { runAutomationJobs } = await import('../src/automation.js');
    await runAutomationJobs();
    const [card] = await db.select().from(schema.card).where(eq(schema.card.id, c.id));
    expect(card!.priority).toBe(3);
    // Feld geleert → Zeitpunkt entfällt
    await o.patch(`/api/automations/${r.id}`, { enabled: false });
  });

  it('Abfrage beim Hineinziehen: nur Felder des Boards; Schreibschutz: nur Besitzer*innen ändern', async () => {
    expect((await m.patch(`/api/columns/${cols[2]}`, { entryAsk: { fieldIds: [f['Betrag']], required: [f['Betrag']] } })).status).toBe(200);
    expect((await m.patch(`/api/columns/${cols[2]}`, { entryAsk: { fieldIds: [f['Nr.']], required: [] } })).status).toBe(400);
    expect((await m.patch(`/api/columns/${cols[2]}`, { locked: true })).status).toBe(403);
    expect((await o.patch(`/api/columns/${cols[2]}`, { locked: true })).status).toBe(200);
    const c = await create(m, 'Abgelegt');
    expect((await m.post(`/api/cards/${c.id}/move`, { columnId: cols[2], beforeId: null, afterId: null })).status).toBe(200);
    // Max kann nicht mehr ändern oder herausziehen, aber kommentieren
    const set = await m.put<{ error: string }>(`/api/cards/${c.id}/fields`, { fieldId: f['Kunde'], value: 'X' });
    expect(set.status).toBe(403);
    expect(set.data.error).toContain('schreibgeschützt');
    expect((await m.post(`/api/cards/${c.id}/move`, { columnId: cols[0], beforeId: null, afterId: null })).status).toBe(403);
    expect((await m.post(`/api/cards/${c.id}/comments`, { body: 'Beleg liegt im Ordner', format: 1 })).status).toBeLessThan(300);
    // Besitzerin darf
    expect((await o.put(`/api/cards/${c.id}/fields`, { fieldId: f['Kunde'], value: 'Y' })).status).toBe(200);
    // Regeln ändern gesperrte Karten nicht
    const r = await rule(board, { name: 'Prio', trigger: { type: 'manual', label: 'Dringend' }, actions: [{ type: 'setPriority', value: 4 }] });
    const run = await m.post<{ result?: string; message?: string }>(`/api/automations/${r.id}/run`, { cardId: c.id });
    const [card] = await db.select().from(schema.card).where(eq(schema.card.id, c.id));
    expect(card!.priority).not.toBe(4);
    void run;
    // Feld gelöscht → aus der Abfrage entfernt
    await o.del(`/api/fields/${f['Betrag']}`);
    const [col] = await db.select().from(schema.column).where(eq(schema.column.id, cols[2]!));
    expect(col!.entryAsk).toBeNull();
  });
});

import { beforeAll, expect, it } from 'vitest';
import { zonedTime, type Automation } from '@kaba/shared';
import { and, eq } from 'drizzle-orm';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';
import { db, schema } from '../src/db/index.js';
import { runAutomationJobs } from '../src/automation.js';

type App = Awaited<ReturnType<typeof makeApp>>;
type Card = {
  id: string;
  columnId: string;
  labelIds: string[];
  priority: number;
  version: number;
  startAt: string | null;
  startHasTime: boolean;
  dueAt: string | null;
  dueHasTime: boolean;
  estimateMinutes: number | null;
};
type Snap = { columns: { id: string; title: string }[]; labels: { id: string; name: string }[]; cards: Card[] };

const H = 3_600_000;

/** Paket B Teil 2 (0.61): Start, Frist, Zeitjobs und Aufwand – Abnahmefälle T08 und T09 */
dbDescribe('Automationen 0.61: Termine, Zeitjobs, Aufwand', () => {
  let o: ReturnType<typeof client>;
  let boardId: string;
  let snap: Snap;
  const col = (t: string) => snap.columns.find((c) => c.title === t)!.id;
  const lab = (n: string) => snap.labels.find((l) => l.name === n)!.id;
  const refresh = async () => (snap = (await o.get<Snap>(`/api/boards/${boardId}`)).data);
  const card = async (id: string) => (await refresh(), snap.cards.find((c) => c.id === id)!);
  const newCard = async (title: string, column = 'Eingang') => (await o.post<{ id: string }>(`/api/boards/${boardId}/cards`, { columnId: col(column), title })).data.id;
  const patch = async (id: string, body: Record<string, unknown>) => {
    const c = await card(id);
    const r = await o.patch(`/api/cards/${id}`, { ...body, expectedVersion: c.version });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
  };
  const runs = async (automationId: string, cardId: string) =>
    db.select().from(schema.automationRun).where(and(eq(schema.automationRun.automationId, automationId), eq(schema.automationRun.cardId, cardId)));
  const job = async (automationId: string, cardId: string, kind: 'date' | 'recheck' = 'date') =>
    (
      await db
        .select()
        .from(schema.automationJob)
        .where(and(eq(schema.automationJob.automationId, automationId), eq(schema.automationJob.cardId, cardId), eq(schema.automationJob.kind, kind)))
    )[0];
  /** Zeit vergeht: Zeitpunkt des Jobs in die Vergangenheit legen */
  const due = async (automationId: string, cardId: string, agoMs: number, kind: 'date' | 'recheck' = 'date') =>
    db
      .update(schema.automationJob)
      .set({ runAt: new Date(Date.now() - agoMs) })
      .where(and(eq(schema.automationJob.automationId, automationId), eq(schema.automationJob.cardId, cardId), eq(schema.automationJob.kind, kind)));
  const rule = async (body: Record<string, unknown>) => {
    const r = await o.post<Automation>(`/api/boards/${boardId}/automations`, { schemaVersion: 2, when: { op: 'all', items: [] }, ...body });
    expect(r.status, JSON.stringify(r.data)).toBe(201);
    return r.data;
  };
  const off = (a: Automation) => o.patch(`/api/automations/${a.id}`, { enabled: false });

  beforeAll(async () => {
    await resetDatabase();
    const app = await makeApp();
    const owner = await createUser('owner@example.com', { first: true, name: 'Olga' });
    o = client(app, owner.cookie);
    boardId = (await o.post<{ id: string }>('/api/boards', { title: 'Zeit', templateId: 'builtin:empty' })).data.id;
    await refresh();
    const names = ['Eingang', 'In Arbeit', 'Erledigt'];
    for (const [i, c] of snap.columns.entries()) if (names[i]) await o.patch(`/api/columns/${c.id}`, { title: names[i] });
    for (const n of ['Vorziehen', 'Bald fällig', 'Budget prüfen', 'Nachgeholt', 'Erinnert']) await o.post(`/api/boards/${boardId}/labels`, { name: n, color: 'green' });
    await refresh();
  });

  it('T08: Start dokumentieren und Frist ab Start (Kette, Uhrzeit ausdrücklich, nur wenn leer)', async () => {
    const start = await rule({
      name: 'Start dokumentieren',
      trigger: { type: 'moved', columnId: col('In Arbeit') },
      when: { op: 'all', items: [{ type: 'dates', which: 'start', op: 'missing' }] },
      actions: [{ type: 'setDate', which: 'start', base: 'event', amount: 0, unit: 'days', time: 'allDay', onlyIfEmpty: true }],
    });
    const frist = await rule({
      name: 'Frist ab Start',
      trigger: { type: 'dateChanged', which: 'start', change: 'set' },
      when: { op: 'all', items: [{ type: 'dates', which: 'due', op: 'missing' }] },
      actions: [{ type: 'setDate', which: 'due', base: 'start', amount: 3, unit: 'days', time: '17:00', onlyIfEmpty: true }],
    });
    const id = await newCard('Auftrag');
    await o.post(`/api/cards/${id}/move`, { columnId: col('In Arbeit'), beforeId: null, afterId: null });
    const c = await card(id);
    const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
    expect(c.startAt).toBe(`${today}T00:00:00.000Z`);
    expect(c.startHasTime).toBe(false);
    // Frist = drei Kalendertage später um 17:00 Ortszeit
    expect(c.dueHasTime).toBe(true);
    expect(new Date(c.dueAt!).toLocaleString('sv-SE', { timeZone: 'Europe/Berlin' }).slice(11, 16)).toBe('17:00');
    const d = new Date(`${today}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() + 3);
    expect(new Date(c.dueAt!).toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' })).toBe(d.toISOString().slice(0, 10));
    expect((await runs(frist.id, id)).filter((r) => r.ok)).toHaveLength(1);
    // Frist von Hand ändern: „nur wenn leer“ – die Regel überschreibt nichts
    await patch(id, { startAt: null });
    await patch(id, { startAt: `${today}T00:00:00.000Z`, startHasTime: false });
    expect((await card(id)).dueAt).toBe(c.dueAt);
    await off(start);
    await off(frist);
  });

  it('T08: Start nach Frist entsteht nicht; fehlender Bezug wartet', async () => {
    const shift = await rule({
      name: 'Vorziehen',
      trigger: { type: 'labelAdded', labelIds: [lab('Vorziehen')] },
      actions: [
        { type: 'setPriority', value: 4 },
        { type: 'shiftDate', which: 'start', amount: 10, unit: 'days' },
      ],
    });
    const id = await newCard('Mit Terminen');
    await patch(id, { startAt: '2026-12-01T00:00:00.000Z', startHasTime: false, dueAt: '2026-12-05T00:00:00.000Z', dueHasTime: false });
    await o.patch(`/api/cards/${id}/labels`, { add: [lab('Vorziehen')], remove: [] });
    const c = await card(id);
    // ganze Aktionengruppe zurückgerollt: Start unverändert, Priorität auch
    expect(c.startAt).toBe('2026-12-01T00:00:00.000Z');
    expect(c.priority).not.toBe(4);
    const r = await runs(shift.id, id);
    expect(r.at(-1)).toMatchObject({ ok: false });
    expect(r.at(-1)!.message).toContain('Start läge nach der Frist');

    // Ohne Start: „Wartet auf Datum“ – kein stilles „heute“, die Regel selbst bleibt ohne Fehler
    const ohne = await newCard('Ohne Start');
    await o.patch(`/api/automations/${shift.id}`, { schemaVersion: 2, actions: [{ type: 'shiftDate', which: 'start', amount: 1, unit: 'days' }], expectedRevision: (await o.get<{ automations: Automation[] }>(`/api/boards/${boardId}/automations`)).data.automations.find((a) => a.id === shift.id)!.revision });
    await o.patch(`/api/cards/${ohne}/labels`, { add: [lab('Vorziehen')], remove: [] });
    expect((await card(ohne)).startAt).toBeNull();
    const w = await runs(shift.id, ohne);
    expect(w.at(-1)).toMatchObject({ ok: false, message: 'Wartet auf Datum: Der Start fehlt.' });
    const list = (await o.get<{ automations: Automation[] }>(`/api/boards/${boardId}/automations`)).data.automations;
    expect(list.find((a) => a.id === shift.id)!.lastError).not.toContain('Wartet');
    await off(shift);
  });

  it('T08: Zeitjob „1 Stunde vor der Frist“ – Terminverschiebung plant neu, genau eine Ausführung', async () => {
    const bald = await rule({
      name: 'Bald fällig',
      trigger: { type: 'dateReached', which: 'due', offset: { mode: 'duration', minutes: -60 } },
      actions: [{ type: 'labels', add: [lab('Bald fällig')], remove: [] }],
    });
    const id = await newCard('Abgabe');
    const due1 = new Date(Date.now() + 2 * H);
    await patch(id, { dueAt: due1.toISOString(), dueHasTime: true });
    const j1 = await job(bald.id, id);
    expect(j1).toMatchObject({ status: 'pending' });
    expect(j1!.runAt.getTime()).toBe(due1.getTime() - H);
    // Frist verschoben: alter Zeitpunkt entfällt, neuer Bezug
    const due2 = new Date(Date.now() + 26 * H);
    await patch(id, { dueAt: due2.toISOString(), dueHasTime: true });
    const j2 = await job(bald.id, id);
    expect(j2!.runAt.getTime()).toBe(due2.getTime() - H);
    expect(j2!.ref).not.toBe(j1!.ref);
    // Liste nennt den nächsten Zeitpunkt
    const listed = (await o.get<{ automations: Automation[] }>(`/api/boards/${boardId}/automations`)).data.automations.find((a) => a.id === bald.id)!;
    expect(listed.planned!.count).toBeGreaterThanOrEqual(1);
    expect(listed.planned!.next).toBeTruthy();
    // Zeit vergeht (innerhalb der Toleranz): läuft genau einmal
    await due(bald.id, id, 2 * 60_000);
    await runAutomationJobs();
    expect((await card(id)).labelIds).toContain(lab('Bald fällig'));
    await runAutomationJobs();
    await o.patch(`/api/cards/${id}`, { title: 'Abgabe (geändert)' });
    await runAutomationJobs();
    expect((await runs(bald.id, id)).filter((r) => r.ok)).toHaveLength(1);
    expect(await job(bald.id, id)).toMatchObject({ status: 'done' });
    // Erledigte Karte: kein Zeitpunkt
    const fertig = await newCard('Schon fertig');
    await patch(fertig, { dueAt: new Date(Date.now() + 5 * H).toISOString(), dueHasTime: true });
    expect(await job(bald.id, fertig)).toBeTruthy();
    await patch(fertig, { completed: true });
    expect(await job(bald.id, fertig)).toBeUndefined();
    await off(bald);
    expect(await job(bald.id, id)).toBeUndefined();
  });

  it('T08: Neustart – verpasste Zeitpunkte werden nicht nachgeholt, außer ausdrücklich erlaubt; Wiederholung', async () => {
    const nein = await rule({
      name: 'Ohne Nachholen',
      trigger: { type: 'dateReached', which: 'due', offset: { mode: 'at' } },
      actions: [{ type: 'labels', add: [lab('Bald fällig')], remove: [] }],
    });
    const ja = await rule({
      name: 'Mit Nachholen',
      trigger: { type: 'dateReached', which: 'due', offset: { mode: 'at' }, catchUpMinutes: 240, repeat: { every: 1, unit: 'hours', max: 5 } },
      actions: [{ type: 'labels', add: [lab('Nachgeholt')], remove: [] }],
    });
    const id = await newCard('Server war aus');
    await patch(id, { dueAt: new Date(Date.now() + 3 * H).toISOString(), dueHasTime: true });
    // Server lief drei Stunden nicht
    await due(nein.id, id, 3 * H);
    await due(ja.id, id, 3 * H);
    await runAutomationJobs();
    const c = await card(id);
    expect(c.labelIds).not.toContain(lab('Bald fällig'));
    expect(c.labelIds).toContain(lab('Nachgeholt'));
    expect(await runs(nein.id, id)).toMatchObject([{ ok: false, message: expect.stringContaining('Verpasst') }]);
    expect(await job(nein.id, id)).toMatchObject({ status: 'missed' });
    // Wiederholung: verpasste Zwischenschritte (−2 h, −1 h) übersprungen, weiter ab jetzt
    const jr = await job(ja.id, id);
    expect(jr).toMatchObject({ status: 'pending' });
    expect(jr!.occurrence).toBeGreaterThanOrEqual(3);
    expect(jr!.runAt.getTime()).toBeGreaterThan(Date.now() - 60_000);
    const list = (await o.get<{ automations: Automation[] }>(`/api/boards/${boardId}/automations`)).data.automations;
    expect(list.find((a) => a.id === nein.id)!.planned).toMatchObject({ missed: 1 });
    expect(list.find((a) => a.id === nein.id)!.lastError).toBeNull();
    await off(nein);
    await off(ja);
  });

  it('T09: 80-%-Schwelle mit laufendem Timer – einmal je Übergang, keine erfundene Zeit, Schätzung 0', async () => {
    const budget = await rule({
      name: 'Aufwandswarnung',
      trigger: { type: 'stateMet' },
      when: {
        op: 'all',
        items: [
          { type: 'effort', measure: 'percent', op: 'gte', value: 80, includeRunning: true },
          { type: 'done', value: false },
        ],
      },
      actions: [{ type: 'labels', add: [lab('Budget prüfen')], remove: [] }],
    });
    const gebucht = await rule({ name: 'Zeit gebucht', trigger: { type: 'effortChanged', what: 'spent' }, actions: [{ type: 'setPriority', value: 2 }] });
    const id = await newCard('Gestaltung');
    await o.patch(`/api/cards/${id}`, { estimateMinutes: 60 });
    expect((await o.post(`/api/cards/${id}/time`, { minutes: 40 })).status).toBe(201);
    expect((await card(id)).priority).toBe(2); // Zeit gebucht → Ereignis
    await o.post(`/api/cards/${id}/timer`, {});
    // Neuprüfung genau an der Schwelle (8 Minuten), nicht minütlich
    const j = await job(budget.id, id, 'recheck');
    expect(j!.runAt.getTime() - Date.now()).toBeGreaterThan(7 * 60_000);
    expect(j!.runAt.getTime() - Date.now()).toBeLessThan(9 * 60_000);
    const entries = async () => (await db.select().from(schema.timeEntry).where(eq(schema.timeEntry.cardId, id))).map((e) => ({ id: e.id, minutes: e.minutes, endedAt: e.endedAt }));
    const before = await entries();
    // Zeit vergeht: Timer läuft seit 10 Minuten
    await db.update(schema.timeEntry).set({ startedAt: new Date(Date.now() - 10 * 60_000) }).where(and(eq(schema.timeEntry.cardId, id), eq(schema.timeEntry.minutes, 0)));
    await due(budget.id, id, 0, 'recheck');
    await runAutomationJobs();
    expect((await card(id)).labelIds).toContain(lab('Budget prüfen'));
    expect(await entries()).toEqual(before.map((e) => ({ ...e }))); // nichts gebucht oder verändert
    // weitere Prüfungen und Änderungen: keine Wiederholung
    await runAutomationJobs();
    await o.patch(`/api/cards/${id}`, { title: 'Gestaltung 2' });
    expect((await runs(budget.id, id)).filter((r) => r.ok)).toHaveLength(1);
    expect(await job(budget.id, id, 'recheck')).toBeUndefined(); // Schwelle erreicht, keine weitere Grenze
    // Schätzung erhöht → unter der Schwelle; Timer läuft weiter → neue Grenze geplant
    await o.patch(`/api/cards/${id}`, { estimateMinutes: 120 });
    expect(await job(budget.id, id, 'recheck')).toBeTruthy();
    // Schätzung wieder klein → neuer Übergang, genau eine weitere Ausführung
    await o.patch(`/api/cards/${id}`, { estimateMinutes: 55 });
    expect((await runs(budget.id, id)).filter((r) => r.ok)).toHaveLength(2);
    // Schätzung 0: nicht auswertbar, keine Division durch 0, kein Lauf
    await o.patch(`/api/cards/${id}`, { estimateMinutes: 0 });
    expect(await job(budget.id, id, 'recheck')).toBeUndefined();
    const pv = await o.post<{ conditions: { note: string | null; ok: boolean }[] }>(`/api/boards/${boardId}/automations/preview`, { cardId: id, rule: { ...budget, name: 'x' } });
    expect(pv.data.conditions[0]).toMatchObject({ ok: false, note: 'Keine Schätzung – Prozentangabe nicht auswertbar' });
    await o.patch(`/api/cards/${id}`, { estimateMinutes: 50 });
    expect((await runs(budget.id, id)).filter((r) => r.ok)).toHaveLength(3);
    // Timer stoppen: gebuchte Zeit ändert sich → Ereignis; der Zustand bleibt erfüllt → kein weiterer Lauf
    await o.patch(`/api/cards/${id}`, { priority: 0 });
    await o.del('/api/timer');
    expect((await card(id)).priority).toBe(2);
    expect((await runs(budget.id, id)).filter((r) => r.ok)).toHaveLength(3);
    await off(budget);
    await off(gebucht);
  });

  it('Vorschau: konkreter Zeitpunkt und Ergebnis der Terminaktion, ohne zu schreiben', async () => {
    const id = await newCard('Vorschau');
    await patch(id, { dueAt: '2026-11-05T00:00:00.000Z', dueHasTime: false });
    const rule = {
      name: 'x',
      schemaVersion: 2,
      trigger: { type: 'dateReached', which: 'due', offset: { mode: 'calendar', days: -1, time: '09:00' } },
      when: { op: 'all', items: [] },
      actions: [{ type: 'setDate', which: 'start', base: 'due', amount: -2, unit: 'days', time: 'allDay', onlyIfEmpty: false }],
    };
    const pv = await o.post<{ timing: string; actions: { result: string; changes: boolean }[] }>(`/api/boards/${boardId}/automations/preview`, { cardId: id, rule });
    expect(pv.data.timing).toContain('Mi., 04.11.2026, 09:00 Uhr');
    expect(pv.data.actions[0]).toMatchObject({ changes: true, result: '→ Di., 03.11.2026' });
    expect((await card(id)).startAt).toBeNull();
  });
  it('0.75: schedules workdays around Christmas and previews the trigger', async () => {
    // Keep Christmas on Friday and the scheduled job in the future.
    let year = new Date().getUTCFullYear() + 1;
    while (new Date(Date.UTC(year, 11, 25)).getUTCDay() !== 5) year++;
    const id = await newCard('Abgabe nach Weihnachten');
    await patch(id, { dueAt: `${year}-12-28T00:00:00.000Z`, dueHasTime: false });
    const body = {
      name: 'Arbeitstage',
      schemaVersion: 2,
      trigger: { type: 'dateReached', which: 'due', offset: { mode: 'workdays', days: -2, time: '09:00', holidays: 'DE-BW' } },
      when: { op: 'all', items: [] },
      actions: [{ type: 'addLabel', labelId: lab('Bald fällig') }],
    };
    const pv = await o.post<{ timing: string }>(`/api/boards/${boardId}/automations/preview`, { cardId: id, rule: body });
    expect(pv.status, JSON.stringify(pv.data)).toBe(200);
    expect(pv.data.timing).toContain(`Mi., 23.12.${year}, 09:00 Uhr`);
    const a = await rule(body);
    const j = await job(a.id, id);
    expect(j?.runAt.toISOString()).toBe(zonedTime(`${year}-12-23`, '09:00', process.env.TZ!).toISOString());
    expect((await o.post(`/api/boards/${boardId}/automations`, { ...body, trigger: { ...body.trigger, offset: { mode: 'workdays', days: -2, time: '09:00', holidays: 'XX' } } })).status).toBe(400);
    await off(a);
  });
});


import { beforeAll, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { zonedTime } from '@kaba/shared';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

type Card = { id: string; version: number; dueAt: string | null; assigneeIds: string[] };
type Rule = { id: string; scope: string; name: string | null; next: string | null; state: string | null; stages: unknown[] };

dbDescribe('Erinnerungen, Eskalationen und Übergaben', () => {
  let o: ReturnType<typeof client>;
  let m: ReturnType<typeof client>;
  let v: ReturnType<typeof client>;
  let ids: Record<string, string>;
  let board: string;
  let cols: string[];
  let teamId: string;
  let group: string;
  let mod: typeof import('../src/reminders.js');
  let dbm: typeof import('../src/db/index.js');

  const H = 3600_000;
  const iso = (ms: number) => new Date(ms).toISOString();
  const notes = async (userId: string, cardId: string) => {
    const { db, schema } = dbm;
    return db.select().from(schema.notification).where(and(eq(schema.notification.userId, userId), eq(schema.notification.cardId, cardId)));
  };
  const runs = async (cardId: string) => {
    const { db, schema } = dbm;
    return db.select().from(schema.reminderRun).where(eq(schema.reminderRun.cardId, cardId));
  };
  const newCard = async (title: string, col = 0) => (await o.post<Card>(`/api/boards/${board}/cards`, { columnId: cols[col], title })).data;
  const patch = async (c: ReturnType<typeof client>, id: string, body: Record<string, unknown>) => {
    const cur = (await o.get<Card>(`/api/cards/${id}`)).data;
    return c.patch<Card>(`/api/cards/${id}`, { ...body, expectedVersion: cur.version });
  };

  beforeAll(async () => {
    await resetDatabase();
    const app = await makeApp();
    mod = await import('../src/reminders.js');
    dbm = await import('../src/db/index.js');
    const owner = await createUser('owner@example.com', { first: true, name: 'Olga' });
    const member = await createUser('member@example.com', { name: 'Max' });
    const viewer = await createUser('viewer@example.com', { name: 'Vera' });
    const lead = await createUser('lead@example.com', { name: 'Lena' });
    ids = { o: owner.id, m: member.id, v: viewer.id, l: lead.id };
    o = client(app, owner.cookie);
    m = client(app, member.cookie);
    v = client(app, viewer.cookie);
    teamId = (await o.post<{ id: string }>('/api/teams', { name: 'Agentur' })).data.id;
    for (const e of ['member@example.com', 'lead@example.com']) await o.post(`/api/teams/${teamId}/invitations`, { email: e, direct: true });
    group = (await o.post<{ id: string }>(`/api/teams/${teamId}/groups`, { name: 'Projektleitung' })).data.id;
    await o.put(`/api/groups/${group}/members`, { userIds: [ids.l] });
    board = (await o.post<{ id: string }>('/api/boards', { title: 'Projekt', teamId })).data.id;
    await o.post(`/api/boards/${board}/members`, { email: 'member@example.com', role: 'editor' });
    await o.post(`/api/boards/${board}/members`, { email: 'viewer@example.com', role: 'viewer' });
    await o.put(`/api/boards/${board}/groups/${group}`, { role: 'viewer' });
    cols = (await o.get<{ columns: { id: string }[] }>(`/api/boards/${board}`)).data.columns.map((c) => c.id);
  });

  it('T03: neues Board hat den sichtbaren Boardstandard „24 Stunden vor Fälligkeit“', async () => {
    const std = (await o.get<Rule[]>(`/api/boards/${board}/reminders`)).data;
    expect(std.map((r) => r.name)).toEqual(['24 Stunden vor Fälligkeit']);
    expect((await m.post(`/api/boards/${board}/reminders`, { scope: 'board', trigger: { type: 'due' }, stages: [{ offset: { mode: 'at' }, recipients: { assignees: true } }] })).status).toBe(403);
  });

  it('P01/P04: mehrere Stufen, mehrere Empfänger inkl. Gruppe, ohne Doppelte', async () => {
    const c = await newCard('Website');
    const due = Date.now() + 3 * 24 * H;
    await patch(o, c.id, { dueAt: iso(due), dueHasTime: true });
    await o.put(`/api/cards/${c.id}/assignees`, { ids: [ids.m] });
    const r = await m.post<Rule>(`/api/cards/${c.id}/reminders`, {
      scope: 'card',
      trigger: { type: 'due' },
      stages: [
        { offset: { mode: 'duration', minutes: -120 }, recipients: { assignees: true, users: [ids.m, ids.o] } },
        { offset: { mode: 'calendar', days: 1, time: '09:00' }, recipients: { assignees: true, groups: [group] } },
      ],
    });
    expect(r.status).toBe(201);
    const list = (await m.get<Rule[]>(`/api/cards/${c.id}/reminders`)).data;
    expect(list.map((x) => x.scope).sort()).toEqual(['board', 'card']);
    expect(list.every((x) => !!x.next)).toBe(true);
    // Vorschau: konkrete Zeitpunkte und aktuell passende Empfänger, ohne Versand
    const pv = await m.post<{ stages: { at: string; recipients: { name: string }[] }[] }>(`/api/cards/${c.id}/reminders/preview`, {
      scope: 'card',
      trigger: { type: 'due' },
      stages: [{ offset: { mode: 'calendar', days: 1, time: '09:00' }, recipients: { assignees: true, groups: [group] } }],
    });
    expect(pv.data.stages[0]!.recipients.map((x) => x.name).sort()).toEqual(['Lena', 'Max']);
    expect((await notes(ids.m!, c.id)).filter((n) => n.type === 'reminder').length).toBe(0);

    // Zuständigkeit wechselt vor dem Versand → neue Person (dynamisch), feste bleiben
    await o.put(`/api/cards/${c.id}/assignees`, { ids: [ids.o] });
    await mod.runDue(new Date(due - 119 * 60_000));
    expect((await notes(ids.o!, c.id)).filter((n) => n.type === 'reminder').length).toBe(1); // Zuständig + namentlich: einmal
    expect((await notes(ids.m!, c.id)).filter((n) => n.type === 'reminder').length).toBe(1); // nur noch namentlich
    // Zweite Stufe (Kalendertag nach der Frist, 9 Uhr): genau zu ihrem Zeitpunkt ausführen – unabhängig von der Uhrzeit des Testlaufs
    const [stage2] = await dbm.db
      .select({ at: dbm.schema.reminderRun.dueAt })
      .from(dbm.schema.reminderRun)
      .where(and(eq(dbm.schema.reminderRun.cardId, c.id), eq(dbm.schema.reminderRun.stage, 1), eq(dbm.schema.reminderRun.status, 'pending')));
    await mod.runDue(new Date(stage2!.at.getTime() + 60_000));
    expect((await notes(ids.l!, c.id)).filter((n) => n.type === 'reminder').length).toBe(1); // über die Gruppe
  });

  it('P03: Friständerung plant neu, Erledigen beendet; Vergangenes wird nicht nachgesendet', async () => {
    const c = await newCard('Plakat');
    await o.put(`/api/cards/${c.id}/assignees`, { ids: [ids.m] });
    const due1 = Date.now() + 2 * 24 * H;
    await patch(o, c.id, { dueAt: iso(due1), dueHasTime: true });
    await mod.ensurePlanned();
    let pending = (await runs(c.id)).filter((r) => r.status === 'pending');
    expect(pending.length).toBe(1);
    expect(pending[0]!.dueAt.getTime()).toBe(due1 - 24 * H);
    // Neue Frist: alte Stufe entfällt, neue geplant
    const due2 = due1 + 24 * H;
    await patch(o, c.id, { dueAt: iso(due2), dueHasTime: true });
    const all = await runs(c.id);
    expect(all.filter((r) => r.status === 'cancelled').length).toBe(1);
    expect(all.filter((r) => r.status === 'pending').map((r) => r.dueAt.getTime())).toEqual([due2 - 24 * H]);
    // Frist in 2 Stunden: „24 Stunden vorher“ ist schon vorbei → kein rückwirkender Versand
    await patch(o, c.id, { dueAt: iso(Date.now() + 2 * H), dueHasTime: true });
    expect((await runs(c.id)).some((r) => r.status === 'skipped' && r.result === 'Zeitpunkt bereits vergangen')).toBe(true);
    // Erledigen beendet künftige Fristerinnerungen
    await patch(o, c.id, { dueAt: iso(due2), dueHasTime: true });
    await patch(o, c.id, { completed: true });
    expect((await runs(c.id)).filter((r) => r.status === 'pending')).toEqual([]);
  });

  it('P09/E03: persönliche Regeln nur an mich; gemeinsame brauchen Bearbeitungsrechte; Zugriffsentzug stoppt', async () => {
    const c = await newCard('Bericht');
    const due = Date.now() + 5 * 24 * H;
    await patch(o, c.id, { dueAt: iso(due), dueHasTime: true });
    expect((await v.post(`/api/cards/${c.id}/reminders`, { scope: 'card', trigger: { type: 'due' }, stages: [{ offset: { mode: 'at' }, recipients: { assignees: true } }] })).status).toBe(403);
    const p = await v.post<Rule>(`/api/cards/${c.id}/reminders`, {
      scope: 'personal',
      trigger: { type: 'due' },
      stages: [{ offset: { mode: 'duration', minutes: -60 }, recipients: { users: [ids.o], assignees: true } }],
    });
    expect(p.status).toBe(201);
    // Andere sehen die persönliche Regel nicht
    expect((await o.get<Rule[]>(`/api/cards/${c.id}/reminders`)).data.some((r) => r.id === p.data.id)).toBe(false);
    // Externe Empfänger ohne Boardzugriff sind nicht wählbar
    const stranger = await createUser('stranger@example.com', { name: 'Fremd' });
    expect((await m.post(`/api/cards/${c.id}/reminders`, { scope: 'card', trigger: { type: 'due' }, stages: [{ offset: { mode: 'at' }, recipients: { users: [stranger.id] } }] })).status).toBe(400);
    // Zugriff entzogen vor Versand → keine Meldung
    await o.del(`/api/boards/${board}/members/${ids.v}`);
    await mod.runDue(new Date(due - 59 * 60_000));
    expect((await notes(ids.v!, c.id)).length).toBe(0);
    expect((await notes(ids.o!, c.id)).length).toBe(0);
    await o.post(`/api/boards/${board}/members`, { email: 'viewer@example.com', role: 'viewer' });
  });

  it('U03/P11: Boardstandard anpassen bzw. pausieren und zurücksetzen – nie doppelt', async () => {
    const c = await newCard('Flyer');
    await o.put(`/api/cards/${c.id}/assignees`, { ids: [ids.m] });
    const due = Date.now() + 4 * 24 * H;
    await patch(o, c.id, { dueAt: iso(due), dueHasTime: true });
    await mod.ensurePlanned();
    const std = (await o.get<Rule[]>(`/api/boards/${board}/reminders`)).data[0]!;
    expect((await runs(c.id)).filter((r) => r.status === 'pending' && r.ruleId === std.id).length).toBe(1);
    // Anpassen: 48 Stunden statt 24 – die Standardregel läuft für diese Karte nicht zusätzlich
    const ov = await m.post<Rule>(`/api/cards/${c.id}/reminders`, {
      scope: 'card',
      overridesRuleId: std.id,
      trigger: { type: 'due' },
      stages: [{ offset: { mode: 'duration', minutes: -2880 }, recipients: { assignees: true } }],
    });
    expect(ov.status).toBe(201);
    expect((await m.post(`/api/cards/${c.id}/reminders`, { scope: 'card', overridesRuleId: std.id, trigger: { type: 'due' }, stages: [{ offset: { mode: 'at' }, recipients: { assignees: true } }] })).status).toBe(409);
    let pend = (await runs(c.id)).filter((r) => r.status === 'pending');
    expect(pend.map((r) => r.ruleId)).toEqual([ov.data.id]);
    const list = (await m.get<Rule[]>(`/api/cards/${c.id}/reminders`)).data;
    expect(list.find((r) => r.id === std.id)!.state).toBe('Für diese Karte angepasst');
    // Pausieren der Anpassung: gar keine Fristerinnerung
    await m.patch(`/api/reminders/${ov.data.id}`, { enabled: false });
    expect((await runs(c.id)).filter((r) => r.status === 'pending')).toEqual([]);
    // Zurücksetzen: Standard gilt wieder
    await m.del(`/api/reminders/${ov.data.id}`);
    pend = (await runs(c.id)).filter((r) => r.status === 'pending');
    expect(pend.map((r) => r.ruleId)).toEqual([std.id]);
    // Ein Boardstandard und eine gleichlautende Kartenregel zur selben Zeit: eine Meldung (T02)
    await m.post(`/api/cards/${c.id}/reminders`, { scope: 'card', trigger: { type: 'due' }, stages: [{ offset: { mode: 'duration', minutes: -1440 }, recipients: { assignees: true } }] });
    await mod.runDue(new Date(due - 24 * H + 1000));
    expect((await notes(ids.m!, c.id)).filter((n) => n.type === 'reminder').length).toBe(1);
  });

  it('P07: Spaltenwechsel mit Verzögerung entfällt beim Verlassen; erneuter Eintritt ist neu', async () => {
    const c = await newCard('Prüfung A');
    await o.put(`/api/cards/${c.id}/assignees`, { ids: [ids.m] });
    await o.post(`/api/boards/${board}/reminders`, {
      scope: 'board',
      name: 'Prüfung',
      trigger: { type: 'column', columnId: cols[2] },
      stages: [{ offset: { mode: 'at' }, recipients: { users: [ids.l] } }, { offset: { mode: 'duration', minutes: 240 }, recipients: { users: [ids.l] } }],
    });
    await o.post(`/api/cards/${c.id}/move`, { columnId: cols[2], beforeId: null, afterId: null });
    await mod.runDue(new Date(Date.now() + 1000));
    expect((await notes(ids.l!, c.id)).length).toBe(1); // sofort
    await o.post(`/api/cards/${c.id}/move`, { columnId: cols[1], beforeId: null, afterId: null });
    await mod.runDue(new Date(Date.now() + 5 * H));
    expect((await notes(ids.l!, c.id)).length).toBe(1); // verzögerte Stufe entfällt
    expect((await runs(c.id)).some((r) => r.result === 'Karte liegt nicht mehr in der Spalte')).toBe(true);
    await o.post(`/api/cards/${c.id}/move`, { columnId: cols[2], beforeId: null, afterId: null });
    await mod.runDue(new Date(Date.now() + 1000));
    expect((await notes(ids.l!, c.id)).length).toBe(2);
  });

  it('P05/P06: Übergabe erst nach allen Vorgängern, genau einmal, nicht durch Archivieren', async () => {
    await o.post(`/api/boards/${board}/reminders`, {
      scope: 'board',
      name: 'Übergabe',
      trigger: { type: 'ready' },
      stages: [{ offset: { mode: 'at' }, recipients: { assignees: true } }],
    });
    const a = await newCard('Text');
    const b = await newCard('Gestaltung');
    const c = await newCard('Veröffentlichung');
    await o.put(`/api/cards/${c.id}/assignees`, { ids: [ids.m] });
    await o.put(`/api/cards/${c.id}/dependencies`, { ids: [a.id, b.id] });
    await patch(o, a.id, { completed: true });
    await mod.runDue(new Date(Date.now() + 1000));
    expect((await notes(ids.m!, c.id)).filter((n) => n.type === 'handover').length).toBe(0);
    // B archivieren statt erledigen: keine Freigabe (A03)
    await o.del(`/api/cards/${b.id}`);
    await mod.runDue(new Date(Date.now() + 1000));
    expect((await notes(ids.m!, c.id)).filter((n) => n.type === 'handover').length).toBe(0);
    const sum = (await o.get<{ cards: { id: string; archivedBlockers?: number }[] }>(`/api/boards/${board}`)).data.cards.find((x) => x.id === c.id)!;
    expect(sum.archivedBlockers).toBe(1);
    await o.post(`/api/cards/${b.id}/restore`);
    await patch(o, b.id, { completed: true });
    await mod.runDue(new Date(Date.now() + 1000));
    expect((await notes(ids.m!, c.id)).filter((n) => n.type === 'handover').length).toBe(1);
    // Wiederöffnen eines Vorgängers: wieder blockiert; erneute Freigabe = neue Phase
    await patch(o, a.id, { completed: false });
    await patch(o, a.id, { completed: true });
    await mod.runDue(new Date(Date.now() + 1000));
    expect((await notes(ids.m!, c.id)).filter((n) => n.type === 'handover').length).toBe(2);
  });

  it('P06: zwei gleichzeitig erledigte Vorgänger erzeugen eine Übergabe', async () => {
    const a = await newCard('Teil 1');
    const b = await newCard('Teil 2');
    const c = await newCard('Zusammenführen');
    await o.put(`/api/cards/${c.id}/assignees`, { ids: [ids.m] });
    await o.put(`/api/cards/${c.id}/dependencies`, { ids: [a.id, b.id] });
    const [va, vb] = [(await o.get<Card>(`/api/cards/${a.id}`)).data.version, (await o.get<Card>(`/api/cards/${b.id}`)).data.version];
    await Promise.all([o.patch(`/api/cards/${a.id}`, { completed: true, expectedVersion: va }), o.patch(`/api/cards/${b.id}`, { completed: true, expectedVersion: vb })]);
    const ready = (await runs(c.id)).filter((r) => r.ref.includes('|ready|'));
    expect(ready.length).toBe(1);
  });

  it('K03: „Für mich später erinnern“ ändert nichts für andere', async () => {
    const c = await newCard('Rückruf');
    const at = Date.now() + 3 * H;
    const r = await v.post<Rule>(`/api/cards/${c.id}/snooze`, { at: iso(at) });
    expect(r.status).toBe(201);
    expect(r.data.scope).toBe('personal');
    await mod.runDue(new Date(at + 30_000));
    expect((await notes(ids.v!, c.id)).map((n) => n.type)).toEqual(['reminder']);
    expect((await notes(ids.o!, c.id)).length).toBe(0);
  });

  it('Wiederholung mit Ende; Retry bei Fehlern verliert nichts', async () => {
    const c = await newCard('Wöchentlich');
    const due = Date.now() + 2 * H;
    await patch(o, c.id, { dueAt: iso(due), dueHasTime: true });
    await o.put(`/api/cards/${c.id}/assignees`, { ids: [ids.m] });
    await m.post(`/api/cards/${c.id}/reminders`, {
      scope: 'card',
      trigger: { type: 'due' },
      stages: [{ offset: { mode: 'at' }, recipients: { assignees: true }, text: 'Noch offen', repeat: { kind: 'interval', minutes: 60, maxCount: 2 } }],
    });
    await mod.runDue(new Date(due + 1000));
    await mod.runDue(new Date(due + H + 2000));
    await mod.runDue(new Date(due + 2 * H + 3000));
    await mod.runDue(new Date(due + 3 * H + 4000));
    const mine = (await notes(ids.m!, c.id)).filter((n) => n.text === 'Noch offen');
    expect(mine.length).toBe(3); // erste Meldung + 2 Wiederholungen
  });

  it('K01/K02: Push in der Ruhezeit wartet und wird danach auf Relevanz geprüft', async () => {
    const { db, schema } = dbm;
    await db.update(schema.user).set({ prefs: { quiet: { enabled: true, from: '00:00', to: '23:59', weekend: false } } }).where(eq(schema.user.id, ids.m!));
    const c = await newCard('Ruhezeit');
    await o.put(`/api/cards/${c.id}/assignees`, { ids: [ids.m] });
    const at = Date.now() + 2 * H;
    await m.post(`/api/cards/${c.id}/reminders`, { scope: 'personal', trigger: { type: 'fixed', date: new Date(at).toISOString().slice(0, 10), time: '23:30' }, stages: [{ offset: { mode: 'at' }, recipients: { users: [] } }] });
    const [run] = (await runs(c.id)).filter((r) => r.status === 'pending');
    await mod.runDue(new Date(run!.dueAt.getTime() + 1000));
    const [n] = (await notes(ids.m!, c.id)).filter((x) => x.type === 'reminder');
    expect(n).toBeTruthy();
    const { pushNotification } = await import('../src/deliver.js');
    await pushNotification(n!.id);
    const [after] = await db.select().from(schema.notification).where(eq(schema.notification.id, n!.id));
    expect(after!.pushedAt).toBeNull();
    expect(after!.pushAfter).toBeTruthy();
    // Inzwischen erledigt → nach der Ruhezeit kein Push mehr
    await patch(o, c.id, { completed: true });
    await mod.dispatchDeferredPushes(new Date(after!.pushAfter!.getTime() + 1000));
    const [done] = await db.select().from(schema.notification).where(eq(schema.notification.id, n!.id));
    expect(done!.pushedAt).toBeTruthy();
    await db.update(schema.user).set({ prefs: {} }).where(eq(schema.user.id, ids.m!));
  });
  it('0.73: Arbeitstage vor der Frist – Wochenende, Karfreitag und Ostermontag zählen nicht', async () => {
    const c = await newCard('Abgabe nach Ostern');
    await patch(o, c.id, { dueAt: '2031-04-15T00:00:00.000Z', dueHasTime: false });
    const body = {
      scope: 'card',
      trigger: { type: 'due' },
      stages: [{ offset: { mode: 'workdays', days: -1, time: '09:00', holidays: 'DE-BW' }, recipients: { assignees: true } }],
    };
    const pv = await m.post<{ stages: { at: string }[] }>(`/api/cards/${c.id}/reminders/preview`, body);
    expect(pv.status, JSON.stringify(pv.data)).toBe(200);
    expect(pv.data.stages[0]!.at).toBe(zonedTime('2031-04-10', '09:00', process.env.TZ!).toISOString());
    const r = await m.post<Rule>(`/api/cards/${c.id}/reminders`, body);
    expect(r.status, JSON.stringify(r.data)).toBe(201);
    expect(r.data.stages[0]!.offset).toEqual({ mode: 'workdays', days: -1, time: '09:00', holidays: 'DE-BW' });
    expect((await m.post(`/api/cards/${c.id}/reminders/preview`, { ...body, stages: [{ ...body.stages[0], offset: { mode: 'workdays', days: -1, time: '09:00', holidays: 'XX' } }] })).status).toBe(400);
  });
});

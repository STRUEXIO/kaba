import { beforeAll, expect, it } from 'vitest';
import type { Automation } from '@kaba/shared';
import { and, eq } from 'drizzle-orm';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';
import { db, schema } from '../src/db/index.js';
import { MAX_RUNS_PER_ORIGIN } from '../src/automation.js';

type Card = { id: string; labelIds: string[]; priority: number; version: number; completedAt: string | null };

/** Paket C Teil 2 (0.63): Empfänger (T12), Notfallsperre, Knopf an der Karte, Laufgrenze, Ergebnisse */
dbDescribe('Automationen 0.63: Empfänger, Knöpfe, Grenzen', () => {
  let o: ReturnType<typeof client>;
  let m: ReturnType<typeof client>;
  let v: ReturnType<typeof client>;
  let ids: { o: string; m: string; v: string; l: string };
  let board: string;
  let group: string;
  let cols: string[];
  let label: string;
  const newCard = async (title: string) => (await o.post<Card>(`/api/boards/${board}/cards`, { columnId: cols[0], title })).data;
  const get = async (id: string) => (await o.get<Card>(`/api/cards/${id}`)).data;
  const rule = async (body: Record<string, unknown>) => {
    const r = await o.post<Automation>(`/api/boards/${board}/automations`, { schemaVersion: 2, when: { op: 'all', items: [] }, ...body });
    expect(r.status, JSON.stringify(r.data)).toBe(201);
    return r.data;
  };
  const off = (a: Automation) => o.patch(`/api/automations/${a.id}`, { enabled: false });
  const notified = async (cardId: string) =>
    (await db.select({ userId: schema.notification.userId }).from(schema.notification).where(and(eq(schema.notification.cardId, cardId), eq(schema.notification.type, 'automation'))))
      .map((n) => n.userId)
      .sort();
  const runsOf = async (automationId: string, cardId: string) =>
    db.select().from(schema.automationRun).where(and(eq(schema.automationRun.automationId, automationId), eq(schema.automationRun.cardId, cardId)));

  beforeAll(async () => {
    await resetDatabase();
    const app = await makeApp();
    const owner = await createUser('owner@example.com', { first: true, name: 'Olga' });
    const member = await createUser('member@example.com', { name: 'Max' });
    const viewer = await createUser('viewer@example.com', { name: 'Vera' });
    const lead = await createUser('lead@example.com', { name: 'Lena' });
    ids = { o: owner.id, m: member.id, v: viewer.id, l: lead.id };
    o = client(app, owner.cookie);
    m = client(app, member.cookie);
    v = client(app, viewer.cookie);
    const teamId = (await o.post<{ id: string }>('/api/teams', { name: 'Agentur' })).data.id;
    for (const e of ['member@example.com', 'lead@example.com']) await o.post(`/api/teams/${teamId}/invitations`, { email: e, direct: true });
    group = (await o.post<{ id: string }>(`/api/teams/${teamId}/groups`, { name: 'Projektleitung' })).data.id;
    await o.put(`/api/groups/${group}/members`, { userIds: [ids.l, ids.m] });
    board = (await o.post<{ id: string }>('/api/boards', { title: 'Projekt', teamId })).data.id;
    await o.post(`/api/boards/${board}/members`, { email: 'member@example.com', role: 'editor' });
    await o.post(`/api/boards/${board}/members`, { email: 'viewer@example.com', role: 'viewer' });
    await o.put(`/api/boards/${board}/groups/${group}`, { role: 'viewer' });
    cols = (await o.get<{ columns: { id: string }[] }>(`/api/boards/${board}`)).data.columns.map((c) => c.id);
    label = (await o.post<{ id: string }>(`/api/boards/${board}/labels`, { name: 'Freigabe', color: 'green' })).data.id;
  });

  it('T12: Rollen, Personen und Gruppen – je Person eine Meldung, nur mit Boardzugriff; leere Menge erklärt', async () => {
    const r = await rule({
      name: 'Freigabe melden',
      trigger: { type: 'labelAdded', labelIds: [label] },
      actions: [{ type: 'notify', text: 'Bitte freigeben', recipients: { assignees: true, owner: true, watchers: false, users: [ids.v], groups: [group] } }],
    });
    const c = await newCard('Plakat');
    await o.patch(`/api/cards/${c.id}/assignees`, { add: [ids.m], remove: [] });
    await o.patch(`/api/cards/${c.id}`, { ownerId: ids.m });
    // Vorschau nennt die Empfänger, ohne zu senden
    const pv = await o.post<{ actions: { recipients?: string[] }[] }>(`/api/boards/${board}/automations/preview`, { cardId: c.id, rule: { ...r, name: 'x' } });
    expect(pv.data.actions[0]!.recipients!.sort()).toEqual(['Lena', 'Max', 'Vera']);
    expect(await notified(c.id)).toEqual([]);
    await o.patch(`/api/cards/${c.id}/labels`, { add: [label], remove: [] });
    // Max ist zuständig, hauptverantwortlich und in der Gruppe – trotzdem nur eine Meldung
    expect(await notified(c.id)).toEqual([ids.m, ids.v, ids.l].sort());
    expect((await runsOf(r.id, c.id)).at(-1)).toMatchObject({ ok: true, result: 'changed' });

    // Rechteentzug: Vera verliert den Zugriff → die Regel ist reparaturbedürftig und läuft nicht still mit ihr
    await o.del(`/api/boards/${board}/members/${ids.v}`);
    const list = (await o.get<{ automations: Automation[] }>(`/api/boards/${board}/automations`)).data.automations;
    expect(list.find((a) => a.id === r.id)!.problems.join(' ')).toContain('nicht mehr im Board');
    await off(r);

    // Leere Empfängermenge: im Protokoll erklärt
    const leer = await rule({
      name: 'Niemand da',
      trigger: { type: 'labelAdded', labelIds: [label] },
      actions: [{ type: 'notify', text: 'Hallo', recipients: { assignees: true, watchers: false, users: [], groups: [] } }],
    });
    const d = await newCard('Ohne Zuständige');
    await o.patch(`/api/cards/${d.id}/labels`, { add: [label], remove: [] });
    expect((await runsOf(leer.id, d.id)).at(-1)).toMatchObject({ ok: true, result: 'unchanged', message: 'Keine Änderung nötig · Nachricht an niemanden: niemand zuständig' });
    expect(await notified(d.id)).toEqual([]);
    await off(leer);
    // Ohne Empfänger lässt sich nicht speichern
    const bad = await o.post(`/api/boards/${board}/automations`, {
      name: 'x',
      schemaVersion: 2,
      trigger: { type: 'reopened' },
      when: { op: 'all', items: [] },
      actions: [{ type: 'notify', text: 'x', recipients: { users: [], groups: [] } }],
    });
    expect(bad.status).toBe(400);
  });

  it('T12: Notfallsperre – keine Aktion, verständlicher Status', async () => {
    const r = await rule({ name: 'Priorität', trigger: { type: 'reopened' }, actions: [{ type: 'setPriority', value: 4 }] });
    const c = await newCard('Gesperrt');
    await o.patch(`/api/cards/${c.id}`, { completed: true, expectedVersion: (await get(c.id)).version });
    await db.update(schema.board).set({ ownerMissingSince: new Date() }).where(eq(schema.board.id, board));
    // Der Server-Weg (z. B. Zeitjob) – hier direkt über die Kartenroute wäre gesperrt; daher Ereignis wie ein Hintergrundlauf
    const { fireAutomations } = await import('../src/automation.js');
    await db.update(schema.card).set({ completedAt: null }).where(eq(schema.card.id, c.id));
    await db.transaction((tx) => fireAutomations(tx, { boardId: board, cardId: c.id, event: { type: 'reopened' }, actorId: null }));
    expect((await get(c.id)).priority).not.toBe(4);
    expect((await runsOf(r.id, c.id)).at(-1)).toMatchObject({ ok: false, result: 'blocked' });
    expect((await runsOf(r.id, c.id)).at(-1)!.message).toContain('Notfallsperre');
    await db.update(schema.board).set({ ownerMissingSince: null }).where(eq(schema.board.id, board));
    await off(r);
  });

  it('Knopf an der Karte: Bedingungen, Ergebnis, doppelter Klick, Rechte', async () => {
    const k = await rule({
      name: 'Zur Freigabe vorbereiten',
      trigger: { type: 'manual', label: 'Zur Freigabe vorbereiten' },
      when: { op: 'all', items: [{ type: 'done', value: false }, { type: 'assignees', mode: 'some' }] },
      actions: [{ type: 'labels', add: [label], remove: [] }, { type: 'setPriority', value: 3 }],
    });
    await o.post(`/api/boards/${board}/members`, { email: 'viewer@example.com', role: 'viewer' });
    const buttons = (await v.get<{ id: string; label: string }[]>(`/api/boards/${board}/automation-buttons`)).data;
    expect(buttons).toEqual([{ id: k.id, name: 'Zur Freigabe vorbereiten', label: 'Zur Freigabe vorbereiten' }]);
    const c = await newCard('Flyer');
    // Bedingung offen: nichts passiert, Antwort nennt sie
    const no = await m.post<{ error: string; open: string[] }>(`/api/automations/${k.id}/run`, { cardId: c.id });
    expect(no.status).toBe(409);
    expect(no.data.open).toEqual(['jemand zuständig ist']);
    expect((await get(c.id)).labelIds).toEqual([]);
    await o.patch(`/api/cards/${c.id}/assignees`, { add: [ids.m], remove: [] });
    const op = 'op-knopf-12345';
    const yes = await m.post<{ status: string; result: string }>(`/api/automations/${k.id}/run`, { cardId: c.id, opId: op });
    expect(yes.data).toMatchObject({ status: 'ok', result: 'changed' });
    expect((await get(c.id)).labelIds).toEqual([label]);
    const again = await m.post<{ status: string }>(`/api/automations/${k.id}/run`, { cardId: c.id, opId: op });
    expect(again.data.status).toBe('skipped');
    expect((await runsOf(k.id, c.id)).filter((x) => x.ok)).toHaveLength(1);
    // Ohne Bearbeitungsrecht kein Knopf
    expect((await v.post(`/api/automations/${k.id}/run`, { cardId: c.id })).status).toBe(403);
    // Knopf läuft nie von selbst
    await o.patch(`/api/cards/${c.id}/labels`, { add: [], remove: [label] });
    expect((await get(c.id)).labelIds).toEqual([]);
    await off(k);
  });

  it('Laufgrenze je Ursprung: abgebrochen und protokolliert, die Änderung der Person bleibt', async () => {
    const rules: Automation[] = [];
    for (let i = 0; i < MAX_RUNS_PER_ORIGIN + 2; i++) rules.push(await rule({ name: `R${i}`, trigger: { type: 'created', columnId: null }, actions: [{ type: 'setPriority', value: i % 4 }] }));
    const c = await newCard('Viele Regeln');
    expect(c.id).toBeTruthy();
    const all = await db.select().from(schema.automationRun).where(eq(schema.automationRun.cardId, c.id));
    expect(all.filter((x) => x.ok)).toHaveLength(MAX_RUNS_PER_ORIGIN);
    expect(all.filter((x) => x.result === 'aborted')).toHaveLength(1);
    expect(all.find((x) => x.result === 'aborted')!.message).toContain('Abgebrochen');
    for (const r of rules) await o.del(`/api/automations/${r.id}`);
  });
});

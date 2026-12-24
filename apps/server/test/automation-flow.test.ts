import { beforeAll, expect, it } from 'vitest';
import type { Automation } from '@kaba/shared';
import { and, eq } from 'drizzle-orm';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';
import { db, schema } from '../src/db/index.js';
import { runAutomationJobs } from '../src/automation.js';
import { scanStartReached } from '../src/reminders.js';

type Card = { id: string; columnId: string; labelIds: string[]; priority: number; version: number };
type Snap = { columns: { id: string; title: string }[]; labels: { id: string; name: string }[]; cards: Card[] };
const DAY = 86_400_000;

/** Paket C Teil 1 (0.62): Startbereitschaft und Vorgänger (T11), Verweildauer, Inaktivität */
dbDescribe('Automationen 0.62: Abhängigkeiten, Verweildauer, Inaktivität', () => {
  let o: ReturnType<typeof client>;
  let boardId: string;
  let snap: Snap;
  const col = (t: string) => snap.columns.find((c) => c.title === t)!.id;
  const lab = (n: string) => snap.labels.find((l) => l.name === n)!.id;
  const refresh = async () => (snap = (await o.get<Snap>(`/api/boards/${boardId}`)).data);
  const card = async (id: string) => (await refresh(), snap.cards.find((c) => c.id === id)!);
  const labels = async (id: string) => (await card(id)).labelIds;
  const newCard = async (title: string, column = 'Eingang') => (await o.post<{ id: string }>(`/api/boards/${boardId}/cards`, { columnId: col(column), title })).data.id;
  const patch = async (id: string, body: Record<string, unknown>) => {
    const c = await card(id);
    const r = await o.patch(`/api/cards/${id}`, { ...body, expectedVersion: c.version });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
  };
  const okRuns = async (automationId: string, cardId: string) =>
    (await db.select().from(schema.automationRun).where(and(eq(schema.automationRun.automationId, automationId), eq(schema.automationRun.cardId, cardId)))).filter((r) => r.ok);
  const rule = async (body: Record<string, unknown>) => {
    const r = await o.post<Automation>(`/api/boards/${boardId}/automations`, { schemaVersion: 2, when: { op: 'all', items: [] }, ...body });
    expect(r.status, JSON.stringify(r.data)).toBe(201);
    return r.data;
  };
  const off = (a: Automation) => o.patch(`/api/automations/${a.id}`, { enabled: false });
  const recheckNow = (automationId: string, cardId: string) =>
    db
      .update(schema.automationJob)
      .set({ runAt: new Date(Date.now() - 1000) })
      .where(and(eq(schema.automationJob.automationId, automationId), eq(schema.automationJob.cardId, cardId), eq(schema.automationJob.kind, 'recheck')));

  beforeAll(async () => {
    await resetDatabase();
    const app = await makeApp();
    const owner = await createUser('owner@example.com', { first: true, name: 'Olga' });
    o = client(app, owner.cookie);
    boardId = (await o.post<{ id: string }>('/api/boards', { title: 'Abläufe', templateId: 'builtin:empty' })).data.id;
    await refresh();
    const names = ['Eingang', 'Prüfung', 'Erledigt'];
    for (const [i, c] of snap.columns.entries()) if (names[i]) await o.patch(`/api/columns/${c.id}`, { title: names[i] });
    for (const n of ['Übergabe', 'Startklar', 'Hängt', 'Ruht']) await o.post(`/api/boards/${boardId}/labels`, { name: n, color: 'green' });
    await refresh();
  });

  it('T11: Vorgänger erledigt ≠ startbereit; archiviert bleibt offen; wieder geöffnet; Start und Blockierung', async () => {
    const vorgaenger = await rule({ name: 'Übergabe', trigger: { type: 'predecessorsDone' }, actions: [{ type: 'labels', add: [lab('Übergabe')], remove: [] }] });
    const bereit = await rule({ name: 'Startklar', trigger: { type: 'ready' }, actions: [{ type: 'labels', add: [lab('Startklar')], remove: [] }] });
    const p1 = await newCard('P1');
    const p2 = await newCard('P2');
    const s = await newCard('Nachfolger');
    await o.put(`/api/cards/${s}/dependencies`, { ids: [p1, p2] });
    await patch(p1, { completed: true });
    expect(await labels(s)).toEqual([]);
    // archivierter, nicht erledigter Vorgänger bleibt offen
    await o.del(`/api/cards/${p2}`);
    expect(await labels(s)).toEqual([]);
    await o.post(`/api/cards/${p2}/restore`, {});
    await patch(p2, { completed: true });
    expect((await labels(s)).sort()).toEqual([lab('Übergabe'), lab('Startklar')].sort());
    expect(await okRuns(vorgaenger.id, s)).toHaveLength(1);
    expect(await okRuns(bereit.id, s)).toHaveLength(1);
    // wieder geöffnet und erneut erledigt: neuer Übergang
    await patch(p1, { completed: false });
    await patch(p1, { completed: true });
    expect(await okRuns(vorgaenger.id, s)).toHaveLength(2);
    expect(await okRuns(bereit.id, s)).toHaveLength(2);

    // Zukünftiger Start und Blockierung: Vorgänger erledigt, aber nicht startbereit
    const q = await newCard('Q');
    const t = await newCard('Später');
    await patch(t, { startAt: new Date(Date.now() + 2 * DAY).toISOString(), startHasTime: true });
    await o.patch(`/api/cards/${t}`, { blocked: true });
    await o.put(`/api/cards/${t}/dependencies`, { ids: [q] });
    await patch(q, { completed: true });
    expect(await labels(t)).toEqual([lab('Übergabe')]);
    await o.patch(`/api/cards/${t}`, { blocked: false });
    expect(await labels(t)).toEqual([lab('Übergabe')]);
    // Start erreicht (ohne weitere Änderung): Hintergrundprüfung macht sie startbereit
    await db.update(schema.card).set({ startAt: new Date(Date.now() - 60_000) }).where(eq(schema.card.id, t));
    await scanStartReached();
    expect((await labels(t)).sort()).toEqual([lab('Übergabe'), lab('Startklar')].sort());

    // Ohne Vorgänger: nie „alle erledigt“, nie startbereit
    const allein = await newCard('Ohne Vorgänger');
    await patch(allein, { completed: true });
    await patch(allein, { completed: false });
    expect(await labels(allein)).toEqual([]);
    await off(vorgaenger);
    await off(bereit);
  });

  it('T11: Zustandsregel „startbereit“ und Vorschau erklärt Vorgänger', async () => {
    const st = await rule({
      name: 'Bereit und offen',
      trigger: { type: 'stateMet' },
      when: { op: 'all', items: [{ type: 'ready', value: true }] },
      actions: [{ type: 'setPriority', value: 3 }],
    });
    const p = await newCard('Vorgänger X');
    const s = await newCard('Nachfolger X');
    await o.put(`/api/cards/${s}/dependencies`, { ids: [p] });
    const pv = await o.post<{ conditions: { note: string | null; ok: boolean }[] }>(`/api/boards/${boardId}/automations/preview`, {
      cardId: s,
      rule: { name: 'x', schemaVersion: 2, trigger: { type: 'stateMet' }, when: { op: 'all', items: [{ type: 'ready', value: true }, { type: 'predecessors', op: 'allDone' }] }, actions: [{ type: 'complete' }] },
    });
    expect(pv.data.conditions[0]).toMatchObject({ ok: false, note: 'Nicht startbereit: 0 von 1 Vorgängern erledigt' });
    expect(pv.data.conditions[1]).toMatchObject({ ok: false, note: '0 von 1 Vorgängern erledigt' });
    await patch(p, { completed: true });
    expect((await card(s)).priority).toBe(3);
    expect(await okRuns(st.id, s)).toHaveLength(1);
    await off(st);
  });

  it('Verweildauer: seit 3 Tagen in „Prüfung“ – letzter Eintritt zählt, erneutes Hineinschieben ist eine neue Phase', async () => {
    const haengt = await rule({
      name: 'Hängt in Prüfung',
      trigger: { type: 'stateMet' },
      when: {
        op: 'all',
        items: [
          { type: 'column', mode: 'in', columnIds: [col('Prüfung')] },
          { type: 'dwell', op: 'atLeast', minutes: 3 * 1440 },
        ],
      },
      actions: [{ type: 'labels', add: [lab('Hängt')], remove: [] }],
    });
    const id = await newCard('Prüfling');
    await o.post(`/api/cards/${id}/move`, { columnId: col('Prüfung'), beforeId: null, afterId: null });
    const [j] = await db.select().from(schema.automationJob).where(and(eq(schema.automationJob.automationId, haengt.id), eq(schema.automationJob.cardId, id)));
    expect(Math.abs(j!.runAt.getTime() - (Date.now() + 3 * DAY))).toBeLessThan(60_000);
    // drei Tage vergehen
    await db.update(schema.card).set({ columnEnteredAt: new Date(Date.now() - 3 * DAY - 60_000) }).where(eq(schema.card.id, id));
    await recheckNow(haengt.id, id);
    await runAutomationJobs();
    expect(await labels(id)).toEqual([lab('Hängt')]);
    await runAutomationJobs();
    expect(await okRuns(haengt.id, id)).toHaveLength(1);
    // heraus und wieder hinein: neue Phase, Uhr beginnt neu
    await o.post(`/api/cards/${id}/move`, { columnId: col('Eingang'), beforeId: null, afterId: null });
    await o.post(`/api/cards/${id}/move`, { columnId: col('Prüfung'), beforeId: null, afterId: null });
    await runAutomationJobs();
    expect(await okRuns(haengt.id, id)).toHaveLength(1);
    const entered = (await db.select({ at: schema.card.columnEnteredAt }).from(schema.card).where(eq(schema.card.id, id)))[0]!.at!;
    expect(Date.now() - entered.getTime()).toBeLessThan(60_000);
    await off(haengt);
  });

  it('Inaktivität: Automationen setzen die Uhr nicht zurück, Kommentar und Bearbeitung schon', async () => {
    const ruht = await rule({
      name: 'Ruht',
      trigger: { type: 'stateMet' },
      when: { op: 'all', items: [{ type: 'inactive', op: 'atLeast', minutes: 7 * 1440 }, { type: 'done', value: false }] },
      actions: [{ type: 'labels', add: [lab('Ruht')], remove: [] }, { type: 'setPriority', value: 1 }],
    });
    const id = await newCard('Liegt herum');
    const vorher = new Date(Date.now() - 8 * DAY);
    await db.update(schema.card).set({ lastActivityAt: vorher }).where(eq(schema.card.id, id));
    // Planung beim nächsten Abgleich (z. B. Regel neu gespeichert) – hier direkt die Neuprüfung fällig stellen
    await db
      .insert(schema.automationJob)
      .values({ automationId: ruht.id, cardId: id, kind: 'recheck', runAt: new Date(Date.now() - 1000) })
      .onConflictDoUpdate({ target: [schema.automationJob.automationId, schema.automationJob.cardId, schema.automationJob.kind], set: { runAt: new Date(Date.now() - 1000), status: 'pending' } });
    await runAutomationJobs();
    expect(await labels(id)).toEqual([lab('Ruht')]);
    const [after] = await db.select({ at: schema.card.lastActivityAt }).from(schema.card).where(eq(schema.card.id, id));
    expect(after!.at!.getTime()).toBe(vorher.getTime()); // Automation zählt nicht als Bearbeitung
    // Öffnen zählt nicht
    await o.get(`/api/cards/${id}`);
    expect((await db.select({ at: schema.card.lastActivityAt }).from(schema.card).where(eq(schema.card.id, id)))[0]!.at!.getTime()).toBe(vorher.getTime());
    // Kommentar zählt
    await o.post(`/api/cards/${id}/comments`, { body: 'Ich mache weiter.' });
    const [now] = await db.select({ at: schema.card.lastActivityAt }).from(schema.card).where(eq(schema.card.id, id));
    expect(Date.now() - now!.at!.getTime()).toBeLessThan(60_000);
    // neue Grenze in 7 Tagen geplant
    const [j] = await db.select().from(schema.automationJob).where(and(eq(schema.automationJob.automationId, ruht.id), eq(schema.automationJob.cardId, id)));
    expect(j!.runAt.getTime() - Date.now()).toBeGreaterThan(7 * DAY - 120_000);
    await off(ruht);
  });
});

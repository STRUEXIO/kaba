import { uiRegion } from '@kaba/shared';
import { trK } from './locale.js';
/*
 * Erinnerungen, Eskalationen und Übergaben – zentrale Planung und Ausführung (Bericht „Erinnerungen
 * und Übergaben“, T01–T03).
 *
 * - Regeln (reminder_rule) gehören zum Board (Standard), zur Karte oder zu einer Person.
 * - Für Zeitregeln (Frist, Start, fester Termin) plant `planCard` je Stufe eine Ausführung
 *   (reminder_run) mit eindeutigem Schlüssel aus Regel, Version, Karte, Bezug und Stufe. Ändert sich
 *   der Bezug (z. B. die Frist), entfallen die alten offenen Ausführungen; vergangene Zeitpunkte
 *   werden nie nachträglich gesendet (Z03).
 * - `runDue` beansprucht fällige Ausführungen atomar (FOR UPDATE SKIP LOCKED + Sperrfrist), prüft
 *   unmittelbar vorher Regel, Aufgabe, Bezug und Zugriff erneut und legt App-Meldungen in derselben
 *   Transaktion an (T02). Fehler: begrenzter Retry, danach „fehlgeschlagen“ mit Grund.
 */
import { and, eq, inArray, isNull, lte, sql as dsql } from 'drizzle-orm';
import {
  addLocalDays,
  workdayDate,
  localDateOf,
  inQuietHours,
  nextRepeat,
  notifyPrefsOf,
  offsetText,
  stageTime,
  triggerBase,
  zonedTime,
  type NotificationType,
  type ReminderEvent,
  type ReminderOffset,
  type ReminderRecipients,
  type ReminderStage,
} from '@kaba/shared';
import { config } from './config.js';
import { db, schema, type Tx } from './db/index.js';

type Q = Tx | typeof db;
type Rule = typeof schema.reminderRule.$inferSelect;
type Card = typeof schema.card.$inferSelect;

/** Zone der Regel: Board-/Kartenregeln die der Instanz, persönliche Regeln die gespeicherte */
export const ruleTz = (r: Pick<Rule, 'timeZone'>) => (r.timeZone === 'instance' || !r.timeZone ? config.timeZone : r.timeZone);

const TIME_TRIGGERS = ['due', 'start', 'fixed'] as const;
const isTimeRule = (r: Rule) => (TIME_TRIGGERS as readonly string[]).includes(r.trigger.type);

/** Grenze, ab der eine verpasste Ausführung nicht mehr nachgeholt wird (T02) */
const STALE_MS = 6 * 3600_000;
/** Kleine Toleranz beim Planen: „jetzt“ ist noch nicht vergangen */
const GRACE_MS = 60_000;

/** Wirksame Regeln einer Karte: Boardstandards (ohne überschriebene) + Kartenregeln + persönliche */
export async function rulesForCard(q: Q, card: Pick<Card, 'id' | 'boardId'>): Promise<Rule[]> {
  const rows = await q
    .select()
    .from(schema.reminderRule)
    .where(and(eq(schema.reminderRule.boardId, card.boardId), dsql`(${schema.reminderRule.cardId} is null or ${schema.reminderRule.cardId} = ${card.id})`));
  const overridden = new Set(rows.filter((r) => r.cardId === card.id && r.overridesRuleId).map((r) => r.overridesRuleId));
  return rows.filter((r) => !(r.scope === 'board' && overridden.has(r.id)));
}

/** Bezug einer Zeitregel für eine Karte; null = kein Termin (z. B. „Wartet auf Fälligkeitsdatum“) */
export function timeRef(rule: Rule, card: Card): { ref: string; base: ReturnType<typeof triggerBase> } | null {
  const tz = ruleTz(rule);
  const t = rule.trigger;
  if (t.type === 'due') {
    if (!card.dueAt) return null;
    return { ref: `v${rule.version}|due|${card.dueAt.toISOString()}|${card.dueHasTime ? 1 : 0}`, base: triggerBase('due', card.dueAt.toISOString(), card.dueHasTime, tz) };
  }
  if (t.type === 'start') {
    if (!card.startAt) return null;
    return {
      ref: `v${rule.version}|start|${card.startAt.toISOString()}|${card.startHasTime ? 1 : 0}`,
      base: triggerBase('start', card.startAt.toISOString(), card.startHasTime, tz),
    };
  }
  if (t.type === 'fixed') return { ref: `v${rule.version}|fixed|${t.date}T${t.time}`, base: { instant: zonedTime(t.date, t.time, tz), date: t.date } };
  return null;
}

export function waitingState(rule: Rule, card: Card): string | null {
  if (!rule.enabled) return trK("Pausiert");
  if (card.archivedAt) return trK("Aufgabe archiviert");
  if (rule.onlyOpen && card.completedAt && rule.trigger.type !== 'event') return trK("Aufgabe erledigt");
  if (rule.trigger.type === 'due' && !card.dueAt) return trK("Wartet auf Fälligkeitsdatum");
  if (rule.trigger.type === 'start' && !card.startAt) return trK("Wartet auf Startdatum");
  return null;
}

const runKey = (rule: Rule, cardId: string, ref: string, stage: number, occ = 0) => `${rule.id}:${cardId}:${ref}:${stage}:${occ}`;

/**
 * Zeitregeln einer Karte (neu) planen: veraltete offene Ausführungen entfallen, neue Zeitpunkte in
 * der Vergangenheit werden als „bereits vergangen“ festgehalten statt gesendet.
 */
export async function planCard(tx: Tx, cardId: string, now = new Date()): Promise<void> {
  const [card] = await tx.select().from(schema.card).where(eq(schema.card.id, cardId));
  if (!card) return;
  const effective = await rulesForCard(tx, card);
  const rules = effective.filter(isTimeRule);
  const all = await tx
    .select({ id: schema.reminderRule.id })
    .from(schema.reminderRule)
    .where(and(eq(schema.reminderRule.boardId, card.boardId), dsql`(${schema.reminderRule.cardId} is null or ${schema.reminderRule.cardId} = ${card.id})`));
  const active = new Set(effective.map((r) => r.id));
  // Überschriebene oder gelöschte Regeln: offene Ausführungen dieser Karte entfallen
  const inactive = all.map((r) => r.id).filter((id) => !active.has(id));
  if (inactive.length) await cancelPending(tx, { cardId, ruleIds: inactive }, trK("Regel gilt für diese Karte nicht mehr"));
  for (const rule of rules) await planRuleForCard(tx, rule, card, now);
}

async function cancelPending(tx: Tx, where: { cardId?: string; ruleIds?: string[]; ruleId?: string; exceptRef?: string }, reason: string) {
  const conds = [eq(schema.reminderRun.status, 'pending')];
  if (where.cardId) conds.push(eq(schema.reminderRun.cardId, where.cardId));
  if (where.ruleId) conds.push(eq(schema.reminderRun.ruleId, where.ruleId));
  if (where.ruleIds) conds.push(inArray(schema.reminderRun.ruleId, where.ruleIds));
  if (where.exceptRef) conds.push(dsql`${schema.reminderRun.ref} <> ${where.exceptRef}`);
  await tx.update(schema.reminderRun).set({ status: 'cancelled', result: reason, finishedAt: new Date() }).where(and(...conds));
}

async function planRuleForCard(tx: Tx, rule: Rule, card: Card, now: Date) {
  const state = waitingState(rule, card);
  const tr = state ? null : timeRef(rule, card);
  if (!tr) {
    await cancelPending(tx, { cardId: card.id, ruleId: rule.id }, state ?? trK("Kein Termin"));
    return;
  }
  await cancelPending(tx, { cardId: card.id, ruleId: rule.id, exceptRef: tr.ref }, trK("Termin oder Regel geändert – neu geplant"));
  const tz = ruleTz(rule);
  for (let i = 0; i < rule.stages.length; i++) {
    const at = stageTime(rule.stages[i]!.offset, tr.base, tz);
    const key = runKey(rule, card.id, tr.ref, i);
    let status: 'pending' | 'done' | 'skipped' = 'pending';
    let result: string | null = null;
    if (rule.legacy && i === 0 && card.dueReminderSentAt) {
      status = 'done';
      result = trK("Bereits durch die bisherige 24-Stunden-Erinnerung versendet");
    } else if (at.getTime() < now.getTime() - GRACE_MS) {
      status = 'skipped';
      result = trK("Zeitpunkt bereits vergangen");
    }
    await tx
      .insert(schema.reminderRun)
      .values({ ruleId: rule.id, cardId: card.id, stage: i, ref: tr.ref, runKey: key, dueAt: at, status, result, finishedAt: status === 'pending' ? null : now })
      // Zuvor entfallen (z. B. Kartenausnahme zurückgesetzt): wieder aufnehmen
      .onConflictDoUpdate({
        target: schema.reminderRun.runKey,
        set: { status, result, finishedAt: status === 'pending' ? null : now, lockedUntil: null },
        setWhere: dsql`${schema.reminderRun.status} = 'cancelled'`,
      });
  }
}

/** Eine Regel für alle betroffenen Karten planen (nach Anlage oder Änderung) */
export async function planRule(ruleId: string, now = new Date()): Promise<void> {
  await db.transaction(async (tx) => {
    const [rule] = await tx.select().from(schema.reminderRule).where(eq(schema.reminderRule.id, ruleId)).for('update');
    if (!rule) return;
    // Andere Versionen dieser Regel: offene Ausführungen entfallen
    await tx
      .update(schema.reminderRun)
      .set({ status: 'cancelled', result: trK("Regel geändert – neu geplant"), finishedAt: now })
      .where(and(eq(schema.reminderRun.ruleId, rule.id), eq(schema.reminderRun.status, 'pending'), dsql`${schema.reminderRun.ref} not like ${`v${rule.version}|%`}`));
    if (isTimeRule(rule)) {
      const t = rule.trigger.type;
      const cards = rule.cardId
        ? await tx.select().from(schema.card).where(eq(schema.card.id, rule.cardId))
        : await tx
            .select()
            .from(schema.card)
            .where(
              and(
                eq(schema.card.boardId, rule.boardId),
                isNull(schema.card.archivedAt),
                t === 'due' ? dsql`${schema.card.dueAt} is not null` : t === 'start' ? dsql`${schema.card.startAt} is not null` : dsql`true`,
                rule.onlyOpen ? isNull(schema.card.completedAt) : dsql`true`,
              ),
            );
      for (const card of cards) {
        // Boardstandard, den diese Karte überschreibt, gilt hier nicht
        if (!rule.cardId) {
          const [ov] = await tx
            .select({ id: schema.reminderRule.id })
            .from(schema.reminderRule)
            .where(and(eq(schema.reminderRule.cardId, card.id), eq(schema.reminderRule.overridesRuleId, rule.id)));
          if (ov) continue;
        }
        await planRuleForCard(tx, rule, card, now);
      }
    }
    await tx.update(schema.reminderRule).set({ plannedVersion: rule.version }).where(eq(schema.reminderRule.id, rule.id));
  });
}

/** Regeln, deren aktuelle Version noch nicht geplant ist (z. B. nach der Migration) */
export async function ensurePlanned(now = new Date()): Promise<void> {
  const rows = await db
    .select({ id: schema.reminderRule.id })
    .from(schema.reminderRule)
    .where(dsql`${schema.reminderRule.plannedVersion} < ${schema.reminderRule.version}`)
    .limit(200);
  for (const r of rows) await planRule(r.id, now);
}

/* ---------- Empfänger ---------- */

/**
 * Empfänger zum Zeitpunkt der Ausführung (E01, E03): dynamische Rollen, feste Personen und Gruppen;
 * nur Personen mit Boardzugriff, je Person nur einmal.
 */
export async function resolveRecipients(q: Q, rule: Rule, card: Card, r: ReminderRecipients, actorId: string | null = null): Promise<string[]> {
  const ids = new Set<string>();
  if (rule.scope === 'personal') {
    if (rule.ownerId) ids.add(rule.ownerId);
  } else {
    if (r.assignees) {
      for (const a of await q.select({ id: schema.cardAssignee.userId }).from(schema.cardAssignee).where(eq(schema.cardAssignee.cardId, card.id))) ids.add(a.id);
    }
    if (r.owner && card.ownerId) ids.add(card.ownerId);
    if (r.watchers) {
      for (const w of await q.select({ id: schema.cardWatcher.userId }).from(schema.cardWatcher).where(eq(schema.cardWatcher.cardId, card.id))) ids.add(w.id);
    }
    if (r.me && rule.createdBy) ids.add(rule.createdBy);
    for (const u of r.users) ids.add(u);
    if (r.groups.length) {
      // Gruppen des Teams dieses Boards; nur aktive Teammitglieder (Teams N01)
      const members = await q
        .select({ id: schema.groupMember.userId })
        .from(schema.groupMember)
        .innerJoin(schema.teamGroup, eq(schema.teamGroup.id, schema.groupMember.groupId))
        .innerJoin(schema.board, and(eq(schema.board.id, card.boardId), eq(schema.board.teamId, schema.teamGroup.teamId)))
        .innerJoin(schema.teamMember, and(eq(schema.teamMember.teamId, schema.teamGroup.teamId), eq(schema.teamMember.userId, schema.groupMember.userId)))
        .where(inArray(schema.groupMember.groupId, r.groups));
      for (const m of members) ids.add(m.id);
    }
    if (actorId && !rule.includeActor) ids.delete(actorId);
  }
  if (!ids.size) return [];
  const allowed = await q
    .select({ id: schema.boardAccess.userId })
    .from(schema.boardAccess)
    .where(and(eq(schema.boardAccess.boardId, card.boardId), inArray(schema.boardAccess.userId, [...ids])));
  return allowed.map((a) => a.id);
}

/* ---------- Ausführung ---------- */

function defaultText(rule: Rule, stage: ReminderStage, card: Card, columnName?: string): string {
  const when = offsetText(rule.trigger, stage.offset, columnName);
  if (rule.trigger.type === 'ready') return trK("Kann beginnen: alle Vorgänger sind erledigt.");
  if (rule.trigger.type === 'due' && card.dueAt) {
    const due = card.dueHasTime
      ? card.dueAt.toLocaleString(uiRegion(), { timeZone: ruleTz(rule), dateStyle: 'medium', timeStyle: 'short' })
      : card.dueAt.toLocaleDateString(uiRegion(), { timeZone: 'UTC', dateStyle: 'medium' });
    return trK("{0} · fällig {1}", when, due);
  }
  return when;
}

/** App-Meldungen einer Ausführung anlegen; Kanäle der Regel und überlappende Regeln berücksichtigen */
async function deliver(tx: Tx, run: typeof schema.reminderRun.$inferSelect, rule: Rule, card: Card, users: string[], type: NotificationType): Promise<number> {
  const stage = rule.stages[run.stage]!;
  const text = stage.text?.trim() || defaultText(rule, stage, card);
  const now = new Date();
  const rows = await tx
    .insert(schema.notification)
    .values(
      users.map((userId) => ({
        userId,
        type,
        boardId: card.boardId,
        cardId: card.id,
        actorId: null,
        text,
        runId: run.id,
        // Regel ohne E-Mail bzw. Push: diesen Weg als erledigt markieren
        emailedAt: rule.channels.email ? null : now,
        pushedAt: rule.channels.push ? null : now,
        dedupeKey: `${card.id}:${rule.trigger.type}:${run.dueAt.toISOString()}:${text}`,
      })),
    )
    .onConflictDoNothing()
    .returning({ id: schema.notification.id });
  for (const r of rows) await tx.execute(dsql`select pg_notify('kaba_notify', ${String(r.id)})`);
  return rows.length;
}

/** Prüft eine fällige Ausführung erneut und gibt den Grund zurück, falls sie entfällt */
async function staleReason(tx: Tx, run: typeof schema.reminderRun.$inferSelect, rule: Rule | undefined, card: Card | undefined, now: Date): Promise<string | null> {
  if (!rule) return trK("Regel entfernt");
  if (!card) return trK("Aufgabe entfernt");
  if (!rule.enabled) return trK("Regel pausiert");
  if (!run.ref.startsWith(`v${rule.version}|`)) return trK("Regel geändert");
  const active = await rulesForCard(tx, card);
  if (!active.some((r) => r.id === rule.id)) return trK("Regel gilt für diese Karte nicht mehr");
  const w = waitingState(rule, card);
  if (w) return w;
  if (isTimeRule(rule)) {
    const tr = timeRef(rule, card);
    if (!tr || tr.ref !== run.ref) return trK("Termin geändert");
  }
  const t = rule.trigger;
  const parts = run.ref.split('|');
  if (t.type === 'column' && (card.columnId !== parts[2] || String(card.columnEnteredAt?.getTime() ?? '') !== parts[3])) {
    return trK("Karte liegt nicht mehr in der Spalte");
  }
  if (t.type === 'event') {
    const holds: Record<ReminderEvent, boolean> = {
      completed: !!card.completedAt,
      reopened: !card.completedAt,
      blocked: card.blocked,
      unblocked: !card.blocked,
      assigned: true,
    };
    if (!holds[t.event]) return trK("Bedingung trifft nicht mehr zu");
  }
  if (t.type === 'ready' && (!card.readySince || String(card.readyPhase) !== parts[2])) return trK("Übergabe wieder blockiert");
  if (now.getTime() - run.dueAt.getTime() > STALE_MS) return trK("Verpasst (Server war nicht erreichbar) – nicht nachträglich gesendet");
  return null;
}

/** Fällige Ausführungen abarbeiten; mehrere Server dürfen parallel laufen */
export async function runDue(now = new Date(), limit = 100): Promise<number> {
  const claimed = (await db.execute(dsql`
    update reminder_run set locked_until = ${new Date(now.getTime() + 120_000).toISOString()}, attempts = attempts + 1
    where id in (
      select id from reminder_run
      where status = 'pending' and due_at <= ${now.toISOString()} and (locked_until is null or locked_until < ${now.toISOString()})
      order by due_at limit ${limit}
      for update skip locked)
    returning id`)) as unknown as { id: number }[];
  let done = 0;
  for (const { id } of claimed) {
    try {
      await db.transaction(async (tx) => {
        const [run] = await tx.select().from(schema.reminderRun).where(eq(schema.reminderRun.id, Number(id))).for('update');
        if (!run || run.status !== 'pending') return;
        const [rule] = await tx.select().from(schema.reminderRule).where(eq(schema.reminderRule.id, run.ruleId));
        const [card] = await tx.select().from(schema.card).where(eq(schema.card.id, run.cardId));
        const reason = await staleReason(tx, run, rule, card, now);
        if (reason) {
          await tx
            .update(schema.reminderRun)
            .set({ status: reason.startsWith('Verpasst') ? 'skipped' : 'cancelled', result: reason, finishedAt: now })
            .where(eq(schema.reminderRun.id, run.id));
        } else {
          const stage = rule!.stages[run.stage];
          if (!stage) {
            await tx.update(schema.reminderRun).set({ status: 'cancelled', result: trK("Stufe entfernt"), finishedAt: now }).where(eq(schema.reminderRun.id, run.id));
            return;
          }
          const users = await resolveRecipients(tx, rule!, card!, stage.recipients, run.actorId);
          const n = users.length ? await deliver(tx, run, rule!, card!, users, rule!.trigger.type === 'ready' ? 'handover' : 'reminder') : 0;
          await tx
            .update(schema.reminderRun)
            .set({
              status: 'done',
              result: users.length ? trK("In der App an {0}{1}", users.length === 1 ? trK("1 Person") : trK("{0} Personen", users.length), n < users.length ? (" " + trK("({0} schon durch eine andere Regel erinnert)", users.length - n)) : '') : trK("Derzeit keine berechtigten Empfänger"),
              finishedAt: now,
            })
            .where(eq(schema.reminderRun.id, run.id));
          // Wiederholung: nächste Meldung ab jetzt (verpasste Wiederholungen werden nicht nachgeholt, Z04)
          if (stage.repeat) {
            const next = nextRepeat(stage.repeat, new Date(Math.max(now.getTime(), run.dueAt.getTime())), run.occurrence + 1, ruleTz(rule!));
            if (next) {
              await tx
                .insert(schema.reminderRun)
                .values({
                  ruleId: run.ruleId,
                  cardId: run.cardId,
                  stage: run.stage,
                  occurrence: run.occurrence + 1,
                  ref: run.ref,
                  runKey: runKey(rule!, run.cardId, run.ref, run.stage, run.occurrence + 1),
                  dueAt: next,
                })
                .onConflictDoNothing();
            }
          }
          done++;
        }
      });
    } catch (err) {
      // Begrenzter Retry: nach 5 Versuchen endgültig fehlgeschlagen
      const [r] = await db.select({ attempts: schema.reminderRun.attempts }).from(schema.reminderRun).where(eq(schema.reminderRun.id, Number(id)));
      const final = (r?.attempts ?? 0) >= 5;
      await db
        .update(schema.reminderRun)
        .set(
          final
            ? { status: 'failed', result: trK("Fehler: {0}", (err as Error).message.slice(0, 200)), finishedAt: now }
            : { lockedUntil: new Date(now.getTime() + 60_000 * 2 ** (r?.attempts ?? 1)), result: trK("Neuer Versuch nach Fehler: {0}", (err as Error).message.slice(0, 120)) },
        )
        .where(eq(schema.reminderRun.id, Number(id)));
      console.error(trK("Erinnerung"), id, err);
    }
  }
  return done;
}

/* ---------- Push nach den Ruhezeiten (K01, K02) ---------- */

/** Ende der Ruhezeit einer Person (in 15-Minuten-Schritten gesucht, höchstens 3 Tage) */
export function quietEnd(prefs: ReturnType<typeof notifyPrefsOf>, from: Date): Date {
  let t = new Date(Math.ceil(from.getTime() / 900_000) * 900_000);
  for (let i = 0; i < 3 * 96 && inQuietHours(prefs, t, config.timeZone); i++) t = new Date(t.getTime() + 900_000);
  return t;
}

/**
 * Aufgeschobene Push-Meldungen nach den Ruhezeiten: vorher prüfen, ob sie noch gelten (Aufgabe offen,
 * ungelesen). Mehrere Meldungen einer Person werden zu einer zusammengefasst.
 */
export async function dispatchDeferredPushes(now = new Date()): Promise<number> {
  const due = await db
    .update(schema.notification)
    .set({ pushedAt: now })
    .where(
      and(
        dsql`${schema.notification.pushAfter} is not null`,
        isNull(schema.notification.pushedAt),
        lte(schema.notification.pushAfter, now),
      ),
    )
    .returning();
  if (!due.length) return 0;
  // Erst jetzt entscheiden: Zugriff, Kanalwahl, Regel, Relevanz (F01); Sammel-Push nur aus gültigen Meldungen
  const { deferredPushRows, sendDeferredBundle } = await import('./deliver.js');
  const byUser = await deferredPushRows(
    due.map((n) => n.id),
    now,
  );
  let sent = 0;
  for (const [userId, list] of byUser) {
    await sendDeferredBundle(userId, list);
    sent++;
  }
  return sent;
}

let ticking = false;
/** Hintergrundtakt (alle 30 Sekunden): planen, ausführen, aufgeschobene Pushs */
export async function reminderTick(): Promise<void> {
  if (ticking) return;
  ticking = true;
  try {
    await ensurePlanned();
    await scanStartReached();
    await runDue();
    // 0.61: Zeitjobs der Automationen (Start/Frist erreicht, Neuprüfung zeitabhängiger Zustände)
    const { runAutomationJobs } = await import('./automation.js');
    await runAutomationJobs();
    // 0.66: Kalenderserien weiterführen
    const { runSeriesPlanner } = await import('./series.js');
    await runSeriesPlanner();
    await dispatchDeferredPushes();
  } finally {
    ticking = false;
  }
}

/** Neue Boards erhalten wie bisher die Erinnerung 24 Stunden vor Fälligkeit – als sichtbaren Boardstandard */
export async function createDefaultRules(tx: Tx, boardId: string, actorId: string | null): Promise<void> {
  await tx.insert(schema.reminderRule).values({
    boardId,
    scope: 'board',
    name: trK("24 Stunden vor Fälligkeit"),
    trigger: { type: 'due' },
    stages: [{ offset: { mode: 'duration', minutes: -1440 }, recipients: { assignees: true, users: [], groups: [] } }],
    channels: { email: true, push: true },
    onlyOpen: true,
    timeZone: 'instance',
    createdBy: actorId,
  });
}

/* ---------- Ereignisse: Spaltenwechsel, Aufgabenereignisse, Übergaben ---------- */

export type ReminderFire = { type: 'column'; columnId: string } | { type: 'event'; event: ReminderEvent } | { type: 'ready' };

function eventTime(o: ReminderOffset, base: Date, tz: string): Date {
  if (o.mode === 'duration') return new Date(base.getTime() + Math.max(0, o.minutes) * 60_000);
  if (o.mode === 'calendar') return zonedTime(addLocalDays(localDateOf(base, tz), Math.max(0, o.days)), o.time, tz);
  if (o.mode === 'workdays') return zonedTime(workdayDate(localDateOf(base, tz), { ...o, days: Math.max(0, o.days) }), o.time, tz);
  return base;
}

/**
 * Ein Ereignis an der Karte: passende Regeln planen ihre Stufen ab jetzt. Bedingungen (noch in der
 * Spalte, noch startbereit …) prüft die Ausführung unmittelbar vor dem Senden erneut (P07).
 */
export async function fireReminderEvent(tx: Tx, cardId: string, fire: ReminderFire, actorId: string | null, now = new Date()): Promise<void> {
  let [card] = await tx.select().from(schema.card).where(eq(schema.card.id, cardId));
  if (!card) return;
  if (fire.type === 'column') {
    // Eintritt festhalten: ein erneuter Eintritt ist ein neues Ereignis
    [card] = await tx.update(schema.card).set({ columnEnteredAt: now }).where(eq(schema.card.id, cardId)).returning();
    if (!card) return;
  }
  const rules = (await rulesForCard(tx, card)).filter(
    (r) =>
      r.enabled &&
      r.trigger.type === fire.type &&
      (fire.type !== 'column' || (r.trigger.type === 'column' && r.trigger.columnId === fire.columnId)) &&
      (fire.type !== 'event' || (r.trigger.type === 'event' && r.trigger.event === fire.event)),
  );
  for (const rule of rules) {
    if (rule.onlyOpen && card.completedAt && !(fire.type === 'event' && fire.event === 'completed')) continue;
    const tz = ruleTz(rule);
    const ref =
      fire.type === 'column'
        ? `v${rule.version}|col|${fire.columnId}|${card.columnEnteredAt!.getTime()}`
        : fire.type === 'event'
          ? `v${rule.version}|ev|${fire.event}|${now.getTime()}`
          : `v${rule.version}|ready|${card.readyPhase}`;
    let base = now;
    // Start ohne Uhrzeit: bereit ab Tagesbeginn, gemeldet frühestens um 09:00 (A01)
    if (fire.type === 'ready' && card.startAt && !card.startHasTime) {
      const nine = zonedTime(card.startAt.toISOString().slice(0, 10), '09:00', tz);
      if (nine > base) base = nine;
    }
    for (let i = 0; i < rule.stages.length; i++) {
      await tx
        .insert(schema.reminderRun)
        .values({ ruleId: rule.id, cardId, stage: i, ref, runKey: runKey(rule, cardId, ref, i), dueAt: eventTime(rule.stages[i]!.offset, base, tz), actorId })
        .onConflictDoNothing();
    }
  }
  if (rules.length) kickReminders();
}

/** Ereignisse aus Automationen bzw. Kartenänderungen übersetzen */
export async function reminderFromAutomation(tx: Tx, cardId: string, event: { type: string; toColumnId?: string; columnId?: string }, actorId: string | null) {
  if (event.type === 'moved' && event.toColumnId) await fireReminderEvent(tx, cardId, { type: 'column', columnId: event.toColumnId }, actorId);
  else if (event.type === 'created' && event.columnId) await fireReminderEvent(tx, cardId, { type: 'column', columnId: event.columnId }, actorId);
  else if (event.type === 'completed') await fireReminderEvent(tx, cardId, { type: 'event', event: 'completed' }, actorId);
}

/**
 * Startbereitschaft (A01–A03): offen, nicht archiviert, nicht blockiert, mindestens ein
 * erforderlicher Vorgänger und alle erledigt (archiviert ≠ erledigt), Start erreicht. Nur der
 * Übergang nicht bereit → bereit löst eine Übergabe aus, einmal je Phase. Die Kartenzeile wird
 * gesperrt, damit zwei gleichzeitig erledigte Vorgänger genau eine Übergabe erzeugen (P06).
 */
export async function recheckReadiness(tx: Tx, cardIds: string[], actorId: string | null = null, now = new Date()): Promise<void> {
  for (const id of [...new Set(cardIds)].sort()) {
    const [card] = await tx.select().from(schema.card).where(eq(schema.card.id, id)).for('update');
    if (!card) continue;
    const deps = (await tx.execute(dsql`
      select d.depends_on_id, c.completed_at from card_dependency d join card c on c.id = d.depends_on_id where d.card_id = ${id}`)) as unknown as {
      depends_on_id: string;
      completed_at: Date | null;
    }[];
    let startOk = true;
    if (card.startAt) {
      const begin = card.startHasTime ? card.startAt : zonedTime(card.startAt.toISOString().slice(0, 10), '00:00', config.timeZone);
      startOk = begin.getTime() <= now.getTime();
    }
    const ready = !card.completedAt && !card.archivedAt && !card.blocked && deps.length > 0 && deps.every((d) => !!d.completed_at) && startOk;
    if (ready && !card.readySince) {
      await tx.update(schema.card).set({ readySince: now, readyPhase: card.readyPhase + 1 }).where(eq(schema.card.id, id));
      await fireReminderEvent(tx, id, { type: 'ready' }, actorId, now);
      // 0.62: Automationen „wird startbereit“ – dasselbe Prädikat und derselbe Übergang wie die Übergabe
      const { fireAutomations, evaluateStateRules } = await import('./automation.js');
      await fireAutomations(tx, { boardId: card.boardId, cardId: id, event: { type: 'ready' }, actorId });
      await evaluateStateRules(tx, { boardId: card.boardId, cardId: id, actorId });
    } else if (!ready && card.readySince) {
      await tx.update(schema.card).set({ readySince: null }).where(eq(schema.card.id, id));
      const { evaluateStateRules } = await import('./automation.js');
      await evaluateStateRules(tx, { boardId: card.boardId, cardId: id, actorId });
    }
  }
}

/** Nach jeder Kartenänderung: Bereitschaft dieser Karte und ihrer Folgeaufgaben, Zeitregeln neu planen */
export async function afterCardChange(tx: Tx, cardId: string, actorId: string | null = null): Promise<void> {
  const dependents = await tx.select({ id: schema.cardDependency.cardId }).from(schema.cardDependency).where(eq(schema.cardDependency.dependsOnId, cardId));
  await recheckReadiness(tx, [cardId, ...dependents.map((d) => d.id)], actorId);
  await planCard(tx, cardId);
}

/** Starttermine, die inzwischen erreicht sind (Bereitschaft ohne weitere Änderung, A02) */
export async function scanStartReached(now = new Date()): Promise<void> {
  const rows = (await db.execute(dsql`
    select c.id from card c
    where c.ready_since is null and c.completed_at is null and c.archived_at is null and not c.blocked
      and c.start_at is not null and c.start_at <= ${now.toISOString()} and c.start_at > ${new Date(now.getTime() - 3 * 86400_000).toISOString()}
      and exists (select 1 from card_dependency d where d.card_id = c.id)
    limit 200`)) as unknown as { id: string }[];
  for (const r of rows) await db.transaction((tx) => recheckReadiness(tx, [r.id], null, now));
}

let kickTimer: ReturnType<typeof setTimeout> | null = null;
/** Sofortige Ereignisregeln zeitnah ausführen (nach dem Commit, gebündelt) */
export function kickReminders() {
  if (kickTimer || process.env.VITEST) return;
  kickTimer = setTimeout(() => {
    kickTimer = null;
    void reminderTick().catch((e) => console.error(trK("Erinnerungen"), e));
  }, 1500);
}

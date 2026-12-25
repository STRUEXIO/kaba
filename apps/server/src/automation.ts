import { trK } from './locale.js';
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lte, sql as dsql } from 'drizzle-orm';
import {
  AUTOMATION_JOB_TOLERANCE_MIN,
  allDayIso,
  cardDate,
  computeSetDate,
  computeShiftDate,
  dateReachedAt,
  triggerCardDate,
  groupHasTimePredicate,
  nextRepeatAt,
  nextTimeBoundary,
  startAfterDueAnyZone,
  describeAction,
  evaluateGroup,
  normalizeFieldValue,
  fileKindOf,
  keyBetween,
  localDateKey,
  ruleProblems,
  ruleWhen,
  triggerMatches,
  type AutomationAction,
  type AutomationCardState,
  type AutomationFactsSnapshot,
  type CustomField,
  type DescribeContext,
  type FiredEvent,
  type RuleRefs,
  type NotifyRecipients,
  type AutomationPredicate,
  type PredicateResult,
  decimalCalc,
  FORMULA_PRECISION,
  roundDecimal,
} from '@kaba/shared';
import { config } from './config.js';
import { db, schema, type Tx } from './db/index.js';
import { addWatchers, logActivity, notify } from './collab.js';
import { assertGates, GateError, withPeople } from './gates.js';
import { assignSequences, expireApprovals, recomputeFormulas } from './approvals.js';

/*
 * Automationen: „Wenn … (unter Bedingungen) dann …“ pro Board.
 * - Laufen serverseitig in derselben Transaktion wie die auslösende Änderung, je Regel in einem
 *   Savepoint: Scheitert eine Regel, bleibt die Änderung der Person erhalten (Fehler steht an der Regel).
 * - Folgen (z. B. „verschieben“ löst „kommt in Spalte“ aus) laufen bis Tiefe 3; jede Regel höchstens
 *   einmal pro Kette – keine Endlosschleifen.
 * - 0.59: Neue Auslöser (Label, Spalte verlassen, wieder geöffnet, Feld, Datei) entstehen aus dem
 *   Vorher/Nachher-Abgleich (`detectChanges`, gerufen aus `emitCard`) – damit erzeugt jeder Schreibweg
 *   (Web, App, Formular, Import, Offline, andere Regeln) dieselben Ereignisse, und erneutes Speichern
 *   desselben Werts erzeugt keines. Bisherige Auslöser kommen weiter direkt aus den Routen.
 */

export type { FiredEvent };

const MAX_DEPTH = 3;

interface Ctx {
  tx: Tx;
  boardId: string;
  actorId: string | null;
  chain: Set<string>;
  depth: number;
  /** Verweise und Namen des Boards – einmal je Kette geladen */
  refs?: RuleRefs;
  names?: DescribeContext;
  /** 0.61: Zeitpunkt des Auslösers (Zeitjobs: geplanter Zeitpunkt) */
  eventAt?: Date;
  /** 0.63: Grund, warum das Board nichts ausführen darf (Notfallsperre, archiviert); '' = frei */
  boardBlocked?: string;
}

/** 0.63: Höchstzahl an Regelläufen je Ursprung (Transaktion und Karte) */
export const MAX_RUNS_PER_ORIGIN = 30;
const budgets = new WeakMap<object, Map<string, { n: number; logged: boolean }>>();
function budgetOf(tx: object, cardId: string) {
  const m = budgets.get(tx) ?? budgets.set(tx, new Map()).get(tx)!;
  return m.get(cardId) ?? m.set(cardId, { n: 0, logged: false }).get(cardId)!;
}

export async function boardBlocked(tx: Tx, boardId: string): Promise<string> {
  const [b] = await tx.select({ archivedAt: schema.board.archivedAt, lock: schema.board.ownerMissingSince }).from(schema.board).where(eq(schema.board.id, boardId));
  if (!b) return trK("Das Board gibt es nicht mehr.");
  if (b.lock) return trK("Board gesperrt (Notfallsperre) – Regeln führen nichts aus, bis ein neuer Besitzer bestimmt ist.");
  if (b.archivedAt) return trK("Board archiviert – Regeln führen nichts aus.");
  return '';
}

/** 0.61: Zeitzone einer Regel */
export const ruleTimeZone = (a: { timeZone?: string | null }) => a.timeZone || config.timeZone;
/** Kartenstand für eine Regel: Bedingungen rechnen in deren Zeitzone */
const forRule = <T extends AutomationCardState>(s: T, a: { timeZone?: string | null }): T => ({ ...s, timeZone: ruleTimeZone(a) });


/** Zeilensperre bis zum Ende der Transaktion (wie der Karten-PATCH) */
export async function lockCard(tx: Tx, cardId: string): Promise<void> {
  await tx.execute(dsql`select 1 from ${schema.card} where ${schema.card.id} = ${cardId} for update`);
}

async function loadCard(tx: Tx, cardId: string) {
  const [card] = await tx.select().from(schema.card).where(eq(schema.card.id, cardId));
  if (!card) return null;
  const labels = (await tx.select({ id: schema.cardLabel.labelId }).from(schema.cardLabel).where(eq(schema.cardLabel.cardId, cardId))).map((l) => l.id);
  return { ...card, labelIds: labels };
}

type FieldRow = Pick<CustomField, 'id' | 'name' | 'type' | 'options'>;

export async function boardFields(tx: Tx | typeof db, boardId: string): Promise<Map<string, FieldRow>> {
  const rows = await tx
    .select({ id: schema.customField.id, name: schema.customField.name, type: schema.customField.type, options: schema.customField.options })
    .from(schema.customField)
    .where(eq(schema.customField.boardId, boardId));
  return new Map(rows.map((f) => [f.id, f]));
}

/** Verweise eines Boards für `ruleProblems` */
export async function boardRefs(tx: Tx | typeof db, boardId: string): Promise<RuleRefs> {
  const [cols, labels, members, fields] = await Promise.all([
    tx.select({ id: schema.column.id }).from(schema.column).where(eq(schema.column.boardId, boardId)),
    tx.select({ id: schema.label.id }).from(schema.label).where(eq(schema.label.boardId, boardId)),
    tx.select({ id: schema.boardAccess.userId }).from(schema.boardAccess).where(eq(schema.boardAccess.boardId, boardId)),
    boardFields(tx, boardId),
  ]);
  const groups = await tx
    .select({ id: schema.teamGroup.id })
    .from(schema.teamGroup)
    .innerJoin(schema.board, and(eq(schema.board.id, boardId), eq(schema.board.teamId, schema.teamGroup.teamId)));
  return { columns: new Set(cols.map((x) => x.id)), labels: new Set(labels.map((x) => x.id)), members: new Set(members.map((x) => x.id)), fields, groups: new Set(groups.map((g) => g.id)) };
}

/** Veröffentlichte, fertige Dateien einer Karte (keine Kommentarentwürfe, nichts in Verarbeitung) */
async function cardFiles(tx: Tx | typeof db, cardId: string) {
  const rows = await tx
    .select({ id: schema.attachment.id, mime: schema.attachment.mime, commentId: schema.attachment.commentId })
    .from(schema.attachment)
    .where(and(eq(schema.attachment.cardId, cardId), eq(schema.attachment.draft, false), eq(schema.attachment.status, 'ready')));
  return rows.map((r) => ({ id: r.id, k: fileKindOf(r.mime), c: !!r.commentId }));
}

/** Kartenstand für Bedingungen (gleich für Ausführung und Vorschau) */
export async function automationCardState(tx: Tx | typeof db, cardId: string): Promise<(AutomationCardState & { boardId: string; archived: boolean }) | null> {
  const [card] = await tx.select().from(schema.card).where(eq(schema.card.id, cardId));
  if (!card) return null;
  const [labels, assignees, files, [cl], time] = await Promise.all([
    tx.select({ id: schema.cardLabel.labelId }).from(schema.cardLabel).where(eq(schema.cardLabel.cardId, cardId)),
    tx.select({ id: schema.cardAssignee.userId }).from(schema.cardAssignee).where(eq(schema.cardAssignee.cardId, cardId)),
    cardFiles(tx, cardId),
    tx
      .select({ total: dsql<number>`count(*)::int`, done: dsql<number>`count(*) filter (where ${schema.checklistItem.done})::int` })
      .from(schema.checklistItem)
      .where(eq(schema.checklistItem.cardId, cardId)),
    cardTime(tx, [cardId]),
  ]);
  const deps = await cardDeps(tx, [cardId]);
  return {
    boardId: card.boardId,
    archived: !!card.archivedAt,
    columnId: card.columnId,
    done: !!card.completedAt,
    priority: card.priority,
    blocked: card.blocked,
    labelIds: labels.map((l) => l.id),
    assigneeIds: assignees.map((a) => a.id),
    custom: (card.custom ?? {}) as Record<string, unknown>,
    files: files.map((f) => ({ kind: f.k, comment: f.c })),
    hasStart: !!card.startAt,
    hasDue: !!card.dueAt,
    checklistTotal: cl?.total ?? 0,
    checklistDone: cl?.done ?? 0,
    ...timeState(card, time.get(cardId), deps.get(cardId)),
  };
}

/** 0.62: erforderliche Vorgänger je Karte – erledigt heißt erledigt (archiviert ohne Erledigt bleibt offen) */
async function cardDeps(tx: Tx | typeof db, cardIds: string[]): Promise<Map<string, { total: number; done: number }>> {
  const out = new Map<string, { total: number; done: number }>();
  if (!cardIds.length) return out;
  const rows = await tx
    .select({ cardId: schema.cardDependency.cardId, total: dsql<number>`count(*)::int`, done: dsql<number>`count(*) filter (where ${schema.card.completedAt} is not null)::int` })
    .from(schema.cardDependency)
    .innerJoin(schema.card, eq(schema.card.id, schema.cardDependency.dependsOnId))
    .where(inArray(schema.cardDependency.cardId, cardIds))
    .groupBy(schema.cardDependency.cardId);
  for (const r of rows) out.set(r.cardId, { total: r.total, done: r.done });
  return out;
}

/** 0.61: gebuchte Minuten (gespeicherte Einträge) und laufende Timer je Karte */
async function cardTime(tx: Tx | typeof db, cardIds: string[]): Promise<Map<string, { spent: number; running: string[] }>> {
  const out = new Map<string, { spent: number; running: string[] }>();
  if (!cardIds.length) return out;
  const rows = await tx
    .select({ cardId: schema.timeEntry.cardId, minutes: schema.timeEntry.minutes, startedAt: schema.timeEntry.startedAt, endedAt: schema.timeEntry.endedAt })
    .from(schema.timeEntry)
    .where(inArray(schema.timeEntry.cardId, cardIds));
  for (const r of rows) {
    const t = out.get(r.cardId) ?? out.set(r.cardId, { spent: 0, running: [] }).get(r.cardId)!;
    if (r.endedAt) t.spent += r.minutes;
    else t.running.push(r.startedAt.toISOString());
  }
  return out;
}

type CardRow = typeof schema.card.$inferSelect;
function timeState(card: CardRow, t: { spent: number; running: string[] } | undefined, d?: { total: number; done: number }) {
  return {
    ready: !!card.readySince,
    predecessorsTotal: d?.total ?? 0,
    predecessorsDone: d?.done ?? 0,
    columnEnteredAt: (card.columnEnteredAt ?? card.createdAt).toISOString(),
    lastActivityAt: (card.lastActivityAt ?? card.createdAt).toISOString(),
    startAt: card.startAt?.toISOString() ?? null,
    startHasTime: card.startHasTime,
    dueAt: card.dueAt?.toISOString() ?? null,
    dueHasTime: card.dueHasTime,
    estimateMinutes: card.estimateMinutes,
    spentMinutes: t?.spent ?? 0,
    running: t?.running ?? [],
    now: Date.now(),
    timeZone: config.timeZone,
  };
}

const stable = (v: unknown) => JSON.stringify(v === undefined ? null : v);

/**
 * Vorher/Nachher-Abgleich (0.59): vergleicht den Kartenstand mit dem gespeicherten Stand, speichert den
 * neuen und liefert die fachlichen Ereignisse. Sperrt die Kartenzeile (Reihenfolge je Karte). Erster
 * Abgleich (Bestandskarten, neue Karten) erzeugt keine Ereignisse; archivierte Karten auch nicht.
 */
/**
 * 0.67: Ausgangsstand für Karten ohne gespeicherten Abgleich (Beispielkarten aus Vorlagen, Importe) – sonst
 * löst die erste Änderung an ihnen keine Regel aus.
 */
export async function baselineCardFacts(tx: Tx, boardId: string): Promise<void> {
  const rows = await tx
    .select({ id: schema.card.id })
    .from(schema.card)
    .where(and(eq(schema.card.boardId, boardId), isNull(schema.card.automationFacts)));
  for (const r of rows) await detectChanges(tx, r.id);
}

/** `recompute`: berechnete Felder auf jeden Fall neu rechnen (Formel geändert, Feld gelöscht – 0.85, N01) */
export async function detectChanges(tx: Tx, cardId: string, opts: { recompute?: boolean } = {}): Promise<FiredEvent[]> {
  const [card] = await tx
    .select({
      columnId: schema.card.columnId,
      completedAt: schema.card.completedAt,
      archivedAt: schema.card.archivedAt,
      custom: schema.card.custom,
      facts: schema.card.automationFacts,
      startAt: schema.card.startAt,
      startHasTime: schema.card.startHasTime,
      dueAt: schema.card.dueAt,
      dueHasTime: schema.card.dueHasTime,
      estimateMinutes: schema.card.estimateMinutes,
    })
    .from(schema.card)
    .where(eq(schema.card.id, cardId))
    .for('update');
  if (!card) return [];
  const [labels, files, time] = await Promise.all([
    tx.select({ id: schema.cardLabel.labelId }).from(schema.cardLabel).where(eq(schema.cardLabel.cardId, cardId)),
    cardFiles(tx, cardId),
    cardTime(tx, [cardId]),
  ]);
  const dep = (await cardDeps(tx, [cardId])).get(cardId) ?? { total: 0, done: 0 };
  const dateKey = (d: Date | null, t: boolean) => (d ? `${d.toISOString()}|${t ? 1 : 0}` : null);
  const now: AutomationFactsSnapshot = {
    v: 1,
    col: card.columnId,
    done: !!card.completedAt,
    labels: labels.map((l) => l.id).sort(),
    custom: (card.custom ?? {}) as Record<string, unknown>,
    files: files.sort((a, b) => a.id.localeCompare(b.id)),
    start: dateKey(card.startAt, card.startHasTime),
    due: dateKey(card.dueAt, card.dueHasTime),
    est: card.estimateMinutes ?? null,
    spent: time.get(cardId)?.spent ?? 0,
    deps: `${dep.total}|${dep.done}`,
  };
  const before = card.facts;
  // 0.81: neue Karte (noch kein Abgleich) – laufende Nummern vergeben
  if (!before && !card.archivedAt) {
    const [b] = await tx.select({ boardId: schema.card.boardId }).from(schema.card).where(eq(schema.card.id, cardId));
    const numbered = b ? await assignSequences(tx, cardId, b.boardId) : null;
    if (numbered) now.custom = numbered;
  }
  // 0.82: berechnete Felder – nach jeder Änderung der Werte (und für neue Karten)
  if (!card.archivedAt && (opts.recompute || !before || stable(before.custom) !== stable(now.custom))) {
    const [b] = await tx.select({ boardId: schema.card.boardId }).from(schema.card).where(eq(schema.card.id, cardId));
    const computed = b ? await recomputeFormulas(tx, cardId, b.boardId, now.custom) : null;
    if (computed) now.custom = computed;
  }
  if (before && stable(before) === stable(now)) return [];
  // 0.80: Freigaben verfallen, wenn sich überwachte Felder oder Dateien geändert haben
  if (before && before.v === 1 && !card.archivedAt) {
    const [b] = await tx.select({ boardId: schema.card.boardId }).from(schema.card).where(eq(schema.card.id, cardId));
    const expired = b ? await expireApprovals(tx, cardId, b.boardId, before, now) : null;
    if (expired) now.custom = expired;
  }
  await tx.update(schema.card).set({ automationFacts: now }).where(eq(schema.card.id, cardId));
  if (!before || before.v !== 1 || card.archivedAt) return [];
  const out: FiredEvent[] = [];
  if (before.col !== now.col) out.push({ type: 'left', fromColumnId: before.col });
  if (before.done && !now.done) out.push({ type: 'reopened' });
  const added = now.labels.filter((l) => !before.labels.includes(l));
  const removed = before.labels.filter((l) => !now.labels.includes(l));
  if (added.length) out.push({ type: 'labelAdded', labelIds: added });
  if (removed.length) out.push({ type: 'labelRemoved', labelIds: removed });
  for (const id of new Set([...Object.keys(before.custom), ...Object.keys(now.custom)])) {
    if (stable(before.custom[id]) !== stable(now.custom[id])) out.push({ type: 'fieldChanged', fieldId: id, from: before.custom[id] ?? null, to: now.custom[id] ?? null });
  }
  const fileAdded = now.files.filter((f) => !before.files.some((b) => b.id === f.id));
  const fileRemoved = before.files.filter((b) => !now.files.some((f) => f.id === b.id));
  if (fileAdded.length) out.push({ type: 'fileAdded', files: fileAdded.map((f) => ({ kind: f.k, comment: f.c })) });
  if (fileRemoved.length) out.push({ type: 'fileRemoved', files: fileRemoved.map((f) => ({ kind: f.k, comment: f.c })) });
  // 0.61: nur vergleichen, wenn der vorige Stand die Angabe schon kannte (ältere Stände: kein Ereignis)
  for (const which of ['start', 'due'] as const) {
    if (!(which in before)) continue;
    const a = before[which] ?? null;
    const b = now[which] ?? null;
    if (a === b) continue;
    out.push({ type: 'dateChanged', which, change: !a ? 'set' : !b ? 'removed' : 'changed' });
  }
  if ('est' in before && (before.est ?? null) !== (now.est ?? null)) out.push({ type: 'effortChanged', what: 'estimate' });
  if ('spent' in before && (before.spent ?? 0) !== (now.spent ?? 0)) out.push({ type: 'effortChanged', what: 'spent' });
  // 0.62: Übergang „nicht alle Vorgänger erledigt“ → „alle erledigt“ (mindestens einer; keine leere Mengenprüfung)
  if ('deps' in before && before.deps !== now.deps) {
    const allDone = (k: string | undefined) => {
      const [t, d] = (k ?? '0|0').split('|').map(Number);
      return t! > 0 && d === t;
    };
    if (allDone(now.deps) && !allDone(before.deps)) out.push({ type: 'predecessorsDone' });
  }
  return out;
}

async function describeCtx(tx: Tx | typeof db, boardId: string, fields: Map<string, FieldRow>): Promise<DescribeContext> {
  const [cols, labels, members] = await Promise.all([
    tx.select({ id: schema.column.id, title: schema.column.title }).from(schema.column).where(eq(schema.column.boardId, boardId)),
    tx.select({ id: schema.label.id, name: schema.label.name, color: schema.label.color }).from(schema.label).where(eq(schema.label.boardId, boardId)),
    tx
      .select({ id: schema.user.id, name: schema.user.name })
      .from(schema.boardAccess)
      .innerJoin(schema.user, eq(schema.user.id, schema.boardAccess.userId))
      .where(eq(schema.boardAccess.boardId, boardId)),
  ]);
  const groups = await tx
    .select({ id: schema.teamGroup.id, name: schema.teamGroup.name })
    .from(schema.teamGroup)
    .innerJoin(schema.board, and(eq(schema.board.id, boardId), eq(schema.board.teamId, schema.teamGroup.teamId)));
  return {
    column: (id) => cols.find((c) => c.id === id)?.title,
    label: (id) => {
      const l = labels.find((x) => x.id === id);
      return l ? l.name || l.color : undefined;
    },
    person: (id) => members.find((m) => m.id === id)?.name,
    field: (id) => fields.get(id),
    group: (id) => groups.find((g) => g.id === id)?.name,
  };
}

/** 0.79: Namen für Beschreibungen (Spaltenregeln, Vorschau) */
export const describeContext = describeCtx;

/** Auslöser melden – von den Routen in deren Transaktion aufgerufen */
export async function fireAutomations(
  tx: Tx,
  input: { boardId: string; cardId: string; event: FiredEvent; actorId: string | null },
  /** Hintergrundprüfungen: Verweise/Namen je Board über viele Karten wiederverwenden */
  cache?: Map<string, { refs?: RuleRefs; names?: DescribeContext; blocked?: string }>,
) {
  const c = cache ? (cache.get(input.boardId) ?? cache.set(input.boardId, {}).get(input.boardId)!) : undefined;
  const ctx: Ctx = { tx, boardId: input.boardId, actorId: input.actorId, chain: new Set(), depth: 0, refs: c?.refs, names: c?.names, boardBlocked: c?.blocked };
  await run(ctx, input.cardId, input.event);
  if (c) {
    c.refs = ctx.refs;
    c.names = ctx.names;
    c.blocked = ctx.boardBlocked;
  }
}

type AutomationRow = typeof schema.automation.$inferSelect;

async function run(ctx: Ctx, cardId: string, event: FiredEvent): Promise<void> {
  if (ctx.depth >= MAX_DEPTH) return;
  // Erinnerungsregeln nutzen dieselben Ereignisse (T01): Spaltenwechsel, Neuanlage, Erledigt
  const { reminderFromAutomation } = await import('./reminders.js');
  await reminderFromAutomation(ctx.tx, cardId, event, ctx.actorId);
  // Dieselbe Zeilensperre wie bei manuellen Änderungen (N02): Automationen und Personen
  // ändern eine Karte nacheinander; alles danach Gelesene ist aktuell.
  await lockCard(ctx.tx, cardId);
  const autos = await ctx.tx
    .select()
    .from(schema.automation)
    .where(and(eq(schema.automation.boardId, ctx.boardId), eq(schema.automation.enabled, true)))
    .orderBy(asc(schema.automation.createdAt));
  // Zustandsregeln („Sobald erfüllt“) laufen über `evaluateStateRules`, nicht über Ereignisse
  const candidates = autos.filter((a) => a.mode === 'event' && !ctx.chain.has(a.id) && a.trigger.type === event.type && a.trigger.type !== 'dateReached');
  if (!candidates.length) return;
  const refs = (ctx.refs ??= await boardRefs(ctx.tx, ctx.boardId));
  const fields = refs.fields;
  const matching = candidates.filter((a) => triggerMatches(a.trigger, event, fields));
  if (!matching.length) return;

  for (const a of matching) {
    // „Überfällig“ nur einmal je Frist
    const r = await runEventRule(ctx, a, cardId, event.type, event.type === 'overdue' ? event.key : null);
    if (r === 'gone') return;
  }
}

/** Ereignisregel an einer Karte: Verweise prüfen, Bedingungen auswerten, ausführen */
async function runEventRule(ctx: Ctx, a: AutomationRow, cardId: string, eventType: string, claimKey: string | null): Promise<'gone' | 'problem' | 'notMet' | 'ok' | 'skipped' | 'failed'> {
  const refs = (ctx.refs ??= await boardRefs(ctx.tx, ctx.boardId));
  const state = await automationCardState(ctx.tx, cardId);
  if (!state || state.archived || state.boardId !== ctx.boardId) return 'gone';
  // Verweise fehlen (Spalte, Label, Feld gelöscht …): nicht still „falsch“, sondern als Fehler zeigen
  const problems = ruleProblems({ trigger: a.trigger, when: ruleWhen(a), actions: a.actions }, refs);
  if (problems.length) {
    const message = trK("Regel muss repariert werden: {0}", problems[0]);
    await ctx.tx.update(schema.automation).set({ lastError: message, lastRunAt: new Date() }).where(eq(schema.automation.id, a.id));
    await ctx.tx.insert(schema.automationRun).values({ automationId: a.id, cardId, ok: false, result: 'failed', message, event: eventType, revision: a.revision });
    return 'problem';
  }
  const st = await withPeople(ctx.tx, forRule(state, a), ruleWhen(a), cardId, ctx.boardId, ctx.actorId);
  if (!evaluateGroup(ruleWhen(a), st, refs.fields)) return 'notMet';
  return applyRule(ctx, a, cardId, eventType, claimKey);
}

/**
 * Aktionen einer Regel geordnet und atomar ausführen (Savepoint). `claimKey`: höchstens ein erfolgreicher
 * Lauf je Schlüssel (Überfällig je Frist, Zustandsphase, Bestandsanwendung). Danach Abgleich, Live-Ereignis,
 * Folgeereignisse und Zustandsregeln der nächsten Stufe.
 */
async function applyRule(ctx: Ctx, a: AutomationRow, cardId: string, eventType: string, claimKey: string | null): Promise<'ok' | 'skipped' | 'failed'> {
  const refs = (ctx.refs ??= await boardRefs(ctx.tx, ctx.boardId));
  const names = (ctx.names ??= await describeCtx(ctx.tx, ctx.boardId, refs.fields));
  const { emitCard } = await import('./routes/cards.js');
  ctx.chain.add(a.id);
  // 0.63: Board gesperrt (Notfallsperre) oder archiviert – keine Aktion, verständlicher Status
  ctx.boardBlocked ??= await boardBlocked(ctx.tx, ctx.boardId);
  if (ctx.boardBlocked) {
    await ctx.tx
      .insert(schema.automationRun)
      .values({ automationId: a.id, cardId, ok: false, result: 'blocked', message: ctx.boardBlocked, event: eventType, revision: a.revision });
    return 'failed';
  }
  // 0.63: Gesamtgrenze je Ursprung (eine Änderung an einer Karte) – zusätzlich zu Kette und Tiefe
  const used = budgetOf(ctx.tx, cardId);
  if (used.n >= MAX_RUNS_PER_ORIGIN) {
    if (!used.logged) {
      used.logged = true;
      await ctx.tx.insert(schema.automationRun).values({
        automationId: a.id,
        cardId,
        ok: false,
        result: 'aborted',
        message: trK("Abgebrochen: mehr als {0} Regelläufe durch eine Änderung – Regeln lösen sich vermutlich gegenseitig aus.", MAX_RUNS_PER_ORIGIN),
        event: eventType,
        revision: a.revision,
      });
    }
    return 'skipped';
  }
  used.n++;
  const follow: FiredEvent[] = [];
  try {
    await ctx.tx.transaction(async (sp) => {
      let runId: number;
      if (claimKey) {
        const claimed = await sp
          .insert(schema.automationRun)
          .values({ automationId: a.id, cardId, key: claimKey, event: eventType, revision: a.revision })
          .onConflictDoNothing()
          .returning({ id: schema.automationRun.id });
        if (!claimed.length) throw new SkipRun();
        runId = claimed[0]!.id;
      } else {
        const [r] = await sp.insert(schema.automationRun).values({ automationId: a.id, cardId, event: eventType, revision: a.revision }).returning({ id: schema.automationRun.id });
        runId = r!.id;
      }
      const done: string[] = [];
      const notes: string[] = [];
      let dates = false;
      for (const action of a.actions) {
        const res = await execute({ ...ctx, tx: sp }, a, cardId, action, refs.fields);
        if (res.changed) done.push(describeAction(action, names));
        if (res.note) notes.push(res.note);
        dates ||= !!res.dates && res.changed;
        follow.push(...res.follow);
      }
      await sp
        .update(schema.automationRun)
        .set({ result: done.length ? 'changed' : 'unchanged', message: [...(done.length ? [trK("Geändert: {0}", done.join('; '))] : [trK("Keine Änderung nötig")]), ...notes].join(' · ').slice(0, 1000) })
        .where(eq(schema.automationRun.id, runId));
      // 0.61: den resultierenden Terminbereich prüfen (nicht einen Zwischenstand); nichts automatisch korrigieren
      if (dates) {
        const [c] = await sp
          .select({ s: schema.card.startAt, st: schema.card.startHasTime, d: schema.card.dueAt, dt: schema.card.dueHasTime })
          .from(schema.card)
          .where(eq(schema.card.id, cardId));
        if (c && startAfterDueAnyZone(c.s?.toISOString() ?? null, c.st, c.d?.toISOString() ?? null, c.dt))
          throw new AutomationError(trK("Der Start läge nach der Frist – die Regel hat nichts geändert."));
      }
      await logActivity(sp, cardId, null, 'automation', { name: a.name, automationId: a.id, actions: done });
      await sp
        .update(schema.automation)
        .set({ runCount: dsql`${schema.automation.runCount} + 1`, lastRunAt: new Date(), lastError: null })
        .where(eq(schema.automation.id, a.id));
    });
  } catch (err) {
    if (err instanceof SkipRun) return 'skipped';
    const message = err instanceof AutomationError ? err.message : trK("Interner Fehler");
    if (!(err instanceof AutomationError)) console.error(trK("Automation „{0}“", a.name), err);
    // „Wartet auf Datum“ ist kein Fehler der Regel, sondern ein Zustand dieser Karte
    if (!(err instanceof WaitingError)) await ctx.tx.update(schema.automation).set({ lastError: message, lastRunAt: new Date() }).where(eq(schema.automation.id, a.id));
    await ctx.tx
      .insert(schema.automationRun)
      .values({ automationId: a.id, cardId, ok: false, result: err instanceof WaitingError ? 'waiting' : 'failed', message, event: eventType, revision: a.revision });
    return 'failed';
  }
  // Folgeereignisse nur aus tatsächlichen Änderungen: Abgleich nach der Aktionengruppe
  follow.push(...(await detectChanges(ctx.tx, cardId)));
  await emitCard(ctx.tx, cardId, ctx.actorId, null, undefined, { automation: true });
  const next = { ...ctx, depth: ctx.depth + 1 };
  for (const ev of follow) await run(next, cardId, ev);
  await evaluateStates(next, cardId);
  return 'ok';
}

/* ---------- Zustandsregeln („Sobald erfüllt“, 0.60) ---------- */

/**
 * Zustandsregeln einer Karte neu bewerten – nach jeder Kartenänderung (aus `emitCard`) und nach jeder
 * Regel in einer Kette. Ausgeführt wird nur beim Eintritt in den erfüllten Zustand (neue Phase), nicht
 * bei weiteren Änderungen, solange er erfüllt bleibt. Gescheiterte Läufe werden beim nächsten Abgleich
 * mit demselben Schlüssel wiederholt; ein erfolgreicher Lauf je Phase ist über `automation_run.key` gesichert.
 */
export async function evaluateStateRules(tx: Tx, input: { boardId: string; cardId: string; actorId: string | null }): Promise<void> {
  await evaluateStates({ tx, boardId: input.boardId, actorId: input.actorId, chain: new Set(), depth: 0 }, input.cardId);
}

/**
 * Koordination mit der Ausgangsbasis (Boardschlüssel als Advisory-Lock): Jede Kartenänderung bewertet unter
 * dem geteilten Schlüssel, die Ausgangsbasis nimmt ihn exklusiv. So sieht entweder die Basis die Änderung
 * oder die Änderung sieht die fertige Basis – kein Übergang geht verloren, und es gibt keine Zeilensperren
 * in wechselnder Reihenfolge (keine Deadlocks mit Verschieben).
 */
const stateLockKey = (boardId: string) => dsql`hashtext(${`kaba-automation-state:${boardId}`})`;

async function evaluateStates(ctx: Ctx, cardId: string): Promise<void> {
  if (ctx.depth >= MAX_DEPTH) return;
  await ctx.tx.execute(dsql`select pg_advisory_xact_lock_shared(${stateLockKey(ctx.boardId)})`);
  const rules = await ctx.tx
    .select()
    .from(schema.automation)
    .where(and(eq(schema.automation.boardId, ctx.boardId), eq(schema.automation.enabled, true), eq(schema.automation.mode, 'state')))
    .orderBy(asc(schema.automation.createdAt));
  const todo = rules.filter((a) => !ctx.chain.has(a.id));
  if (!todo.length) return;
  await lockCard(ctx.tx, cardId);
  const refs = (ctx.refs ??= await boardRefs(ctx.tx, ctx.boardId));
  for (const a of todo) {
    if (ctx.chain.has(a.id)) continue;
    // Nicht reparierte Regeln laufen nicht (die Liste zeigt „Reparieren“) – kein Protokolleintrag je Änderung
    if (ruleProblems({ trigger: a.trigger, when: ruleWhen(a), actions: a.actions }, refs).length) continue;
    const state = await automationCardState(ctx.tx, cardId);
    if (!state || state.boardId !== ctx.boardId) return;
    const ok = !state.archived && evaluateGroup(ruleWhen(a), await withPeople(ctx.tx, forRule(state, a), ruleWhen(a), cardId, ctx.boardId, ctx.actorId), refs.fields);
    const [row] = await ctx.tx
      .select()
      .from(schema.automationState)
      .where(and(eq(schema.automationState.automationId, a.id), eq(schema.automationState.cardId, cardId)))
      .for('update');
    let phase: number;
    if (!row) {
      // Neue Karte (nach der Ausgangsbasis): Eintritt in den erfüllten Zustand zählt
      await ctx.tx.insert(schema.automationState).values({ automationId: a.id, cardId, satisfied: ok, phase: ok ? 1 : 0 });
      if (!ok) continue;
      phase = 1;
    } else if (row.satisfied !== ok) {
      phase = ok ? row.phase + 1 : row.phase;
      await ctx.tx
        .update(schema.automationState)
        .set({ satisfied: ok, phase, updatedAt: new Date() })
        .where(and(eq(schema.automationState.automationId, a.id), eq(schema.automationState.cardId, cardId)));
      if (!ok) continue;
    } else if (ok && row.failedPhase === row.phase && row.ranPhase < row.phase) {
      phase = row.phase; // Wiederholung nach Fehler, gleicher Schlüssel
    } else continue;
    if (a.once && row?.ranOnce) continue;
    const res = await applyRule(ctx, a, cardId, 'stateMet', `state:${phase}`);
    await ctx.tx
      .update(schema.automationState)
      .set(res === 'failed' ? { failedPhase: phase, updatedAt: new Date() } : { ranPhase: phase, ranOnce: true, failedPhase: null, updatedAt: new Date() })
      .where(and(eq(schema.automationState.automationId, a.id), eq(schema.automationState.cardId, cardId)));
  }
}

/** Kartenstände eines ganzen Boards (Ausgangsbasis, Trefferliste) – wenige Abfragen statt vieler */
export async function boardCardStates(tx: Tx | typeof db, boardId: string) {
  const cards = await tx.select().from(schema.card).where(eq(schema.card.boardId, boardId));
  if (!cards.length) return [];
  const ids = cards.map((c) => c.id);
  const [labels, assignees, files, checklist, time] = await Promise.all([
    tx.select({ cardId: schema.cardLabel.cardId, id: schema.cardLabel.labelId }).from(schema.cardLabel).where(inArray(schema.cardLabel.cardId, ids)),
    tx.select({ cardId: schema.cardAssignee.cardId, id: schema.cardAssignee.userId }).from(schema.cardAssignee).where(inArray(schema.cardAssignee.cardId, ids)),
    tx
      .select({ cardId: schema.attachment.cardId, mime: schema.attachment.mime, commentId: schema.attachment.commentId })
      .from(schema.attachment)
      .where(and(inArray(schema.attachment.cardId, ids), eq(schema.attachment.draft, false), eq(schema.attachment.status, 'ready'))),
    tx
      .select({ cardId: schema.checklistItem.cardId, total: dsql<number>`count(*)::int`, done: dsql<number>`count(*) filter (where ${schema.checklistItem.done})::int` })
      .from(schema.checklistItem)
      .where(inArray(schema.checklistItem.cardId, ids))
      .groupBy(schema.checklistItem.cardId),
    cardTime(tx, ids),
  ]);
  const deps = await cardDeps(tx, ids);
  return cards.map((card) => {
    const cl = checklist.find((x) => x.cardId === card.id);
    return {
      id: card.id,
      title: card.title,
      archived: !!card.archivedAt,
      state: {
        columnId: card.columnId,
        done: !!card.completedAt,
        priority: card.priority,
        blocked: card.blocked,
        labelIds: labels.filter((l) => l.cardId === card.id).map((l) => l.id),
        assigneeIds: assignees.filter((l) => l.cardId === card.id).map((l) => l.id),
        custom: (card.custom ?? {}) as Record<string, unknown>,
        files: files.filter((f) => f.cardId === card.id).map((f) => ({ kind: fileKindOf(f.mime), comment: !!f.commentId })),
        hasStart: !!card.startAt,
        hasDue: !!card.dueAt,
        checklistTotal: cl?.total ?? 0,
        checklistDone: cl?.done ?? 0,
        ...timeState(card, time.get(card.id), deps.get(card.id)),
      } satisfies AutomationCardState,
    };
  });
}

/**
 * Ausgangsbasis einer Zustandsregel (beim Anlegen, Aktivieren, Ändern): aktuellen Zustand aller Karten
 * speichern, ohne auszuführen – bestehende Treffer werden nie ungefragt abgearbeitet. Gleichzeitige
 * Änderungen koordiniert `stateLockKey`: Sie warten und werden danach gegen die fertige Basis bewertet,
 * es geht kein Übergang verloren. „Nur einmal je Karte“ bleibt erhalten.
 */
export async function baselineStateRule(tx: Tx, a: AutomationRow): Promise<number> {
  if (a.mode !== 'state') return 0;
  await tx.execute(dsql`select pg_advisory_xact_lock(${stateLockKey(a.boardId)})`);
  const refs = await boardRefs(tx, a.boardId);
  const states = await boardCardStates(tx, a.boardId);
  const rows = await tx.select().from(schema.automationState).where(eq(schema.automationState.automationId, a.id));
  let matching = 0;
  for (const c of states) {
    const ok = !c.archived && evaluateGroup(ruleWhen(a), forRule(c.state, a), refs.fields);
    if (ok) matching++;
    const row = rows.find((r) => r.cardId === c.id);
    if (!row) {
      await tx.insert(schema.automationState).values({ automationId: a.id, cardId: c.id, satisfied: ok, phase: ok ? 1 : 0, ranPhase: ok ? 1 : 0 });
    } else if (row.satisfied !== ok || row.failedPhase !== null) {
      const phase = ok && !row.satisfied ? row.phase + 1 : row.phase;
      await tx
        .update(schema.automationState)
        .set({ satisfied: ok, phase, ranPhase: ok ? phase : row.ranPhase, failedPhase: null, updatedAt: new Date() })
        .where(and(eq(schema.automationState.automationId, a.id), eq(schema.automationState.cardId, c.id)));
    }
  }
  return matching;
}

/** Karten, die eine Zustandsregel gerade erfüllen, ohne dass sie in dieser Phase lief (für „Auf bestehende Karten anwenden“) */
export async function stateRuleMatches(tx: Tx | typeof db, a: AutomationRow) {
  const refs = await boardRefs(tx, a.boardId);
  const states = await boardCardStates(tx, a.boardId);
  const rows = await tx.select().from(schema.automationState).where(eq(schema.automationState.automationId, a.id));
  return states
    .filter((c) => !c.archived && evaluateGroup(ruleWhen(a), forRule(c.state, a), refs.fields))
    .filter((c) => !(a.once && rows.find((r) => r.cardId === c.id)?.ranOnce))
    .map((c) => ({ id: c.id, title: c.title, columnId: c.state.columnId }));
}

/** Ausdrücklich angestoßen: Zustandsregel auf eine passende Karte anwenden (eigener Schlüssel je Phase) */
export async function applyStateRuleToCard(tx: Tx, a: AutomationRow, cardId: string, actorId: string): Promise<'ok' | 'skipped' | 'failed' | 'notMatching'> {
  const ctx: Ctx = { tx, boardId: a.boardId, actorId, chain: new Set(), depth: 0 };
  await lockCard(tx, cardId);
  const refs = (ctx.refs = await boardRefs(tx, a.boardId));
  const state = await automationCardState(tx, cardId);
  if (!state || state.boardId !== a.boardId || state.archived || !evaluateGroup(ruleWhen(a), await withPeople(tx, forRule(state, a), ruleWhen(a), cardId, a.boardId, actorId), refs.fields)) return 'notMatching';
  const [row] = await tx
    .select()
    .from(schema.automationState)
    .where(and(eq(schema.automationState.automationId, a.id), eq(schema.automationState.cardId, cardId)))
    .for('update');
  if (a.once && row?.ranOnce) return 'skipped';
  const phase = row?.phase ?? 1;
  if (!row) await tx.insert(schema.automationState).values({ automationId: a.id, cardId, satisfied: true, phase, ranPhase: phase });
  const res = await applyRule(ctx, a, cardId, 'apply', `apply:${phase}`);
  if (res === 'ok')
    await tx
      .update(schema.automationState)
      .set({ ranPhase: phase, ranOnce: true, failedPhase: null, updatedAt: new Date() })
      .where(and(eq(schema.automationState.automationId, a.id), eq(schema.automationState.cardId, cardId)));
  return res;
}

class SkipRun extends Error {}
/** Erwartbarer Fehler (z. B. Spalte gelöscht) – wird an der Regel angezeigt */
export class AutomationError extends Error {}
/** 0.61: Bezugstermin fehlt („Wartet auf Datum“) – Lauf ohne Änderung, kein Fehler der Regel */
export class WaitingError extends AutomationError {}

async function execute(
  ctx: Ctx,
  rule: AutomationRow,
  cardId: string,
  action: AutomationAction,
  fields: Map<string, FieldRow>,
): Promise<{ changed: boolean; follow: FiredEvent[]; dates?: boolean; note?: string }> {
  const { tx } = ctx;
  const via = rule.name;
  const card = await loadCard(tx, cardId);
  if (!card) return { changed: false, follow: [] };
  const no = { changed: false, follow: [] as FiredEvent[] };
  const now = new Date();
  // 0.81: Schreibgeschützte Spalte – Regeln ändern die Karte nicht (Nachrichten und Folgekarten gehen)
  if (action.type !== 'notify' && action.type !== 'createCard') {
    const [colRow] = await tx.select({ locked: schema.column.locked, title: schema.column.title }).from(schema.column).where(eq(schema.column.id, card.columnId));
    if (colRow?.locked) throw new AutomationError(trK("Die Karte liegt in „{0}“ und ist schreibgeschützt.", colRow.title));
  }

  switch (action.type) {
    case 'calcField': {
      const f = fields.get(action.fieldId);
      if (!f || !['number', 'currency'].includes(f.type)) throw new AutomationError(trK("Das Zahlenfeld gibt es nicht mehr."));
      const custom = (card.custom ?? {}) as Record<string, unknown>;
      const num = (v: unknown) => (v === null || v === undefined || v === '' ? null : Number(v));
      const cur = num(custom[f.id]) ?? 0;
      let operand: number | null = action.value;
      if (action.fromFieldId) {
        const g = fields.get(action.fromFieldId);
        if (!g) throw new AutomationError(trK("Das Feld für den Wert gibt es nicht mehr."));
        operand = num(custom[g.id]);
        if (operand === null) return { ...no, note: trK("„{0}“ ist leer – nichts gerechnet.", g.name) };
      }
      if (operand === null || !Number.isFinite(operand)) throw new AutomationError(trK("Kein Wert zum Rechnen."));
      // 0.85 (N02): exakt dezimal wie berechnete Felder, kaufmännisch gerundet (Beträge auf den Cent)
      if (Math.abs(cur) > 1e12 || Math.abs(operand) > 1e12) throw new AutomationError(trK("Die Zahl ist zu groß zum Rechnen."));
      const raw = action.op === 'set' ? operand : decimalCalc(cur, action.op === 'add' ? '+' : action.op === 'sub' ? '-' : '*', operand);
      if (raw === null || !Number.isFinite(raw)) throw new AutomationError(trK("Das Ergebnis lässt sich nicht berechnen."));
      const next = roundDecimal(raw, f.type === 'currency' ? 2 : FORMULA_PRECISION);
      if (Math.abs(next) > 1e12) throw new AutomationError(trK("Das Ergebnis ist zu groß."));
      if (num(custom[f.id]) === next) return no;
      await tx.execute(dsql`update card set custom = jsonb_set(custom, ${`{${f.id}}`}::text[], ${JSON.stringify(next)}::jsonb, true), updated_at = now() where id = ${cardId}`);
      await logActivity(tx, cardId, null, 'field', { fieldId: f.id, name: f.name, type: f.type, from: custom[f.id] ?? null, to: next, via });
      return { changed: true, follow: [] };
    }
    case 'createCard':
      return createFollowCard(ctx, rule, card, action, fields);
    case 'move': {
      if (card.columnId === action.columnId) return no;
      const [target] = await tx
        .select()
        .from(schema.column)
        .where(and(eq(schema.column.id, action.columnId), eq(schema.column.boardId, card.boardId)));
      if (!target) throw new AutomationError(trK("Zielspalte gibt es nicht mehr."));
      // 0.79: Verbindliche Spaltenregeln gelten auch für Regeln (ohne Übergehen) – mit der auslösenden Person
      const [fromCol] = await tx.select().from(schema.column).where(eq(schema.column.id, card.columnId));
      try {
        await assertGates(tx, { boardId: card.boardId, cardId, from: fromCol ?? null, to: target, actorId: ctx.actorId, automation: true });
      } catch (err) {
        if (err instanceof GateError) throw new AutomationError(err.message);
        throw err;
      }
      const [edge] = await tx
        .select({ position: schema.card.position })
        .from(schema.card)
        .where(and(eq(schema.card.columnId, target.id), isNull(schema.card.archivedAt)))
        .orderBy(action.placement === 'top' ? asc(schema.card.position) : desc(schema.card.position))
        .limit(1);
      const position = action.placement === 'top' ? keyBetween(null, edge?.position ?? null) : keyBetween(edge?.position ?? null, null);
      await tx.update(schema.card).set({ columnId: target.id, position, updatedAt: now }).where(eq(schema.card.id, cardId));
      await tx.insert(schema.cardColumnHistory).values({ cardId, fromColumnId: card.columnId, toColumnId: target.id, actorId: null });
      const [from] = await tx.select({ title: schema.column.title }).from(schema.column).where(eq(schema.column.id, card.columnId));
      await logActivity(tx, cardId, null, 'moved', { from: from?.title ?? null, to: target.title, via });
      return { changed: true, follow: [{ type: 'moved', toColumnId: target.id }] };
    }
    case 'complete': {
      if (card.completedAt) return no;
      // Übergang offen → erledigt nur einmal (Bedingung im UPDATE), Version in der Datenbank hochzählen
      const [done] = await tx
        .update(schema.card)
        .set({ completedAt: now, version: dsql`${schema.card.version} + 1`, updatedAt: now, recurrence: null })
        .where(and(eq(schema.card.id, cardId), isNull(schema.card.completedAt)))
        .returning({ id: schema.card.id });
      if (!done) return no;
      await logActivity(tx, cardId, null, 'completed', { via });
      if (card.recurrence || card.seriesId) {
        const { emitCard } = await import('./routes/cards.js');
        const { onSeriesCardCompleted } = await import('./series.js');
        const nextId = await onSeriesCardCompleted(tx, cardId, ctx.actorId, { legacy: card.recurrence, fireCreated: false });
        if (nextId) await emitCard(tx, nextId, ctx.actorId, null, undefined, { automation: true });
      }
      return { changed: true, follow: [{ type: 'completed' }] };
    }
    case 'reopen': {
      if (!card.completedAt) return no;
      const [open] = await tx
        .update(schema.card)
        .set({ completedAt: null, version: dsql`${schema.card.version} + 1`, updatedAt: now })
        .where(and(eq(schema.card.id, cardId), isNotNull(schema.card.completedAt)))
        .returning({ id: schema.card.id });
      if (!open) return no;
      await logActivity(tx, cardId, null, 'reopened', { via });
      return { changed: true, follow: [] };
    }
    case 'assign': {
      const userId = action.userId === 'actor' ? ctx.actorId : action.userId;
      if (!userId) return no;
      const [m] = await tx
        .select({ id: schema.boardAccess.userId })
        .from(schema.boardAccess)
        .where(and(eq(schema.boardAccess.boardId, card.boardId), eq(schema.boardAccess.userId, userId)));
      if (!m) throw new AutomationError(trK("Die Person ist nicht mehr im Board."));
      const added = await tx.insert(schema.cardAssignee).values({ cardId, userId }).onConflictDoNothing().returning();
      if (!added.length) return no;
      await logActivity(tx, cardId, null, 'assigned', { userId, via });
      await addWatchers(tx, cardId, [userId]);
      await notify(tx, { userIds: [userId], type: 'assigned', boardId: card.boardId, cardId, actorId: ctx.actorId });
      return { changed: true, follow: [] };
    }
    case 'unassignAll': {
      const removed = await tx.delete(schema.cardAssignee).where(eq(schema.cardAssignee.cardId, cardId)).returning();
      if (!removed.length) return no;
      await tx.update(schema.card).set({ ownerId: null }).where(eq(schema.card.id, cardId));
      for (const r of removed) await logActivity(tx, cardId, null, 'unassigned', { userId: r.userId, via });
      return { changed: true, follow: [] };
    }
    case 'addLabel':
    case 'removeLabel': {
      const [label] = await tx
        .select()
        .from(schema.label)
        .where(and(eq(schema.label.id, action.labelId), eq(schema.label.boardId, card.boardId)));
      if (!label) throw new AutomationError(trK("Das Label gibt es nicht mehr."));
      if (action.type === 'addLabel') {
        const r = await tx.insert(schema.cardLabel).values({ cardId, labelId: label.id }).onConflictDoNothing().returning();
        return { changed: r.length > 0, follow: [] };
      }
      const r = await tx
        .delete(schema.cardLabel)
        .where(and(eq(schema.cardLabel.cardId, cardId), eq(schema.cardLabel.labelId, label.id)))
        .returning();
      return { changed: r.length > 0, follow: [] };
    }
    case 'setDue':
    case 'clearDue': {
      // Ganztägig, gerechnet in der Zeitzone der Instanz
      const due =
        action.type === 'setDue'
          ? new Date(allDayIso(localDateKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() + action.days))))
          : null;
      if ((card.dueAt?.getTime() ?? null) === (due?.getTime() ?? null) && !card.dueHasTime) return no;
      await tx
        .update(schema.card)
        .set({ dueAt: due, dueHasTime: false, dueReminderSentAt: null, version: dsql`${schema.card.version} + 1`, updatedAt: now })
        .where(eq(schema.card.id, cardId));
      await tx
        .delete(schema.notification)
        .where(and(eq(schema.notification.cardId, cardId), eq(schema.notification.type, 'due'), isNull(schema.notification.readAt)));
      await logActivity(tx, cardId, null, 'due', { dueAt: due?.toISOString() ?? null, hasTime: false, via });
      return { changed: true, follow: [], dates: true };
    }
    case 'setDate':
    case 'shiftDate':
    case 'clearDate': {
      const s = { startAt: card.startAt?.toISOString() ?? null, startHasTime: card.startHasTime, dueAt: card.dueAt?.toISOString() ?? null, dueHasTime: card.dueHasTime, custom: (card.custom ?? {}) as Record<string, unknown> };
      const dctx = { now, eventAt: ctx.eventAt, tz: ruleTimeZone(rule) };
      const r =
        action.type === 'clearDate'
          ? { ok: true as const, value: null, changed: !!(action.which === 'start' ? card.startAt : card.dueAt) }
          : action.type === 'setDate'
            ? computeSetDate(action, s, dctx)
            : computeShiftDate(action, s, dctx);
      if (!r.ok) throw r.error ? new AutomationError(r.waiting) : new WaitingError(r.waiting);
      if (!r.changed) return no;
      if (action.type === 'setDate' && action.which === 'field') {
        const f = fields.get(action.fieldId ?? '');
        if (!f || f.type !== 'date') throw new AutomationError(trK("Das Datumsfeld gibt es nicht mehr."));
        const date = r.value!.iso.slice(0, 10);
        await tx.execute(dsql`update card set custom = jsonb_set(custom, ${`{${f.id}}`}::text[], ${JSON.stringify(date)}::jsonb, true), updated_at = now() where id = ${cardId}`);
        return { changed: true, follow: [] };
      }
      const which = action.which as 'start' | 'due';
      const at = r.value ? new Date(r.value.iso) : null;
      const hasTime = r.value?.hasTime ?? false;
      if (which === 'start') {
        await tx
          .update(schema.card)
          .set({ startAt: at, startHasTime: hasTime, version: dsql`${schema.card.version} + 1`, updatedAt: now })
          .where(eq(schema.card.id, cardId));
      } else {
        await tx
          .update(schema.card)
          .set({ dueAt: at, dueHasTime: hasTime, dueReminderSentAt: null, version: dsql`${schema.card.version} + 1`, updatedAt: now })
          .where(eq(schema.card.id, cardId));
        await tx
          .delete(schema.notification)
          .where(and(eq(schema.notification.cardId, cardId), eq(schema.notification.type, 'due'), isNull(schema.notification.readAt)));
        await logActivity(tx, cardId, null, 'due', { dueAt: at?.toISOString() ?? null, hasTime, via });
      }
      return { changed: true, follow: [], dates: true };
    }
    case 'setEstimate': {
      if ((card.estimateMinutes ?? null) === action.minutes) return no;
      await tx.update(schema.card).set({ estimateMinutes: action.minutes, updatedAt: now }).where(eq(schema.card.id, cardId));
      return { changed: true, follow: [] };
    }
    case 'setPriority': {
      if (card.priority === action.value) return no;
      await tx.update(schema.card).set({ priority: action.value, updatedAt: now }).where(eq(schema.card.id, cardId));
      return { changed: true, follow: [] };
    }
    case 'addChecklist': {
      const existing = await tx
        .select({ text: schema.checklistItem.text, position: schema.checklistItem.position })
        .from(schema.checklistItem)
        .where(eq(schema.checklistItem.cardId, cardId))
        .orderBy(desc(schema.checklistItem.position));
      const have = new Set(existing.map((e) => e.text.trim().toLowerCase()));
      const items = action.items.filter((t) => !have.has(t.trim().toLowerCase()));
      if (!items.length) return no;
      let pos = existing[0]?.position ?? null;
      for (const text of items) {
        pos = keyBetween(pos, null);
        await tx.insert(schema.checklistItem).values({ cardId, text, position: pos });
      }
      return { changed: true, follow: [] };
    }
    case 'notify': {
      // 0.63: Empfänger zum Ausführungszeitpunkt auflösen, nur mit Boardzugriff, je Person einmal
      const people = await notifyRecipients(tx, card, action.recipients);
      if (!people.length) return { ...no, note: trK("Nachricht an niemanden: {0}", emptyReason(action.recipients)) };
      // Auch die auslösende Person, falls sie Empfänger ist: actorId null
      await notify(tx, { userIds: people, type: 'automation', boardId: card.boardId, cardId, actorId: null, text: action.text });
      return { changed: true, follow: [], note: trK("Nachricht an {0}", people.length === 1 ? trK("1 Person") : trK("{0} Personen", people.length)) };
    }
    case 'labels': {
      const ids = [...new Set([...action.add, ...action.remove])];
      const valid = ids.length
        ? await tx
            .select({ id: schema.label.id })
            .from(schema.label)
            .where(and(inArray(schema.label.id, ids), eq(schema.label.boardId, card.boardId)))
        : [];
      if (valid.length !== ids.length) throw new AutomationError(trK("Ein Label gibt es nicht mehr."));
      let changed = false;
      // Entfernen geht vor Hinzufügen nur, wenn ein Label in beiden Listen stünde – das verhindert der Editor
      for (const labelId of action.add) {
        const r = await tx.insert(schema.cardLabel).values({ cardId, labelId }).onConflictDoNothing().returning();
        changed ||= r.length > 0;
      }
      if (action.remove.length) {
        const r = await tx
          .delete(schema.cardLabel)
          .where(and(eq(schema.cardLabel.cardId, cardId), inArray(schema.cardLabel.labelId, action.remove)))
          .returning();
        changed ||= r.length > 0;
      }
      return { changed, follow: [] };
    }
    case 'setField':
    case 'clearField':
    case 'fieldOptions': {
      const f = fields.get(action.fieldId);
      if (!f) throw new AutomationError(trK("Das eigene Feld gibt es nicht mehr."));
      const cur = ((card.custom ?? {}) as Record<string, unknown>)[f.id];
      let next: unknown;
      try {
        if (action.type === 'clearField') next = null;
        else if (action.type === 'setField') next = normalizeFieldValue(f as CustomField, action.value);
        else {
          if (f.type !== 'multiselect') throw new AutomationError(trK("„{0}“ ist keine Mehrfachauswahl mehr.", f.name));
          const have = Array.isArray(cur) ? cur.map(String) : [];
          next = normalizeFieldValue(f as CustomField, [...have.filter((o) => !action.remove.includes(o)), ...action.add.filter((o) => !have.includes(o))]);
        }
      } catch (err) {
        if (err instanceof AutomationError) throw err;
        throw new AutomationError(`„${f.name}“: ${(err as Error).message}`);
      }
      if (f.type === 'person' && next) {
        const [m] = await tx
          .select({ id: schema.boardAccess.userId })
          .from(schema.boardAccess)
          .where(and(eq(schema.boardAccess.boardId, card.boardId), eq(schema.boardAccess.userId, String(next))));
        if (!m) throw new AutomationError(trK("Die Person ist nicht mehr im Board."));
      }
      if (stable(cur ?? null) === stable(next ?? null)) return no;
      if (next === null || next === undefined) await tx.execute(dsql`update card set custom = custom - ${f.id}, updated_at = now() where id = ${cardId}`);
      else
        await tx.execute(
          dsql`update card set custom = jsonb_set(custom, ${`{${f.id}}`}::text[], ${JSON.stringify(next)}::jsonb, true), updated_at = now() where id = ${cardId}`,
        );
      // 0.79: Feldänderungen im Verlauf (ohne Person – „wer hat gesetzt“ zählt nur Menschen)
      await logActivity(tx, cardId, null, 'field', { fieldId: f.id, name: f.name, type: f.type, from: cur ?? null, to: next ?? null, via });
      return { changed: true, follow: [] };
    }
    case 'archive': {
      await tx.update(schema.card).set({ archivedAt: now }).where(eq(schema.card.id, cardId));
      const { stopTimersOnCard } = await import('./routes/time.js');
      await stopTimersOnCard(tx, cardId);
      await logActivity(tx, cardId, null, 'archived', { via });
      return { changed: true, follow: [] };
    }
  }
}

/**
 * 0.81: Folgekarte – im selben Board oder (mit Bearbeitungsrecht der Person, die die Regel angelegt hat)
 * in einem anderen. Übernimmt gleichnamige Felder gleichen Typs und gleichnamige Labels.
 */
async function createFollowCard(
  ctx: Ctx,
  rule: AutomationRow,
  card: NonNullable<Awaited<ReturnType<typeof loadCard>>>,
  action: Extract<AutomationAction, { type: 'createCard' }>,
  fields: Map<string, FieldRow>,
): Promise<{ changed: boolean; follow: FiredEvent[]; note?: string }> {
  const { tx } = ctx;
  const target = action.boardId ?? card.boardId;
  if (target !== card.boardId) {
    if (!rule.createdBy) throw new AutomationError(trK("Folgekarten in andere Boards brauchen eine Person, die die Regel angelegt hat."));
    const [acc] = await tx
      .select({ role: schema.boardAccess.role })
      .from(schema.boardAccess)
      .where(and(eq(schema.boardAccess.boardId, target), eq(schema.boardAccess.userId, rule.createdBy)));
    if (!acc || (acc.role !== 'owner' && acc.role !== 'editor')) throw new AutomationError(trK("Kein Bearbeitungsrecht mehr im Ziel-Board – die Regel muss angepasst werden."));
    const blocked = await boardBlocked(tx, target);
    if (blocked) throw new AutomationError(trK("Ziel-Board: {0}", blocked));
  }
  const [col] = await tx.select().from(schema.column).where(and(eq(schema.column.id, action.columnId), eq(schema.column.boardId, target)));
  if (!col) throw new AutomationError(trK("Die Zielspalte der Folgekarte gibt es nicht mehr."));
  const { insertCard, finishCardCreate } = await import('./cardCreate.js');
  const [srcBoard] = await tx.select({ title: schema.board.title }).from(schema.board).where(eq(schema.board.id, card.boardId));
  const title = action.title.replaceAll('{titel}', card.title).replaceAll(trK("{Titel}"), card.title).slice(0, 500);
  const newId = await insertCard(tx, {
    boardId: target,
    columnId: col.id,
    columnTitle: col.title,
    title,
    placement: 'bottom',
    actorId: null,
    activity: { via: rule.name, from: card.title, fromBoard: target !== card.boardId ? (srcBoard?.title ?? null) : null },
  });
  const custom: Record<string, unknown> = {};
  if (action.copy.fields) {
    const targetFields = target === card.boardId ? [...fields.values()] : await tx.select().from(schema.customField).where(eq(schema.customField.boardId, target));
    const src = (card.custom ?? {}) as Record<string, unknown>;
    for (const [id, v] of Object.entries(src)) {
      const f = fields.get(id);
      if (!f || f.type === 'approval' || f.type === 'sequence' || f.type === 'person') continue;
      const t = targetFields.find((x) => x.name.toLowerCase() === f.name.toLowerCase() && x.type === f.type);
      if (!t) continue;
      if (f.type === 'select' || f.type === 'multiselect') {
        // Auswahl über die Beschriftung abbilden (IDs gehören zum Feld)
        const label = (oid: unknown) => f.options.find((o) => o.id === oid)?.label?.toLowerCase();
        const map = (oid: unknown) => t.options.find((o) => o.label.toLowerCase() === label(oid))?.id;
        const mapped = Array.isArray(v) ? v.map(map).filter(Boolean) : map(v);
        if (mapped && (!Array.isArray(mapped) || mapped.length)) custom[t.id] = mapped;
      } else custom[t.id] = v;
    }
  }
  const patch: Partial<typeof schema.card.$inferInsert> = {};
  if (Object.keys(custom).length) patch.custom = custom;
  if (action.copy.description && card.description) patch.description = card.description;
  if (Object.keys(patch).length) await tx.update(schema.card).set(patch).where(eq(schema.card.id, newId));
  if (action.copy.labels && card.labelIds.length) {
    const src = await tx.select().from(schema.label).where(inArray(schema.label.id, card.labelIds));
    const dst = await tx.select().from(schema.label).where(eq(schema.label.boardId, target));
    const ids = src.map((l) => dst.find((d) => d.name.toLowerCase() === l.name.toLowerCase() && !!l.name)?.id ?? (target === card.boardId ? l.id : null)).filter((x): x is string => !!x);
    if (ids.length) await tx.insert(schema.cardLabel).values([...new Set(ids)].map((labelId) => ({ cardId: newId, labelId }))).onConflictDoNothing();
  }
  if (action.copy.assignees) {
    const people = (await tx.select({ id: schema.cardAssignee.userId }).from(schema.cardAssignee).where(eq(schema.cardAssignee.cardId, card.id))).map((a) => a.id);
    const ok = people.length
      ? (await tx.select({ id: schema.boardAccess.userId }).from(schema.boardAccess).where(and(eq(schema.boardAccess.boardId, target), inArray(schema.boardAccess.userId, people)))).map((x) => x.id)
      : [];
    if (ok.length) await tx.insert(schema.cardAssignee).values(ok.map((userId) => ({ cardId: newId, userId }))).onConflictDoNothing();
  }
  await finishCardCreate(tx, { boardId: target, cardId: newId, columnId: col.id, actorId: null });
  await logActivity(tx, card.id, null, 'automation', { name: rule.name, automationId: rule.id, actions: [trK("Folgekarte „{0}“ angelegt", title)] });
  return { changed: true, follow: [], note: trK("Folgekarte „{0}“", title) };
}

/* ---------- Überfällig: Hintergrundprüfung ---------- */

const PAGE = 200;
const MAX_PER_SCAN = 5000;

/**
 * Jede Minute: Karten mit überschrittener Frist an Boards mit „überfällig“-Regeln.
 * Ausgewählt werden nur Karten, für die mindestens eine Regel bei dieser Frist noch nicht lief (N01);
 * abgearbeitet wird seitenweise in fester Reihenfolge, damit keine Karte dauerhaft hinten bleibt.
 */
export async function scanOverdueAutomations(): Promise<number> {
  const { withLock } = await import('./mail.js');
  let processed = 0;
  await withLock(424246, async () => {
    const deadline = dsql`(case when ${schema.card.dueHasTime} then ${schema.card.dueAt}
      else ((((${schema.card.dueAt} at time zone 'UTC')::date + 1)::timestamp) at time zone ${config.timeZone}) end)`;
    // Schlüssel wie im Code: Date#toISOString() der Frist
    const dueKey = dsql`to_char(${schema.card.dueAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
    const pending = dsql`exists (
      select 1 from ${schema.automation} a
      where a.board_id = ${schema.card.boardId} and a.enabled and a.trigger->>'type' = 'overdue'
        and not exists (select 1 from ${schema.automationRun} r where r.automation_id = a.id and r.card_id = ${schema.card.id} and r.key = ${dueKey})
    )`;
    let after = '00000000-0000-0000-0000-000000000000';
    const boardCache = new Map<string, { refs?: RuleRefs; names?: DescribeContext; blocked?: string }>();
    for (;;) {
      const cards = await db
        .select({ id: schema.card.id, boardId: schema.card.boardId, dueAt: schema.card.dueAt })
        .from(schema.card)
        .where(
          and(
            gt(schema.card.id, after),
            isNull(schema.card.completedAt),
            isNull(schema.card.archivedAt),
            dsql`${schema.card.dueAt} is not null`,
            dsql`${deadline} < now()`,
            dsql`${deadline} > now() - interval '30 days'`,
            pending,
          ),
        )
        .orderBy(asc(schema.card.id))
        .limit(PAGE);
      for (const c of cards) {
        await db.transaction((tx) =>
          fireAutomations(tx, { boardId: c.boardId, cardId: c.id, event: { type: 'overdue', key: c.dueAt!.toISOString() }, actorId: null }, boardCache),
        );
        processed++;
      }
      if (cards.length < PAGE || processed >= MAX_PER_SCAN) break;
      after = cards.at(-1)!.id;
    }
  });
  return processed;
}

/** Stündlich: Zustandszeilen gelöschter Karten entfernen (die Tabelle hat bewusst keinen Fremdschlüssel zur Karte) */
export async function cleanupAutomationStates(): Promise<number> {
  const r = await db.execute(dsql`delete from automation_state s where not exists (select 1 from card c where c.id = s.card_id)`);
  return (r as unknown as { count?: number }).count ?? 0;
}

/* ---------- Zeitjobs (0.61): „Start/Frist erreicht“ und Neuprüfung zeitabhängiger Zustände ---------- */

/** „jetzt“ beim Planen ist noch nicht vergangen */
const PLAN_GRACE_MS = 60_000;

const dateJobRef = (a: AutomationRow, d: { iso: string; hasTime: boolean } | null) => (d ? `${d.iso}|${d.hasTime ? 1 : 0}|r${a.revision}` : '');

/** Regeln eines Boards, die geplante Zeitpunkte brauchen */
async function timedRules(tx: Tx, boardId: string, only?: string) {
  const rows = await tx
    .select()
    .from(schema.automation)
    .where(and(eq(schema.automation.boardId, boardId), eq(schema.automation.enabled, true), only ? eq(schema.automation.id, only) : undefined));
  return rows.filter((a) => a.trigger.type === 'dateReached' || (a.mode === 'state' && groupHasTimePredicate(ruleWhen(a))));
}

async function upsertJob(tx: Tx, v: { automationId: string; cardId: string; kind: 'date' | 'recheck'; runAt: Date; ref: string }) {
  await tx
    .insert(schema.automationJob)
    .values({ ...v, occurrence: 0, status: 'pending', attempts: 0 })
    .onConflictDoUpdate({
      target: [schema.automationJob.automationId, schema.automationJob.cardId, schema.automationJob.kind],
      set: { runAt: v.runAt, ref: v.ref, occurrence: 0, status: 'pending', attempts: 0, updatedAt: new Date() },
    });
}

async function dropJob(tx: Tx, automationId: string, cardId: string, kind: 'date' | 'recheck') {
  await tx
    .delete(schema.automationJob)
    .where(and(eq(schema.automationJob.automationId, automationId), eq(schema.automationJob.cardId, cardId), eq(schema.automationJob.kind, kind)));
}

/**
 * Zeitpunkte einer Karte (neu) planen – nach jeder Kartenänderung (aus `emitCard`) und nach Zeitjobs.
 * Termin verschoben oder Regel geändert → neuer Bezug, der alte Zeitpunkt entfällt. Ein Zeitpunkt, der beim
 * Planen schon vergangen ist, wird nicht nachgeholt. Unveränderter Bezug lässt den Job (und seine
 * Wiederholungen) unberührt.
 */
export async function planAutomationJobs(tx: Tx, boardId: string, cardId: string, now = new Date(), rules?: AutomationRow[]): Promise<void> {
  const list = rules ?? (await timedRules(tx, boardId));
  if (!list.length) return;
  const [card] = await tx.select().from(schema.card).where(eq(schema.card.id, cardId));
  if (!card || card.boardId !== boardId) return;
  const jobs = await tx.select().from(schema.automationJob).where(eq(schema.automationJob.cardId, cardId));
  let state: Awaited<ReturnType<typeof automationCardState>> | undefined;
  for (const a of list) {
    if (a.trigger.type === 'dateReached') {
      const t = a.trigger;
      const job = jobs.find((j) => j.automationId === a.id && j.kind === 'date');
      const td = triggerCardDate({ startAt: card.startAt?.toISOString() ?? null, startHasTime: card.startHasTime, dueAt: card.dueAt?.toISOString() ?? null, dueHasTime: card.dueHasTime, custom: (card.custom ?? {}) as Record<string, unknown> }, t);
      const d = card.archivedAt || card.completedAt ? null : td.date;
      const at = dateReachedAt(td.which, t.offset, d, ruleTimeZone(a));
      if (!at) {
        if (job) await dropJob(tx, a.id, cardId, 'date');
        continue;
      }
      const ref = dateJobRef(a, d);
      if (job?.ref === ref) continue;
      if (at.getTime() >= now.getTime() - PLAN_GRACE_MS) await upsertJob(tx, { automationId: a.id, cardId, kind: 'date', runAt: at, ref });
      else if (job) await dropJob(tx, a.id, cardId, 'date');
    }
    if (a.mode === 'state') {
      const job = jobs.find((j) => j.automationId === a.id && j.kind === 'recheck');
      state ??= await automationCardState(tx, cardId);
      const next = state && !state.archived ? nextTimeBoundary(ruleWhen(a), forRule({ ...state, now: now.getTime() }, a)) : null;
      if (next === null) {
        if (job) await dropJob(tx, a.id, cardId, 'recheck');
      } else if (!job || job.status !== 'pending' || job.runAt.getTime() !== next) {
        await upsertJob(tx, { automationId: a.id, cardId, kind: 'recheck', runAt: new Date(next), ref: '' });
      }
    }
  }
}

/** Eine Regel für alle Karten des Boards planen (Anlegen, Ändern, Einschalten); ausgeschaltet → Jobs weg */
export async function planAutomationRule(tx: Tx, a: AutomationRow, now = new Date()): Promise<void> {
  await tx.delete(schema.automationJob).where(eq(schema.automationJob.automationId, a.id));
  if (!a.enabled) return;
  const rules = (await timedRules(tx, a.boardId, a.id)).filter((r) => r.id === a.id);
  if (!rules.length) return;
  const cards = await tx
    .select({ id: schema.card.id })
    .from(schema.card)
    .where(and(eq(schema.card.boardId, a.boardId), isNull(schema.card.archivedAt)));
  for (const c of cards) await planAutomationJobs(tx, a.boardId, c.id, now, rules);
}

/**
 * Fällige Zeitjobs ausführen (alle 30 Sekunden; mehrere Server dürfen parallel laufen – SKIP LOCKED).
 * Vor der Ausführung wird alles erneut geprüft (Regel aktiv und unverändert, Termin unverändert, Karte
 * offen). Liegt der Zeitpunkt länger als die Toleranz zurück (Server war nicht erreichbar), wird nicht
 * nachgeholt – außer die Regel erlaubt ausdrücklich ein begrenztes Nachholen.
 */
export async function runAutomationJobs(now = new Date(), limit = 200): Promise<number> {
  let n = 0;
  for (; n < limit; n++) {
    let picked: { automationId: string; cardId: string; kind: 'date' | 'recheck' } | null = null;
    try {
      const had = await db.transaction(async (tx) => {
        const [job] = await tx
          .select()
          .from(schema.automationJob)
          .where(and(eq(schema.automationJob.status, 'pending'), lte(schema.automationJob.runAt, now)))
          .orderBy(asc(schema.automationJob.runAt))
          .limit(1)
          .for('update', { skipLocked: true });
        if (!job) return false;
        picked = job;
        await runJob(tx, job, now);
        return true;
      });
      if (!had) break;
    } catch (err) {
      console.error(trK("Zeitjob"), err);
      const p = picked as { automationId: string; cardId: string; kind: 'date' | 'recheck' } | null;
      if (!p) break;
      const key = and(eq(schema.automationJob.automationId, p.automationId), eq(schema.automationJob.cardId, p.cardId), eq(schema.automationJob.kind, p.kind));
      const [j] = await db.select({ attempts: schema.automationJob.attempts }).from(schema.automationJob).where(key);
      const attempts = (j?.attempts ?? 0) + 1;
      await db
        .update(schema.automationJob)
        .set(attempts >= 5 ? { status: 'failed', attempts, updatedAt: now } : { attempts, runAt: new Date(now.getTime() + 60_000 * 2 ** attempts), updatedAt: now })
        .where(key);
    }
  }
  return n;
}

type JobRow = typeof schema.automationJob.$inferSelect;

async function runJob(tx: Tx, job: JobRow, now: Date): Promise<void> {
  const key = and(eq(schema.automationJob.automationId, job.automationId), eq(schema.automationJob.cardId, job.cardId), eq(schema.automationJob.kind, job.kind));
  const [a] = await tx.select().from(schema.automation).where(eq(schema.automation.id, job.automationId));
  const [card] = await tx.select({ boardId: schema.card.boardId }).from(schema.card).where(eq(schema.card.id, job.cardId));
  if (!a || !a.enabled || !card || card.boardId !== a.boardId) {
    await tx.delete(schema.automationJob).where(key);
    return;
  }
  await lockCard(tx, job.cardId);
  if (job.kind === 'recheck') {
    await tx.delete(schema.automationJob).where(key);
    await evaluateStateRules(tx, { boardId: a.boardId, cardId: job.cardId, actorId: null });
    await planAutomationJobs(tx, a.boardId, job.cardId, now);
    return;
  }
  // „Start/Frist erreicht“: Bezug noch derselbe? Sonst nur neu planen (der alte Zeitpunkt entfällt)
  const [c] = await tx.select().from(schema.card).where(eq(schema.card.id, job.cardId));
  const t = a.trigger;
  if (t.type !== 'dateReached' || !c || c.archivedAt || c.completedAt) {
    await tx.delete(schema.automationJob).where(key);
    return;
  }
  const d = triggerCardDate({ startAt: c.startAt?.toISOString() ?? null, startHasTime: c.startHasTime, dueAt: c.dueAt?.toISOString() ?? null, dueHasTime: c.dueHasTime, custom: (c.custom ?? {}) as Record<string, unknown> }, t).date;
  if (dateJobRef(a, d) !== job.ref) {
    await tx.delete(schema.automationJob).where(key);
    await planAutomationJobs(tx, a.boardId, job.cardId, now);
    return;
  }
  const claim = `date:${job.ref}:${job.occurrence}`;
  const allowed = (AUTOMATION_JOB_TOLERANCE_MIN + (t.catchUpMinutes ?? 0)) * 60_000;
  if (now.getTime() - job.runAt.getTime() > allowed) {
    // Verpasst (Server war nicht erreichbar): festhalten, nicht nachholen
    await tx
      .insert(schema.automationRun)
      .values({
        automationId: a.id,
        cardId: job.cardId,
        key: claim,
        ok: false,
        result: 'missed',
        event: 'dateReached',
        revision: a.revision,
        message: trK("Verpasst – zum geplanten Zeitpunkt lief der Server nicht. Nicht nachgeholt."),
      })
      .onConflictDoNothing();
    await advanceJob(tx, job, a, now, 'missed');
    return;
  }
  const ctx: Ctx = { tx, boardId: a.boardId, actorId: null, chain: new Set(), depth: 0, eventAt: job.runAt };
  await runEventRule(ctx, a, job.cardId, 'dateReached', claim);
  await advanceJob(tx, job, a, now, 'done');
}

/** Nach einem Zeitpunkt: nächste Wiederholung planen oder abschließen (verpasste Wiederholungen werden übersprungen) */
async function advanceJob(tx: Tx, job: JobRow, a: AutomationRow, now: Date, status: 'done' | 'missed') {
  const key = and(eq(schema.automationJob.automationId, job.automationId), eq(schema.automationJob.cardId, job.cardId), eq(schema.automationJob.kind, job.kind));
  const t = a.trigger;
  if (t.type === 'dateReached' && t.repeat && job.occurrence < t.repeat.max) {
    let next = nextRepeatAt(job.runAt, t.repeat, ruleTimeZone(a));
    let occ = job.occurrence + 1;
    while (next.getTime() < now.getTime() - PLAN_GRACE_MS && occ < t.repeat.max) {
      next = nextRepeatAt(next, t.repeat, ruleTimeZone(a));
      occ++;
    }
    if (next.getTime() >= now.getTime() - PLAN_GRACE_MS) {
      await tx.update(schema.automationJob).set({ runAt: next, occurrence: occ, status: 'pending', attempts: 0, updatedAt: now }).where(key);
      return;
    }
  }
  await tx.update(schema.automationJob).set({ status, updatedAt: now }).where(key);
}

/** Stündlich: Zeitjobs gelöschter Karten entfernen */
export async function cleanupAutomationJobs(): Promise<number> {
  const r = await db.execute(dsql`delete from automation_job j where not exists (select 1 from card c where c.id = j.card_id)`);
  return (r as unknown as { count?: number }).count ?? 0;
}

/** Für die Regelliste: geplante, nächste und verpasste Zeitpunkte */
export async function plannedSummary(q: Tx | typeof db, ids: string[]): Promise<Map<string, { count: number; next: string | null; missed: number }>> {
  const out = new Map<string, { count: number; next: string | null; missed: number }>();
  if (!ids.length) return out;
  const rows = (await q.execute(dsql`
    select automation_id, count(*) filter (where status = 'pending')::int as count, min(run_at) filter (where status = 'pending') as next,
      count(*) filter (where status = 'missed')::int as missed
    from automation_job where automation_id in ${dsql`(${dsql.join(ids.map((i) => dsql`${i}::uuid`), dsql`, `)})`} group by automation_id`)) as unknown as {
    automation_id: string;
    count: number;
    next: Date | string | null;
    missed: number;
  }[];
  for (const r of rows) out.set(r.automation_id, { count: r.count, next: r.next ? new Date(r.next).toISOString() : null, missed: r.missed });
  return out;
}


/**
 * 0.62: Nach einer Kartenänderung die Nachfolger dieser Karte neu bewerten (Vorgänger erledigt oder wieder
 * geöffnet, Abhängigkeit geändert): Abgleich (`predecessorsDone`), Zustandsregeln, Zeitpunkte. Sperrreihenfolge
 * immer Vorgänger → Nachfolger.
 */
export async function automationsForDependents(tx: Tx, cardId: string, actorId: string | null): Promise<void> {
  const deps = await tx.select({ id: schema.cardDependency.cardId }).from(schema.cardDependency).where(eq(schema.cardDependency.dependsOnId, cardId));
  for (const { id } of deps) {
    const [c] = await tx.select({ boardId: schema.card.boardId, archivedAt: schema.card.archivedAt }).from(schema.card).where(eq(schema.card.id, id));
    if (!c || c.archivedAt) continue;
    const events = await detectChanges(tx, id);
    for (const event of events) await fireAutomations(tx, { boardId: c.boardId, cardId: id, event, actorId });
    await evaluateStateRules(tx, { boardId: c.boardId, cardId: id, actorId });
    await planAutomationJobs(tx, c.boardId, id);
  }
}


/* ---------- Empfänger (0.63) ---------- */

/** Empfänger einer Regelnachricht – wie bei Erinnerungen: Rollen, Personen, Gruppen (aktuelle Mitglieder), nur mit Boardzugriff */
export async function notifyRecipients(q: Tx | typeof db, card: { id: string; boardId: string; ownerId: string | null }, r: NotifyRecipients | undefined): Promise<string[]> {
  const rec = r ?? { assignees: true, users: [], groups: [] };
  const ids = new Set<string>();
  if (rec.assignees) for (const a of await q.select({ id: schema.cardAssignee.userId }).from(schema.cardAssignee).where(eq(schema.cardAssignee.cardId, card.id))) ids.add(a.id);
  if (rec.owner && card.ownerId) ids.add(card.ownerId);
  if (rec.watchers) for (const w of await q.select({ id: schema.cardWatcher.userId }).from(schema.cardWatcher).where(eq(schema.cardWatcher.cardId, card.id))) ids.add(w.id);
  for (const u of rec.users) ids.add(u);
  if (rec.groups.length) {
    const members = await q
      .select({ id: schema.groupMember.userId })
      .from(schema.groupMember)
      .innerJoin(schema.teamGroup, eq(schema.teamGroup.id, schema.groupMember.groupId))
      .innerJoin(schema.board, and(eq(schema.board.id, card.boardId), eq(schema.board.teamId, schema.teamGroup.teamId)))
      .innerJoin(schema.teamMember, and(eq(schema.teamMember.teamId, schema.teamGroup.teamId), eq(schema.teamMember.userId, schema.groupMember.userId)))
      .where(inArray(schema.groupMember.groupId, rec.groups));
    for (const m of members) ids.add(m.id);
  }
  if (!ids.size) return [];
  const allowed = await q
    .select({ id: schema.boardAccess.userId })
    .from(schema.boardAccess)
    .where(and(eq(schema.boardAccess.boardId, card.boardId), inArray(schema.boardAccess.userId, [...ids])));
  return allowed.map((x) => x.id).sort();
}

function emptyReason(r: NotifyRecipients | undefined): string {
  const rec = r ?? { assignees: true, users: [], groups: [] };
  const parts = [
    ...(rec.assignees ? [trK("niemand zuständig")] : []),
    ...(rec.owner ? [trK("keine Hauptverantwortung")] : []),
    ...(rec.watchers ? [trK("niemand beobachtet die Karte")] : []),
    ...(rec.users.length || rec.groups.length ? [trK("die gewählten Personen/Gruppen haben keinen Zugriff (mehr)")] : []),
  ];
  return parts.join(', ') || trK("keine Empfänger gewählt");
}

/* ---------- Knopf an der Karte (0.63) ---------- */

/**
 * „Manuell“: dieselben Bedingungen und Aktionen wie jede Regel, ausgelöst von einer Person an einer Karte.
 * Bedingungen nicht erfüllt → nichts passiert, die Antwort nennt die offenen Bedingungen. `opId` macht
 * einen doppelten Klick oder eine wiederholte Übertragung wirkungslos.
 */
export async function applyRuleManually(
  tx: Tx,
  a: AutomationRow,
  cardId: string,
  actorId: string,
  opId?: string,
): Promise<{ status: 'ok' | 'skipped' | 'failed' | 'notMet' | 'problem'; message?: string | null; result?: string | null; open?: AutomationPredicate[] }> {
  const ctx: Ctx = { tx, boardId: a.boardId, actorId, chain: new Set(), depth: 0 };
  await lockCard(tx, cardId);
  const refs = (ctx.refs = await boardRefs(tx, a.boardId));
  const problems = ruleProblems({ trigger: a.trigger, when: ruleWhen(a), actions: a.actions }, refs);
  if (problems.length) return { status: 'problem', message: trK("Regel muss repariert werden: {0}", problems[0]) };
  const state = await automationCardState(tx, cardId);
  if (!state || state.boardId !== a.boardId) return { status: 'problem', message: trK("Karte nicht gefunden.") };
  if (state.archived) return { status: 'notMet', message: trK("Die Karte ist archiviert."), open: [] };
  const details: PredicateResult[] = [];
  if (!evaluateGroup(ruleWhen(a), await withPeople(tx, forRule(state, a), ruleWhen(a), cardId, a.boardId, actorId), refs.fields, details)) return { status: 'notMet', open: details.filter((d) => !d.ok).map((d) => d.predicate) };
  const res = await applyRule(ctx, a, cardId, 'manual', opId ? `manual:${opId}` : null);
  const [run] = await tx
    .select({ message: schema.automationRun.message, result: schema.automationRun.result })
    .from(schema.automationRun)
    .where(and(eq(schema.automationRun.automationId, a.id), eq(schema.automationRun.cardId, cardId)))
    .orderBy(desc(schema.automationRun.id))
    .limit(1);
  return { status: res, message: run?.message ?? null, result: run?.result ?? null };
}

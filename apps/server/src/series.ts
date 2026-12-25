import { trK } from './locale.js';
/*
 * 0.66: Wiederkehrende Karten als Serie (Prüfbericht 0.63, Paket 3).
 *
 * - Eine Serie (card_series) hat Regel, Zeitzone, Vorlage, Status und den zuletzt erzeugten Vorkommensschlüssel.
 * - Karten verweisen auf Serie und Vorkommen; der eindeutige Index (series_id, occurrence_key) verhindert Doppel.
 * - Wer ein Vorkommen erzeugt, sperrt zuerst die Serienzeile (FOR UPDATE) – Erledigen, Planer und
 *   Regeländerung laufen damit nacheinander, nie doppelt.
 * - Die Termine rechnet ausschließlich packages/shared/src/series.ts (dieselbe Rechnung wie die Vorschau).
 * - `card.recurrence` bleibt als Spiegel für ältere Clients (Symbol, alte Bearbeitung) erhalten.
 */
import { and, asc, eq, inArray, isNull, ne, sql as dsql } from 'drizzle-orm';
import {
  addLocalDays,
  afterCompletionDate,
  createFrom,
  keysBetween,
  legacyRecurrence,
  localDateOf,
  occurrenceDates,
  roleAtLeast,
  seriesDates,
  seriesFromRecurrence,
  SERIES_LIMITED_CATCH_UP,
  type CardSeries,
  type Recurrence,
  type Role,
  type SeriesRule,
} from '@kaba/shared';
import { config } from './config.js';
import { db, schema, type Tx } from './db/index.js';
import { logActivity } from './collab.js';

type Card = typeof schema.card.$inferSelect;
type Series = typeof schema.cardSeries.$inferSelect;
type SeriesTemplate = Series['template'];

/** Lokales Datum (und Uhrzeit) eines gespeicherten Termins in der Zeitzone der Serie */
export function localDateTime(at: Date, hasTime: boolean, timeZone: string): { date: string; time: string | null } {
  if (!hasTime) return { date: at.toISOString().slice(0, 10), time: null };
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit' }).formatToParts(at);
  const g = (t: string) => parts.find((p) => p.type === t)?.value ?? '00';
  return { date: localDateOf(at, timeZone), time: `${g('hour')}:${g('minute')}` };
}

const todayIn = (timeZone: string, now = new Date()) => localDateOf(now, timeZone);

export function seriesDto(s: Series, openCards: number): CardSeries {
  return {
    id: s.id,
    boardId: s.boardId,
    rule: s.rule,
    version: s.version,
    timeZone: s.timeZone,
    status: s.status,
    statusReason: s.statusReason,
    lastKey: s.lastKey,
    generated: s.generated,
    openCards,
  };
}

export async function openCardsOf(q: Tx | typeof db, seriesId: string, exceptId?: string): Promise<number> {
  const [r] = await q
    .select({ n: dsql<number>`count(*)::int` })
    .from(schema.card)
    .where(and(eq(schema.card.seriesId, seriesId), isNull(schema.card.completedAt), isNull(schema.card.archivedAt), exceptId ? ne(schema.card.id, exceptId) : undefined));
  return r?.n ?? 0;
}

export async function seriesForCard(q: Tx | typeof db, seriesId: string | null): Promise<CardSeries | null> {
  if (!seriesId) return null;
  const [s] = await q.select().from(schema.cardSeries).where(eq(schema.cardSeries.id, seriesId));
  return s ? seriesDto(s, await openCardsOf(q, s.id)) : null;
}

/** Inhalt künftiger Karten aus einer Karte (Kommentare, Zeiten, Erledigt-Status nie) */
export async function templateFromCard(tx: Tx, card: Card): Promise<SeriesTemplate> {
  const [labels, assignees, items] = await Promise.all([
    tx.select({ id: schema.cardLabel.labelId }).from(schema.cardLabel).where(eq(schema.cardLabel.cardId, card.id)),
    tx.select({ id: schema.cardAssignee.userId }).from(schema.cardAssignee).where(eq(schema.cardAssignee.cardId, card.id)),
    tx.select({ text: schema.checklistItem.text, position: schema.checklistItem.position }).from(schema.checklistItem).where(eq(schema.checklistItem.cardId, card.id)),
  ]);
  return {
    title: card.title,
    description: card.description,
    priority: card.priority,
    labelIds: labels.map((l) => l.id),
    assigneeIds: assignees.map((a) => a.id),
    custom: card.custom ?? {},
    estimateMinutes: card.estimateMinutes,
    checklist: items.sort((a, b) => (a.position < b.position ? -1 : a.position > b.position ? 1 : 0)).map((i) => i.text),
    coverColor: card.cover?.type === 'color' ? card.cover : null,
  };
}

/** Termin eines Vorkommens als Zeitpunkt (ganztägig: Ende des Tages zählt noch als „heute“) */
function occurrencePassed(rule: SeriesRule, date: string, timeZone: string, now: Date): boolean {
  const { due } = occurrenceDates(rule, date, timeZone);
  return due.hasTime ? new Date(due.iso) < now : date < todayIn(timeZone, now);
}

/** Vorkommensschlüssel einer Karte: Datum ihrer Frist (sonst heute) in der Serienzeitzone */
function keyOfCard(card: Pick<Card, 'dueAt' | 'dueHasTime'>, timeZone: string): string {
  return card.dueAt ? localDateTime(card.dueAt, card.dueHasTime, timeZone).date : todayIn(timeZone);
}

/* ---------- Anlegen und Ändern ---------- */

/**
 * Serie zu einer Karte anlegen. Die Karte wird das erste Vorkommen; bei Kalenderarten bekommt sie den ersten
 * Termin der Regel (Frist und ggf. Start).
 */
export async function createSeriesForCard(tx: Tx, card: Card, rule: SeriesRule, actorId: string | null, mirror?: Recurrence): Promise<Series> {
  const timeZone = config.timeZone;
  let key = keyOfCard(card, timeZone);
  const patch: Partial<typeof schema.card.$inferInsert> = {};
  if (rule.mode !== 'afterCompletion') {
    const first = seriesDates(rule, { limit: 1 })[0];
    if (first) {
      key = first;
      const { due, start } = occurrenceDates(rule, first, timeZone);
      patch.dueAt = new Date(due.iso);
      patch.dueHasTime = due.hasTime;
      patch.startAt = start ? new Date(start.iso) : null;
      patch.startHasTime = !!start?.hasTime;
      if (!card.dueAt || card.dueAt.getTime() !== patch.dueAt.getTime()) patch.dueReminderSentAt = null;
    }
  }
  const [s] = await tx
    .insert(schema.cardSeries)
    .values({ boardId: card.boardId, rule, timeZone, template: await templateFromCard(tx, card), lastKey: key, generated: 1, createdBy: actorId })
    .returning();
  await tx
    .update(schema.card)
    .set({ ...patch, seriesId: s!.id, occurrenceKey: key, recurrence: mirror ?? legacyRecurrence(rule), updatedAt: new Date() })
    .where(eq(schema.card.id, card.id));
  return s!;
}

/** Bisherige Wiederholung einer Karte als Serie (Erledigungsserie bleibt Erledigungsserie) */
export function ruleFromLegacy(card: Pick<Card, 'dueAt' | 'dueHasTime' | 'startAt' | 'startHasTime'>, rec: Recurrence, timeZone = config.timeZone): SeriesRule {
  const due = card.dueAt ? localDateTime(card.dueAt, card.dueHasTime, timeZone) : null;
  const start = card.startAt ? localDateTime(card.startAt, card.startHasTime, timeZone) : null;
  return seriesFromRecurrence(rec, due?.date ?? null, due?.time ?? null, todayIn(timeZone), start);
}

/**
 * Alte Bearbeitung (`recurrence` im Karten-PATCH, KaBa-App bis 0.65): Serie anlegen bzw. ihre Regel aus dem
 * aktuellen Kartenstand neu setzen. `null` beendet die Serie.
 */
export async function applyLegacyRecurrence(tx: Tx, cardId: string, rec: Recurrence | null, actorId: string | null): Promise<void> {
  const [card] = await tx.select().from(schema.card).where(eq(schema.card.id, cardId));
  if (!card) return;
  if (!rec) {
    if (card.seriesId) await endSeries(tx, card.seriesId, trK("Wiederholung ausgeschaltet"));
    return;
  }
  const rule = ruleFromLegacy(card, rec);
  if (card.seriesId) {
    const [s] = await tx.select().from(schema.cardSeries).where(eq(schema.cardSeries.id, card.seriesId)).for('update');
    if (s && s.status !== 'ended') {
      const key = keyOfCard(card, s.timeZone);
      await tx
        .update(schema.cardSeries)
        .set({ rule: { ...rule, end: s.rule.end, skips: s.rule.skips, targetColumnId: s.rule.targetColumnId, copy: s.rule.copy, leadDays: s.rule.leadDays, catchUp: s.rule.catchUp }, template: await templateFromCard(tx, card), lastKey: key, version: s.version + 1, updatedAt: new Date() })
        .where(eq(schema.cardSeries.id, s.id));
      await setKeyIfFree(tx, s.id, card.id, key);
      return;
    }
  }
  // Alte Bearbeitung: die Karte behält ihre Termine (auch bei Kalenderbezug)
  const timeZone = config.timeZone;
  const key = keyOfCard(card, timeZone);
  const [s] = await tx
    .insert(schema.cardSeries)
    .values({ boardId: card.boardId, rule, timeZone, template: await templateFromCard(tx, card), lastKey: key, generated: 1, createdBy: actorId })
    .returning();
  await tx.update(schema.card).set({ seriesId: s!.id, occurrenceKey: key }).where(eq(schema.card.id, card.id));
}

/** Vorkommensschlüssel setzen, sofern keine andere Karte der Serie ihn trägt */
async function setKeyIfFree(tx: Tx, seriesId: string, cardId: string, key: string): Promise<void> {
  const [other] = await tx
    .select({ id: schema.card.id })
    .from(schema.card)
    .where(and(eq(schema.card.seriesId, seriesId), eq(schema.card.occurrenceKey, key), ne(schema.card.id, cardId)));
  if (!other) await tx.update(schema.card).set({ occurrenceKey: key }).where(eq(schema.card.id, cardId));
}

export async function endSeries(tx: Tx, seriesId: string, reason: string | null): Promise<void> {
  await tx
    .update(schema.cardSeries)
    .set({ status: 'ended', statusReason: reason, version: dsql`${schema.cardSeries.version} + 1`, updatedAt: new Date() })
    .where(eq(schema.cardSeries.id, seriesId));
  await tx.update(schema.card).set({ recurrence: null }).where(and(eq(schema.card.seriesId, seriesId), isNull(schema.card.completedAt)));
}

/** Regel ändern („diese und künftige“): offene Karten behalten ihre Termine, nur der Spiegel folgt */
export async function updateSeriesRule(tx: Tx, s: Series, rule: SeriesRule): Promise<void> {
  await tx.update(schema.cardSeries).set({ rule, version: s.version + 1, updatedAt: new Date() }).where(eq(schema.cardSeries.id, s.id));
  if (s.status !== 'ended')
    await tx
      .update(schema.card)
      .set({ recurrence: legacyRecurrence(rule) })
      .where(and(eq(schema.card.seriesId, s.id), isNull(schema.card.completedAt), isNull(schema.card.archivedAt)));
}

/* ---------- Prüfen, ob erzeugt werden darf ---------- */

async function blockReason(tx: Tx, s: Series, actorId: string | null): Promise<{ reason: string; column?: never } | { reason: ''; column: { id: string; title: string } }> {
  const { boardBlocked } = await import('./automation.js');
  const b = await boardBlocked(tx, s.boardId);
  if (b) return { reason: b.replace(trK("Regeln führen nichts aus"), trK("Serie pausiert")) };
  const cols = await tx
    .select({ id: schema.column.id, title: schema.column.title })
    .from(schema.column)
    .where(eq(schema.column.boardId, s.boardId))
    .orderBy(asc(schema.column.position));
  const col = s.rule.targetColumnId ? cols.find((c) => c.id === s.rule.targetColumnId) : cols[0];
  if (!col) return { reason: s.rule.targetColumnId ? trK("Die Zielspalte der Serie gibt es nicht mehr.") : trK("Das Board hat keine Spalte.") };
  if (actorId) {
    const [m] = await tx
      .select({ role: schema.boardAccess.role })
      .from(schema.boardAccess)
      .where(and(eq(schema.boardAccess.boardId, s.boardId), eq(schema.boardAccess.userId, actorId)));
    if (!m || !roleAtLeast(m.role as Role, 'editor')) return { reason: trK("Die Person, in deren Namen die Serie Karten anlegt, darf das Board nicht mehr bearbeiten.") };
  }
  return { reason: '', column: col };
}

async function block(tx: Tx, s: Series, reason: string): Promise<void> {
  await tx.update(schema.cardSeries).set({ status: 'blocked', statusReason: reason, updatedAt: new Date() }).where(eq(schema.cardSeries.id, s.id));
}

/* ---------- Vorkommen erzeugen ---------- */

/**
 * Ein Vorkommen als Karte anlegen – derselbe Anlageweg wie normale Karten (Position, Verlauf, Automationen
 * „Karte angelegt“ sofern `fireCreated`). Die Serie muss vom Aufrufer gesperrt sein. Gibt die neue Karten-ID
 * zurück oder null (schon vorhanden, gesperrt, keine Spalte).
 */
export async function spawnOccurrence(
  tx: Tx,
  s: Series,
  date: string,
  actorId: string | null,
  opts: { sourceCardId?: string | null; fireCreated?: boolean; key?: string } = {},
): Promise<string | null> {
  // Kalenderpläne: Schlüssel = Mustertermin. Erledigungsserien: Termin + Vorgänger (`followKey`), damit zwei
  // Abschlüsse am selben Tag zwei Folgen ergeben, dieselbe Karte aber nie mehr als eine.
  const key = opts.key ?? date;
  const [exists] = await tx
    .select({ id: schema.card.id })
    .from(schema.card)
    .where(and(eq(schema.card.seriesId, s.id), eq(schema.card.occurrenceKey, key)));
  if (exists) return null;
  const check = await blockReason(tx, s, actorId);
  if (check.reason) {
    await block(tx, s, check.reason);
    return null;
  }
  const col = check.column!;
  const rule = s.rule;
  const t = s.template;
  const { insertCard } = await import('./cardCreate.js');
  const id = await insertCard(tx, {
    boardId: s.boardId,
    columnId: col.id,
    columnTitle: col.title,
    title: t.title,
    placement: 'top',
    actorId,
    activity: { recurring: true, occurrence: date },
  });
  const { due, start } = occurrenceDates(rule, date, s.timeZone);
  let custom: Record<string, unknown> = {};
  if (rule.copy.fields && Object.keys(t.custom ?? {}).length) {
    const fields = await tx.select({ id: schema.customField.id }).from(schema.customField).where(eq(schema.customField.boardId, s.boardId));
    custom = Object.fromEntries(Object.entries(t.custom).filter(([k]) => fields.some((f) => f.id === k)));
  }
  await tx
    .update(schema.card)
    .set({
      description: rule.copy.description ? t.description : null,
      priority: t.priority,
      cover: t.coverColor,
      custom,
      estimateMinutes: rule.copy.estimate ? t.estimateMinutes : null,
      dueAt: new Date(due.iso),
      dueHasTime: due.hasTime,
      startAt: start ? new Date(start.iso) : null,
      startHasTime: !!start?.hasTime,
      seriesId: s.id,
      occurrenceKey: key,
      recurrence: legacyRecurrence(rule),
    })
    .where(eq(schema.card.id, id));
  // Labels und Personen erneut prüfen: nur, was es im Board noch gibt bzw. wer noch Zugriff hat
  if (rule.copy.labels && t.labelIds.length) {
    const ok = await tx.select({ id: schema.label.id }).from(schema.label).where(and(eq(schema.label.boardId, s.boardId), inArray(schema.label.id, t.labelIds)));
    if (ok.length) await tx.insert(schema.cardLabel).values(ok.map((l) => ({ cardId: id, labelId: l.id }))).onConflictDoNothing();
  }
  let people: string[] = [];
  if (rule.copy.assignees && t.assigneeIds.length) {
    people = (
      await tx
        .select({ id: schema.boardAccess.userId })
        .from(schema.boardAccess)
        .where(and(eq(schema.boardAccess.boardId, s.boardId), inArray(schema.boardAccess.userId, t.assigneeIds)))
    ).map((r) => r.id);
    if (people.length) await tx.insert(schema.cardAssignee).values(people.map((userId) => ({ cardId: id, userId }))).onConflictDoNothing();
  }
  if (rule.copy.checklist && t.checklist.length) {
    const keys = keysBetween(null, null, t.checklist.length);
    await tx.insert(schema.checklistItem).values(t.checklist.map((text, i) => ({ cardId: id, text, position: keys[i]!, done: false })));
  }
  // Beobachtende: wie bisher von der Vorgängerkarte, sonst die Zuständigen
  let watchers = people;
  if (opts.sourceCardId) {
    const w = await tx.select({ id: schema.cardWatcher.userId }).from(schema.cardWatcher).where(eq(schema.cardWatcher.cardId, opts.sourceCardId));
    watchers = [...new Set([...people, ...w.map((x) => x.id)])];
    if (watchers.length)
      watchers = (
        await tx
          .select({ id: schema.boardAccess.userId })
          .from(schema.boardAccess)
          .where(and(eq(schema.boardAccess.boardId, s.boardId), inArray(schema.boardAccess.userId, watchers)))
      ).map((r) => r.id);
  }
  if (watchers.length) await tx.insert(schema.cardWatcher).values(watchers.map((userId) => ({ cardId: id, userId }))).onConflictDoNothing();
  await tx
    .update(schema.cardSeries)
    .set({ lastKey: !s.lastKey || date > s.lastKey ? date : s.lastKey, generated: s.generated + 1, updatedAt: new Date() })
    .where(eq(schema.cardSeries.id, s.id));
  s.lastKey = !s.lastKey || date > s.lastKey ? date : s.lastKey;
  s.generated += 1;
  if (opts.fireCreated !== false) {
    const { fireAutomations } = await import('./automation.js');
    await fireAutomations(tx, { boardId: s.boardId, cardId: id, event: { type: 'created', columnId: col.id }, actorId });
  }
  return id;
}

/**
 * 0.76 (S01): Schlüssel einer Folge bei „Abstand nach Erledigung“ – Termin plus Vorgängerkarte bzw. laufende
 * Nummer. Der Termin darf sich wiederholen (zwei Abschlüsse am selben Tag), dieselbe Vorgängerkarte erzeugt über
 * den eindeutigen Index (series_id, occurrence_key) trotzdem höchstens eine Folge – auch bei Wiederöffnen.
 */
export function followKey(s: Pick<Series, 'rule' | 'generated'>, date: string, predecessorId: string | null): string | undefined {
  if (s.rule.mode !== 'afterCompletion') return undefined;
  return predecessorId ? `${date}~${predecessorId}` : `${date}~n${s.generated + 1}`;
}

/** Datumsteil eines Vorkommensschlüssels (Erledigungsserien hängen den Vorgänger an) */
export const keyDate = (key: string) => key.slice(0, 10);

/** Nächster Termin einer Erledigungs- bzw. kalenderbezogenen Erledigungsserie; null = Serie zu Ende */
export function nextAfterCompletion(s: Pick<Series, 'rule' | 'lastKey' | 'generated' | 'timeZone'>, card: Pick<Card, 'occurrenceKey'> | null, now = new Date()): string | null {
  const rule = s.rule;
  if (rule.mode === 'afterCompletion') {
    if (rule.end.type === 'count' && s.generated >= rule.end.count) return null;
    const d = afterCompletionDate(rule.pattern, todayIn(s.timeZone, now));
    if (rule.end.type === 'until' && d > rule.end.date) return null;
    return d;
  }
  let after = [s.lastKey, card?.occurrenceKey ? keyDate(card.occurrenceKey) : null].filter(Boolean).sort().at(-1) ?? addLocalDays(rule.start, -1);
  for (let round = 0; round < 40; round++) {
    const dates = seriesDates(rule, { after, limit: 50 });
    if (!dates.length) return null;
    const hit = dates.find((d) => !occurrencePassed(rule, d, s.timeZone, now));
    if (hit) return hit;
    after = dates.at(-1)!;
  }
  return null;
}

/**
 * Karte einer Serie wurde erledigt (Karten-PATCH, Automation „erledigen“, Auslassen): nächstes Vorkommen anlegen.
 * Ältere Karten mit `recurrence` ohne Serie werden dabei übernommen (`legacy`).
 */
export async function onSeriesCardCompleted(
  tx: Tx,
  cardId: string,
  actorId: string | null,
  opts: { legacy?: Recurrence | null; fireCreated?: boolean; now?: Date } = {},
): Promise<string | null> {
  const [card] = await tx.select().from(schema.card).where(eq(schema.card.id, cardId));
  if (!card) return null;
  let seriesId = card.seriesId;
  if (!seriesId) {
    if (!opts.legacy) return null;
    // Ältere Karte: Serie aus dem aktuellen Stand, die Karte behält ihre Termine und ist das erste Vorkommen
    await applyLegacyRecurrence(tx, card.id, opts.legacy, actorId);
    const [again] = await tx.select({ seriesId: schema.card.seriesId, occurrenceKey: schema.card.occurrenceKey }).from(schema.card).where(eq(schema.card.id, cardId));
    seriesId = again?.seriesId ?? null;
    card.occurrenceKey = again?.occurrenceKey ?? null;
    if (!seriesId) return null;
  }
  const [s] = await tx.select().from(schema.cardSeries).where(eq(schema.cardSeries.id, seriesId)).for('update');
  if (!s || s.status !== 'active' || s.rule.mode === 'calendar') return null;
  // Höchstens eine offene Folgeaufgabe
  if (await openCardsOf(tx, s.id, card.id)) return null;
  const next = nextAfterCompletion(s, card, opts.now);
  if (!next) {
    await endSeries(tx, s.id, trK("Alle Termine erzeugt"));
    return null;
  }
  return spawnOccurrence(tx, s, next, actorId, { sourceCardId: card.id, fireCreated: opts.fireCreated, key: followKey(s, next, card.id) });
}

/** Einzelnes Vorkommen auslassen: Karte archivieren, Termin als Ausnahme merken, ggf. nächste Karte anlegen */
export async function skipCard(tx: Tx, s: Series, card: Card, actorId: string | null): Promise<string | null> {
  const key = card.occurrenceKey ? keyDate(card.occurrenceKey) : keyOfCard(card, s.timeZone);
  const skips = s.rule.mode === 'afterCompletion' ? s.rule.skips : [...new Set([...s.rule.skips, key])].sort();
  await tx.update(schema.cardSeries).set({ rule: { ...s.rule, skips }, version: s.version + 1, updatedAt: new Date() }).where(eq(schema.cardSeries.id, s.id));
  s.rule = { ...s.rule, skips };
  await tx.update(schema.card).set({ archivedAt: new Date(), recurrence: null, version: card.version + 1, updatedAt: new Date() }).where(eq(schema.card.id, card.id));
  await logActivity(tx, card.id, actorId, 'archived', { reason: trK("Vorkommen ausgelassen") });
  if (s.status !== 'active' || s.rule.mode === 'calendar') return null;
  if (await openCardsOf(tx, s.id, card.id)) return null;
  const next = nextAfterCompletion(s, card);
  if (!next) {
    await endSeries(tx, s.id, trK("Alle Termine erzeugt"));
    return null;
  }
  return spawnOccurrence(tx, s, next, actorId, { sourceCardId: card.id, key: followKey(s, next, card.id) });
}

/**
 * Pausierte oder gesperrte Serie wieder aufnehmen. Bei Erledigungsserien ohne offene Karte entsteht die nächste
 * sofort (während der Pause erledigt).
 */
export async function resumeSeries(tx: Tx, s: Series, actorId: string | null): Promise<string | null> {
  const check = await blockReason(tx, s, actorId);
  if (check.reason) {
    await block(tx, s, check.reason);
    return null;
  }
  await tx
    .update(schema.cardSeries)
    .set({ status: 'active', statusReason: null, createdBy: actorId ?? s.createdBy, version: s.version + 1, updatedAt: new Date() })
    .where(eq(schema.cardSeries.id, s.id));
  s.status = 'active';
  s.createdBy = actorId ?? s.createdBy;
  if (s.rule.mode === 'calendar') return null;
  return continueSeries(tx, s, actorId);
}

/**
 * Aktive Erledigungsserie ohne offene Karte weiterführen (Fortsetzen nach Pause, „Nächste Aufgabe anlegen“ bei
 * einer stehengebliebenen Serie). Die Serie muss gesperrt sein.
 */
export async function continueSeries(tx: Tx, s: Series, actorId: string | null): Promise<string | null> {
  if (s.rule.mode === 'calendar') return null;
  if (await openCardsOf(tx, s.id)) return null;
  const next = nextAfterCompletion(s, null);
  if (!next) {
    await endSeries(tx, s.id, trK("Alle Termine erzeugt"));
    return null;
  }
  return spawnOccurrence(tx, s, next, actorId, { key: followKey(s, next, null) });
}

/* ---------- Planer (Kalenderplan) ---------- */

/** Fällige Kalendertermine einer Serie unter Beachtung der Nachholstrategie */
export function plannedDates(s: Pick<Series, 'rule' | 'lastKey' | 'timeZone'>, now: Date): { create: string[]; skipped: string[]; done: boolean } {
  const rule = s.rule;
  const after = s.lastKey ?? addLocalDays(rule.start, -1);
  const dates = seriesDates(rule, { after, limit: 400 });
  if (!dates.length) return { create: [], skipped: [], done: true };
  const ready = dates.filter((d) => createFrom(rule, d, s.timeZone) <= now);
  const missed = ready.filter((d) => occurrencePassed(rule, d, s.timeZone, now));
  const upcoming = ready.filter((d) => !missed.includes(d));
  const keep = rule.catchUp === 'skip' ? [] : rule.catchUp === 'latest' ? missed.slice(-1) : missed.slice(-SERIES_LIMITED_CATCH_UP);
  return { create: [...keep, ...upcoming], skipped: missed.filter((d) => !keep.includes(d)), done: false };
}

const PLANNER_MAX_PER_TICK = 5;

/** Im Erinnerungstakt: Kalenderserien weiterführen, gesperrte Serien bei behobener Ursache wieder aufnehmen */
export async function runSeriesPlanner(now = new Date()): Promise<number> {
  const candidates = await db
    .select({ id: schema.cardSeries.id })
    .from(schema.cardSeries)
    .where(dsql`(${schema.cardSeries.status} = 'active' and ${schema.cardSeries.rule}->>'mode' = 'calendar') or ${schema.cardSeries.status} = 'blocked'`)
    .limit(200);
  let created = 0;
  const { emitCard } = await import('./routes/cards.js');
  for (const { id } of candidates) {
    if (created >= PLANNER_MAX_PER_TICK) break;
    try {
      await db.transaction(async (tx) => {
        const [s] = await tx.select().from(schema.cardSeries).where(eq(schema.cardSeries.id, id)).for('update', { skipLocked: true });
        if (!s) return;
        if (s.status === 'blocked') {
          const check = await blockReason(tx, s, s.createdBy);
          if (check.reason) {
            if (check.reason !== s.statusReason) await block(tx, s, check.reason);
            return;
          }
          const next = await resumeSeries(tx, s, s.createdBy);
          if (next) {
            created++;
            await emitCard(tx, next, null);
          }
          if (s.rule.mode !== 'calendar') return;
        }
        if (s.status !== 'active') return;
        const plan = plannedDates(s, now);
        if (plan.done) {
          await endSeries(tx, s.id, trK("Alle Termine erzeugt"));
          return;
        }
        // Verpasste Termine (Ausfall) nach Strategie überspringen: Schlüssel weiterrücken, nichts anlegen
        const skippedMax = plan.skipped.at(-1);
        if (skippedMax && (!s.lastKey || skippedMax > s.lastKey) && !plan.create.some((d) => d < skippedMax)) {
          await tx.update(schema.cardSeries).set({ lastKey: skippedMax }).where(eq(schema.cardSeries.id, s.id));
          s.lastKey = skippedMax;
        }
        for (const d of plan.create) {
          if (created >= PLANNER_MAX_PER_TICK) break;
          const cardId = await spawnOccurrence(tx, s, d, s.createdBy);
          if ((s.status as string) === 'blocked') return;
          if (cardId) {
            created++;
            await emitCard(tx, cardId, s.createdBy);
          }
          if (!s.lastKey || d > s.lastKey) s.lastKey = d;
        }
        // Planer-Stand nach dem Überspringen weiterführen
        await tx.update(schema.cardSeries).set({ lastKey: s.lastKey }).where(eq(schema.cardSeries.id, s.id));
        if (!seriesDates(s.rule, { after: s.lastKey, limit: 1 }).length) await endSeries(tx, s.id, trK("Alle Termine erzeugt"));
      });
    } catch (e) {
      console.error(trK("Serienplaner"), id, e);
    }
  }
  return created;
}

/* ---------- Übergang ---------- */

/** Beim Start: offene Karten mit bisheriger Wiederholung als Serie übernehmen (in kleinen Schritten) */
export async function migrateLegacyRecurrence(limit = 500): Promise<number> {
  const rows = await db
    .select({ id: schema.card.id })
    .from(schema.card)
    .where(and(dsql`${schema.card.recurrence} is not null`, isNull(schema.card.seriesId), isNull(schema.card.completedAt), isNull(schema.card.archivedAt)))
    .limit(limit);
  let n = 0;
  for (const r of rows) {
    await db.transaction(async (tx) => {
      const [card] = await tx.select().from(schema.card).where(eq(schema.card.id, r.id)).for('update');
      if (!card?.recurrence || card.seriesId) return;
      await applyLegacyRecurrence(tx, card.id, card.recurrence, card.createdBy);
      n++;
    });
  }
  return n;
}

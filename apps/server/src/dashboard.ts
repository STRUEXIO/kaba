import { uiRegion } from '@kaba/shared';
import { trK } from './locale.js';
/*
 * Übersichten (Dashboard, Paket B): Daten der Bausteine. Alles läuft über den gemeinsamen Lesedienst
 * (`readableBoards`/`queryCards`) – Rechte gelten vor dem Zählen (T01). Zahl und geöffnete Trefferliste
 * stammen aus derselben Funktion `cardSet` (A04). Ein fehlerhafter Baustein lässt die übrigen stehen.
 */
import { and, asc, desc, eq, gt, gte, lt, inArray, isNotNull, isNull } from 'drizzle-orm';
import {
  byPosition,
  dueBucket,
  dueDeadline,
  effectiveFilter,
  flowStages,
  isDone,
  matchesFilter,
  checkFieldCond,
  fieldCondMatches,
  startBegin,
  calendarDate,
  localDateKey,
  percentile,
  round1,
  DAY_MS,
  type BoardFilter,
  type CardSummary,
  type DashBoards,
  type DashCard,
  type DashFilter,
  type DashSet,
  type DashboardDataResponse,
  type FlowStage,
  type Widget,
  type WidgetData,
  type WidgetResult,
  aggregate,
  sameMeasure,
  calendarEvents,
  calendarPeriod,
  addDayKeys,
  roleAtLeast,
  PRIORITIES,
  DUE_FILTER_LABEL,
  type CalCard,
  type CalendarPlanningData,
  planMidnight,
  type DistBy,
  type Role,
  type StatGroup,
} from '@kaba/shared';
import { config } from './config.js';
import { readableBoards, queryCards, type ReadableBoard } from './cardQuery.js';
import { fieldDto } from './collab.js';
import { db, schema } from './db/index.js';
import { computeMetrics } from './metrics.js';
import { areaRole } from './routes/structure.js';
import { teamRole } from './grants.js';
import { planBlock } from './planning/schema.js';

/** Fehler, die als Zustand am Baustein erscheinen (nie als 0) */
export class SourceProblem extends Error {}

interface Scope {
  boards: ReadableBoard[];
  cards: CardSummary[];
  /** Spalte → Titel/Stufe */
  columns: Map<string, { title: string; stage: FlowStage }>;
  boardTitle: Map<string, string>;
  /** Karte → Vorgänger (mit Erledigt-Zeitpunkt; Titel nur, wenn sichtbar) */
  preds: Map<string, { id: string; title: string | null; completedAt: Date | null }[]>;
}

/** Boards einer Auswahl, geschnitten mit den Rechten. Bereiche gewähren keine Rechte. */
export async function boardsOf(userId: string, sel: DashBoards): Promise<ReadableBoard[]> {
  if (sel.mode === 'all') return readableBoards(userId);
  if (sel.mode === 'selected') return readableBoards(userId, { boardIds: sel.ids });
  if (sel.mode === 'team') {
    // Boards des Teams, jedes Mal neu bestimmt; Team gewährt keine Boardrechte
    if (!(await teamRole(db, sel.teamId, userId))) throw new SourceProblem(trK("Du gehörst nicht (mehr) zu diesem Team."));
    const inTeam = await db.select({ id: schema.board.id }).from(schema.board).where(eq(schema.board.teamId, sel.teamId));
    return readableBoards(userId, { boardIds: inTeam.map((b) => b.id) });
  }
  // Dynamisch: bei jedem Abruf neu aufgelöst; nur für Mitglieder des Bereichs (Struktur nicht erratbar)
  if (!(await areaRole(db, sel.areaId, userId))) throw new SourceProblem(trK("Der gewählte Bereich ist nicht (mehr) verfügbar."));
  const inArea = await db.select({ id: schema.board.id }).from(schema.board).where(eq(schema.board.areaId, sel.areaId));
  return readableBoards(userId, { boardIds: inArea.map((b) => b.id) });
}

async function loadScope(userId: string, boards: ReadableBoard[]): Promise<Scope> {
  const ids = boards.map((b) => b.id);
  const { cards } = ids.length ? await queryCards(userId, { boardIds: ids }) : { cards: [] as CardSummary[] };
  const cols = ids.length ? await db.select().from(schema.column).where(inArray(schema.column.boardId, ids)) : [];
  const columns = new Map<string, { title: string; stage: FlowStage }>();
  const byBoard = new Map<string, typeof cols>();
  for (const c of cols) byBoard.set(c.boardId, [...(byBoard.get(c.boardId) ?? []), c]);
  for (const list of byBoard.values()) {
    const sorted = list.sort(byPosition);
    const st = flowStages(sorted.map((c) => ({ id: c.id, flowStage: c.flowStage })));
    for (const c of sorted) columns.set(c.id, { title: c.title, stage: st.get(c.id) ?? 'active' });
  }
  const preds = new Map<string, { id: string; title: string | null; completedAt: Date | null }[]>();
  const withDeps = cards.filter((c) => c.dependsOn.length).map((c) => c.id);
  if (withDeps.length) {
    const rows = await db
      .select({ cardId: schema.cardDependency.cardId, id: schema.card.id, title: schema.card.title, boardId: schema.card.boardId, completedAt: schema.card.completedAt })
      .from(schema.cardDependency)
      .innerJoin(schema.card, eq(schema.card.id, schema.cardDependency.dependsOnId))
      .where(inArray(schema.cardDependency.cardId, withDeps));
    const visible = new Set(ids);
    for (const r of rows) preds.set(r.cardId, [...(preds.get(r.cardId) ?? []), { id: r.id, title: visible.has(r.boardId) ? r.title : null, completedAt: r.completedAt }]);
  }
  return { boards, cards, columns, boardTitle: new Map(boards.map((b) => [b.id, b.title])), preds };
}

const toFilter = (f: DashFilter, withDue: boolean): BoardFilter => ({
  assignees: f.assignees.length ? f.assignees : undefined,
  priority: f.priority.length ? f.priority : undefined,
  due: withDue && f.due.length ? f.due : undefined,
});

/** Filter mit vorbereiteter Feldbedingung (F02) */
type Compiled = DashFilter & { match?: (c: CardSummary) => boolean };

/**
 * Feldbedingungen prüfen und vorbereiten. Zuordnungen zu Boards ohne Zugriff zählen nicht (und werden
 * nicht genannt); defekte oder ungleichartige Zuordnungen ergeben einen Fehlerzustand statt falscher Zahlen.
 */
export async function compileFilter(userId: string, f: DashFilter): Promise<Compiled> {
  if (!f.fields?.length) return f;
  const boardIds = [...new Set(f.fields.flatMap((c) => c.map.map((m) => m.boardId)))];
  const readable = new Set((await readableBoards(userId, { boardIds })).map((b) => b.id));
  const conds = f.fields.map((c) => ({ ...c, map: c.map.filter((m) => readable.has(m.boardId)) }));
  // Keine sichtbare Zuordnung: Bedingung trifft auf keine Karte zu (kein Fehler, keine Namen)
  if (conds.some((c) => !c.map.length)) return { ...f, match: () => false };
  const ids = [...new Set(conds.flatMap((c) => c.map.map((m) => m.fieldId)))];
  const rows = ids.length ? await db.select().from(schema.customField).where(inArray(schema.customField.id, ids)) : [];
  const defs = new Map(rows.map((r) => [r.id, fieldDto(r)]));
  for (const c of conds) {
    const e = checkFieldCond(c, defs);
    if (e) throw new SourceProblem(e);
  }
  return { ...f, match: (card) => conds.every((c) => fieldCondMatches(c, card, defs)) };
}
const passes = (f: DashFilter, c: CardSummary) => !(f as Compiled).match || (f as Compiled).match!(c);

const openPreds = (s: Scope, id: string) => (s.preds.get(id) ?? []).filter((p) => !p.completedAt);

/**
 * Die Menge hinter einer Zahl – für Baustein und Trefferliste gleich.
 * Offen = ohne Erledigt-Haken, nicht archiviert. Fristmengen ignorieren den Fristfilter (sie sind selbst einer).
 */
export function cardSet(s: Scope, userId: string, f: DashFilter, set: DashSet, now: Date): CardSummary[] {
  const dueSet = set === 'overdue' || set === 'today' || set === 'week' || set === 'none';
  const bf = toFilter(f, !dueSet);
  const ctx = { meId: userId, now };
  const open = s.cards.filter((c) => !isDone(c) && !c.archivedAt && matchesFilter(c, bf, ctx) && passes(f, c));
  switch (set) {
    case 'overdue':
    case 'today':
    case 'week':
    case 'none':
      return open.filter((c) => dueBucket(c, now) === set);
    case 'open':
      return open;
    case 'blocked':
      return open.filter((c) => c.blocked);
    case 'waiting':
      return open.filter((c) => !c.blocked && openPreds(s, c.id).length > 0);
    case 'ready':
      return open.filter((c) => !c.blocked && s.columns.get(c.columnId)?.stage === 'backlog' && openPreds(s, c.id).length === 0);
  }
}

const dueKey = (c: CardSummary) => (c.dueAt ? dueDeadline(c.dueAt, c.dueHasTime).getTime() : Infinity);
export function sortCards(list: CardSummary[], sort: 'due' | 'priority' | 'updated'): CardSummary[] {
  const by = {
    due: (a: CardSummary, b: CardSummary) => dueKey(a) - dueKey(b) || b.priority - a.priority || a.title.localeCompare(b.title, 'de'),
    priority: (a: CardSummary, b: CardSummary) => b.priority - a.priority || dueKey(a) - dueKey(b) || a.title.localeCompare(b.title, 'de'),
    updated: (a: CardSummary, b: CardSummary) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0),
  }[sort];
  return [...list].sort(by);
}

export function dashCard(s: Scope, c: CardSummary): DashCard {
  return {
    id: c.id,
    boardId: c.boardId,
    boardTitle: s.boardTitle.get(c.boardId) ?? '',
    columnTitle: s.columns.get(c.columnId)?.title ?? '',
    title: c.title,
    dueAt: c.dueAt,
    dueHasTime: c.dueHasTime,
    startAt: c.startAt,
    startHasTime: c.startHasTime,
    priority: c.priority,
    blocked: c.blocked,
    assigneeIds: c.assigneeIds,
  };
}

/* ---------- Bausteine ---------- */

async function blockedData(s: Scope, userId: string, f: DashFilter, rows: number, now: Date): Promise<WidgetData> {
  const manual = sortCards(cardSet(s, userId, f, 'blocked', now), 'due');
  const waiting = sortCards(cardSet(s, userId, f, 'waiting', now), 'due');
  const since = manual.length
    ? await db.select({ id: schema.card.id, at: schema.card.blockedAt, reason: schema.card.blockedReason }).from(schema.card).where(inArray(schema.card.id, manual.slice(0, rows).map((c) => c.id)))
    : [];
  const m = new Map(since.map((x) => [x.id, x]));
  return {
    type: 'blocked',
    manualTotal: manual.length,
    waitingTotal: waiting.length,
    manual: manual.slice(0, rows).map((c) => {
      const x = m.get(c.id);
      return { card: dashCard(s, c), sinceDays: x?.at ? round1((now.getTime() - x.at.getTime()) / DAY_MS) : null, reason: x?.reason ?? null };
    }),
    waiting: waiting.slice(0, rows).map((c) => ({
      card: dashCard(s, c),
      open: openPreds(s, c.id).map((p) => ({ id: p.id, title: p.title ?? trK("Karte in einem anderen Board") })),
    })),
  };
}

function readyData(s: Scope, userId: string, f: DashFilter, rows: number, now: Date): WidgetData {
  const list = cardSet(s, userId, f, 'ready', now).map((c) => {
    const ps = s.preds.get(c.id) ?? [];
    const handoverAt = ps.length ? new Date(Math.max(...ps.map((p) => p.completedAt!.getTime()))).toISOString() : null;
    return { c, handoverAt };
  });
  // Übergaben (belegter Zeitpunkt) zuerst, neueste oben; dann nach Frist
  list.sort((a, b) => (b.handoverAt ?? '').localeCompare(a.handoverAt ?? '') || dueKey(a.c) - dueKey(b.c));
  return { type: 'ready', total: list.length, items: list.slice(0, rows).map((x) => ({ card: dashCard(s, x.c), handoverAt: x.handoverAt })) };
}

function agendaData(s: Scope, userId: string, f: DashFilter, days: number, rows: number, now: Date): WidgetData {
  const open = cardSet(s, userId, { ...f, due: [] }, 'open', now);
  const today = localDateKey(now);
  const endDay = localDateKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() + days));
  const events: { card: DashCard; kind: 'start' | 'due'; at: string; hasTime: boolean; key: number }[] = [];
  const inRange = (iso: string, hasTime: boolean) => {
    const d = calendarDate(iso, hasTime);
    if (d < today || d > endDay) return false;
    return hasTime ? new Date(iso).getTime() >= now.getTime() : true;
  };
  for (const c of open) {
    if (c.startAt && inRange(c.startAt, c.startHasTime)) events.push({ card: dashCard(s, c), kind: 'start', at: c.startAt, hasTime: c.startHasTime, key: startBegin(c.startAt, c.startHasTime).getTime() });
    if (c.dueAt && inRange(c.dueAt, c.dueHasTime)) events.push({ card: dashCard(s, c), kind: 'due', at: c.dueAt, hasTime: c.dueHasTime, key: dueDeadline(c.dueAt, c.dueHasTime).getTime() });
  }
  events.sort((a, b) => a.key - b.key);
  return {
    type: 'agenda',
    cards: new Set(events.map((e) => e.card.id)).size,
    events: events.slice(0, rows).map(({ key: _k, ...e }) => e),
    more: Math.max(0, events.length - rows),
  };
}

async function boardsData(userId: string, w: Extract<Widget, { type: 'boards' }>, f: DashFilter, recent: string[], now: Date, used?: Set<string>): Promise<WidgetData> {
  let ids: string[];
  if (w.config.source === 'favorites') {
    const favs = await db
      .select({ id: schema.boardUserPref.boardId })
      .from(schema.boardUserPref)
      .where(and(eq(schema.boardUserPref.userId, userId), isNotNull(schema.boardUserPref.favoriteAt)))
      .orderBy(desc(schema.boardUserPref.favoriteAt));
    ids = favs.map((x) => x.id);
  } else ids = w.config.source === 'recent' ? recent : w.config.boardIds;
  const readable = await readableBoards(userId, { boardIds: ids });
  const order = new Map(ids.map((id, i) => [id, i]));
  const boards = readable.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0)).slice(0, w.config.rows);
  const s = await loadScope(userId, boards);
  for (const b of boards) used?.add(b.id);
  const open = cardSet(s, userId, f, 'open', now);
  return {
    type: 'boards',
    items: boards.map((b) => {
      const mine = open.filter((c) => c.boardId === b.id);
      const next = mine.filter((c) => c.dueAt).sort((a, z) => dueKey(a) - dueKey(z))[0];
      return {
        id: b.id,
        title: b.title,
        open: mine.length,
        blocked: mine.filter((c) => c.blocked).length,
        overdue: mine.filter((c) => dueBucket(c, now) === 'overdue').length,
        nextDue: next ? { at: next.dueAt!, hasTime: next.dueHasTime } : null,
      };
    }),
  };
}

async function flowData(s: Scope, userId: string, f: DashFilter, now: Date): Promise<WidgetData> {
  const bf = toFilter(f, false);
  const ids = s.cards.filter((c) => matchesFilter(c, bf, { meId: userId, now }) && passes(f, c)).map((c) => c.id);
  const boardIds = s.boards.map((b) => b.id);
  const [boards, cards, history, events] = await Promise.all([
    boardIds.length ? db.select({ createdAt: schema.board.createdAt }).from(schema.board).where(inArray(schema.board.id, boardIds)) : [],
    ids.length
      ? db
          .select({
            id: schema.card.id,
            title: schema.card.title,
            columnId: schema.card.columnId,
            createdAt: schema.card.createdAt,
            completedAt: schema.card.completedAt,
            archivedAt: schema.card.archivedAt,
            blocked: schema.card.blocked,
            blockedAt: schema.card.blockedAt,
            blockedReason: schema.card.blockedReason,
          })
          .from(schema.card)
          .where(inArray(schema.card.id, ids))
      : [],
    ids.length
      ? db
          .select({ cardId: schema.cardColumnHistory.cardId, toColumnId: schema.cardColumnHistory.toColumnId, at: schema.cardColumnHistory.at })
          .from(schema.cardColumnHistory)
          .where(inArray(schema.cardColumnHistory.cardId, ids))
      : [],
    ids.length
      ? db
          .select({ cardId: schema.cardActivity.cardId, type: schema.cardActivity.type, at: schema.cardActivity.createdAt })
          .from(schema.cardActivity)
          .where(and(inArray(schema.cardActivity.cardId, ids), inArray(schema.cardActivity.type, ['completed', 'reopened'])))
      : [],
  ]);
  const m = computeMetrics({
    now,
    days: f.days,
    timeZone: config.timeZone,
    boardCreatedAt: boards.length ? new Date(Math.min(...boards.map((b) => b.createdAt.getTime()))) : now,
    columns: [...s.columns].map(([id, c]) => ({ id, title: c.title, wipLimit: null, flowStage: c.stage })),
    stages: new Map([...s.columns].map(([id, c]) => [id, c.stage])),
    cards,
    history,
    blockEvents: [],
    completionEvents: events as { cardId: string; type: 'completed' | 'reopened'; at: Date }[],
  });
  // Alter aller offenen, begonnenen Karten (nicht nur der zehn ältesten)
  const ages: number[] = [];
  for (const c of cards) {
    if (c.completedAt || c.archivedAt || s.columns.get(c.columnId)?.stage !== 'active') continue;
    const firstActive = history
      .filter((h) => h.cardId === c.id && s.columns.get(h.toColumnId)?.stage === 'active')
      .sort((a, b) => a.at.getTime() - b.at.getTime())[0]?.at;
    ages.push((now.getTime() - (firstActive ?? c.createdAt).getTime()) / DAY_MS);
  }
  return {
    type: 'flow',
    completed: m.completed,
    reopened: m.reopened,
    throughput: m.throughput,
    cycle: { median: m.cycleTime.median, p85: m.cycleTime.p85, count: m.cycleTime.count, unknown: m.cycleTime.unknown },
    openAge: { median: ages.length ? round1(percentile(ages, 0.5)!) : null, count: ages.length },
    wip: m.openStarted,
    boards: s.boards.length,
  };
}

async function timeData(s: Scope, userId: string, days: number, now: Date): Promise<WidgetData> {
  const boardIds = s.boards.map((b) => b.id);
  const from = new Date(now.getTime() - days * DAY_MS);
  const rows = boardIds.length
    ? await db
        .select({ boardId: schema.timeEntry.boardId, minutes: schema.timeEntry.minutes, startedAt: schema.timeEntry.startedAt, endedAt: schema.timeEntry.endedAt })
        .from(schema.timeEntry)
        .where(and(eq(schema.timeEntry.userId, userId), inArray(schema.timeEntry.boardId, boardIds), gte(schema.timeEntry.startedAt, from)))
    : [];
  const per = new Map<string, number>();
  let running = false;
  for (const r of rows) {
    // Laufender Timer: vorläufig bis jetzt
    const min = r.endedAt ? r.minutes : Math.max(0, Math.round((now.getTime() - r.startedAt.getTime()) / 60000));
    if (!r.endedAt) running = true;
    per.set(r.boardId, (per.get(r.boardId) ?? 0) + min);
  }
  const byBoard = [...per].map(([boardId, minutes]) => ({ boardId, title: s.boardTitle.get(boardId) ?? '', minutes })).sort((a, b) => b.minutes - a.minutes);
  return { type: 'time', minutes: byBoard.reduce((a, b) => a + b.minutes, 0), running, byBoard: byBoard.slice(0, 8), days };
}

async function activityData(s: Scope, userId: string, f: DashFilter, rows: number, now: Date): Promise<WidgetData> {
  const bf = toFilter(f, false);
  const cards = s.cards.filter((c) => matchesFilter(c, bf, { meId: userId, now }) && passes(f, c));
  const byId = new Map(cards.map((c) => [c.id, c]));
  const ids = [...byId.keys()];
  const from = new Date(now.getTime() - f.days * DAY_MS);
  if (!ids.length) return { type: 'activity', items: [], people: {} };
  const [acts, comments] = await Promise.all([
    db
      .select({ cardId: schema.cardActivity.cardId, type: schema.cardActivity.type, actorId: schema.cardActivity.actorId, at: schema.cardActivity.createdAt })
      .from(schema.cardActivity)
      .where(and(inArray(schema.cardActivity.cardId, ids), gte(schema.cardActivity.createdAt, from)))
      .orderBy(desc(schema.cardActivity.createdAt))
      .limit(500),
    db
      .select({ cardId: schema.comment.cardId, actorId: schema.comment.authorId, at: schema.comment.createdAt })
      .from(schema.comment)
      .where(and(inArray(schema.comment.cardId, ids), gte(schema.comment.createdAt, from), isNull(schema.comment.deletedAt)))
      .orderBy(desc(schema.comment.createdAt))
      .limit(500),
  ]);
  const all = [...acts.map((a) => ({ ...a, type: a.type as string })), ...comments.map((c) => ({ ...c, type: 'comment' }))];
  const grouped = new Map<string, { lastAt: Date; count: number; kinds: Set<string>; actors: Set<string> }>();
  for (const e of all) {
    const g = grouped.get(e.cardId) ?? { lastAt: e.at, count: 0, kinds: new Set<string>(), actors: new Set<string>() };
    g.count++;
    if (e.at > g.lastAt) g.lastAt = e.at;
    g.kinds.add(e.type);
    if (e.actorId) g.actors.add(e.actorId);
    grouped.set(e.cardId, g);
  }
  const top = [...grouped].sort((a, b) => b[1].lastAt.getTime() - a[1].lastAt.getTime()).slice(0, rows);
  const actorIds = [...new Set(top.flatMap(([, g]) => [...g.actors]))];
  const people = actorIds.length ? await db.select({ id: schema.user.id, name: schema.user.name }).from(schema.user).where(inArray(schema.user.id, actorIds)) : [];
  return {
    type: 'activity',
    items: top.map(([id, g]) => ({ card: dashCard(s, byId.get(id)!), lastAt: g.lastAt.toISOString(), count: g.count, kinds: [...g.kinds], actorIds: [...g.actors] })),
    people: Object.fromEntries(people.map((p) => [p.id, p.name])),
  };
}

/**
 * 0.82: Kennzahl – Werte eines Feldes je Board (ausdrücklich zugeordnet), über die Filter der Übersicht.
 * Zuordnungen ohne Zugriff zählen nicht; Felder mit anderer Einheit/Währung ergeben einen Fehlerzustand.
 * 0.86: dieselbe Auswahl liefert auch die Trefferliste (`metricItems`) – Zahl und Liste rechnen gleich (A04).
 */
async function metricSelection(s: Scope, userId: string, f: DashFilter, w: Extract<Widget, { type: 'metric' }>, now: Date) {
  const map = w.config.map.filter((m) => s.boards.some((b) => b.id === m.boardId));
  if (!map.length) return null;
  const rows = await db.select().from(schema.customField).where(inArray(schema.customField.id, map.map((m) => m.fieldId)));
  const defs = map.map((m) => rows.find((r) => r.id === m.fieldId && r.boardId === m.boardId));
  if (defs.some((d) => !d)) throw new SourceProblem(trK("Ein zugeordnetes Feld gibt es nicht mehr – bitte die Zuordnung reparieren."));
  const fields = defs.map((d) => fieldDto(d!));
  if (fields.some((x) => !sameMeasure(fields[0]!, x))) throw new SourceProblem(trK("Die zugeordneten Felder passen nicht zusammen (andere Art, Einheit oder Währung)."));
  const fieldOf = new Map(map.map((m, i) => [m.boardId, fields[i]!]));
  // 0.84: Einschränkung auf Labels je Board (mindestens eines) – gelöschte Labels → reparieren statt still alles zählen
  const wanted = [...new Set(map.flatMap((m) => m.labelIds ?? []))];
  const labelRows = wanted.length
    ? await db.select({ id: schema.label.id, name: schema.label.name, boardId: schema.label.boardId }).from(schema.label).where(inArray(schema.label.id, wanted))
    : [];
  for (const m of map)
    for (const l of m.labelIds ?? [])
      if (!labelRows.some((r) => r.id === l && r.boardId === m.boardId)) throw new SourceProblem(trK("Ein Label der Kennzahl gibt es nicht mehr – bitte die Einstellung reparieren."));
  const labelsOf = new Map(map.map((m) => [m.boardId, new Set(m.labelIds ?? [])]));
  const bf = toFilter(f, true);
  const ctx = { meId: userId, now };
  const cards = s.cards.filter((c) => {
    const ls = labelsOf.get(c.boardId);
    return fieldOf.has(c.boardId) && !c.archivedAt && (w.config.cards === 'all' || !isDone(c)) && (!ls?.size || c.labelIds.some((l) => ls.has(l))) && matchesFilter(c, bf, ctx) && passes(f, c);
  });
  const onlyLabels = [...new Set(labelRows.map((r) => r.name || trK("ohne Namen")))];
  const field = fields[0]!;
  const valueOf = (c: CardSummary) => c.custom[fieldOf.get(c.boardId)!.id];
  const people = new Map<string, string>();
  if (w.config.groupBy === 'assignee') {
    const ids = [...new Set(cards.flatMap((c) => c.assigneeIds))];
    if (ids.length) for (const u of await db.select({ id: schema.user.id, name: schema.user.name }).from(schema.user).where(inArray(schema.user.id, ids))) people.set(u.id, u.name);
  }
  const labels = new Map<string, string>();
  if (w.config.groupBy === 'label') {
    const ids = [...new Set(cards.flatMap((c) => c.labelIds))];
    if (ids.length) for (const l of await db.select({ id: schema.label.id, name: schema.label.name }).from(schema.label).where(inArray(schema.label.id, ids))) labels.set(l.id, l.name || trK("ohne Namen"));
  }
  const keyOf = (c: CardSummary): string[] => {
    switch (w.config.groupBy) {
      case 'column':
        return [s.columns.get(c.columnId)?.title ?? '–'];
      case 'assignee':
        return c.assigneeIds.length ? [...new Set(c.assigneeIds.map((u) => people.get(u) ?? 'Person'))] : [trK("Niemand zuständig")];
      case 'label':
        return c.labelIds.length ? [...new Set(c.labelIds.map((l) => labels.get(l) ?? '–'))] : [trK("Ohne Label")];
      case 'month':
        return [c.dueAt ? new Date(c.dueAt).toLocaleDateString(uiRegion(), { month: 'short', year: 'numeric', timeZone: config.timeZone }) : trK("Ohne Frist")];
      default:
        return [];
    }
  };
  return { cards, field, valueOf, keyOf, onlyLabels };
}

/** Hat die Karte einen Wert im zugeordneten Feld (0 zählt, leer nicht)? */
const hasValue = (v: unknown) => v !== null && v !== undefined && v !== '' && !(typeof v === 'number' && !Number.isFinite(v));

async function metricData(s: Scope, userId: string, f: DashFilter, w: Extract<Widget, { type: 'metric' }>, now: Date): Promise<WidgetData> {
  const sel = await metricSelection(s, userId, f, w, now);
  if (!sel) return { type: 'metric', value: null, n: 0, field: null, groups: [], target: w.config.target };
  const { cards, field, valueOf, keyOf, onlyLabels } = sel;
  const total = aggregate(field, cards.map(valueOf), w.config.agg);
  const groups: { label: string; value: number | null; n: number }[] = [];
  let overlap = false;
  if (w.config.groupBy !== 'none') {
    const buckets = new Map<string, CardSummary[]>();
    for (const c of cards) {
      const keys = keyOf(c);
      if (keys.length > 1 && hasValue(valueOf(c))) overlap = true;
      for (const k of keys) buckets.set(k, [...(buckets.get(k) ?? []), c]);
    }
    let order = [...buckets.keys()];
    if (w.config.groupBy === 'month') {
      const first = (k: string) => buckets.get(k)!.find((c) => c.dueAt)?.dueAt ?? '9999';
      order = order.sort((a, b) => first(a).localeCompare(first(b)));
    }
    if (w.config.groupBy === 'column') {
      // Reihenfolge der Spalten (je Board nach Position, wie im Board)
      const colIndex = new Map([...s.columns.keys()].map((id, i) => [id, i]));
      const pos = (k: string) => Math.min(...buckets.get(k)!.map((c) => colIndex.get(c.columnId) ?? 1e6));
      order = order.sort((a, b) => pos(a) - pos(b));
    }
    for (const k of order.slice(0, 24)) {
      const r = aggregate(field, buckets.get(k)!.map(valueOf), w.config.agg);
      groups.push({ label: k, value: r?.value ?? null, n: r?.n ?? 0 });
    }
    if (w.config.groupBy !== 'month' && w.config.groupBy !== 'column') groups.sort((a, b) => (b.value ?? 0) - (a.value ?? 0));
  }
  return {
    type: 'metric',
    value: total?.value ?? null,
    n: total?.n ?? 0,
    // 0.86: Bezugsmenge – Karten in der Auswahl (mit und ohne Wert)
    cards: cards.length,
    field: { name: field.name, type: field.type, config: field.config ?? null },
    groups,
    target: w.config.target,
    ...(overlap ? { overlap: true } : {}),
    ...(onlyLabels.length ? { onlyLabels } : {}),
  };
}

/* ---------- 0.87: Kalender ---------- */

/** Höchstzahl Karten im Kalenderbaustein (darüber: Hinweis „weitere“) */
export const CALENDAR_MAX = 400;

const calCard = (s: Scope, c: CardSummary): CalCard => ({ ...dashCard(s, c), version: c.version, completedAt: c.completedAt, labelIds: c.labelIds });

/**
 * Karten mit Terminen im Zeitraum des Stichtags. Der Server wählt mit einem Tag Puffer (Termine mit Uhrzeit
 * liegen beim Betrachter evtl. an einem anderen Tag); die genaue Anordnung rechnet der Browser mit denselben
 * Funktionen (`calendarEvents`).
 */
async function calendarData(s: Scope, userId: string, f: DashFilter, w: Extract<Widget, { type: 'calendar' }>, anchor: string, now: Date): Promise<WidgetData> {
  const p = calendarPeriod(w.config.range, anchor);
  const bf = toFilter(f, false);
  const ctx = { meId: userId, now };
  const cards = s.cards.filter((c) => !c.archivedAt && (w.config.done || !isDone(c)) && matchesFilter(c, bf, ctx) && passes(f, c));
  const events = calendarEvents(cards, w.config.dates, addDayKeys(p.from, -1), addDayKeys(p.to, 1));
  const seen = new Set<string>();
  const picked: CardSummary[] = [];
  for (const e of events) {
    const c = e.card as CardSummary;
    if (seen.has(c.id)) continue;
    seen.add(c.id);
    picked.push(c);
  }
  const shown = picked.slice(0, CALENDAR_MAX);
  return {
    type: 'calendar', from: p.from, to: p.to, anchor,
    cards: shown.map((c) => calCard(s, c)), more: picked.length - shown.length,
    ...await calendarDetails(s, shown, w),
  };
}

async function calendarDetails(s: Scope, shown: CardSummary[], w: Extract<Widget, { type: 'calendar' }>) {
  const boardIds = [...new Set(shown.map((c) => c.boardId))];
  const labelIds = [...new Set(shown.flatMap((c) => c.labelIds))];
  const userIds = [...new Set(shown.flatMap((c) => c.assigneeIds))];
  const [labels, people] = await Promise.all([
    labelIds.length ? db.select({ id: schema.label.id, name: schema.label.name, color: schema.label.color }).from(schema.label).where(inArray(schema.label.id, labelIds)) : [],
    w.config.show.includes('assignees') && userIds.length ? db.select({ id: schema.user.id, name: schema.user.name }).from(schema.user).where(inArray(schema.user.id, userIds)) : [],
  ]);
  const role = new Map(s.boards.map((b) => [b.id, b.role as Role]));
  return {
    // Boards in fester Reihenfolge (Titel) – Farbe folgt dem Board, nicht der Menge
    boards: s.boards
      .filter((b) => boardIds.includes(b.id))
      .map((b) => ({ id: b.id, title: b.title, canEdit: roleAtLeast(role.get(b.id), 'editor') }))
      .sort((a, b) => a.title.localeCompare(b.title, 'de')),
    labels: labels.map((l) => ({ id: l.id, name: l.name, color: l.color })),
    people: Object.fromEntries(people.map((u) => [u.id, u.name])),
  };
}

/** Nur über den persönlichen, sitzungsgebundenen Leseweg abrufbar; nie in WidgetData/PDFs. */
export async function calendarPlanningFor(userId: string, filter: DashFilter, w: Extract<Widget, { type: 'calendar' }>, anchor: string, zone: string): Promise<CalendarPlanningData> {
  const p = calendarPeriod(w.config.range, anchor);
  const rows = await db.select().from(planBlock).where(and(
    eq(planBlock.userId, userId), eq(planBlock.kind, 'task'),
    inArray(planBlock.state, ['planned', 'performed']),
    lt(planBlock.startAt, new Date(planMidnight(addDayKeys(p.to, 1), zone))),
    gt(planBlock.endAt, new Date(planMidnight(p.from, zone))),
  )).orderBy(asc(planBlock.startAt), asc(planBlock.id));
  if (!rows.length) return { blocks: [], more: 0, boards: [], labels: [], people: {} };
  const f = await compileFilter(userId, effectiveFilter(filter, w));
  const s = await loadScope(userId, await boardsOf(userId, f.boards));
  const bf = toFilter(f, false), ctx = { meId: userId, now: new Date() };
  const cards = new Map(s.cards.filter(c => !c.archivedAt && (w.config.done || !isDone(c)) && matchesFilter(c, bf, ctx) && passes(f, c)).map(c => [c.id, c]));
  const matching = rows.filter(b => b.taskId && cards.has(b.taskId));
  const shown = matching.slice(0, CALENDAR_MAX);
  return {
    blocks: shown.map(b => ({ id: b.id, start: b.startAt.toISOString(), end: b.endAt.toISOString(),
      state: b.state as 'planned' | 'performed', card: calCard(s, cards.get(b.taskId!)!) })),
    more: matching.length - shown.length,
    ...await calendarDetails(s, [...new Set(shown.map(b => cards.get(b.taskId!)!))], w),
  };
}

/** Kalender für einen anderen Zeitraum (Blättern) – gleiche Auswahl wie im Baustein */
export async function calendarFor(userId: string, filter: DashFilter, w: Extract<Widget, { type: 'calendar' }>, anchor: string) {
  const now = new Date();
  const f = await compileFilter(userId, effectiveFilter(filter, w));
  const s = await loadScope(userId, await boardsOf(userId, f.boards));
  return calendarData(s, userId, f, w, anchor, now);
}

/* ---------- 0.87: Statistiken ---------- */

const dayKeyOf = (d: Date) => localDateKey(d);
const mondayKey = (d: Date) => {
  const k = dayKeyOf(d);
  const wd = (new Date(`${k}T12:00:00Z`).getUTCDay() + 6) % 7;
  return addDayKeys(k, -wd);
};
/** Lokaler Beginn eines Kalendertags */
const startOfKey = (k: string) => {
  const [y, m, d] = k.split('-').map(Number);
  return new Date(y!, m! - 1, d!);
};
const MONTHS = ['Jan', 'Feb', trK("Mär"), 'Apr', trK("Mai"), 'Jun', 'Jul', 'Aug', trK("Sep"), trK("Okt"), 'Nov', trK("Dez")];

/** Zeitabschnitte (Woche ab Montag bzw. Kalendermonat) über den Zeitraum, der letzte reicht bis jetzt */
export function periodBuckets(interval: 'week' | 'month', days: number, now: Date): { start: string; label: string; from: Date; to: Date; partial: boolean }[] {
  const out: { start: string; label: string; from: Date; to: Date; partial: boolean }[] = [];
  if (interval === 'week') {
    const n = Math.min(53, Math.max(1, Math.ceil(days / 7)));
    const thisMonday = mondayKey(now);
    for (let i = n - 1; i >= 0; i--) {
      const start = addDayKeys(thisMonday, -7 * i);
      const end = addDayKeys(start, 7);
      const [, m, d] = start.split('-');
      out.push({ start, label: `${Number(d)}.${Number(m)}.`, from: startOfKey(start), to: startOfKey(end), partial: i === 0 });
    }
  } else {
    const n = Math.min(13, Math.max(1, Math.round(days / 30.4)));
    for (let i = n - 1; i >= 0; i--) {
      const from = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const to = new Date(now.getFullYear(), now.getMonth() - i + 1, 1);
      out.push({ start: dayKeyOf(from), label: `${MONTHS[from.getMonth()]} ${String(from.getFullYear()).slice(2)}`, from, to, partial: i === 0 });
    }
  }
  return out;
}

/** Karten nach Filter – offen oder alle (ohne Archiv) */
function statCards(s: Scope, userId: string, f: DashFilter, now: Date, which: 'open' | 'all', withDue: boolean): CardSummary[] {
  if (which === 'open' && withDue) return cardSet(s, userId, f, 'open', now);
  const bf = toFilter(f, withDue);
  const ctx = { meId: userId, now };
  return s.cards.filter((c) => !c.archivedAt && (which === 'all' || !isDone(c)) && matchesFilter(c, bf, ctx) && passes(f, c));
}

const STAGE_TEXT = { backlog: trK("Noch nicht begonnen"), active: trK("In Arbeit"), done: trK("Erledigt") } as const;
const DUE_ORDER = ['overdue', 'today', 'week', 'later', 'none', 'done'];

async function namesOf(ids: string[]): Promise<Map<string, string>> {
  const real = ids.filter((x) => x !== 'none');
  if (!real.length) return new Map();
  const rows = await db.select({ id: schema.user.id, name: schema.user.name }).from(schema.user).where(inArray(schema.user.id, real));
  return new Map(rows.map((r) => [r.id, r.name]));
}

/** Gruppen einer Karte für „Verteilung“ (Schlüssel öffnen die Trefferliste) */
async function distKeyer(s: Scope, cards: CardSummary[], by: DistBy, now: Date) {
  const labels = new Map<string, { name: string; color: string }>();
  if (by === 'label') {
    const ids = [...new Set(cards.flatMap((c) => c.labelIds))];
    if (ids.length) for (const l of await db.select({ id: schema.label.id, name: schema.label.name, color: schema.label.color }).from(schema.label).where(inArray(schema.label.id, ids))) labels.set(l.id, { name: l.name || trK("ohne Namen"), color: l.color });
  }
  const people = by === 'assignee' ? await namesOf([...new Set(cards.flatMap((c) => c.assigneeIds))]) : new Map<string, string>();
  const keys = (c: CardSummary): { key: string; label: string; color?: string | null }[] => {
    switch (by) {
      case 'stage': {
        const st = isDone(c) ? 'done' : (s.columns.get(c.columnId)?.stage ?? 'active');
        return [{ key: st, label: STAGE_TEXT[st] }];
      }
      case 'column': {
        const t = s.columns.get(c.columnId)?.title ?? '–';
        return [{ key: `col:${t.toLocaleLowerCase('de')}`, label: t }];
      }
      case 'assignee':
        return c.assigneeIds.length ? c.assigneeIds.map((u) => ({ key: u, label: people.get(u) ?? trK("Ehemaliges Mitglied") })) : [{ key: 'none', label: trK("Niemand zuständig") }];
      case 'label': {
        const ls = [...new Map(c.labelIds.map((l) => labels.get(l)).filter((l): l is { name: string; color: string } => !!l).map((l) => [l.name.toLocaleLowerCase('de'), l])).values()];
        return ls.length ? ls.map((l) => ({ key: `label:${l.name.toLocaleLowerCase('de')}`, label: l.name, color: l.color })) : [{ key: 'none', label: trK("Ohne Label") }];
      }
      case 'priority':
        return [{ key: String(c.priority), label: PRIORITIES.find((p) => p.value === c.priority)?.label ?? String(c.priority) }];
      case 'board':
        return [{ key: c.boardId, label: s.boardTitle.get(c.boardId) ?? '' }];
      case 'due': {
        if (isDone(c)) return [{ key: 'done', label: trK("Erledigt") }];
        const b = dueBucket(c, now);
        return [{ key: b, label: b === 'none' ? trK("Ohne Frist") : b === 'later' ? trK("Später") : DUE_FILTER_LABEL[b] }];
      }
    }
  };
  return keys;
}

async function distributionData(s: Scope, userId: string, f: DashFilter, w: Extract<Widget, { type: 'distribution' }>, now: Date): Promise<WidgetData> {
  const { by, cards: which, rows } = w.config;
  const cards = statCards(s, userId, f, now, which, true);
  const keyer = await distKeyer(s, cards, by, now);
  const groups = new Map<string, StatGroup & { order: number }>();
  let overlap = false;
  const colIndex = new Map([...s.columns.keys()].map((id, i) => [id, i]));
  for (const c of cards) {
    const ks = keyer(c);
    if (ks.length > 1) overlap = true;
    for (const k of ks) {
      const g = groups.get(k.key) ?? { key: k.key, label: k.label, count: 0, color: k.color ?? null, order: Infinity };
      g.count++;
      if (by === 'column') g.order = Math.min(g.order, colIndex.get(c.columnId) ?? 1e6);
      groups.set(k.key, g);
    }
  }
  let list = [...groups.values()];
  // Feste Reihenfolgen, wo es eine natürliche gibt; sonst nach Größe (Rest als „Weitere“)
  if (by === 'stage') list.sort((a, b) => ['backlog', 'active', 'done'].indexOf(a.key) - ['backlog', 'active', 'done'].indexOf(b.key));
  else if (by === 'column') list.sort((a, b) => a.order - b.order);
  else if (by === 'priority') list.sort((a, b) => Number(b.key) - Number(a.key));
  else if (by === 'due') list.sort((a, b) => DUE_ORDER.indexOf(a.key) - DUE_ORDER.indexOf(b.key));
  else list.sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, 'de'));
  const shown = list.slice(0, rows);
  const other = list.slice(rows).reduce((a, g) => a + g.count, 0);
  list = shown;
  return { type: 'distribution', by, total: cards.length, groups: list.map(({ order: _o, ...g }) => g), other, overlap };
}

async function trendData(s: Scope, userId: string, f: DashFilter, w: Extract<Widget, { type: 'trend' }>, now: Date): Promise<WidgetData> {
  const cards = statCards(s, userId, f, now, 'all', false);
  const ids = cards.map((c) => c.id);
  const rows = ids.length ? await db.select({ id: schema.card.id, createdAt: schema.card.createdAt, completedAt: schema.card.completedAt }).from(schema.card).where(inArray(schema.card.id, ids)) : [];
  const buckets = periodBuckets(w.config.interval, f.days, now);
  const out = buckets.map((b) => {
    const end = b.to.getTime() > now.getTime() ? now : b.to;
    let created = 0;
    let completed = 0;
    let open = 0;
    for (const r of rows) {
      if (r.createdAt >= b.from && r.createdAt < b.to) created++;
      if (r.completedAt && r.completedAt >= b.from && r.completedAt < b.to) completed++;
      if (r.createdAt < end && (!r.completedAt || r.completedAt >= end)) open++;
    }
    return { start: b.start, label: b.label, created, completed, open, partial: b.partial };
  });
  return { type: 'trend', interval: w.config.interval, buckets: out, created: out.reduce((a, b) => a + b.created, 0), completed: out.reduce((a, b) => a + b.completed, 0) };
}

/** Erledigt im Zeitraum mit Frist: pünktlich (Haken bis Fristende) oder verspätet */
function punctualSelection(s: Scope, userId: string, f: DashFilter, now: Date) {
  const from = new Date(now.getTime() - f.days * DAY_MS);
  const done = statCards(s, userId, f, now, 'all', false).filter((c) => c.completedAt && new Date(c.completedAt) >= from);
  const withDue = done.filter((c) => c.dueAt);
  const lateBy = (c: CardSummary) => (new Date(c.completedAt!).getTime() - dueDeadline(c.dueAt!, c.dueHasTime).getTime()) / DAY_MS;
  return { done, withDue, lateBy, isLate: (c: CardSummary) => lateBy(c) > 0 };
}

async function punctualityData(s: Scope, userId: string, f: DashFilter, w: Extract<Widget, { type: 'punctuality' }>, now: Date): Promise<WidgetData> {
  const { done, withDue, lateBy, isLate } = punctualSelection(s, userId, f, now);
  const late = withDue.filter(isLate);
  const buckets = periodBuckets(w.config.interval, f.days, now).map((b) => {
    const inB = withDue.filter((c) => {
      const t = new Date(c.completedAt!);
      return t >= b.from && t < b.to;
    });
    return { start: b.start, label: b.label, onTime: inB.filter((c) => !isLate(c)).length, late: inB.filter(isLate).length, partial: b.partial };
  });
  const groups: { key: string; label: string; onTime: number; late: number }[] = [];
  if (w.config.groupBy !== 'none') {
    const names = w.config.groupBy === 'assignee' ? await namesOf([...new Set(withDue.flatMap((c) => c.assigneeIds))]) : new Map<string, string>();
    const m = new Map<string, { key: string; label: string; onTime: number; late: number }>();
    for (const c of withDue) {
      const ks =
        w.config.groupBy === 'board'
          ? [{ key: c.boardId, label: s.boardTitle.get(c.boardId) ?? '' }]
          : c.assigneeIds.length
            ? c.assigneeIds.map((u) => ({ key: u, label: names.get(u) ?? trK("Ehemaliges Mitglied") }))
            : [{ key: 'none', label: trK("Niemand zuständig") }];
      for (const k of ks) {
        const g = m.get(k.key) ?? { ...k, onTime: 0, late: 0 };
        if (isLate(c)) g.late++;
        else g.onTime++;
        m.set(k.key, g);
      }
    }
    groups.push(...[...m.values()].sort((a, b) => b.onTime + b.late - (a.onTime + a.late) || a.label.localeCompare(b.label, 'de')).slice(0, 12));
  }
  return {
    type: 'punctuality',
    interval: w.config.interval,
    onTime: withDue.length - late.length,
    late: late.length,
    noDue: done.length - withDue.length,
    lateMedian: late.length ? round1(percentile(late.map(lateBy), 0.5)!) : null,
    overdueOpen: cardSet(s, userId, f, 'overdue', now).length,
    buckets,
    groups,
  };
}

/** Offene Karten je Person (für Auslastung und Trefferliste) */
function workloadSelection(s: Scope, userId: string, f: DashFilter, w: Extract<Widget, { type: 'workload' }>, now: Date) {
  const cards = cardSet(s, userId, f, 'open', now);
  // Personenfilter: nur die gefilterten Personen als Zeilen (nicht ihre Mitzuständigen)
  const only = f.assignees.length ? new Set(f.assignees.map((a) => (a === 'me' ? userId : a))) : null;
  const keysOf = (c: CardSummary) => {
    const ks = c.assigneeIds.length ? c.assigneeIds : w.config.unassigned ? ['none'] : [];
    return only ? ks.filter((k) => only.has(k)) : ks;
  };
  return { cards, keysOf };
}

async function workloadData(s: Scope, userId: string, f: DashFilter, w: Extract<Widget, { type: 'workload' }>, now: Date): Promise<WidgetData> {
  const { cards, keysOf } = workloadSelection(s, userId, f, w, now);
  const m = new Map<string, { key: string; label: string; open: number; started: number; overdue: number; estimate: number; withoutEstimate: number }>();
  let overlap = false;
  for (const c of cards) {
    const ks = keysOf(c);
    if (ks.length > 1) overlap = true;
    for (const k of ks) {
      const g = m.get(k) ?? { key: k, label: '', open: 0, started: 0, overdue: 0, estimate: 0, withoutEstimate: 0 };
      g.open++;
      if (s.columns.get(c.columnId)?.stage === 'active') g.started++;
      if (dueBucket(c, now) === 'overdue') g.overdue++;
      if (c.estimateMinutes === null) g.withoutEstimate++;
      else g.estimate += c.estimateMinutes;
      m.set(k, g);
    }
  }
  const names = await namesOf([...m.keys()]);
  const list = [...m.values()].map((g) => ({ ...g, label: g.key === 'none' ? trK("Niemand zuständig") : (names.get(g.key) ?? trK("Ehemaliges Mitglied")) }));
  const val = (g: (typeof list)[number]) => (w.config.measure === 'estimate' ? g.estimate : g.open);
  list.sort((a, b) => (a.key === 'none' ? 1 : b.key === 'none' ? -1 : val(b) - val(a) || a.label.localeCompare(b.label, 'de')));
  return { type: 'workload', measure: w.config.measure, people: list.slice(0, w.config.rows), other: Math.max(0, list.length - w.config.rows), overlap };
}

async function timeStatsData(s: Scope, userId: string, f: DashFilter, w: Extract<Widget, { type: 'timeStats' }>, now: Date): Promise<WidgetData> {
  const boardIds = s.boards.map((b) => b.id);
  const from = new Date(now.getTime() - f.days * DAY_MS);
  const rows = boardIds.length
    ? await db
        .select({ boardId: schema.timeEntry.boardId, cardId: schema.timeEntry.cardId, userId: schema.timeEntry.userId, minutes: schema.timeEntry.minutes, startedAt: schema.timeEntry.startedAt, endedAt: schema.timeEntry.endedAt })
        .from(schema.timeEntry)
        .where(and(inArray(schema.timeEntry.boardId, boardIds), gte(schema.timeEntry.startedAt, from), w.config.people === 'me' ? eq(schema.timeEntry.userId, userId) : undefined))
    : [];
  let running = false;
  const min = (r: (typeof rows)[number]) => {
    if (!r.endedAt) running = true;
    return r.endedAt ? r.minutes : Math.max(0, Math.round((now.getTime() - r.startedAt.getTime()) / 60000));
  };
  const total = rows.reduce((a, r) => a + min(r), 0);
  let groups: { key: string; label: string; minutes: number; partial?: boolean }[] = [];
  const sum = (keyOf: (r: (typeof rows)[number]) => string) => {
    const m = new Map<string, number>();
    for (const r of rows) m.set(keyOf(r), (m.get(keyOf(r)) ?? 0) + min(r));
    return m;
  };
  if (w.config.groupBy === 'week') {
    groups = periodBuckets('week', f.days, now).map((b) => ({
      key: b.start,
      label: b.label,
      minutes: rows.filter((r) => r.startedAt >= b.from && r.startedAt < b.to).reduce((a, r) => a + min(r), 0),
      partial: b.partial,
    }));
  } else {
    const m = sum((r) => (w.config.groupBy === 'board' ? r.boardId : w.config.groupBy === 'person' ? r.userId : r.cardId));
    let label: (k: string) => string;
    if (w.config.groupBy === 'board') label = (k) => s.boardTitle.get(k) ?? '';
    else if (w.config.groupBy === 'person') {
      const names = await namesOf([...m.keys()]);
      label = (k) => names.get(k) ?? trK("Ehemaliges Mitglied");
    } else {
      const ids = [...m.keys()];
      const titles = new Map((ids.length ? await db.select({ id: schema.card.id, title: schema.card.title }).from(schema.card).where(inArray(schema.card.id, ids)) : []).map((c) => [c.id, c.title]));
      label = (k) => titles.get(k) ?? trK("Karte");
    }
    const all = [...m].map(([key, minutes]) => ({ key, label: label(key), minutes })).sort((a, b) => b.minutes - a.minutes);
    groups = all.slice(0, 10);
    const rest = all.slice(10).reduce((a, g) => a + g.minutes, 0);
    if (rest) groups.push({ key: 'other', label: trK("{0} weitere", all.length - 10), minutes: rest });
  }
  let estimate: { cards: number; estimated: number; spent: number } | null = null;
  if (w.config.people === 'all') {
    const done = s.cards.filter((c) => c.completedAt && new Date(c.completedAt) >= from && c.estimateMinutes !== null && !c.archivedAt);
    if (done.length) estimate = { cards: done.length, estimated: done.reduce((a, c) => a + c.estimateMinutes!, 0), spent: done.reduce((a, c) => a + c.spentMinutes, 0) };
  }
  return { type: 'timeStats', people: w.config.people, groupBy: w.config.groupBy, minutes: total, running, days: f.days, groups, estimate };
}

/**
 * 0.87: Karten hinter einer Gruppe (Verteilung, Auslastung, Termintreue „late“/„onTime“) – dieselbe Auswahl
 * wie im Baustein (A04).
 */
export async function groupItems(userId: string, filter: DashFilter, w: Widget, key: string, offset: number, limit: number) {
  const now = new Date();
  const f = await compileFilter(userId, effectiveFilter(filter, w));
  const s = await loadScope(userId, await boardsOf(userId, f.boards));
  let list: CardSummary[];
  if (w.type === 'distribution') {
    const cards = statCards(s, userId, f, now, w.config.cards, true);
    const keyer = await distKeyer(s, cards, w.config.by, now);
    list = sortCards(
      cards.filter((c) => keyer(c).some((k) => k.key === key)),
      'due',
    );
  } else if (w.type === 'workload') {
    const { cards, keysOf } = workloadSelection(s, userId, f, w, now);
    list = sortCards(
      cards.filter((c) => keysOf(c).includes(key)),
      'due',
    );
  } else if (w.type === 'punctuality') {
    const { withDue, isLate } = punctualSelection(s, userId, f, now);
    list = withDue.filter((c) => (key === 'late' ? isLate(c) : !isLate(c))).sort((a, b) => (a.completedAt! < b.completedAt! ? 1 : -1));
  } else throw new SourceProblem(trK("Für diesen Baustein gibt es keine Trefferliste."));
  return { total: list.length, items: list.slice(offset, offset + limit).map((c) => dashCard(s, c)) };
}

/* ---------- Abruf ---------- */

/**
 * @param used optional: sammelt die Boards, aus denen die Ergebnisse tatsächlich stammen – im selben Datenstand,
 *   auch für Bausteine ohne Kartenliste (Summen, Zeiten, Durchsatz). Berichte binden ihre Quellen daran (F02).
 */
export async function dashboardData(userId: string, filter: DashFilter, widgets: Widget[], recent: string[], used?: Set<string>): Promise<DashboardDataResponse> {
  const now = new Date();
  // Gleiche Boardauswahl → ein gemeinsamer Datenstand (T02)
  const scopes = new Map<string, Promise<Scope>>();
  const scopeFor = (sel: DashBoards) => {
    const key = JSON.stringify(sel);
    if (!scopes.has(key)) scopes.set(key, boardsOf(userId, sel).then((b) => loadScope(userId, b)));
    return scopes.get(key)!;
  };
  const results: WidgetResult[] = await Promise.all(
    widgets.map(async (w): Promise<WidgetResult> => {
      try {
        const f = await compileFilter(userId, effectiveFilter(filter, w));
        let data: WidgetData;
        switch (w.type) {
          case 'links':
            data = { type: 'links' };
            break;
          case 'boards':
            data = await boardsData(userId, w, f, recent, now, used);
            break;
          default: {
            const s = await scopeFor(f.boards);
            for (const b of s.boards) used?.add(b.id);
            if (w.type === 'deadlines') {
              const n = (set: DashSet) => cardSet(s, userId, f, set, now).length;
              data = { type: 'deadlines', overdue: n('overdue'), today: n('today'), week: n('week'), none: n('none'), asOf: now.toISOString(), timeZone: config.timeZone };
            } else if (w.type === 'tasks') {
              const list = sortCards(cardSet(s, userId, f, 'open', now), w.config.sort);
              data = { type: 'tasks', total: list.length, items: list.slice(0, w.config.rows).map((c) => dashCard(s, c)) };
            } else if (w.type === 'blocked') data = await blockedData(s, userId, f, w.config.rows, now);
            else if (w.type === 'ready') data = readyData(s, userId, f, w.config.rows, now);
            else if (w.type === 'agenda') data = agendaData(s, userId, f, w.config.days, w.config.rows, now);
            else if (w.type === 'flow') data = await flowData(s, userId, f, now);
            else if (w.type === 'time') data = await timeData(s, userId, f.days, now);
            else if (w.type === 'metric') data = await metricData(s, userId, f, w, now);
            else if (w.type === 'calendar') data = await calendarData(s, userId, f, w, localDateKey(now), now);
            else if (w.type === 'distribution') data = await distributionData(s, userId, f, w, now);
            else if (w.type === 'trend') data = await trendData(s, userId, f, w, now);
            else if (w.type === 'punctuality') data = await punctualityData(s, userId, f, w, now);
            else if (w.type === 'workload') data = await workloadData(s, userId, f, w, now);
            else if (w.type === 'timeStats') data = await timeStatsData(s, userId, f, w, now);
            else data = await activityData(s, userId, f, w.config.rows, now);
          }
        }
        return { id: w.id, status: 'ok', data };
      } catch (e) {
        if (!(e instanceof SourceProblem)) console.error(trK("Übersicht"), w.type, e);
        return { id: w.id, status: 'error', message: e instanceof SourceProblem ? e.message : trK("Dieser Baustein konnte nicht geladen werden.") };
      }
    }),
  );
  const main = await scopeFor(filter.boards).catch(() => null);
  return { generatedAt: now.toISOString(), timeZone: config.timeZone, boards: main?.boards.length ?? 0, results };
}

/**
 * 0.86: Karten hinter einer Kennzahl (oder einer ihrer Gruppen) – dieselbe Auswahl wie die Zahl, mit Wert je
 * Karte; Karten ohne Wert stehen am Ende (sie zählen bei Summe/Durchschnitt nicht mit).
 */
export async function metricItems(userId: string, filter: DashFilter, w: Extract<Widget, { type: 'metric' }>, group: string | null, offset: number, limit: number) {
  const now = new Date();
  const f = await compileFilter(userId, effectiveFilter(filter, w));
  const s = await loadScope(userId, await boardsOf(userId, f.boards));
  const sel = await metricSelection(s, userId, f, w, now);
  if (!sel) return { total: 0, withValue: 0, items: [] };
  let list = sel.cards;
  if (group !== null) list = list.filter((c) => sel.keyOf(c).includes(group));
  const num = (c: CardSummary) => {
    const v = sel.valueOf(c);
    return hasValue(v) ? Number(v) : null;
  };
  const sorted = [...list].sort((a, b) => {
    const x = num(a);
    const y = num(b);
    if (x === null || y === null) return x === null ? (y === null ? a.title.localeCompare(b.title, 'de') : 1) : -1;
    return Math.abs(y) - Math.abs(x);
  });
  return {
    total: sorted.length,
    withValue: sorted.filter((c) => num(c) !== null).length,
    items: sorted.slice(offset, offset + limit).map((c) => ({ ...dashCard(s, c), value: sel.valueOf(c) ?? null })),
  };
}

/** Vollständige Trefferliste hinter einer Zahl (seitenweise) */
export async function dashboardItems(userId: string, filter: DashFilter, set: DashSet, sort: 'due' | 'priority' | 'updated', offset: number, limit: number) {
  const now = new Date();
  const s = await loadScope(userId, await boardsOf(userId, filter.boards));
  const list = sortCards(cardSet(s, userId, await compileFilter(userId, filter), set, now), sort);
  return { total: list.length, items: list.slice(offset, offset + limit).map((c) => dashCard(s, c)) };
}

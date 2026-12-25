import { trK } from './locale.js';
/**
 * 0.79: Verbindliche Spaltenregeln („Hineinnehmen/Weitergeben nur, wenn …“) und Personenangaben für
 * Bedingungen („die auslösende Person …“). Auswertung über die gemeinsamen Bausteine in
 * `packages/shared/src/automation.ts` (`checkGate`, `evaluateGroup`) – gleich für Verschieben, Anlegen
 * und Automationen.
 */
import { HTTPException } from 'hono/http-exception';
import { and, desc, eq, inArray, sql as dsql } from 'drizzle-orm';
import { checkGate, gateMessage, gateProblems, gateUnmetItems, usesActor, type CardHint, type HintItem, type AutomationCardState, type AutomationPeople, type ColumnGate, type ConditionGroup } from '@kaba/shared';
import { db, schema, type Tx } from './db/index.js';
import { automationCardState, boardRefs, describeContext } from './automation.js';
import { logActivity } from './collab.js';

type Q = Tx | typeof db;

/** Personen rund um eine Karte für Personenbedingungen */
export async function peopleFor(q: Q, cardId: string | null, boardId: string, actorId: string | null, card?: { createdBy: string | null; ownerId: string | null }): Promise<AutomationPeople> {
  let c = card;
  if (!c && cardId) {
    const [row] = await q.select({ createdBy: schema.card.createdBy, ownerId: schema.card.ownerId }).from(schema.card).where(eq(schema.card.id, cardId));
    c = row;
  }
  const owners = await q
    .select({ id: schema.boardAccess.userId })
    .from(schema.boardAccess)
    .where(and(eq(schema.boardAccess.boardId, boardId), eq(schema.boardAccess.role, 'owner')));
  const movedBy: Record<string, string | null> = {};
  const fieldSetBy: Record<string, string | null> = {};
  if (cardId) {
    const moves = await q.execute<{ col: string; actor: string | null }>(dsql`
      select distinct on (to_column_id) to_column_id as col, actor_id as actor
      from ${schema.cardColumnHistory} where card_id = ${cardId}
      order by to_column_id, at desc, id desc`);
    for (const m of moves) movedBy[m.col] = m.actor;
    const sets = await q.execute<{ field: string; actor: string | null }>(dsql`
      select distinct on (data->>'fieldId') data->>'fieldId' as field, actor_id as actor
      from ${schema.cardActivity} where card_id = ${cardId} and type = 'field'
      order by data->>'fieldId', id desc`);
    for (const f of sets) fieldSetBy[f.field] = f.actor;
  }
  let actorGroups: string[] = [];
  if (actorId) {
    const rows = await q
      .select({ id: schema.groupMember.groupId })
      .from(schema.groupMember)
      .innerJoin(schema.teamGroup, eq(schema.teamGroup.id, schema.groupMember.groupId))
      .innerJoin(schema.board, and(eq(schema.board.id, boardId), eq(schema.board.teamId, schema.teamGroup.teamId)))
      .where(eq(schema.groupMember.userId, actorId));
    actorGroups = rows.map((r) => r.id);
  }
  return {
    actor: actorId,
    creator: c?.createdBy ?? null,
    owner: c?.ownerId ?? null,
    boardOwners: owners.map((o) => o.id),
    movedBy,
    fieldSetBy,
    actorGroups,
  };
}

/** Kartenstand um Personenangaben ergänzen, falls die Bedingungen sie brauchen */
export async function withPeople<S extends AutomationCardState>(q: Q, s: S, g: ConditionGroup | null | undefined, cardId: string, boardId: string, actorId: string | null): Promise<S> {
  if (!usesActor(g)) return s;
  return { ...s, people: await peopleFor(q, cardId, boardId, actorId) };
}

export interface GateDetails {
  side: 'entry' | 'exit';
  columnId: string;
  columnTitle: string;
  unmet: string[];
  /** Besitzer*in darf mit Begründung übergehen */
  canOverride: boolean;
}

export class GateError extends Error {
  constructor(
    message: string,
    public details: GateDetails,
  ) {
    super(message);
  }
}

type ColumnRow = typeof schema.column.$inferSelect;

interface GateFailure {
  side: 'entry' | 'exit';
  col: ColumnRow;
  gate: ColumnGate;
  /** Verweisprobleme der Regel (gelöschte Felder usw.) */
  problems: string[];
  unmet: string[];
  items: HintItem[];
  message: string;
  canOverride: boolean;
}

/**
 * 0.89: Eine Auswertung für Wechsel und Hinweis (K4) – liefert alle nicht erfüllten Spaltenregeln eines Wechsels,
 * ohne Schreibwirkung. `assertGates` wirft daraus; `cardHints` erklärt damit, was fehlt.
 */
async function evaluateGates(
  q: Q,
  input: { boardId: string; cardId: string | null; from: ColumnRow | null; to: ColumnRow; actorId: string | null; automation?: boolean; exitOnly?: boolean },
): Promise<GateFailure[]> {
  const checks: { side: 'entry' | 'exit'; col: ColumnRow; gate: ColumnGate }[] = [];
  // K-R02: ohne gewähltes Ziel gilt nur, was für JEDEN nächsten Schritt gilt – die Weitergaberegel der eigenen Spalte
  if (input.exitOnly) {
    if (input.from?.exitGate) checks.push({ side: 'exit', col: input.from, gate: input.from.exitGate });
  } else {
    if (input.from && input.from.id !== input.to.id && input.from.exitGate) checks.push({ side: 'exit', col: input.from, gate: input.from.exitGate });
    if ((!input.from || input.from.id !== input.to.id) && input.to.entryGate) checks.push({ side: 'entry', col: input.to, gate: input.to.entryGate });
  }
  if (!checks.length) return [];
  const refs = await boardRefs(q, input.boardId);
  const names = await describeContext(q, input.boardId, refs.fields);
  const base: AutomationCardState = input.cardId ? ((await automationCardState(q, input.cardId)) ?? emptyState(input.to.id)) : emptyState(input.to.id);
  const people = await peopleFor(q, input.cardId, input.boardId, input.actorId, input.cardId ? undefined : { createdBy: input.actorId, ownerId: null });
  const isOwner = !!input.actorId && people.boardOwners.includes(input.actorId);
  const out: GateFailure[] = [];
  for (const { side, col, gate } of checks) {
    // Bedingungen sehen die Karte im Zustand vor dem Wechsel – nur die Spalte ist schon die neue
    const state = { ...base, columnId: input.to.id, people };
    const problems = gateProblems(gate, refs);
    const res = problems.length ? { ok: false, unmet: [] as string[] } : checkGate(gate, state, refs.fields, names);
    if (res.ok) continue;
    const message = problems.length ? trK("Die Spaltenregel von „{0}“ muss repariert werden: {1}", col.title, problems[0]) : gateMessage(gate, side, col.title, res.unmet);
    const items = problems.length ? [] : gateUnmetItems(gate, state, refs.fields, names);
    out.push({ side, col, gate, problems, unmet: problems.length ? problems : res.unmet, items, message, canOverride: !input.automation && gate.ownerOverride && isOwner });
  }
  return out;
}

/**
 * Spaltenregeln für einen Wechsel prüfen: erst Weitergeben (alte Spalte), dann Hineinnehmen (neue).
 * `cardId` null = neue Karte (Kartenstand leer bis auf die Spalte). Wirft `GateError`, außer eine
 * Besitzerin übergeht mit Begründung (`override`) – das steht dann im Verlauf.
 */
export async function assertGates(
  tx: Tx,
  input: { boardId: string; cardId: string | null; from: ColumnRow | null; to: ColumnRow; actorId: string | null; override?: { reason: string } | null; automation?: boolean },
): Promise<void> {
  for (const f of await evaluateGates(tx, input)) {
    if (f.canOverride && input.override?.reason && input.cardId) {
      await logActivity(tx, input.cardId, input.actorId, 'gateOverride', { column: f.col.title, columnId: f.col.id, side: f.side, reason: input.override.reason, rule: f.message });
      continue;
    }
    throw new GateError(f.message, { side: f.side, columnId: f.col.id, columnTitle: f.col.title, unmet: f.unmet, canOverride: f.canOverride });
  }
}

/**
 * 0.89 (K4): Was fehlt für den nächsten Schritt? Wertet die Spaltenregeln für den Wechsel in die nächste Spalte
 * (rechts daneben) mit der betrachtenden Person aus – dieselbe Rechnung wie beim tatsächlichen Verschieben.
 * Erledigte und archivierte Karten bekommen keine Hinweise.
 */
/**
 * K-R02 (Nachprüfung 01.11.2026): Der nächste Schritt wird nie aus der Spaltenreihenfolge geraten. Ohne `toColumnId`
 * nur allgemeingültige Voraussetzungen (Weitergaberegel der eigenen Spalte); mit ausdrücklich gewähltem Ziel genau die
 * Prüfung dieses Wechsels (`evaluateGates` wie `assertGates`). Umordnen der Spalten ändert daran nichts.
 */
export async function cardHints(q: Q, cardId: string, actorId: string, toColumnId: string | null = null): Promise<CardHint[]> {
  const [card] = await q.select().from(schema.card).where(eq(schema.card.id, cardId));
  if (!card || card.completedAt || card.archivedAt) return [];
  const cols = await q.select().from(schema.column).where(eq(schema.column.boardId, card.boardId));
  const from = cols.find((c) => c.id === card.columnId);
  if (!from) return [];
  const to = toColumnId ? cols.find((c) => c.id === toColumnId) : from;
  if (!to || (toColumnId && to.id === from.id)) return [];
  if (!toColumnId ? !from.exitGate : !from.exitGate && !to.entryGate) return [];
  const failures = await evaluateGates(q, { boardId: card.boardId, cardId, from, to, actorId, exitOnly: !toColumnId });
  if (!failures.length) return [];
  // Freigaben, die zuletzt verfallen sind: Grund dazuschreiben (der Freigabebereich zeigt die Einzelheiten)
  const fieldIds = failures.flatMap((f) => f.items.flatMap((x) => (x.target?.kind === 'field' ? [x.target.fieldId] : [])));
  const expired = new Map<string, string>();
  if (fieldIds.length) {
    const acts = await q
      .select({ data: schema.cardActivity.data })
      .from(schema.cardActivity)
      .where(and(eq(schema.cardActivity.cardId, cardId), eq(schema.cardActivity.type, 'field')))
      .orderBy(desc(schema.cardActivity.id))
      .limit(50);
    const seen = new Set<string>();
    for (const a of acts) {
      const d = a.data as { fieldId?: string; type?: string; decision?: string; reason?: string };
      if (!d.fieldId || seen.has(d.fieldId) || !fieldIds.includes(d.fieldId)) continue;
      seen.add(d.fieldId);
      if (d.type === 'approval' && d.decision === 'expired') expired.set(d.fieldId, d.reason ? trK("Freigabe verfallen: {0}", d.reason) : trK("Freigabe verfallen"));
    }
  }
  return failures.map((f) => {
    const items = f.items.map((x) => (x.target?.kind === 'field' && expired.has(x.target.fieldId) ? { ...x, note: expired.get(x.target.fieldId)! } : x));
    const cond = items.map((x) => x.text).join(trK(" und ")) || f.unmet.join(trK(" und "));
    const text = f.problems.length
      ? trK("Die Spaltenregel von „{0}“ muss repariert werden.", f.col.title)
      : f.gate.message
        ? `„${f.col.title}“: ${f.gate.message}`
        : f.side === 'exit'
          ? trK("Weiter aus „{0}“ erst, wenn {1}", f.col.title, cond)
          : trK("Nach „{0}“ erst, wenn {1}", f.col.title, cond);
    return {
      kind: f.side === 'exit' ? 'exitGate' : 'entryGate',
      text,
      columnId: f.col.id,
      columnTitle: f.col.title,
      message: f.gate.message ?? null,
      items,
      canOverride: f.canOverride,
    } satisfies CardHint;
  });
}

function emptyState(columnId: string): AutomationCardState {
  return { columnId, done: false, priority: 0, labelIds: [], assigneeIds: [], blocked: false, custom: {}, files: [], hasStart: false, hasDue: false, checklistTotal: 0, checklistDone: 0 };
}

/** Antwort für Routen: 422, `details.gate` mit Einzelheiten (Oberfläche zeigt Grund und ggf. „Trotzdem …“) */
export function gateHttp(err: GateError): HTTPException {
  return new HTTPException(422, { message: err.message, cause: { gate: err.details } });
}

/** Spalten eines Boards (für Prüfungen ohne weitere Abfragen) */
export async function columnsById(q: Q, ids: string[]): Promise<Map<string, ColumnRow>> {
  if (!ids.length) return new Map();
  const rows = await q.select().from(schema.column).where(inArray(schema.column.id, ids));
  return new Map(rows.map((r) => [r.id, r]));
}

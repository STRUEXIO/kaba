import { trK } from './locale.js';
/**
 * 0.80: Feldtyp „Freigabe“ – Entscheidungen, Prüfung der Einstellungen, Verfall bei Änderungen.
 * Regeln und Texte in `packages/shared/src/approval.ts` (gleich für Browser und Server).
 */
import { and, eq, inArray } from 'drizzle-orm';
import {
  approvalConfig,
  approvalOf,
  approvalProblem,
  approvalResetFields,
  decideApproval,
  type AutomationFactsSnapshot,
  type ApprovalDecision,
  type FieldConfig,
} from '@kaba/shared';
import { db, schema, type Tx } from './db/index.js';
import { logActivity } from './collab.js';

type Q = Tx | typeof db;

/** Einstellungen eines Feldes prüfen (Verweise auf Felder, Personen, Gruppen dieses Boards) – Fehlertext oder null */
export async function fieldConfigProblem(q: Q, boardId: string, type: string, config: FieldConfig | null | undefined, selfId?: string): Promise<string | null> {
  // 0.82: Formel – nur Zahlenfelder dieses Boards, keine Kreise
  if (config?.formula) {
    if (type !== 'formula') return trK("Eine Formel gibt es nur für berechnete Felder.");
    const { formulaRefs, formulaCycle, isNumeric } = await import('@kaba/shared');
    const all = await q.select().from(schema.customField).where(eq(schema.customField.boardId, boardId));
    for (const r of formulaRefs(config.formula.expr)) {
      const f = all.find((x) => x.id === r);
      if (!f || !isNumeric(f.type)) return trK("Die Formel verweist auf ein Feld, das es nicht (mehr) gibt oder das keine Zahl ist.");
    }
    if (selfId && formulaCycle(all.map((f) => (f.id === selfId ? { ...f, config: config } : { ...f, config: f.config ?? null })), selfId, config.formula.expr)) return trK("Die Formel hängt (über andere Formeln) von sich selbst ab.");
  } else if (type === 'formula' && config !== undefined && config !== null) return trK("Ein berechnetes Feld braucht eine Formel.");
  const a = config?.approval;
  if (!a) return null;
  if (type !== 'approval') return trK("Freigabe-Einstellungen gibt es nur für Freigabefelder.");
  const fields = await q.select({ id: schema.customField.id, type: schema.customField.type }).from(schema.customField).where(eq(schema.customField.boardId, boardId));
  const byId = new Map(fields.map((f) => [f.id, f.type]));
  if (a.second) {
    const t = byId.get(a.second.fieldId);
    if (t !== 'number' && t !== 'currency') return trK("Die Zweitfreigabe braucht ein Zahl- oder Betragsfeld dieses Boards.");
  }
  for (const id of a.resetFields) if (!byId.has(id) || id === selfId) return trK("Ein Feld für den Verfall gibt es nicht (mehr).");
  if (a.approvers.users.length) {
    const ok = await q
      .select({ id: schema.boardAccess.userId })
      .from(schema.boardAccess)
      .where(and(eq(schema.boardAccess.boardId, boardId), inArray(schema.boardAccess.userId, a.approvers.users)));
    if (ok.length !== new Set(a.approvers.users).size) return trK("Eine freigebende Person ist nicht im Board.");
  }
  if (a.approvers.groups.length) {
    const ok = await q
      .select({ id: schema.teamGroup.id })
      .from(schema.teamGroup)
      .innerJoin(schema.board, and(eq(schema.board.id, boardId), eq(schema.board.teamId, schema.teamGroup.teamId)))
      .where(inArray(schema.teamGroup.id, a.approvers.groups));
    if (ok.length !== new Set(a.approvers.groups).size) return trK("Eine Gruppe gehört nicht zum Team des Boards.");
  }
  return null;
}

export class ApprovalError extends Error {
  constructor(
    message: string,
    public status: 403 | 409 | 422,
  ) {
    super(message);
  }
}

/** Entscheidung an einer Karte (Karte ist gesperrt) – schreibt Wert und Verlauf; `emitCard` macht die Route */
export async function decide(tx: Tx, input: { cardId: string; fieldId: string; decision: ApprovalDecision; reason?: string | null; userId: string; role: string }): Promise<void> {
  const [card] = await tx.select().from(schema.card).where(eq(schema.card.id, input.cardId)).for('update');
  if (!card) throw new ApprovalError(trK("Karte nicht gefunden."), 422);
  const [f] = await tx
    .select()
    .from(schema.customField)
    .where(and(eq(schema.customField.id, input.fieldId), eq(schema.customField.boardId, card.boardId)));
  if (!f || f.type !== 'approval') throw new ApprovalError(trK("Das ist kein Freigabefeld dieses Boards."), 422);
  const cfg = approvalConfig(f.config);
  const custom = (card.custom ?? {}) as Record<string, unknown>;
  const assignees = (await tx.select({ id: schema.cardAssignee.userId }).from(schema.cardAssignee).where(eq(schema.cardAssignee.cardId, card.id))).map((a) => a.id);
  const groups = (
    await tx
      .select({ id: schema.groupMember.groupId })
      .from(schema.groupMember)
      .innerJoin(schema.teamGroup, eq(schema.teamGroup.id, schema.groupMember.groupId))
      .innerJoin(schema.board, and(eq(schema.board.id, card.boardId), eq(schema.board.teamId, schema.teamGroup.teamId)))
      .where(eq(schema.groupMember.userId, input.userId))
  ).map((g) => g.id);
  const actor = { userId: input.userId, canEdit: input.role === 'owner' || input.role === 'editor', isBoardOwner: input.role === 'owner', groups };
  const cardInfo = { createdBy: card.createdBy, assigneeIds: assignees, custom };
  const problem = approvalProblem(cfg, custom[f.id], input.decision, actor, cardInfo);
  if (problem) throw new ApprovalError(problem, input.decision === 'reset' ? 403 : 422);
  if (input.decision === 'reject' && (input.reason ?? '').trim().length < 3) throw new ApprovalError(trK("Bitte begründe die Ablehnung (mindestens 3 Zeichen)."), 422);
  const before = custom[f.id] ?? null;
  const next = decideApproval(cfg, before, input.decision, input.userId, new Date().toISOString(), cardInfo, input.reason);
  await writeValue(tx, card.id, f.id, next);
  await logActivity(tx, card.id, input.userId, 'field', {
    fieldId: f.id,
    name: f.name,
    type: 'approval',
    from: before,
    to: next,
    decision: input.decision,
    ...(input.reason ? { reason: input.reason.trim() } : {}),
  });
}

async function writeValue(tx: Tx, cardId: string, fieldId: string, value: unknown) {
  const { sql: dsql } = await import('drizzle-orm');
  if (value === null || value === undefined) await tx.execute(dsql`update card set custom = custom - ${fieldId}, updated_at = now() where id = ${cardId}`);
  else await tx.execute(dsql`update card set custom = jsonb_set(custom, ${`{${fieldId}}`}::text[], ${JSON.stringify(value)}::jsonb, true), updated_at = now() where id = ${cardId}`);
}

const stable = (v: unknown) => JSON.stringify(v ?? null);

/**
 * Verfall: Haben sich seit dem letzten Abgleich überwachte Felder oder Dateien geändert, wird jede
 * Entscheidung in betroffenen Freigabefeldern zurückgesetzt (Verlauf ohne Person, mit Grund). Läuft im
 * Vorher/Nachher-Abgleich (`detectChanges`), gibt den neuen `custom`-Stand zurück (oder null = unverändert).
 */
export async function expireApprovals(tx: Tx, cardId: string, boardId: string, before: AutomationFactsSnapshot, now: AutomationFactsSnapshot): Promise<Record<string, unknown> | null> {
  const ids = Object.keys(now.custom).filter((k) => approvalOf(now.custom[k]));
  if (!ids.length) return null;
  const fields = await tx
    .select()
    .from(schema.customField)
    .where(and(eq(schema.customField.boardId, boardId), eq(schema.customField.type, 'approval'), inArray(schema.customField.id, ids)));
  if (!fields.length) return null;
  const all = await tx.select({ id: schema.customField.id, name: schema.customField.name }).from(schema.customField).where(eq(schema.customField.boardId, boardId));
  const nameOf = (id: string) => all.find((f) => f.id === id)?.name ?? trK("ein Feld");
  const own = (s: AutomationFactsSnapshot) =>
    s.files
      .filter((f) => !f.c)
      .map((f) => f.id)
      .sort()
      .join(',');
  const filesChanged = own(before) !== own(now);
  let custom: Record<string, unknown> | null = null;
  for (const f of fields) {
    // Die Entscheidung selbst darf nicht gerade erst gefallen sein (dann ist sie der Auslöser, nicht ein Verfall)
    if (stable(before.custom[f.id]) !== stable(now.custom[f.id])) continue;
    const cfg = approvalConfig(f.config);
    const changed = approvalResetFields(cfg).filter((id) => stable(before.custom[id]) !== stable(now.custom[id]));
    const why = changed.length ? trK("„{0}“ geändert wurde", nameOf(changed[0]!)) : cfg.resetFiles && filesChanged ? trK("sich die Dateien der Karte geändert haben") : null;
    if (!why) continue;
    custom ??= { ...now.custom };
    const from = custom[f.id];
    delete custom[f.id];
    await writeValue(tx, cardId, f.id, null);
    await logActivity(tx, cardId, null, 'field', { fieldId: f.id, name: f.name, type: 'approval', from, to: null, decision: 'expired', reason: why });
  }
  return custom;
}

/**
 * 0.81: Laufende Nummern für eine neue Karte vergeben (alle Felder vom Typ `sequence` des Boards, die
 * noch leer sind). Zähler je Feld unter Zeilensperre – keine doppelten Nummern bei gleichzeitigem Anlegen.
 */
export async function assignSequences(tx: Tx, cardId: string, boardId: string, at = new Date()): Promise<Record<string, unknown> | null> {
  const fields = await tx
    .select()
    .from(schema.customField)
    .where(and(eq(schema.customField.boardId, boardId), eq(schema.customField.type, 'sequence')));
  if (!fields.length) return null;
  const [card] = await tx.select({ custom: schema.card.custom, createdAt: schema.card.createdAt }).from(schema.card).where(eq(schema.card.id, cardId));
  const custom = { ...((card?.custom ?? {}) as Record<string, unknown>) };
  let changed = false;
  for (const f of fields) {
    if (custom[f.id] !== undefined && custom[f.id] !== null) continue;
    custom[f.id] = await nextNumber(tx, f.id, card?.createdAt ?? at);
    changed = true;
    await writeValue(tx, cardId, f.id, custom[f.id]);
  }
  return changed ? custom : null;
}

/** Nächste Nummer eines Feldes (sperrt die Feldzeile) */
export async function nextNumber(tx: Tx, fieldId: string, at: Date): Promise<string> {
  const { formatSequence } = await import('@kaba/shared');
  const [f] = await tx.select().from(schema.customField).where(eq(schema.customField.id, fieldId)).for('update');
  const cfg = f!.config?.sequence ?? { prefix: '', digits: 4, yearly: false };
  const year = Number(new Intl.DateTimeFormat('de-DE', { year: 'numeric', timeZone: process.env.TZ ?? 'Europe/Berlin' }).format(at));
  const prev = f!.config?.counter ?? null;
  const n = cfg.yearly && prev && prev.year !== year ? 1 : (prev?.n ?? 0) + 1;
  await tx.update(schema.customField).set({ config: { ...(f!.config ?? {}), counter: { n, year } } }).where(eq(schema.customField.id, fieldId));
  return formatSequence(cfg, n, year);
}

/**
 * 0.82: Berechnete Felder einer Karte neu rechnen (nach jeder Änderung im Abgleich). Schreibt nur
 * Abweichungen; gibt den neuen `custom`-Stand zurück (oder null = unverändert).
 */
export async function recomputeFormulas(tx: Tx, cardId: string, boardId: string, custom: Record<string, unknown>, fieldsIn?: (typeof schema.customField.$inferSelect)[]): Promise<Record<string, unknown> | null> {
  const { computeFormulas } = await import('@kaba/shared');
  const fields = fieldsIn ?? (await tx.select().from(schema.customField).where(eq(schema.customField.boardId, boardId)));
  if (!fields.some((f) => f.type === 'formula')) return null;
  const values = computeFormulas(fields.map((f) => ({ ...f, config: f.config ?? null })), custom);
  let next: Record<string, unknown> | null = null;
  for (const [id, v] of Object.entries(values)) {
    if (stable(custom[id]) === stable(v)) continue;
    next ??= { ...custom };
    if (v === null) delete next[id];
    else next[id] = v;
    await writeValue(tx, cardId, id, v);
  }
  return next;
}

/**
 * Alle Karten eines Boards neu rechnen (Formel angelegt/geändert, Feld gelöscht).
 * 0.85 (N01): offene Karten laufen über den zentralen Änderungsweg (`emitCard` mit `recompute`): Karte gesperrt,
 * Vorher/Nachher-Abgleich, verfallende Freigaben, Regeln, Live-Ereignis. Nur Karten, deren Ergebnis sich ändert.
 * Sperrreihenfolge nach ID. Archivierte Karten bekommen nur den neuen Wert (keine Regeln, keine Freigaben).
 */
export async function recomputeBoardFormulas(tx: Tx, boardId: string, actorId: string): Promise<void> {
  const { computeFormulas } = await import('@kaba/shared');
  const fields = await tx.select().from(schema.customField).where(eq(schema.customField.boardId, boardId));
  const formulaIds = fields.filter((f) => f.type === 'formula').map((f) => f.id);
  const cards = await tx
    .select({ id: schema.card.id, custom: schema.card.custom, archivedAt: schema.card.archivedAt })
    .from(schema.card)
    .where(eq(schema.card.boardId, boardId))
    .orderBy(schema.card.id);
  const { emitCard } = await import('./routes/cards.js');
  const { sql: dsql } = await import('drizzle-orm');
  for (const c of cards) {
    const custom = (c.custom ?? {}) as Record<string, unknown>;
    const values = computeFormulas(
      fields.map((f) => ({ ...f, config: f.config ?? null })),
      custom,
    );
    const differs = Object.entries(values).some(([id, v]) => stable(custom[id] ?? null) !== stable(v));
    if (!differs) continue;
    if (!c.archivedAt) {
      await emitCard(tx, c.id, actorId, null, undefined, { recompute: true });
      continue;
    }
    // Archiv: Wert still nachziehen (und im Abgleichsstand, damit eine spätere Wiederherstellung nichts auslöst)
    const next = await recomputeFormulas(tx, c.id, boardId, custom, fields);
    if (!next) continue;
    for (const id of formulaIds)
      await tx.execute(
        next[id] === undefined
          ? dsql`update card set automation_facts = automation_facts #- ${`{custom,${id}}`}::text[] where id = ${c.id} and automation_facts is not null`
          : dsql`update card set automation_facts = jsonb_set(automation_facts, ${`{custom,${id}}`}::text[], ${JSON.stringify(next[id])}::jsonb, true) where id = ${c.id} and automation_facts is not null`,
      );
  }
}

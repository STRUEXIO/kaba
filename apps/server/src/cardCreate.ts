/*
 * Gemeinsamer Anlagedienst für Karten (Formulare T01): Position, Statushistorie, Verlauf.
 * Normale Route und Formulareingang nutzen dieselben Schritte; Berechtigungen prüfen die Aufrufer.
 * Reihenfolge: anlegen → Werte setzen (Vorlage/Formular) → Automationen → einmal emitCard.
 */
import { and, asc, desc, eq, isNull } from 'drizzle-orm';
import { keyBetween } from '@kaba/shared';
import { schema, type Tx } from './db/index.js';
import { logActivity } from './collab.js';
import { fireAutomations } from './automation.js';
import { emitCard } from './routes/cards.js';

export async function insertCard(
  tx: Tx,
  input: { boardId: string; columnId: string; columnTitle: string; title: string; placement: 'top' | 'bottom'; actorId: string | null; activity?: Record<string, unknown>; id?: string },
): Promise<string> {
  const { boardId, columnId, placement } = input;
  const edge = await tx
    .select({ position: schema.card.position })
    .from(schema.card)
    .where(and(eq(schema.card.columnId, columnId), isNull(schema.card.archivedAt)))
    .orderBy(placement === 'top' ? asc(schema.card.position) : desc(schema.card.position))
    .limit(1);
  const position = placement === 'top' ? keyBetween(null, edge[0]?.position ?? null) : keyBetween(edge[0]?.position ?? null, null);
  const [row] = await tx.insert(schema.card).values({ ...(input.id ? { id: input.id } : {}), boardId, columnId, title: input.title, position, createdBy: input.actorId }).returning({ id: schema.card.id });
  await tx.insert(schema.cardColumnHistory).values({ cardId: row!.id, toColumnId: columnId, actorId: input.actorId });
  await logActivity(tx, row!.id, input.actorId, 'created', { column: input.columnTitle, ...input.activity });
  await tx.update(schema.board).set({ updatedAt: new Date() }).where(eq(schema.board.id, boardId));
  return row!.id;
}

/** Nach dem Setzen aller Werte: Automationen sehen die fertige Karte, danach genau ein Ereignis */
export async function finishCardCreate(
  tx: Tx,
  input: { boardId: string; cardId: string; columnId: string; actorId: string | null; opId?: string | null; origin?: Record<string, unknown> },
) {
  await fireAutomations(tx, { boardId: input.boardId, cardId: input.cardId, event: { type: 'created', columnId: input.columnId }, actorId: input.actorId });
  return emitCard(tx, input.cardId, input.actorId, input.opId, input.origin);
}

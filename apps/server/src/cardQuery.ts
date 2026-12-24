/*
 * Gemeinsamer Lesedienst (Dashboard-/Export-Konzept, Paket A): Rechte über board_access, gemeinsamer
 * Filter aus @kaba/shared, alle Treffer statt geladener Zeilen. „Meine Karten“, Exporte und Dashboards
 * nutzen denselben Kern – so stimmen Zahlen und Trefferlisten überein (A04).
 */
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { matchesFilter, type BoardFilter, type CardSummary } from '@kaba/shared';
import { db, schema } from './db/index.js';
import { cardSummaries } from './serialize.js';

export interface ReadableBoard {
  id: string;
  title: string;
  teamId: string | null;
  role: string;
}

/** Boards, die die Person sehen darf (optional eingeschränkt); archivierte Boards nur auf Wunsch */
export async function readableBoards(userId: string, opts: { boardIds?: string[]; includeArchivedBoards?: boolean } = {}): Promise<ReadableBoard[]> {
  if (opts.boardIds && !opts.boardIds.length) return [];
  const rows = await db
    .select({ id: schema.board.id, title: schema.board.title, teamId: schema.board.teamId, role: schema.boardAccess.role })
    .from(schema.boardAccess)
    .innerJoin(schema.board, eq(schema.board.id, schema.boardAccess.boardId))
    .where(
      and(
        eq(schema.boardAccess.userId, userId),
        opts.includeArchivedBoards ? undefined : isNull(schema.board.archivedAt),
        opts.boardIds ? inArray(schema.board.id, opts.boardIds) : undefined,
      ),
    );
  return rows;
}

export interface CardQuery {
  boardIds?: string[];
  cardIds?: string[];
  filter?: BoardFilter;
  includeArchived?: boolean;
  /** nur Karten, für die diese Person zuständig ist (schon in der Datenbank eingeschränkt) */
  assignedTo?: string;
  now?: Date;
}

/** Alle passenden Karten aus den zugänglichen Boards – Rechte werden vor dem Zählen angewandt (T01) */
export async function queryCards(userId: string, q: CardQuery): Promise<{ boards: ReadableBoard[]; cards: CardSummary[] }> {
  const boards = await readableBoards(userId, { boardIds: q.boardIds });
  if (!boards.length) return { boards, cards: [] };
  const boardIds = boards.map((b) => b.id);
  const where = and(
    inArray(schema.card.boardId, boardIds),
    q.includeArchived ? undefined : isNull(schema.card.archivedAt),
    q.cardIds ? inArray(schema.card.id, q.cardIds.length ? q.cardIds : ['00000000-0000-0000-0000-000000000000']) : undefined,
    q.assignedTo
      ? inArray(schema.card.id, db.select({ id: schema.cardAssignee.cardId }).from(schema.cardAssignee).where(eq(schema.cardAssignee.userId, q.assignedTo)))
      : undefined,
  );
  const ids = (await db.select({ id: schema.card.id }).from(schema.card).where(where)).map((r) => r.id);
  if (!ids.length) return { boards, cards: [] };
  let cards = await cardSummaries(db, { cardIds: ids });
  if (q.filter) {
    const labels = await db.select({ id: schema.label.id, name: schema.label.name }).from(schema.label).where(inArray(schema.label.boardId, boardIds));
    const ctx = { meId: userId, labelNames: new Map(labels.map((l) => [l.id, l.name])), now: q.now ?? new Date() };
    cards = cards.filter((c) => matchesFilter(c, q.filter!, ctx));
  }
  return { boards, cards };
}

import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { and, count, desc, eq, isNotNull, isNull, or, sql } from 'drizzle-orm';
import { cardSearchSchema, type CardSearchResult } from '@kaba/shared';
import { assertBoard, requireUser, type AppEnv } from '../access.js';
import { db, schema } from '../db/index.js';

/** Escaped LIKE patterns: % and _ in a search are ordinary characters. */
function pattern(word: string) {
  return `%${word.replace(/[\\%_]/g, '\\$&')}%`;
}

// Search visible text, not HTML attributes. Do not return comment/description bodies in results.
function plain(value: ReturnType<typeof sql>) {
  // Block boundaries separate words; inline formatting must not split a word in two.
  const text = sql`regexp_replace(regexp_replace(${value}, ${'</(p|div|li|h[1-6]|blockquote|pre)>|<br\\s*/?>'}, ' ', 'gi'), '<[^>]*>', '', 'g')`;
  return sql`replace(replace(replace(replace(replace(replace(${text}, '&nbsp;', ' '), '&amp;', '&'), '&lt;', '<'), '&gt;', '>'), '&quot;', '"'), '&#39;', '''')`;
}

export const cardSearch = new Hono<AppEnv>()
  .use(requireUser)
  .get('/search/cards', zValidator('query', cardSearchSchema), async (c) => {
    const user = c.get('user');
    const { q, boardId, state, offset, limit } = c.req.valid('query');
    if (boardId) await assertBoard(boardId, user.id, 'viewer');
    const card = schema.card;
    const where = and(
      eq(schema.boardAccess.userId, user.id),
      boardId ? eq(card.boardId, boardId) : undefined,
      state === 'active' ? and(isNull(card.archivedAt), isNull(schema.board.archivedAt)) : undefined,
      state === 'archived' ? isNotNull(card.archivedAt) : undefined,
      ...q.split(/\s+/).filter(Boolean).map((word) => {
        const like = pattern(word);
        return or(
          sql`${card.title} ilike ${like}`,
          sql`${plain(sql`coalesce(${card.description}, '')`)} ilike ${like}`,
          sql`exists (select 1 from ${schema.cardLabel} cl join ${schema.label} l on l.id = cl.label_id
            where cl.card_id = ${card.id} and l.name ilike ${like})`,
          sql`exists (select 1 from ${schema.checklistItem} ci where ci.card_id = ${card.id} and ci.text ilike ${like})`,
          sql`exists (select 1 from ${schema.comment} cm where cm.card_id = ${card.id} and cm.deleted_at is null
            and (case when cm.format = 2 then ${plain(sql`cm.body`)} else cm.body end) ilike ${like})`,
        );
      }),
    );
    const result = await db.transaction(async (tx) => {
      const base = () => tx.select({
        id: card.id, title: card.title, boardId: card.boardId, boardTitle: schema.board.title,
        columnTitle: schema.column.title, archivedAt: card.archivedAt, completedAt: card.completedAt,
        dueAt: card.dueAt, dueHasTime: card.dueHasTime, boardArchivedAt: schema.board.archivedAt,
        role: schema.boardAccess.role, locked: schema.column.locked,
      }).from(card)
        .innerJoin(schema.board, eq(schema.board.id, card.boardId))
        .innerJoin(schema.boardAccess, and(eq(schema.boardAccess.boardId, card.boardId), eq(schema.boardAccess.userId, user.id)))
        .innerJoin(schema.column, eq(schema.column.id, card.columnId));
      // Same permission and state predicates for count and page; never fetch all accessible cards.
      const [n] = await tx.select({ total: count() }).from(card)
        .innerJoin(schema.board, eq(schema.board.id, card.boardId))
        .innerJoin(schema.boardAccess, and(eq(schema.boardAccess.boardId, card.boardId), eq(schema.boardAccess.userId, user.id)))
        .innerJoin(schema.column, eq(schema.column.id, card.columnId)).where(where);
      const rows = await base().where(where)
        .orderBy(state === 'archived' ? desc(card.archivedAt) : desc(card.updatedAt), desc(card.id)).limit(limit).offset(offset);
      const items = rows.map((r) => ({
        id: r.id, title: r.title, boardId: r.boardId, boardTitle: r.boardTitle,
        columnTitle: r.columnTitle, archivedAt: r.archivedAt?.toISOString() ?? null,
        boardArchived: !!r.boardArchivedAt, completedAt: r.completedAt?.toISOString() ?? null,
        dueAt: r.dueAt?.toISOString() ?? null, dueHasTime: r.dueHasTime,
        canRestore: !r.boardArchivedAt && (r.role === 'owner' || (r.role === 'editor' && !r.locked)),
      }));
      return { items, total: n!.total, hasMore: offset + items.length < n!.total } satisfies CardSearchResult;
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
    return c.json(result);
  });

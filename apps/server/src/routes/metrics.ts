import { Hono } from 'hono';
import { and, eq, inArray } from 'drizzle-orm';
import { byPosition } from '@kaba/shared';
import { assertBoard, requireUser, uuidParam, type AppEnv } from '../access.js';
import { config } from '../config.js';
import { db, schema } from '../db/index.js';
import { computeMetrics } from '../metrics.js';

export const metrics = new Hono<AppEnv>()
  .use(requireUser)
  .get('/boards/:id/metrics', async (c) => {
    const user = c.get('user');
    const boardId = uuidParam(c.req.param('id'));
    await assertBoard(boardId, user.id, 'viewer');
    const days = Math.min(365, Math.max(7, Number(c.req.query('days')) || 30));
    const [board] = await db.select({ createdAt: schema.board.createdAt }).from(schema.board).where(eq(schema.board.id, boardId));
    const columns = (await db.select().from(schema.column).where(eq(schema.column.boardId, boardId))).sort(byPosition);
    const cards = await db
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
      .where(eq(schema.card.boardId, boardId));
    const ids = cards.map((x) => x.id);
    const [history, events] = ids.length
      ? await Promise.all([
          db
            .select({ cardId: schema.cardColumnHistory.cardId, toColumnId: schema.cardColumnHistory.toColumnId, at: schema.cardColumnHistory.at })
            .from(schema.cardColumnHistory)
            .where(inArray(schema.cardColumnHistory.cardId, ids)),
          db
            .select({ cardId: schema.cardActivity.cardId, type: schema.cardActivity.type, at: schema.cardActivity.createdAt })
            .from(schema.cardActivity)
            .where(and(inArray(schema.cardActivity.cardId, ids), inArray(schema.cardActivity.type, ['blocked', 'unblocked', 'completed', 'reopened']))),
        ])
      : [[], []];
    return c.json(
      computeMetrics({
        now: new Date(),
        days,
        timeZone: config.timeZone,
        boardCreatedAt: board?.createdAt ?? new Date(0),
        columns: columns.map((x) => ({ id: x.id, title: x.title, wipLimit: x.wipLimit, flowStage: x.flowStage })),
        cards,
        history,
        blockEvents: events.filter((e) => e.type === 'blocked' || e.type === 'unblocked') as { cardId: string; type: 'blocked' | 'unblocked'; at: Date }[],
        completionEvents: events.filter((e) => e.type === 'completed' || e.type === 'reopened') as { cardId: string; type: 'completed' | 'reopened'; at: Date }[],
      }),
    );
  });

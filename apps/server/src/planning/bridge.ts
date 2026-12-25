import { trK } from '../locale.js';
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import type { Context } from 'hono';
import { createMiddleware } from 'hono/factory';
import { planAddDays, type PlanCandidate, type PlanItem } from '@kaba/shared';
import { db, schema, txRetry, type Tx } from '../db/index.js';
import { config } from '../config.js';
import { requireUser, requireSession, type AppEnv } from '../access.js';
import { planMutation, planBlock } from './schema.js';
import { planHash, planningFail } from './security.js';
import { hit } from '../ratelimit.js';
export { db, type Tx };
export type { AppEnv };
export const plannerUser = (c: Context<AppEnv>) => c.get('user').id;
export const plannerAuth = createMiddleware<AppEnv>(async (c, next) => {
  await requireUser(c, async () => {
    await requireSession(c, next);
  });
});
export const plannerUrl = config.publicUrl;
export const plannerSecret = config.secret;
export const plannerSecretConfigured = !config.secretMissing && config.secret.length >= 32;
export const plannerEnv = (name: string) => process.env['KABA_PLAN_' + name];
export const plannerRate = (userId: string) =>
  hit('planning:' + userId, 60, 30);
export async function plannerLockTask(tx: Tx, id: string) {
  await tx
    .select({ id: schema.card.id })
    .from(schema.card)
    .where(eq(schema.card.id, id))
    .for('share');
}
export async function plannerNotify(tx: Tx, userId: string) {
  await tx.execute(sql`select pg_notify('kaba_struct',${userId})`);
}
export async function plannerMutation<T>(
  userId: string,
  opId: string,
  kind: string,
  request: unknown,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  return txRetry('planning', async (tx) => {
    const hash = planHash({ kind, request });
    const inserted = await tx
      .insert(planMutation)
      .values({ userId, opId, hash })
      .onConflictDoNothing()
      .returning({ id: planMutation.opId });
    if (!inserted.length) {
      const [prev] = await tx
        .select()
        .from(planMutation)
        .where(
          and(eq(planMutation.userId, userId), eq(planMutation.opId, opId)),
        );
      if (prev?.hash !== hash)
        planningFail(
          'op_conflict',
          trK("Diese Änderung wurde bereits mit anderen Daten übertragen."),
          409,
        );
      return prev!.result as T;
    }
    const result = await fn(tx);
    await tx
      .update(planMutation)
      .set({ result: result as never })
      .where(and(eq(planMutation.userId, userId), eq(planMutation.opId, opId)));
    return result;
  });
}
export async function plannerInternal(
  userId: string,
  _from: string,
  _to: string,
  taskIds: string[],
  q: Tx | typeof db = db,
): Promise<{ candidates: PlanCandidate[]; items: PlanItem[] }> {
  const { card, board, boardAccess, cardAssignee } = schema;
  const rows = await q
    .select({ c: card, boardName: board.title })
    .from(card)
    .innerJoin(board, eq(board.id, card.boardId))
    .innerJoin(
      boardAccess,
      and(eq(boardAccess.boardId, board.id), eq(boardAccess.userId, userId)),
    )
    .where(
      and(
        isNull(board.archivedAt),
        or(
          sql`exists(select 1 from ${cardAssignee} a where a.card_id=${card.id} and a.user_id=${userId})`,
          sql`exists(select 1 from ${planBlock} p where p.task_id=${card.id} and p.user_id=${userId})`,
          taskIds.length ? inArray(card.id, taskIds) : undefined,
        ),
      ),
    );
  return {
    candidates: rows.map(({ c, boardName }) => ({
      id: c.id,
      title: c.title,
      contextId: c.boardId,
      context: boardName,
      due: c.dueAt?.toISOString() ?? null,
      estimate: c.estimateMinutes,
      href: `/b/${c.boardId}?card=${c.id}`,
      active: !c.completedAt && !c.archivedAt,
    })),
    items: rows.flatMap(({ c, boardName }) => {
      if (c.completedAt || c.archivedAt) return [];
      return ([['start', c.startAt, c.startHasTime], ['due', c.dueAt, c.dueHasTime]] as const)
        .flatMap(([dateKind, value, hasTime]): PlanItem[] => {
          if (!value) return [];
          const iso = value.toISOString(), day = iso.slice(0, 10);
          return [{
            id: `task:${c.id}:${dateKind}`, kind: 'taskDate', taskDate: dateKind,
            title: c.title, context: boardName, href: `/b/${c.boardId}?card=${c.id}`,
            start: hasTime ? iso : null, end: hasTime ? iso : null,
            startDay: hasTime ? null : day, endDay: hasTime ? null : planAddDays(day, 1),
            busy: false, hidden: false, color: '#687589',
          }];
        });
    }),
  };
}

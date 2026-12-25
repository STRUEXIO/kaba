import { trK } from '../locale.js';
import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { HTTPException } from 'hono/http-exception';
import { and, desc, eq, isNull, or } from 'drizzle-orm';
import { createViewSchema, keyBetween, updateViewSchema, type SavedView } from '@kaba/shared';
import { assertBoard, requireUser, uuidParam, type AppEnv } from '../access.js';
import { db, schema } from '../db/index.js';
import { emitEvent } from '../events.js';

export function viewDto(v: typeof schema.savedView.$inferSelect): SavedView {
  return {
    id: v.id,
    boardId: v.boardId,
    name: v.name,
    shared: v.ownerId === null,
    ownerId: v.ownerId,
    config: v.config,
    position: v.position,
  };
}

/** Geteilte Ansichten + eigene der Person */
export async function viewsFor(boardId: string, userId: string): Promise<SavedView[]> {
  const rows = await db
    .select()
    .from(schema.savedView)
    .where(and(eq(schema.savedView.boardId, boardId), or(isNull(schema.savedView.ownerId), eq(schema.savedView.ownerId, userId))));
  return rows.map(viewDto).sort((a, b) => (a.position < b.position ? -1 : a.position > b.position ? 1 : 0));
}

/** Geteilte Ansichten ändern dürfen Bearbeiter, eigene nur die Person selbst */
async function loadForWrite(id: string, userId: string) {
  const [v] = await db.select().from(schema.savedView).where(eq(schema.savedView.id, id));
  if (!v) throw new HTTPException(404, { message: trK("Ansicht nicht gefunden") });
  if (v.ownerId === null) await assertBoard(v.boardId, userId, 'editor');
  else {
    await assertBoard(v.boardId, userId, 'viewer');
    if (v.ownerId !== userId) throw new HTTPException(404, { message: trK("Ansicht nicht gefunden") });
  }
  return v;
}

export const views = new Hono<AppEnv>()
  .use(requireUser)

  .post('/boards/:id/views', zValidator('json', createViewSchema), async (c) => {
    const user = c.get('user');
    const boardId = uuidParam(c.req.param('id'));
    const { name, shared, config } = c.req.valid('json');
    await assertBoard(boardId, user.id, shared ? 'editor' : 'viewer');
    const row = await db.transaction(async (tx) => {
      const [last] = await tx
        .select({ position: schema.savedView.position })
        .from(schema.savedView)
        .where(eq(schema.savedView.boardId, boardId))
        .orderBy(desc(schema.savedView.position))
        .limit(1);
      const [r] = await tx
        .insert(schema.savedView)
        .values({ boardId, name, config, ownerId: shared ? null : user.id, createdBy: user.id, position: keyBetween(last?.position ?? null, null) })
        .returning();
      // Nur geteilte Ansichten gehen an alle – eigene bleiben privat
      if (shared) await emitEvent(tx, { boardId, type: 'view.upserted', actorId: user.id, entityId: r!.id, payload: viewDto(r!) });
      return r!;
    });
    return c.json(viewDto(row), 201);
  })

  .patch('/views/:id', zValidator('json', updateViewSchema), async (c) => {
    const user = c.get('user');
    const v = await loadForWrite(uuidParam(c.req.param('id')), user.id);
    const body = c.req.valid('json');
    const row = await db.transaction(async (tx) => {
      const [r] = await tx
        .update(schema.savedView)
        .set({ ...(body.name !== undefined && { name: body.name }), ...(body.config !== undefined && { config: body.config }) })
        .where(eq(schema.savedView.id, v.id))
        .returning();
      if (r!.ownerId === null) await emitEvent(tx, { boardId: r!.boardId, type: 'view.upserted', actorId: user.id, entityId: r!.id, payload: viewDto(r!) });
      return r!;
    });
    return c.json(viewDto(row));
  })

  .delete('/views/:id', async (c) => {
    const user = c.get('user');
    const v = await loadForWrite(uuidParam(c.req.param('id')), user.id);
    await db.transaction(async (tx) => {
      await tx.delete(schema.savedView).where(eq(schema.savedView.id, v.id));
      if (v.ownerId === null) await emitEvent(tx, { boardId: v.boardId, type: 'view.deleted', actorId: user.id, entityId: v.id });
    });
    return c.body(null, 204);
  });

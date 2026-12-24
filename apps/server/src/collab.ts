import { and, eq, inArray, isNotNull, isNull, or, sql as dsql } from 'drizzle-orm';
import type { Activity, ActivityType, Comment, CustomField, Notification, NotificationType } from '@kaba/shared';
import { db, schema, type Tx } from './db/index.js';
import { attachmentDto } from './serialize.js';

export async function logActivity(
  tx: Tx,
  cardId: string,
  actorId: string | null,
  type: ActivityType,
  data: Record<string, unknown> = {},
): Promise<void> {
  await tx.insert(schema.cardActivity).values({ cardId, actorId, type, data });
}

export async function addWatchers(tx: Tx, cardId: string, userIds: (string | null | undefined)[]): Promise<void> {
  const ids = [...new Set(userIds.filter((x): x is string => !!x))];
  if (!ids.length) return;
  await tx
    .insert(schema.cardWatcher)
    .values(ids.map((userId) => ({ cardId, userId })))
    .onConflictDoNothing();
}

export async function watcherIds(tx: Tx, cardId: string): Promise<string[]> {
  const rows = await tx.select({ id: schema.cardWatcher.userId }).from(schema.cardWatcher).where(eq(schema.cardWatcher.cardId, cardId));
  return rows.map((r) => r.id);
}

/**
 * Benachrichtigungen anlegen (nie an die auslösende Person) und per NOTIFY
 * an die WebSocket-Verbindungen der Empfänger schicken.
 */
export async function notify(
  tx: Tx,
  input: {
    userIds: string[];
    type: NotificationType;
    boardId: string | null;
    cardId: string | null;
    actorId: string | null;
    text?: string | null;
    commentId?: string | null;
  },
): Promise<void> {
  const recipients = [...new Set(input.userIds)].filter((id) => id && id !== input.actorId);
  if (!recipients.length) return;
  // Nur aktuelle Board-Mitglieder benachrichtigen
  let allowed = recipients;
  if (input.boardId) {
    const members = await tx
      .select({ id: schema.boardAccess.userId })
      .from(schema.boardAccess)
      .where(and(eq(schema.boardAccess.boardId, input.boardId), inArray(schema.boardAccess.userId, recipients)));
    allowed = members.map((m) => m.id);
  }
  if (!allowed.length) return;
  const rows = await tx
    .insert(schema.notification)
    .values(
      allowed.map((userId) => ({
        userId,
        type: input.type,
        boardId: input.boardId,
        cardId: input.cardId,
        actorId: input.actorId,
        text: input.text ?? null,
        commentId: input.commentId ?? null,
      })),
    )
    .returning({ id: schema.notification.id });
  // Beim Commit: live in die App und als Push; E-Mails verschickt dispatchEmails() verzögert/gebündelt
  for (const r of rows) await tx.execute(dsql`select pg_notify('kaba_notify', ${String(r.id)})`);
}

export function fieldDto(f: typeof schema.customField.$inferSelect): CustomField {
  return {
    id: f.id,
    boardId: f.boardId,
    name: f.name,
    type: f.type,
    options: f.options,
    position: f.position,
    showOnCard: f.showOnCard,
    pinned: f.pinned,
    config: f.config ?? null,
  };
}

export function commentDto(c: typeof schema.comment.$inferSelect, attachments: (typeof schema.attachment.$inferSelect)[] = []): Comment {
  return {
    id: c.id,
    cardId: c.cardId,
    authorId: c.authorId,
    body: c.body,
    format: c.format === 2 ? 2 : 1,
    mentionIds: c.mentionIds,
    attachments: attachments
      .filter((a) => a.commentId === c.id && !a.draft)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map(attachmentDto),
    createdAt: c.createdAt.toISOString(),
    editedAt: c.editedAt?.toISOString() ?? null,
  };
}

export function activityDto(a: typeof schema.cardActivity.$inferSelect): Activity {
  return {
    id: a.id,
    cardId: a.cardId,
    actorId: a.actorId,
    type: a.type,
    data: a.data,
    createdAt: a.createdAt.toISOString(),
  };
}

export async function notificationDtos(
  ids: number[] | { userId: string; limit: number },
): Promise<(Notification & { userId: string })[]> {
  const n = schema.notification;
  const actor = schema.user;
  const q = db
    .select({
      id: n.id,
      type: n.type,
      boardId: n.boardId,
      cardId: n.cardId,
      commentId: n.commentId,
      text: n.text,
      readAt: n.readAt,
      createdAt: n.createdAt,
      userId: n.userId,
      actorName: actor.name,
      boardTitle: schema.board.title,
      cardTitle: schema.card.title,
    })
    .from(n)
    .leftJoin(actor, eq(actor.id, n.actorId))
    .leftJoin(schema.board, eq(schema.board.id, n.boardId))
    .leftJoin(schema.card, eq(schema.card.id, n.cardId))
    // Nur Benachrichtigungen aus Boards, auf die die Person (noch) Zugriff hat
    .leftJoin(schema.boardAccess, and(eq(schema.boardAccess.boardId, n.boardId), eq(schema.boardAccess.userId, n.userId)));
  const visible = or(isNull(n.boardId), isNotNull(schema.boardAccess.userId));
  const rows = Array.isArray(ids)
    ? await q.where(and(inArray(n.id, ids), visible))
    : await q.where(and(eq(n.userId, ids.userId), visible)).orderBy(dsql`${n.id} desc`).limit(ids.limit);
  return rows.map((r) => ({
    id: r.id,
    type: r.type,
    boardId: r.boardId,
    boardTitle: r.boardTitle,
    cardId: r.cardId,
    cardTitle: r.cardTitle,
    commentId: r.commentId,
    actorName: r.actorName,
    text: r.text,
    readAt: r.readAt?.toISOString() ?? null,
    createdAt: r.createdAt.toISOString(),
    userId: r.userId,
  })) as (Notification & { userId: string })[];
}

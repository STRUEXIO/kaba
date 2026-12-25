import { trK } from '../locale.js';
import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { and, desc, eq, gte, isNotNull, isNull, or, sql as dsql } from 'drizzle-orm';
import {
  createApiTokenSchema,
  webhookInputSchema,
  type ApiTokenInfo,
  addLocalDays,
  zonedTime,
  type CalendarFeed,
  type CalendarFeedCreated,
  type CalendarFeedDates,
  type WebhookDeliveryInfo,
  type WebhookInfo,
  patchOf,
} from '@kaba/shared';
import { assertBoard, requireSession, requireUser, uuidParam, type AppEnv } from '../access.js';
import { config } from '../config.js';
import { db, schema } from '../db/index.js';
import { lastEventId } from '../events.js';
import { buildCalendar, type IcalEvent } from '../ical.js';
import { encryptSecret } from '../settings.js';
import { newToken, sha256 } from '../tokens.js';
import { checkWebhookTarget, pingWebhook, runWebhooks, webhooksChanged } from '../webhooks.js';

/* ---------- Kalender-Feed (öffentlich, Token im Pfad) ---------- */

const feedDates = z.enum(['due', 'separate', 'span']);

const DONE_DAYS = 30;

/** Zeitpunkt eines ganztägigen Datums in der Zeitzone der Instanz (für gemischte Zeiträume) */
const dayStart = (d: Date, plusDays = 0) => zonedTime(addLocalDays(d.toISOString().slice(0, 10), plusDays), '00:00', config.timeZone);

async function feedEvents(userId: string, boardId: string | null, dates: CalendarFeedDates): Promise<IcalEvent[]> {
  const doneSince = new Date(Date.now() - DONE_DAYS * 86_400_000);
  const base = and(
    dates === 'due' ? isNotNull(schema.card.dueAt) : or(isNotNull(schema.card.dueAt), isNotNull(schema.card.startAt)),
    isNull(schema.card.archivedAt),
    isNull(schema.board.archivedAt),
    or(isNull(schema.card.completedAt), gte(schema.card.completedAt, doneSince)),
  );
  // Nur Boards, in denen die Person (noch) Mitglied ist – zum Abrufzeitpunkt geprüft
  const memberOf = dsql`exists (select 1 from board_access m where m.board_id = ${schema.card.boardId} and m.user_id = ${userId})`;
  const scope = boardId
    ? and(eq(schema.card.boardId, boardId))
    : dsql`exists (select 1 from card_assignee a where a.card_id = ${schema.card.id} and a.user_id = ${userId})`;
  const rows = await db
    .select({ card: schema.card, boardTitle: schema.board.title, columnTitle: schema.column.title })
    .from(schema.card)
    .innerJoin(schema.board, eq(schema.board.id, schema.card.boardId))
    .innerJoin(schema.column, eq(schema.column.id, schema.card.columnId))
    .where(and(base, memberOf, scope))
    .limit(2000);
  const out: IcalEvent[] = [];
  for (const { card, boardTitle, columnTitle } of rows) {
    const common = {
      completed: !!card.completedAt,
      updatedAt: card.updatedAt,
      description: trK("Board: {0}\nSpalte: {1}{2}", boardTitle, columnTitle, card.blocked ? ("\n" + trK("Blockiert")) + (card.blockedReason ? `: ${card.blockedReason}` : '') : ''),
      url: `${config.publicUrl}/b/${card.boardId}?card=${card.id}`,
      categories: [boardTitle],
    };
    const due = card.dueAt ? { uid: `${card.id}@kaba`, title: card.title, dueAt: card.dueAt, allDay: !card.dueHasTime, ...common } : null;
    const start = card.startAt;
    if (dates === 'due' || !start) {
      if (due) out.push(due);
      continue;
    }
    const startEvent = { uid: `${card.id}-start@kaba`, title: trK("Start: {0}", card.title), dueAt: start, allDay: !card.startHasTime, ...common };
    if (dates === 'separate' || !card.dueAt) {
      out.push(startEvent);
      if (due) out.push(due);
      continue;
    }
    // Zeitraum als Block: ein Termin von Start bis Frist (gleiche UID wie die Frist)
    const startI = card.startHasTime ? start : dayStart(start);
    const endI = card.dueHasTime ? card.dueAt : dayStart(card.dueAt, 1);
    if (endI <= startI) {
      // Start nach der Frist: kein sinnvoller Block → beide einzeln
      out.push(startEvent, due!);
      continue;
    }
    if (!card.startHasTime && !card.dueHasTime) out.push({ ...due!, dueAt: start, endAt: card.dueAt, allDay: true });
    else out.push({ ...due!, dueAt: startI, endAt: card.dueHasTime ? card.dueAt : endI, allDay: false });
  }
  return out;
}

export const icalPublic = new Hono().get('/ical/:file', async (c) => {
  const token = c.req.param('file').replace(/\.ics$/, '');
  if (!/^kcal_[A-Za-z0-9_-]{20,}$/.test(token)) return c.text(trK("Nicht gefunden"), 404);
  const [feed] = await db.select().from(schema.feedToken).where(eq(schema.feedToken.tokenHash, sha256(token)));
  if (!feed) return c.text(trK("Nicht gefunden"), 404);
  let name = 'KaBa – Meine Fristen';
  if (feed.boardId) {
    const [b] = await db
      .select({ title: schema.board.title })
      .from(schema.board)
      .innerJoin(schema.boardAccess, and(eq(schema.boardAccess.boardId, schema.board.id), eq(schema.boardAccess.userId, feed.userId)))
      .where(eq(schema.board.id, feed.boardId));
    // Kein Mitglied mehr → Feed wirkt wie gelöscht
    if (!b) return c.text(trK("Nicht gefunden"), 404);
    name = `KaBa – ${b.title}`;
  }
  const events = await feedEvents(feed.userId, feed.boardId, feed.dates);
  if (!feed.lastUsedAt || Date.now() - feed.lastUsedAt.getTime() > 10 * 60_000) {
    void db.update(schema.feedToken).set({ lastUsedAt: new Date() }).where(eq(schema.feedToken.id, feed.id)).catch(() => {});
  }
  c.header('Content-Type', 'text/calendar; charset=utf-8');
  c.header('Content-Disposition', 'inline; filename="kaba.ics"');
  c.header('Cache-Control', 'private, max-age=300');
  return c.body(buildCalendar({ name, events }));
});

/* ---------- Angemeldete Verwaltung ---------- */

function feedDto(f: typeof schema.feedToken.$inferSelect, boardTitle: string | null): CalendarFeed {
  return {
    id: f.id,
    boardId: f.boardId,
    boardTitle,
    dates: f.dates,
    createdAt: f.createdAt.toISOString(),
    lastUsedAt: f.lastUsedAt?.toISOString() ?? null,
  };
}

function tokenDto(t: typeof schema.apiToken.$inferSelect): ApiTokenInfo {
  return {
    id: t.id,
    name: t.name,
    prefix: t.prefix,
    scope: t.scope,
    createdAt: t.createdAt.toISOString(),
    expiresAt: t.expiresAt?.toISOString() ?? null,
    lastUsedAt: t.lastUsedAt?.toISOString() ?? null,
  };
}

export function webhookDto(h: typeof schema.webhook.$inferSelect): WebhookInfo {
  return {
    id: h.id,
    boardId: h.boardId,
    url: h.url,
    events: h.events,
    enabled: h.enabled,
    failCount: h.failCount,
    lastStatus: h.lastStatus,
    lastError: h.lastError,
    lastDeliveryAt: h.lastDeliveryAt?.toISOString() ?? null,
    nextAttemptAt: h.nextAttemptAt?.toISOString() ?? null,
    createdAt: h.createdAt.toISOString(),
  };
}

async function loadWebhook(id: string, userId: string) {
  const [h] = await db.select().from(schema.webhook).where(eq(schema.webhook.id, uuidParam(id)));
  if (!h) throw new HTTPException(404, { message: trK("Webhook nicht gefunden") });
  await assertBoard(h.boardId, userId, 'owner');
  return h;
}

async function assertTarget(url: string) {
  const problem = await checkWebhookTarget(url);
  if (problem) throw new HTTPException(400, { message: problem });
}

const newSecret = () => newToken('whsec').token;

export const integrations = new Hono<AppEnv>()
  .use(requireUser)

  /* Kalender-Abos */
  .get('/me/feeds', async (c) => {
    const user = c.get('user');
    const rows = await db
      .select({ f: schema.feedToken, title: schema.board.title })
      .from(schema.feedToken)
      .leftJoin(schema.board, eq(schema.board.id, schema.feedToken.boardId))
      .where(eq(schema.feedToken.userId, user.id))
      .orderBy(schema.feedToken.createdAt);
    return c.json(rows.map((r) => feedDto(r.f, r.title)));
  })
  .post('/me/feeds', requireSession, zValidator('json', z.object({ boardId: z.string().uuid().nullable(), dates: feedDates.optional() })), async (c) => {
    const user = c.get('user');
    const { boardId, dates } = c.req.valid('json');
    let title: string | null = null;
    if (boardId) {
      await assertBoard(boardId, user.id, 'viewer');
      const [b] = await db.select({ title: schema.board.title }).from(schema.board).where(eq(schema.board.id, boardId));
      title = b?.title ?? null;
    }
    const t = newToken('kcal');
    // Neu erzeugen = alter Link ungültig
    const row = await db.transaction(async (tx) => {
      // Beim Neuerzeugen bleibt die Einstellung des bisherigen Abos erhalten
      const [prev] = await tx
        .select({ dates: schema.feedToken.dates })
        .from(schema.feedToken)
        .where(and(eq(schema.feedToken.userId, user.id), boardId ? eq(schema.feedToken.boardId, boardId) : isNull(schema.feedToken.boardId)));
      await tx
        .delete(schema.feedToken)
        .where(and(eq(schema.feedToken.userId, user.id), boardId ? eq(schema.feedToken.boardId, boardId) : isNull(schema.feedToken.boardId)));
      const [r] = await tx.insert(schema.feedToken).values({ userId: user.id, boardId, tokenHash: t.hash, dates: dates ?? prev?.dates ?? 'due' }).returning();
      return r!;
    });
    const url = `${config.publicUrl}/api/ical/${t.token}.ics`;
    const out: CalendarFeedCreated = { ...feedDto(row, title), url, webcalUrl: url.replace(/^https?:/, 'webcal:') };
    return c.json(out, 201);
  })
  /* 0.73: Inhalt des Abos ändern – der Link bleibt gleich */
  .patch('/me/feeds/:id', requireSession, zValidator('json', z.object({ dates: feedDates })), async (c) => {
    const user = c.get('user');
    const [row] = await db
      .update(schema.feedToken)
      .set({ dates: c.req.valid('json').dates })
      .where(and(eq(schema.feedToken.id, uuidParam(c.req.param('id'))), eq(schema.feedToken.userId, user.id)))
      .returning();
    if (!row) throw new HTTPException(404, { message: trK("Abo nicht gefunden") });
    const [b] = row.boardId ? await db.select({ title: schema.board.title }).from(schema.board).where(eq(schema.board.id, row.boardId)) : [];
    return c.json(feedDto(row, b?.title ?? null));
  })
  .delete('/me/feeds/:id', requireSession, async (c) => {
    const user = c.get('user');
    await db.delete(schema.feedToken).where(and(eq(schema.feedToken.id, uuidParam(c.req.param('id'))), eq(schema.feedToken.userId, user.id)));
    return c.body(null, 204);
  })

  /* Persönliche API-Tokens */
  .get('/me/tokens', requireSession, async (c) => {
    const user = c.get('user');
    const rows = await db.select().from(schema.apiToken).where(eq(schema.apiToken.userId, user.id)).orderBy(desc(schema.apiToken.createdAt));
    return c.json(rows.map(tokenDto));
  })
  .post('/me/tokens', requireSession, zValidator('json', createApiTokenSchema), async (c) => {
    const user = c.get('user');
    const { name, scope, expiresInDays } = c.req.valid('json');
    const [{ n }] = (await db.select({ n: dsql<number>`count(*)::int` }).from(schema.apiToken).where(eq(schema.apiToken.userId, user.id))) as [{ n: number }];
    if (n >= 25) throw new HTTPException(400, { message: trK("Höchstens 25 Tokens pro Person – bitte alte widerrufen.") });
    const t = newToken('kaba');
    const [row] = await db
      .insert(schema.apiToken)
      .values({
        userId: user.id,
        name,
        scope,
        prefix: t.display,
        tokenHash: t.hash,
        expiresAt: expiresInDays ? new Date(Date.now() + expiresInDays * 86_400_000) : null,
      })
      .returning();
    return c.json({ token: t.token, info: tokenDto(row!) }, 201);
  })
  .delete('/me/tokens/:id', requireSession, async (c) => {
    const user = c.get('user');
    await db.delete(schema.apiToken).where(and(eq(schema.apiToken.id, uuidParam(c.req.param('id'))), eq(schema.apiToken.userId, user.id)));
    return c.body(null, 204);
  })

  /* Webhooks (nur Board-Besitzer) */
  .get('/boards/:id/webhooks', async (c) => {
    const user = c.get('user');
    const boardId = uuidParam(c.req.param('id'));
    await assertBoard(boardId, user.id, 'owner');
    const rows = await db.select().from(schema.webhook).where(eq(schema.webhook.boardId, boardId)).orderBy(schema.webhook.createdAt);
    return c.json(rows.map(webhookDto));
  })
  .post('/boards/:id/webhooks', zValidator('json', webhookInputSchema), async (c) => {
    const user = c.get('user');
    const boardId = uuidParam(c.req.param('id'));
    await assertBoard(boardId, user.id, 'owner');
    const input = c.req.valid('json');
    const [{ n }] = (await db.select({ n: dsql<number>`count(*)::int` }).from(schema.webhook).where(eq(schema.webhook.boardId, boardId))) as [{ n: number }];
    if (n >= 10) throw new HTTPException(400, { message: trK("Höchstens 10 Webhooks pro Board.") });
    await assertTarget(input.url);
    const secret = newSecret();
    // Nur Ereignisse ab jetzt – keine Vergangenheit nachliefern
    const cursor = await lastEventId(boardId);
    const [row] = await db
      .insert(schema.webhook)
      .values({ boardId, url: input.url, events: input.events, enabled: input.enabled, secretEnc: encryptSecret(secret), cursor, createdBy: user.id })
      .returning();
    webhooksChanged();
    return c.json({ webhook: webhookDto(row!), secret }, 201);
  })
  .patch('/webhooks/:id', zValidator('json', patchOf(webhookInputSchema)), async (c) => {
    const user = c.get('user');
    const h = await loadWebhook(c.req.param('id'), user.id);
    const input = c.req.valid('json');
    if (input.url && input.url !== h.url) await assertTarget(input.url);
    const patch: Partial<typeof schema.webhook.$inferInsert> = {};
    if (input.url !== undefined) patch.url = input.url;
    if (input.events !== undefined) patch.events = input.events;
    if (input.enabled !== undefined) {
      patch.enabled = input.enabled;
      if (input.enabled && !h.enabled) {
        // Wieder einschalten: Fehlerzähler zurück, sofort versuchen
        patch.failCount = 0;
        patch.nextAttemptAt = null;
      }
    }
    const [row] = await db.update(schema.webhook).set(patch).where(eq(schema.webhook.id, h.id)).returning();
    webhooksChanged();
    if (row!.enabled) void runWebhooks().catch(() => {});
    return c.json(webhookDto(row!));
  })
  .post('/webhooks/:id/secret', async (c) => {
    const user = c.get('user');
    const h = await loadWebhook(c.req.param('id'), user.id);
    const secret = newSecret();
    await db.update(schema.webhook).set({ secretEnc: encryptSecret(secret) }).where(eq(schema.webhook.id, h.id));
    return c.json({ secret });
  })
  .delete('/webhooks/:id', async (c) => {
    const user = c.get('user');
    const h = await loadWebhook(c.req.param('id'), user.id);
    await db.delete(schema.webhook).where(eq(schema.webhook.id, h.id));
    webhooksChanged();
    return c.body(null, 204);
  })
  .post('/webhooks/:id/test', async (c) => {
    const user = c.get('user');
    const h = await loadWebhook(c.req.param('id'), user.id);
    await assertTarget(h.url);
    const r = await pingWebhook(h, user.name, user.id);
    return c.json(r);
  })
  .get('/webhooks/:id/deliveries', async (c) => {
    const user = c.get('user');
    const h = await loadWebhook(c.req.param('id'), user.id);
    const rows = await db
      .select()
      .from(schema.webhookDelivery)
      .where(eq(schema.webhookDelivery.webhookId, h.id))
      .orderBy(desc(schema.webhookDelivery.id))
      .limit(50);
    const out: WebhookDeliveryInfo[] = rows.map((r) => ({
      id: r.id,
      eventSeq: r.eventSeq,
      eventType: r.eventType,
      status: r.status,
      error: r.error,
      durationMs: r.durationMs,
      at: r.at.toISOString(),
    }));
    return c.json(out);
  });


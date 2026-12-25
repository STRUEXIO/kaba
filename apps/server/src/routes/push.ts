import { trK } from '../locale.js';
import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { pushSubscriptionSchema } from '@kaba/shared';
import { requireUser, type AppEnv } from '../access.js';
import { db, schema } from '../db/index.js';
import { pushToUser, vapidKeys } from '../deliver.js';

export const push = new Hono<AppEnv>()
  .use(requireUser)

  .get('/push/key', async (c) => c.json({ publicKey: (await vapidKeys()).publicKey }))

  /** Gerät anmelden (gleicher Endpunkt = gleiches Gerät, gehört dann der aktuellen Person) */
  .post('/push/subscriptions', zValidator('json', pushSubscriptionSchema), async (c) => {
    const user = c.get('user');
    const { endpoint, keys } = c.req.valid('json');
    const ua = (c.req.header('user-agent') ?? '').slice(0, 300) || null;
    await db
      .insert(schema.pushSubscription)
      .values({ userId: user.id, endpoint, p256dh: keys.p256dh, auth: keys.auth, userAgent: ua })
      .onConflictDoUpdate({
        target: schema.pushSubscription.endpoint,
        set: { userId: user.id, p256dh: keys.p256dh, auth: keys.auth, userAgent: ua, createdAt: new Date() },
      });
    return c.json({ ok: true }, 201);
  })

  .delete('/push/subscriptions', zValidator('json', z.object({ endpoint: z.string().max(1000) })), async (c) => {
    const user = c.get('user');
    await db
      .delete(schema.pushSubscription)
      .where(and(eq(schema.pushSubscription.userId, user.id), eq(schema.pushSubscription.endpoint, c.req.valid('json').endpoint)));
    return c.body(null, 204);
  })

  .get('/push/subscriptions', async (c) => {
    const user = c.get('user');
    const rows = await db
      .select({ endpoint: schema.pushSubscription.endpoint, userAgent: schema.pushSubscription.userAgent, createdAt: schema.pushSubscription.createdAt })
      .from(schema.pushSubscription)
      .where(eq(schema.pushSubscription.userId, user.id));
    return c.json(rows.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() })));
  })

  /** Test an alle eigenen Geräte (ignoriert Ruhezeiten) */
  .post('/push/test', async (c) => {
    const user = c.get('user');
    const delivered = await pushToUser(user.id, {
      title: 'KaBa: Test-Benachrichtigung',
      body: trK("Push funktioniert auf diesem Gerät."),
      url: '/profil',
      tag: 'test',
    });
    return c.json({ delivered });
  });

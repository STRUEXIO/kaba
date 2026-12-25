import { trK } from '../locale.js';
/*
 * Schnittstelle für die KaBa-App (docs/mobile.md):
 *   GET  /mobile/config            öffentlich – Erkennung, Version, Anmeldeverfahren
 *   POST /mobile/login             E-Mail/Passwort → eigene App-Sitzung
 *   POST /mobile/handoff           im Browser (Cookie, eigene Herkunft) → Einmalcode für die App
 *   POST /mobile/token             Einmalcode + PKCE-Verifier → eigene App-Sitzung
 *   POST /mobile/logout            App meldet genau ihre Sitzung ab
 *   GET/DELETE /mobile/sessions    angemeldete Apps im Profil sehen und widerrufen
 */
import { Hono, type Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { and, eq, like } from 'drizzle-orm';
import { z } from 'zod';
import { MOBILE_API_VERSION, MOBILE_CAPABILITIES, MOBILE_REDIRECT, PKCE_RE, type MobileConfig } from '@kaba/shared';
import { requireSession, requireUser, noGuests, type AppEnv } from '../access.js';
import { auth } from '../auth.js';
import { resolveInstance } from '../branding.js';
import { config } from '../config.js';
import { db, schema } from '../db/index.js';
import { RateLimited, hit } from '../ratelimit.js';
import { getGeneral } from '../settings.js';
import { sha256 } from '../tokens.js';
import { loginOptions } from './admin.js';
import {
  APP_UA_PREFIX,
  appSessions,
  appToken,
  appUserAgent,
  createAppSession,
  createHandoff,
  deviceOf,
  instanceId,
  isMobileRequest,
  rawToken,
  redeemHandoff,
  sessionFromResponse,
} from '../mobile.js';

function clientIp(c: Context): string | null {
  const incoming = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming;
  return c.req.header('x-real-ip') ?? c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ?? incoming?.socket?.remoteAddress ?? null;
}
const ipKey = (c: Context) => sha256(`ip:${clientIp(c) ?? '-'}:${config.secret}`).slice(0, 24);

async function limited(c: Context, key: string, windowSec: number, max: number) {
  try {
    await hit(key, windowSec, max);
  } catch (e) {
    if (e instanceof RateLimited) {
      c.header('Retry-After', String(e.retryAfter));
      throw new HTTPException(429, { message: trK("Zu viele Versuche. Bitte warte einen Moment.") });
    }
    throw e;
  }
}

const userView = async (userId: string) => {
  const [u] = await db.select({ id: schema.user.id, name: schema.user.name, email: schema.user.email, image: schema.user.image }).from(schema.user).where(eq(schema.user.id, userId));
  return u!;
};

const device = z.string().trim().max(80).optional();

export const mobilePublic = new Hono<AppEnv>()
  .get('/mobile/config', async (c) => {
    const [g, login] = await Promise.all([getGeneral(), loginOptions()]);
    const body: MobileConfig = {
      product: 'kaba',
      instanceId: await instanceId(),
      instanceName: g.instanceName,
      serverVersion: config.version,
      apiVersion: MOBILE_API_VERSION,
      minApiVersion: 1,
      publicUrl: config.publicUrl,
      capabilities: [...MOBILE_CAPABILITIES].filter((cap) => cap !== 'auth.password' || login.passwordLogin),
      auth: { password: login.passwordLogin, browser: true, oidc: login.oidc, providers: login.providers, passkeys: login.passkeys, signup: g.signup },
      maxUploadMb: Math.round(config.maxUploadBytes / 1048576),
      branding: await resolveInstance(),
    };
    c.header('Cache-Control', 'no-store');
    return c.json(body);
  })

  .post('/mobile/login', async (c) => {
    const parsed = z
      .object({ email: z.string().trim().email().max(200), password: z.string().min(1).max(200), device })
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) throw new HTTPException(400, { message: trK("Bitte E-Mail und Passwort eingeben.") });
    const { email, password } = parsed.data;
    if (!(await loginOptions()).passwordLogin) throw new HTTPException(403, { message: trK("Auf diesem Server ist die Anmeldung nur im Browser möglich.") });
    await limited(c, `mlogin:ip:${ipKey(c)}`, 600, 30);
    await limited(c, `mlogin:mail:${sha256(email.toLowerCase()).slice(0, 24)}`, 600, 10);
    const headers = new Headers();
    headers.set('user-agent', appUserAgent(parsed.data.device, c.req.header('user-agent')));
    const ip = clientIp(c);
    if (ip) headers.set('x-kaba-client-ip', ip);
    const res = await auth.api.signInEmail({ body: { email, password, rememberMe: true }, headers, asResponse: true });
    if (!res.ok) {
      const data = (await res.json().catch(() => null)) as { message?: string; code?: string } | null;
      if (res.status === 403 && data?.code === 'EMAIL_NOT_VERIFIED') throw new HTTPException(403, { message: trK("Bitte bestätige zuerst deine E-Mail-Adresse.") });
      throw new HTTPException(401, { message: trK("E-Mail oder Passwort ist falsch.") });
    }
    const signed = await sessionFromResponse(res);
    if (!signed) throw new HTTPException(500, { message: trK("Anmeldung fehlgeschlagen.") });
    const { user } = (await res.json()) as { user: { id: string } };
    return c.json({ token: appToken(signed), user: await userView(user.id) });
  })

  .post('/mobile/token', async (c) => {
    const parsed = z
      .object({ code: z.string().regex(/^[A-Za-z0-9_-]{40,64}$/), verifier: z.string().regex(PKCE_RE), device })
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) throw new HTTPException(400, { message: trK("Ungültige Anfrage.") });
    await limited(c, `mtoken:ip:${ipKey(c)}`, 600, 30);
    const userId = await redeemHandoff(parsed.data.code, parsed.data.verifier);
    if (!userId) throw new HTTPException(400, { message: trK("Der Anmeldecode ist ungültig oder abgelaufen. Bitte melde dich erneut an.") });
    const signed = await createAppSession(userId, appUserAgent(parsed.data.device, c.req.header('user-agent')), clientIp(c));
    return c.json({ token: appToken(signed), user: await userView(userId) });
  });

/** Schreibzugriff aus der Browsersitzung: Herkunft muss die eigene Seite sein (Pflicht, nicht optional) */
function requireOwnOrigin(c: Context) {
  const origin = c.req.header('origin');
  const allowed = new Set([new URL(config.publicUrl).origin, ...config.trustedOrigins.map((o) => o.replace(/\/+$/, ''))]);
  if (!origin || !allowed.has(origin)) throw new HTTPException(403, { message: trK("Ungültige Herkunft.") });
}

export const mobile = new Hono<AppEnv>()
  .use('/mobile/*', requireUser)

  .post('/mobile/handoff', noGuests, requireSession, async (c) => {
    if (isMobileRequest(c.req.raw.headers)) throw new HTTPException(403, { message: trK("Nur im Browser möglich.") });
    requireOwnOrigin(c);
    const parsed = z
      .object({ challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/), redirect: z.literal(MOBILE_REDIRECT) })
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) throw new HTTPException(400, { message: trK("Ungültige Anfrage der App.") });
    await limited(c, `mhandoff:${c.get('user').id}`, 600, 20);
    const code = await createHandoff(c.get('user').id, parsed.data.challenge);
    return c.json({ code });
  })

  .post('/mobile/logout', async (c) => {
    if (!isMobileRequest(c.req.raw.headers)) throw new HTTPException(400, { message: trK("Nur für die App.") });
    const cookie = c.req.header('cookie') ?? '';
    const signed = decodeURIComponent(cookie.slice(cookie.indexOf('=') + 1));
    await db.delete(schema.session).where(and(eq(schema.session.token, rawToken(signed)), eq(schema.session.userId, c.get('user').id)));
    return c.body(null, 204);
  })

  .get('/mobile/sessions', noGuests, async (c) => {
    const rows = await appSessions(c.get('user').id);
    return c.json(
      rows.map((r) => ({
        id: r.id,
        device: deviceOf(r.userAgent),
        createdAt: r.createdAt.toISOString(),
        lastSeenAt: r.updatedAt.toISOString(),
      })),
    );
  })

  .delete('/mobile/sessions/:id', noGuests, async (c) => {
    if (!isMobileRequest(c.req.raw.headers)) requireOwnOrigin(c);
    const rows = await db
      .delete(schema.session)
      .where(and(eq(schema.session.id, c.req.param('id')), eq(schema.session.userId, c.get('user').id), like(schema.session.userAgent, `${APP_UA_PREFIX}%`)))
      .returning({ id: schema.session.id });
    if (!rows.length) throw new HTTPException(404, { message: trK("Nicht gefunden") });
    return c.body(null, 204);
  });

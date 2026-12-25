import { trK } from './locale.js';
/*
 * KaBa-App (iOS/Android): eigene Sitzungen pro Gerät.
 *
 * Die App schickt `Authorization: Bearer kbm_<signierter Sitzungstoken>`. Vor allen /api-Routen und
 * beim WebSocket-Aufbau wird daraus das normale Better-Auth-Sitzungscookie – damit gilt überall
 * dieselbe Sitzungsprüfung wie im Browser (keine zweite Rechte- oder Sitzungslogik). Ein mitgeschicktes
 * Cookie wird dabei verworfen, damit sich App- und Browsersitzung nie vermischen.
 *
 * Bewusst nicht das Better-Auth-Plugin „bearer“: Es legt den Sitzungstoken bei jeder Anmeldung auch im
 * Browser in einen lesbaren Antwort-Header und hebt damit den Schutz des HttpOnly-Cookies auf. Ebenso
 * nicht der Rückweg von @better-auth/expo: Er hängt das vollständige Sitzungscookie an den App-Link.
 */
import { serializeSignedCookie } from 'better-call';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { and, eq, gt, like, lt } from 'drizzle-orm';
import { MOBILE_TOKEN_PREFIX } from '@kaba/shared';
import { auth } from './auth.js';
import { db, schema } from './db/index.js';

const TOKEN_RE = new RegExp(`^Bearer\\s+${MOBILE_TOKEN_PREFIX}([A-Za-z0-9._~+/=%-]{20,400})$`);
/** Erkennungszeichen der App-Sitzungen in der Sitzungstabelle (Geräteliste, Widerruf) */
export const APP_UA_PREFIX = 'KaBa-App';
export const HANDOFF_TTL_MS = 2 * 60_000;

async function cookieName(): Promise<string> {
  return (await auth.$context).authCookies.sessionToken.name;
}

/** Liefert neue Header mit Sitzungscookie, wenn ein App-Token mitkommt; sonst null */
export async function mobileHeaders(headers: Headers): Promise<Headers | null> {
  const m = TOKEN_RE.exec(headers.get('authorization') ?? '');
  if (!m) return null;
  let signed = m[1]!;
  try {
    if (signed.includes('%')) signed = decodeURIComponent(signed);
  } catch {
    return null;
  }
  const out = new Headers(headers);
  out.delete('authorization');
  out.set('cookie', `${await cookieName()}=${encodeURIComponent(signed)}`);
  out.set('x-kaba-mobile', '1');
  return out;
}

export const isMobileRequest = (headers: Headers) => headers.get('x-kaba-mobile') === '1';

/** Signierter Cookie-Wert aus dem rohen Sitzungstoken – genau wie Better Auth ihn setzt */
async function signToken(token: string): Promise<string> {
  const ctx = await auth.$context;
  const serialized = await serializeSignedCookie('', token, ctx.secret);
  return decodeURIComponent(serialized.slice(serialized.indexOf('=') + 1).split(';')[0]!);
}

export const appToken = (signed: string) => `${MOBILE_TOKEN_PREFIX}${signed}`;

/** Sitzungscookie-Wert aus einer Better-Auth-Antwort (nach Anmeldung) */
export async function sessionFromResponse(res: Response): Promise<string | null> {
  const name = await cookieName();
  for (const c of res.headers.getSetCookie()) {
    const [pair] = c.split(';');
    const i = pair!.indexOf('=');
    if (pair!.slice(0, i) === name) {
      const v = decodeURIComponent(pair!.slice(i + 1));
      return v || null;
    }
  }
  return null;
}

/** Gespeichert als „KaBa-App|<Gerätename>|<User-Agent>“ – Gerätename ohne Trennzeichen */
export function appUserAgent(device: string | undefined, ua: string | undefined): string {
  const d = (device ?? '').replace(/[\r\n\t|]/g, ' ').trim().slice(0, 80);
  return `${APP_UA_PREFIX}|${d}|${(ua ?? '').replace(/[\r\n]/g, ' ').slice(0, 160)}`;
}

export const deviceOf = (userAgent: string | null) => userAgent?.split('|')[1]?.trim() || 'KaBa-App';

/* ---------- Instanzkennung ---------- */

let instanceIdCache: string | null = null;

/** Dauerhafte Kennung der Installation; entsteht beim ersten Abruf und ändert sich nie */
export async function instanceId(): Promise<string> {
  if (instanceIdCache) return instanceIdCache;
  await db
    .insert(schema.instanceSetting)
    .values({ key: 'instance_id', value: crypto.randomUUID() as never, updatedBy: null })
    .onConflictDoNothing();
  const [row] = await db.select().from(schema.instanceSetting).where(eq(schema.instanceSetting.key, 'instance_id'));
  instanceIdCache = String(row!.value);
  return instanceIdCache;
}

/* ---------- Browser-Anmeldung mit Einmalcode (PKCE) ---------- */

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const b64url = (b: Buffer) => b.toString('base64url');

export async function createHandoff(userId: string, challenge: string, now = new Date()): Promise<string> {
  const code = b64url(randomBytes(32));
  await db.insert(schema.mobileHandoff).values({ codeHash: hash(code), userId, challenge, expiresAt: new Date(now.getTime() + HANDOFF_TTL_MS) });
  return code;
}

/**
 * Tauscht den Code genau einmal. Der Code wird auch bei falschem Verifier verbraucht, damit ein
 * abgefangener Code nicht durch Probieren nutzbar wird.
 */
export async function redeemHandoff(code: string, verifier: string, now = new Date()): Promise<string | null> {
  const [row] = await db
    .delete(schema.mobileHandoff)
    .where(and(eq(schema.mobileHandoff.codeHash, hash(code)), gt(schema.mobileHandoff.expiresAt, now)))
    .returning();
  if (!row) return null;
  const expected = Buffer.from(row.challenge);
  const actual = Buffer.from(b64url(createHash('sha256').update(verifier).digest()));
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;
  return row.userId;
}

export async function cleanupHandoffs(now = new Date()): Promise<void> {
  await db.delete(schema.mobileHandoff).where(lt(schema.mobileHandoff.expiresAt, now));
}

/** Neue, eigene Sitzung für die App (nie die Browsersitzung weiterreichen) */
export async function createAppSession(userId: string, userAgent: string, ipAddress: string | null): Promise<string> {
  const ctx = await auth.$context;
  const session = await ctx.internalAdapter.createSession(userId, false, { userAgent, ipAddress: ipAddress ?? undefined });
  if (!session) throw new Error(trK("Sitzung konnte nicht angelegt werden"));
  return signToken(session.token);
}

/** Rohen Token aus dem signierten Wert (vor dem Punkt) */
export const rawToken = (signed: string) => signed.slice(0, signed.lastIndexOf('.'));

export async function appSessions(userId: string) {
  return db
    .select({ id: schema.session.id, userAgent: schema.session.userAgent, createdAt: schema.session.createdAt, updatedAt: schema.session.updatedAt, expiresAt: schema.session.expiresAt })
    .from(schema.session)
    .where(and(eq(schema.session.userId, userId), like(schema.session.userAgent, `${APP_UA_PREFIX}%`), gt(schema.session.expiresAt, new Date())));
}

import { trK } from './locale.js';
import { and, eq } from 'drizzle-orm';
import { HTTPException } from 'hono/http-exception';
import { createMiddleware } from 'hono/factory';
import { roleAtLeast, type Role } from '@kaba/shared';
import { auth, type SessionUser } from './auth.js';
import { db, schema } from './db/index.js';
import { sha256 } from './tokens.js';

export type AppEnv = { Variables: { user: SessionUser; /** über API-Token statt Sitzung angemeldet */ viaToken?: boolean } };

/** Persönlicher API-Token (Authorization: Bearer kaba_…) */
async function userFromToken(header: string | undefined, method: string): Promise<SessionUser | null> {
  const m = /^Bearer\s+(kaba_[A-Za-z0-9_-]{20,})$/.exec(header ?? '');
  if (!m) return null;
  const [row] = await db
    .select({ token: schema.apiToken, user: schema.user })
    .from(schema.apiToken)
    .innerJoin(schema.user, eq(schema.user.id, schema.apiToken.userId))
    .where(eq(schema.apiToken.tokenHash, sha256(m[1]!)));
  if (!row) throw new HTTPException(401, { message: trK("Ungültiger Token") });
  if (row.token.expiresAt && row.token.expiresAt < new Date()) throw new HTTPException(401, { message: trK("Token abgelaufen") });
  if (row.token.scope === 'read' && method !== 'GET' && method !== 'HEAD') {
    throw new HTTPException(403, { message: trK("Dieser Token darf nur lesen.") });
  }
  // Höchstens einmal pro Minute schreiben
  if (!row.token.lastUsedAt || Date.now() - row.token.lastUsedAt.getTime() > 60_000) {
    void db.update(schema.apiToken).set({ lastUsedAt: new Date() }).where(eq(schema.apiToken.id, row.token.id)).catch(() => {});
  }
  return { id: row.user.id, name: row.user.name, email: row.user.email, image: row.user.image };
}

export const requireUser = createMiddleware<AppEnv>(async (c, next) => {
  const tokenUser = await userFromToken(c.req.header('authorization'), c.req.method);
  if (tokenUser) {
    c.set('user', tokenUser);
    c.set('viaToken', true);
    await next();
    return;
  }
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!session) throw new HTTPException(401, { message: trK("Nicht angemeldet") });
  c.set('user', {
    id: session.user.id,
    name: session.user.name,
    email: session.user.email,
    image: session.user.image,
    isGuest: !!(session.user as { isAnonymous?: boolean | null }).isAnonymous,
  });
  await next();
});

/** Nur mit eigenem Konto: Gäste dürfen z. B. keine Boards anlegen */
export const noGuests = createMiddleware<AppEnv>(async (c, next) => {
  if (c.get('user')?.isGuest) throw new HTTPException(403, { message: trK("Als Gast ist das nicht möglich. Melde dich mit einem eigenen Konto an.") });
  await next();
});

/** Für Token- und Sicherheitsverwaltung: nur mit echter Anmeldung, nicht per API-Token */
export const requireSession = createMiddleware<AppEnv>(async (c, next) => {
  if (c.get('user')?.isGuest) throw new HTTPException(403, { message: trK("Als Gast ist das nicht möglich.") });
  if (c.get('viaToken')) throw new HTTPException(403, { message: trK("Nur mit Anmeldung im Browser möglich, nicht per API-Token.") });
  await next();
});

/**
 * Effektive Boardrolle: höchste gültige Freigabe (direkt, über Gruppe, über Gastlink), ohne
 * Zugriff bei Teamsperre. Einzige Quelle ist die Sicht `board_access` (siehe grants.ts).
 */
export async function boardRole(boardId: string, userId: string): Promise<Role | null> {
  const [m] = await db
    .select({ role: schema.boardAccess.role })
    .from(schema.boardAccess)
    .where(and(eq(schema.boardAccess.boardId, boardId), eq(schema.boardAccess.userId, userId)));
  return m?.role ?? null;
}

/** Wirft 404 (nicht 403), damit fremde Boards nicht erratbar sind */
export async function assertBoard(boardId: string, userId: string, min: Role): Promise<Role> {
  const role = await boardRole(boardId, userId);
  if (!role) throw new HTTPException(404, { message: trK("Board nicht gefunden") });
  if (!roleAtLeast(role, min)) throw new HTTPException(403, { message: trK("Dafür fehlen dir die Rechte") });
  return role;
}

export async function cardBoard(cardId: string): Promise<typeof schema.card.$inferSelect> {
  const [row] = await db.select().from(schema.card).where(eq(schema.card.id, cardId));
  if (!row) throw new HTTPException(404, { message: trK("Karte nicht gefunden") });
  return row;
}

export async function assertCard(cardId: string, userId: string, min: Role) {
  const row = await cardBoard(cardId);
  const role = await assertBoard(row.boardId, userId, min);
  // 0.81: schreibgeschützte Spalte – ändern nur Besitzer*innen (Kommentieren und Lesen bleiben)
  if (roleAtLeast(min, 'editor') && role !== 'owner') await assertNotLocked(row.columnId);
  return row;
}

/** 0.81: Karte in schreibgeschützter Spalte? Dann 403 mit Spaltennamen */
export async function assertNotLocked(columnId: string): Promise<void> {
  const [col] = await db.select({ locked: schema.column.locked, title: schema.column.title }).from(schema.column).where(eq(schema.column.id, columnId));
  if (col?.locked) throw new HTTPException(403, { message: trK("Die Karte liegt in „{0}“ und ist schreibgeschützt – nur Besitzer*innen des Boards können sie ändern.", col.title) });
}

export function isUuid(s: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
}

export function uuidParam(s: string | undefined): string {
  if (!s || !isUuid(s)) throw new HTTPException(404, { message: trK("Nicht gefunden") });
  return s;
}

import { trK } from '../locale.js';
/*
 * Gastzugang über Links.
 *
 * Wer einen Gastlink öffnet, kommt mit der Rolle des Links ins Board:
 * - mit eigenem Konto (angemeldet) als normales Mitglied,
 * - sonst als Gast: nur mit Namen, ohne E-Mail und Passwort (Better-Auth-Plugin „anonymous“).
 * Der Beitritt ist eine eigene Freigabequelle (board_grant, source = 'link'): Rolle und Gültigkeit
 * kommen bei jedem Zugriff vom Link. Rolle ändern am Link ändert alle darüber Beigetretenen; Widerruf
 * oder Ablauf entfernt nur diese Quelle – direkte Freigaben derselben Person bleiben bestehen.
 * Eine Teamsperre gilt auch für Linkbeitritte.
 */
import { entryBrand } from '../branding.js';
import { Hono, type Context } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { HTTPException } from 'hono/http-exception';
import { and, eq, isNotNull, lt, sql as dsql } from 'drizzle-orm';
import { guestJoinSchema, shareLinkInputSchema, shareLinkUpdateSchema, type ShareLinkInfo, type ShareLinkPreview } from '@kaba/shared';
import { assertBoard, boardRole, requireUser, uuidParam, type AppEnv } from '../access.js';
import { auth } from '../auth.js';
import { config } from '../config.js';
import { db, schema } from '../db/index.js';
import { emitEvent } from '../events.js';
import { decryptSecret, encryptSecret, getGeneral } from '../settings.js';
import { signupContext } from '../setup.js';
import { newToken, sha256 } from '../tokens.js';
import { signOutOrphanGuests } from './boards.js';
import { cleanupLostAccess, grantLink, isBlocked } from '../grants.js';

const MAX_LINKS = 20;
const MAX_MEMBERS_PER_LINK = 500;

type LinkRow = typeof schema.shareLink.$inferSelect;

const linkUrl = (token: string) => `${config.publicUrl}/g/${token}`;

async function findLink(token: string): Promise<LinkRow | null> {
  if (!/^kgst_[A-Za-z0-9_-]{20,}$/.test(token)) return null;
  const [l] = await db.select().from(schema.shareLink).where(eq(schema.shareLink.tokenHash, sha256(token)));
  return l ?? null;
}

const expired = (l: LinkRow) => !!l.expiresAt && l.expiresAt < new Date();

/** Für die Bildauslieferung: Board eines gültigen Gastlinks */
export async function shareLinkBoard(token: string): Promise<string | null> {
  const l = await findLink(token);
  return l && !expired(l) ? l.boardId : null;
}

async function usableLink(token: string): Promise<LinkRow> {
  const l = await findLink(token);
  if (!l) throw new HTTPException(404, { message: trK("Diesen Gastlink gibt es nicht (mehr). Bitte frag nach einem neuen.") });
  if (expired(l)) throw new HTTPException(410, { message: trK("Dieser Gastlink ist abgelaufen. Bitte frag nach einem neuen.") });
  return l;
}

/** Einfache Bremse gegen massenhaftes Anlegen von Gästen: 20 je Adresse und Stunde */
const joins = new Map<string, number[]>();
function allowGuestCreation(c: Context): boolean {
  const incoming = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming;
  const ip = c.req.header('x-real-ip') ?? c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ?? incoming?.socket?.remoteAddress ?? trK("unbekannt");
  const now = Date.now();
  const list = (joins.get(ip) ?? []).filter((t) => now - t < 3600_000);
  if (list.length >= 20) return false;
  list.push(now);
  joins.set(ip, list);
  if (joins.size > 10_000) joins.clear();
  return true;
}

async function addViaLink(l: LinkRow, userId: string): Promise<void> {
  // Teamsperre: ein alter Link hebt sie nicht auf
  const [b] = await db.select({ teamId: schema.board.teamId }).from(schema.board).where(eq(schema.board.id, l.boardId));
  if (b?.teamId && (await isBlocked(db, b.teamId, userId))) {
    throw new HTTPException(403, { message: trK("Dein Zugang zu diesem Team wurde entzogen. Bitte wende dich an die Teamverwaltung.") });
  }
  await db.transaction(async (tx) => {
    const added = await grantLink(tx, l.boardId, userId, l.id, l.role);
    if (added) await emitEvent(tx, { boardId: l.boardId, type: 'members.changed', actorId: userId });
    await tx.update(schema.shareLink).set({ lastUsedAt: new Date() }).where(eq(schema.shareLink.id, l.id));
  });
}

/* ---------- öffentlich ---------- */

export const sharePublic = new Hono()
  .get('/share/:token', async (c) => {
    const l = await usableLink(c.req.param('token'));
    const [b] = await db.select({ title: schema.board.title, archivedAt: schema.board.archivedAt }).from(schema.board).where(eq(schema.board.id, l.boardId));
    if (!b || b.archivedAt) throw new HTTPException(404, { message: trK("Dieses Board gibt es nicht mehr.") });
    const session = await auth.api.getSession({ headers: c.req.raw.headers });
    const member = session ? !!(await boardRole(l.boardId, session.user.id)) : false;
    const out: ShareLinkPreview = {
      boardTitle: b.title,
      role: l.role,
      instanceName: (await getGeneral()).instanceName,
      me: session ? { name: session.user.name, isGuest: !!(session.user as { isAnonymous?: boolean | null }).isAnonymous } : null,
      member,
      boardId: member ? l.boardId : null,
      // Erst nach geprüftem Link: Logo und Farbe des Boards, keine Karteninhalte (S01)
      brand: await entryBrand(l.boardId, { kind: 'l', token: c.req.param('token') }),
    };
    return c.json(out);
  })

  .post('/share/:token/join', zValidator('json', guestJoinSchema), async (c) => {
    const l = await usableLink(c.req.param('token'));
    const session = await auth.api.getSession({ headers: c.req.raw.headers });
    if (session) {
      // Angemeldet (Konto oder Gast eines anderen Links): einfach beitreten, nie herabstufen
      if (!(await boardRole(l.boardId, session.user.id))) await addViaLink(l, session.user.id);
      return c.json({ boardId: l.boardId });
    }
    let { name } = c.req.valid('json');
    if (!name) {
      if (l.role !== 'viewer') throw new HTTPException(400, { message: trK("Bitte gib deinen Namen an – die anderen sehen ihn bei deinen Änderungen.") });
      name = trK("Gast");
    }
    const [{ n }] = (await db
      .select({ n: dsql<number>`count(*)::int` })
      .from(schema.boardGrant)
      .where(and(eq(schema.boardGrant.linkId, l.id), eq(schema.boardGrant.source, 'link')))) as [{ n: number }];
    if (n >= MAX_MEMBERS_PER_LINK) throw new HTTPException(429, { message: trK("Über diesen Link sind schon sehr viele Personen beigetreten.") });
    if (!allowGuestCreation(c)) throw new HTTPException(429, { message: trK("Zu viele Versuche. Bitte später noch einmal.") });

    const res = await signupContext.run({ kind: 'guest', name }, () =>
      auth.api.signInAnonymous({ headers: c.req.raw.headers, asResponse: true }),
    );
    if (!res.ok) return res;
    const data = (await res.json()) as { user: { id: string } };
    await addViaLink(l, data.user.id);
    const out = c.json({ boardId: l.boardId });
    for (const v of res.headers.getSetCookie()) out.headers.append('set-cookie', v);
    return out;
  });

/* ---------- Verwaltung (Besitzer) ---------- */

async function linkDto(l: LinkRow): Promise<ShareLinkInfo> {
  const [{ n }] = (await db
    .select({ n: dsql<number>`count(*)::int` })
    .from(schema.boardGrant)
    .where(and(eq(schema.boardGrant.linkId, l.id), eq(schema.boardGrant.source, 'link')))) as [{ n: number }];
  const token = decryptSecret(l.tokenEnc);
  return {
    id: l.id,
    boardId: l.boardId,
    name: l.name,
    role: l.role,
    url: token ? linkUrl(token) : '',
    expiresAt: l.expiresAt?.toISOString() ?? null,
    createdAt: l.createdAt.toISOString(),
    lastUsedAt: l.lastUsedAt?.toISOString() ?? null,
    memberCount: n,
  };
}

async function loadLink(id: string, userId: string): Promise<LinkRow> {
  const [l] = await db.select().from(schema.shareLink).where(eq(schema.shareLink.id, uuidParam(id)));
  if (!l) throw new HTTPException(404, { message: trK("Gastlink nicht gefunden") });
  await assertBoard(l.boardId, userId, 'owner');
  return l;
}

/** Die Linkquelle aller darüber Beigetretenen entfernen; andere Freigaben derselben Personen bleiben (B03) */
async function revokeMembers(l: LinkRow, actorId: string | null): Promise<void> {
  const lost = await db.transaction(async (tx) => {
    const rows = await tx
      .delete(schema.boardGrant)
      .where(and(eq(schema.boardGrant.linkId, l.id), eq(schema.boardGrant.source, 'link')))
      .returning({ userId: schema.boardGrant.userId });
    return cleanupLostAccess(tx, l.boardId, rows.map((r) => r.userId!), actorId);
  });
  await signOutOrphanGuests(lost);
}

const days = (n: number | null | undefined) => (n ? new Date(Date.now() + n * 86_400_000) : null);

export const shareLinks = new Hono<AppEnv>()
  .use(requireUser)

  .get('/boards/:id/share-links', async (c) => {
    const user = c.get('user');
    const boardId = uuidParam(c.req.param('id'));
    await assertBoard(boardId, user.id, 'owner');
    const rows = await db.select().from(schema.shareLink).where(eq(schema.shareLink.boardId, boardId)).orderBy(schema.shareLink.createdAt);
    return c.json(await Promise.all(rows.map(linkDto)));
  })

  .post('/boards/:id/share-links', zValidator('json', shareLinkInputSchema), async (c) => {
    const user = c.get('user');
    const boardId = uuidParam(c.req.param('id'));
    await assertBoard(boardId, user.id, 'owner');
    const input = c.req.valid('json');
    const [{ n }] = (await db
      .select({ n: dsql<number>`count(*)::int` })
      .from(schema.shareLink)
      .where(eq(schema.shareLink.boardId, boardId))) as [{ n: number }];
    if (n >= MAX_LINKS) throw new HTTPException(400, { message: trK("Höchstens {0} Gastlinks pro Board.", MAX_LINKS) });
    const t = newToken('kgst');
    const [row] = await db
      .insert(schema.shareLink)
      .values({
        boardId,
        name: input.name,
        role: input.role,
        tokenHash: t.hash,
        tokenEnc: encryptSecret(t.token),
        expiresAt: days(input.expiresInDays),
        createdBy: user.id,
      })
      .returning();
    return c.json(await linkDto(row!), 201);
  })

  .patch('/share-links/:id', zValidator('json', shareLinkUpdateSchema), async (c) => {
    const user = c.get('user');
    const l = await loadLink(c.req.param('id'), user.id);
    const input = c.req.valid('json');
    const patch: Partial<typeof schema.shareLink.$inferInsert> = {};
    if (input.name !== undefined) patch.name = input.name;
    if (input.role !== undefined) patch.role = input.role;
    if (input.expiresInDays !== undefined) patch.expiresAt = days(input.expiresInDays);
    const row = await db.transaction(async (tx) => {
      const [r] = await tx.update(schema.shareLink).set(patch).where(eq(schema.shareLink.id, l.id)).returning();
      if (input.role && input.role !== l.role) {
        // Rolle folgt dem Link (die Sicht liest sie bei jedem Zugriff); nur den Live-Abgleich anstoßen
        await emitEvent(tx, { boardId: l.boardId, type: 'members.changed', actorId: user.id });
      }
      return r!;
    });
    return c.json(await linkDto(row));
  })

  .delete('/share-links/:id', async (c) => {
    const user = c.get('user');
    const l = await loadLink(c.req.param('id'), user.id);
    await revokeMembers(l, user.id);
    await db.delete(schema.shareLink).where(eq(schema.shareLink.id, l.id));
    return c.body(null, 204);
  });

/** Abgelaufene Links: Zugriff der darüber Beigetretenen endet (Link bleibt zum Verlängern stehen) */
export async function expireShareLinks(): Promise<void> {
  const rows = await db
    .select()
    .from(schema.shareLink)
    .where(
      and(
        isNotNull(schema.shareLink.expiresAt),
        lt(schema.shareLink.expiresAt, new Date()),
        dsql`exists (select 1 from board_grant g where g.link_id = ${schema.shareLink.id} and g.source = 'link')`,
      ),
    );
  for (const l of rows) await revokeMembers(l, null);
}


import { trK } from '../locale.js';
import { entryBrand } from '../branding.js';
import { registrationNotice } from '../registrationNotice.js';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { and, eq, gt } from 'drizzle-orm';
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { Role } from '@kaba/shared';
import { auth, acceptInvitationsFor } from '../auth.js';
import { db, schema, type Tx } from '../db/index.js';
import { emitEvent } from '../events.js';
import { signupContext } from '../setup.js';
import { directRole, grantUser } from '../grants.js';

/**
 * Einladungen: Der Link enthält einen zufälligen Token (nur sein Hash liegt in der Datenbank).
 * Nur wer den Link hat, also das Postfach kontrolliert, kann die Einladung annehmen –
 * die Adresse allein reicht nicht.
 */

export const INVITE_DAYS = 14;

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

/** Legt die Einladung an (oder erneuert Token, Rolle und Ablauf). Gibt den Klartext-Token zurück. */
export async function upsertInvitation(
  tx: Tx,
  input: { boardId: string; email: string; role: Role; invitedBy: string },
): Promise<string> {
  const token = randomBytes(24).toString('base64url');
  const tokenHash = hashToken(token);
  const expiresAt = new Date(Date.now() + INVITE_DAYS * 86_400_000);
  await tx
    .insert(schema.invitation)
    .values({ ...input, tokenHash, expiresAt })
    .onConflictDoUpdate({
      target: [schema.invitation.boardId, schema.invitation.email],
      set: { role: input.role, tokenHash, expiresAt, invitedBy: input.invitedBy, createdAt: new Date() },
    });
  return token;
}

async function findInvitation(token: string) {
  if (!token || token.length > 200) return null;
  const [row] = await db
    .select({
      id: schema.invitation.id,
      boardId: schema.invitation.boardId,
      email: schema.invitation.email,
      role: schema.invitation.role,
      expiresAt: schema.invitation.expiresAt,
      boardTitle: schema.board.title,
      inviterName: schema.user.name,
      invitedBy: schema.invitation.invitedBy,
    })
    .from(schema.invitation)
    .innerJoin(schema.board, eq(schema.board.id, schema.invitation.boardId))
    .leftJoin(schema.user, eq(schema.user.id, schema.invitation.invitedBy))
    .where(and(eq(schema.invitation.tokenHash, hashToken(token)), gt(schema.invitation.expiresAt, new Date())));
  return row ?? null;
}

/** Für die Bildauslieferung: Board einer gültigen Einladung */
export async function invitationBoard(token: string): Promise<string | null> {
  return (await findInvitation(token))?.boardId ?? null;
}

const INVALID = trK("Der Einladungslink ist ungültig, abgelaufen oder wurde schon benutzt. Bitte lass dich erneut einladen.");

export const invites = new Hono()
  /** Öffentlich: was steckt hinter dem Link? (für die Annahmeseite) */
  .get('/invitations/:token', async (c) => {
    const inv = await findInvitation(c.req.param('token'));
    if (!inv) return c.json({ error: INVALID }, 404);
    const [existing] = await db.select({ id: schema.user.id }).from(schema.user).where(eq(schema.user.email, inv.email));
    return c.json({
      email: inv.email,
      role: inv.role,
      boardTitle: inv.boardTitle,
      inviterName: inv.inviterName,
      expiresAt: inv.expiresAt?.toISOString() ?? null,
      accountExists: !!existing,
      brand: await entryBrand(inv.boardId, { kind: 'i', token: c.req.param('token') }),
    });
  })

  /** Neues Konto über den Link: Adresse kommt aus der Einladung, gilt danach als bestätigt */
  .post('/invitations/:token/register', async (c) => {
    const body = z
      .object({ name: z.string().trim().min(1).max(100), password: z.string().min(8).max(200) })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: trK("Bitte Name und Passwort (mindestens 8 Zeichen) angeben.") }, 400);
    const inv = await findInvitation(c.req.param('token'));
    if (!inv) return c.json({ error: INVALID }, 404);
    const [existing] = await db.select({ id: schema.user.id }).from(schema.user).where(eq(schema.user.email, inv.email));
    if (existing) return c.json({ error: trK("Für diese Adresse gibt es schon ein Konto. Melde dich an, um die Einladung anzunehmen.") }, 409);
    const response = await signupContext.run({ kind: 'invite', email: inv.email }, () =>
      auth.api.signUpEmail({
        body: { name: body.data.name, email: inv.email, password: body.data.password },
        headers: c.req.raw.headers,
        asResponse: true,
      }),
    );
    await registrationNotice(response, { boardId: inv.boardId, invitedBy: inv.invitedBy });
    return response;
  })

  /** Angemeldet annehmen: nur das Konto mit genau dieser Adresse */
  .post('/invitations/:token/accept', async (c) => {
    const session = await auth.api.getSession({ headers: c.req.raw.headers });
    if (!session) throw new HTTPException(401, { message: trK("Nicht angemeldet") });
    const inv = await findInvitation(c.req.param('token'));
    if (!inv) return c.json({ error: INVALID }, 404);
    if (session.user.email.toLowerCase() !== inv.email) {
      return c.json({ error: trK("Diese Einladung gilt für {0}. Du bist als {1} angemeldet.", inv.email, session.user.email) }, 403);
    }
    // Der Link beweist das Postfach: Adresse bestätigen und alle offenen Einladungen dafür annehmen
    await db.update(schema.user).set({ emailVerified: true }).where(eq(schema.user.id, session.user.id));
    await db.transaction(async (tx) => {
      if (!(await directRole(tx, inv.boardId, session.user.id))) await grantUser(tx, inv.boardId, session.user.id, inv.role, null);
      await tx.delete(schema.invitation).where(eq(schema.invitation.id, inv.id));
      await emitEvent(tx, { boardId: inv.boardId, type: 'members.changed', actorId: session.user.id });
    });
    await acceptInvitationsFor(session.user.id, inv.email);
    return c.json({ boardId: inv.boardId });
  });

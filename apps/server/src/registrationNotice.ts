import { trK } from './locale.js';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { db, schema } from './db/index.js';
import { config } from './config.js';
import { enqueueMail, renderMail } from './mail.js';

/** Erst nach erfolgreicher Registrierung; Einrichtung und anonyme Gastlinks rufen diesen Weg nie auf. */
export async function registrationNotice(response: Response, source?: { teamId?: string; boardId?: string; invitedBy?: string | null }) {
  if (!response.ok) return;
  const body = await response.clone().json() as { user?: { id?: string } };
  if (!body.user?.id) return;
  await db.transaction(async tx => {
    const { user, teamMember, teamAccessBlock, board, boardAccess } = schema;
    const [joined] = await tx.select().from(user).where(eq(user.id, body.user!.id!));
    if (!joined || joined.isAnonymous) return;
    const recipients = new Map<string, { email: string; path: string }>();
    for (const admin of await tx.select().from(user).where(eq(user.isAdmin, true))) recipients.set(admin.id, { email: admin.email, path: '/admin' });
    const [b] = source?.boardId ? await tx.select().from(board).where(eq(board.id, source.boardId)) : [];
    const teamId = source?.teamId ?? b?.teamId;
    if (teamId) for (const m of await tx.select({ id: user.id, email: user.email }).from(teamMember).innerJoin(user, eq(user.id, teamMember.userId))
      .where(and(eq(teamMember.teamId, teamId), inArray(teamMember.role, ['admin', 'owner']), sql`not exists (select 1 from ${teamAccessBlock} where ${teamAccessBlock.teamId} = ${teamId} and ${teamAccessBlock.userId} = ${user.id})`))) recipients.set(m.id, { email: m.email, path: `/teams/${teamId}` });
    if (b && source?.invitedBy) {
      const [inviter] = await tx.select({ id: user.id, email: user.email }).from(boardAccess).innerJoin(user, eq(user.id, boardAccess.userId))
        .where(and(eq(boardAccess.boardId, b.id), eq(boardAccess.userId, source.invitedBy)));
      if (inviter) recipients.set(inviter.id, { email: inviter.email, path: `/b/${b.id}` });
    }
    recipients.delete(joined.id);
    for (const recipient of recipients.values()) await enqueueMail(tx, await renderMail({
      to: recipient.email, subject: trK("Neue Registrierung in KaBa"), heading: trK("Neues Konto angelegt"),
      lines: [trK("{0} ({1}) hat sich in KaBa registriert.", joined.name, joined.email),
        joined.emailVerified ? trK("Die E-Mail-Adresse wurde über die Einladung bestätigt.") : trK("Die E-Mail-Adresse ist noch nicht bestätigt."),
        source?.teamId ? trK("Die Teameinladung muss anschließend noch ausdrücklich angenommen werden. Du kannst das Konto jetzt prüfen und weitere Freigaben vorbereiten.") : trK("Du kannst das Konto jetzt prüfen und bei Bedarf weitere Freigaben vergeben.")],
      button: { label: trK("KaBa öffnen"), url: `${config.publicUrl}${recipient.path}` },
      footer: trK("Verwaltungshinweis zur Registrierung eines neuen Kontos."),
    }));
  });
}

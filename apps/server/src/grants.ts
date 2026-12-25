import { trK } from './locale.js';
/**
 * Freigaben mit Herkunft (Bericht „Teams, Gruppen, Berechtigungen“, B01–B03).
 *
 * board_grant ist die einzige Quelle für Boardrechte; die Sicht board_access berechnet daraus die
 * effektive Rolle (höchste gültige Quelle, Besitzer nur direkt und nur für Teammitglieder, nichts
 * bei Teamsperre). Alle Schreibwege für Boardrechte laufen über die Funktionen hier.
 */
import { and, eq, gt, inArray, sql as dsql } from 'drizzle-orm';
import { HTTPException } from 'hono/http-exception';
import { roleAtLeast, teamRoleAtLeast, type AccessEntry, type AccessSource, type Role, type TeamRole } from '@kaba/shared';
import { logActivity, notify } from './collab.js';
import { cardSummary } from './serialize.js';
import { db, schema, type Tx } from './db/index.js';
import { emitEvent } from './events.js';

type Q = Tx | typeof db;

/** Direkte Freigabe setzen (anlegen oder Rolle ändern) */
export async function grantUser(tx: Q, boardId: string, userId: string, role: Role, actorId: string | null): Promise<void> {
  await tx
    .insert(schema.boardGrant)
    .values({ boardId, source: 'user', role, userId, createdBy: actorId })
    .onConflictDoUpdate({
      target: [schema.boardGrant.boardId, schema.boardGrant.userId],
      targetWhere: dsql`source = 'user'`,
      set: { role },
    });
}

/** Beitritt über einen Gastlink als eigene Quelle festhalten */
export async function grantLink(tx: Q, boardId: string, userId: string, linkId: string, role: Role): Promise<boolean> {
  const rows = await tx
    .insert(schema.boardGrant)
    .values({ boardId, source: 'link', role, userId, linkId })
    .onConflictDoNothing()
    .returning({ id: schema.boardGrant.id });
  return rows.length > 0;
}

export async function directRole(q: Q, boardId: string, userId: string): Promise<Role | null> {
  const [g] = await q
    .select({ role: schema.boardGrant.role })
    .from(schema.boardGrant)
    .where(and(eq(schema.boardGrant.boardId, boardId), eq(schema.boardGrant.userId, userId), eq(schema.boardGrant.source, 'user')));
  return g?.role ?? null;
}

export async function effectiveRole(q: Q, boardId: string, userId: string): Promise<Role | null> {
  const [m] = await q
    .select({ role: schema.boardAccess.role })
    .from(schema.boardAccess)
    .where(and(eq(schema.boardAccess.boardId, boardId), eq(schema.boardAccess.userId, userId)));
  return m?.role ?? null;
}

/** Alle gültigen Quellen einer Person auf einem Board (für „Zugriff erklären“) */
export async function accessSources(q: Q, boardId: string, userId: string): Promise<AccessSource[]> {
  const rows = (await q.execute(dsql`
    select 'user' as source, g.role as role, null as via_id, null as via_name
      from board_grant g where g.board_id = ${boardId} and g.user_id = ${userId} and g.source = 'user'
    union all
    select 'group', g.role, tg.id::text, tg.name
      from board_grant g
      join board b on b.id = g.board_id
      join team_group tg on tg.id = g.group_id and tg.team_id = b.team_id
      join group_member gm on gm.group_id = tg.id and gm.user_id = ${userId}
      join team_member tm on tm.team_id = tg.team_id and tm.user_id = ${userId}
      where g.board_id = ${boardId} and g.source = 'group'
    union all
    select 'link', sl.role, sl.id::text, sl.name
      from board_grant g join share_link sl on sl.id = g.link_id
      where g.board_id = ${boardId} and g.user_id = ${userId} and g.source = 'link'
        and (sl.expires_at is null or sl.expires_at > now())
  `)) as unknown as { source: AccessSource['source']; role: Role; via_id: string | null; via_name: string | null }[];
  return rows.map((r) => ({ source: r.source, role: r.role, via: r.via_id ? { id: r.via_id, name: r.via_name ?? '' } : null }));
}

/**
 * Nach dem Entfernen von Quellen: Wer dadurch keinen Zugriff mehr hat, verliert auch alles
 * Persönliche im Board (eigene Ansichten, Benachrichtigungen, Beobachten). Gibt diese Personen zurück.
 */
export async function cleanupLostAccess(tx: Tx, boardId: string, userIds: string[], actorId: string | null): Promise<string[]> {
  if (!userIds.length) return [];
  const still = await tx
    .select({ userId: schema.boardAccess.userId })
    .from(schema.boardAccess)
    .where(and(eq(schema.boardAccess.boardId, boardId), inArray(schema.boardAccess.userId, userIds)));
  const keep = new Set(still.map((s) => s.userId));
  const lost = [...new Set(userIds)].filter((u) => !keep.has(u));
  if (lost.length) {
    await tx.delete(schema.savedView).where(and(eq(schema.savedView.boardId, boardId), inArray(schema.savedView.ownerId, lost)));
    await tx.delete(schema.notification).where(and(eq(schema.notification.boardId, boardId), inArray(schema.notification.userId, lost)));
    await tx
      .delete(schema.cardWatcher)
      .where(
        and(
          inArray(schema.cardWatcher.userId, lost),
          inArray(schema.cardWatcher.cardId, tx.select({ id: schema.card.id }).from(schema.card).where(eq(schema.card.boardId, boardId))),
        ),
      );
    await tx.delete(schema.boardUserPref).where(and(eq(schema.boardUserPref.boardId, boardId), inArray(schema.boardUserPref.userId, lost)));
    await releaseAssignments(tx, boardId, lost, actorId);
    // Offene Übersichten und Boardlisten der Betroffenen sofort neu laden (A06)
    for (const u of lost) await tx.execute(dsql`select pg_notify('kaba_struct', ${u})`);
  }
  await emitEvent(tx, { boardId, type: 'members.changed', actorId });
  return lost;
}

/**
 * Offene Zuständigkeiten von Personen ohne Zugriff lösen: Die Karten sind „neu zu vergeben“, die
 * Besitzer des Boards erfahren es (L02). Erledigte und archivierte Karten bleiben unverändert.
 */
async function releaseAssignments(tx: Tx, boardId: string, lost: string[], actorId: string | null): Promise<void> {
  const rows = await tx
    .select({ cardId: schema.cardAssignee.cardId, userId: schema.cardAssignee.userId, ownerId: schema.card.ownerId })
    .from(schema.cardAssignee)
    .innerJoin(schema.card, eq(schema.card.id, schema.cardAssignee.cardId))
    .where(
      and(
        eq(schema.card.boardId, boardId),
        inArray(schema.cardAssignee.userId, lost),
        dsql`${schema.card.completedAt} is null`,
        dsql`${schema.card.archivedAt} is null`,
      ),
    );
  if (!rows.length) return;
  for (const r of rows) {
    await tx.delete(schema.cardAssignee).where(and(eq(schema.cardAssignee.cardId, r.cardId), eq(schema.cardAssignee.userId, r.userId)));
    if (r.ownerId === r.userId) await tx.update(schema.card).set({ ownerId: null }).where(eq(schema.card.id, r.cardId));
    await logActivity(tx, r.cardId, actorId, 'unassigned', { userId: r.userId, reason: 'access' });
  }
  for (const cardId of new Set(rows.map((r) => r.cardId))) {
    const summary = await cardSummary(tx, cardId);
    if (summary) await emitEvent(tx, { boardId, type: 'card.upserted', actorId, entityId: cardId, payload: summary });
  }
  const owners = await tx
    .select({ id: schema.boardAccess.userId })
    .from(schema.boardAccess)
    .where(and(eq(schema.boardAccess.boardId, boardId), eq(schema.boardAccess.role, 'owner')));
  const n = new Set(rows.map((r) => r.cardId)).size;
  await notify(tx, {
    userIds: owners.map((o) => o.id),
    type: 'automation',
    boardId,
    cardId: n === 1 ? rows[0]!.cardId : null,
    actorId,
    text: trK("Neu zu vergeben: {0} keine zuständige Person mehr, weil ein Zugang entzogen wurde.", n === 1 ? trK("1 offene Karte hat") : trK("{0} offene Karten haben", n)),
  });
}

/** Freigabe für eine Gruppe setzen (höchstens Bearbeiter; Gruppe muss zum Team des Boards gehören) */
export async function grantGroup(tx: Tx, boardId: string, groupId: string, role: Role, actorId: string | null): Promise<Role | null> {
  if (roleAtLeast(role, 'owner')) throw new HTTPException(400, { message: trK("Gruppen erhalten höchstens „Bearbeiter“. Besitzer sind immer einzelne Personen.") });
  const [b] = await tx.select({ teamId: schema.board.teamId }).from(schema.board).where(eq(schema.board.id, boardId));
  const [g] = await tx.select({ teamId: schema.teamGroup.teamId }).from(schema.teamGroup).where(eq(schema.teamGroup.id, groupId));
  if (!b?.teamId || !g || g.teamId !== b.teamId) throw new HTTPException(404, { message: trK("Diese Gruppe gehört nicht zum Team des Boards.") });
  const [before] = await tx
    .select({ role: schema.boardGrant.role })
    .from(schema.boardGrant)
    .where(and(eq(schema.boardGrant.boardId, boardId), eq(schema.boardGrant.groupId, groupId), eq(schema.boardGrant.source, 'group')));
  await tx
    .insert(schema.boardGrant)
    .values({ boardId, source: 'group', role, groupId, createdBy: actorId })
    .onConflictDoUpdate({ target: [schema.boardGrant.boardId, schema.boardGrant.groupId], targetWhere: dsql`source = 'group'`, set: { role } });
  await emitEvent(tx, { boardId, type: 'members.changed', actorId });
  return before?.role ?? null;
}

/** Gruppenfreigabe entfernen; wer dadurch keinen Zugriff mehr hat, wird bereinigt */
export async function revokeGroup(tx: Tx, boardId: string, groupId: string, actorId: string | null): Promise<string[]> {
  const rows = await tx
    .delete(schema.boardGrant)
    .where(and(eq(schema.boardGrant.boardId, boardId), eq(schema.boardGrant.groupId, groupId), eq(schema.boardGrant.source, 'group')))
    .returning({ role: schema.boardGrant.role });
  if (!rows.length) throw new HTTPException(404, { message: trK("Diese Gruppe hat keine Freigabe auf dem Board.") });
  const members = await tx.select({ id: schema.groupMember.userId }).from(schema.groupMember).where(eq(schema.groupMember.groupId, groupId));
  return cleanupLostAccess(tx, boardId, members.map((m) => m.id), actorId);
}

/** Boards mit Freigabe für diese Gruppe (für Live-Abgleich nach Mitgliederänderungen) */
export async function boardsOfGroup(q: Q, groupId: string): Promise<string[]> {
  const rows = await q
    .select({ boardId: schema.boardGrant.boardId })
    .from(schema.boardGrant)
    .where(and(eq(schema.boardGrant.groupId, groupId), eq(schema.boardGrant.source, 'group')));
  return rows.map((r) => r.boardId);
}

/** Tatsächlicher Zugriff aller Personen eines Boards mit ihren Quellen (eine Abfrage) */
export async function accessList(q: Q, boardId: string): Promise<AccessEntry[]> {
  const rows = (await q.execute(dsql`
    with src as (
      select g.user_id, 'user' as source, g.role, null::text as via_id, null::text as via_name
        from board_grant g where g.board_id = ${boardId} and g.source = 'user'
      union all
      select gm.user_id, 'group', g.role, tg.id::text, tg.name
        from board_grant g
        join board b on b.id = g.board_id
        join team_group tg on tg.id = g.group_id and tg.team_id = b.team_id
        join group_member gm on gm.group_id = tg.id
        join team_member tm on tm.team_id = tg.team_id and tm.user_id = gm.user_id
        where g.board_id = ${boardId} and g.source = 'group'
      union all
      select g.user_id, 'link', sl.role, sl.id::text, sl.name
        from board_grant g join share_link sl on sl.id = g.link_id
        where g.board_id = ${boardId} and g.source = 'link' and (sl.expires_at is null or sl.expires_at > now())
    )
    select a.user_id, a.role as effective, u.name, u.image, u.is_anonymous as guest,
      (b.team_id is not null and not exists (select 1 from team_member tm where tm.team_id = b.team_id and tm.user_id = a.user_id)) as external,
      coalesce(json_agg(json_build_object('source', s.source, 'role', s.role, 'via_id', s.via_id, 'via_name', s.via_name))
        filter (where s.source is not null), '[]') as sources
    from board_access a
    join "user" u on u.id = a.user_id
    join board b on b.id = a.board_id
    left join src s on s.user_id = a.user_id
    where a.board_id = ${boardId}
    group by a.user_id, a.role, u.name, u.image, u.is_anonymous, b.team_id
    order by u.name`)) as unknown as {
    user_id: string;
    effective: Role;
    name: string;
    image: string | null;
    guest: boolean;
    external: boolean;
    sources: { source: AccessSource['source']; role: Role; via_id: string | null; via_name: string | null }[];
  }[];
  return rows.map((r) => ({
    id: r.user_id,
    name: r.name,
    image: r.image,
    role: r.effective,
    guest: r.guest,
    external: r.external,
    sources: r.sources.map((x) => ({ source: x.source, role: x.role, via: x.via_id ? { id: x.via_id, name: x.via_name ?? '' } : null })),
  }));
}

export type PersonalScope = 'user' | 'link' | 'all';

/**
 * Persönliche Zugänge einer Person entfernen – nur die gewählte Quelle (F02):
 * `user` die direkte Freigabe, `link` Linkbeitritte (optional ein bestimmter Link), `all` beides
 * („Board verlassen“). Gruppenzugriff bleibt immer bestehen.
 */
export async function revokePersonal(
  tx: Tx,
  boardId: string,
  userId: string,
  actorId: string | null,
  scope: PersonalScope = 'all',
  linkId?: string,
): Promise<{ lost: boolean }> {
  const sources = scope === 'all' ? ['user', 'link'] : [scope];
  await tx
    .delete(schema.boardGrant)
    .where(
      and(
        eq(schema.boardGrant.boardId, boardId),
        eq(schema.boardGrant.userId, userId),
        inArray(schema.boardGrant.source, sources as ('user' | 'link')[]),
        scope === 'link' && linkId ? eq(schema.boardGrant.linkId, linkId) : undefined,
      ),
    );
  const lost = await cleanupLostAccess(tx, boardId, [userId], actorId);
  return { lost: lost.length > 0 };
}

/* ---------- Teams ---------- */

export async function teamRole(q: Q, teamId: string, userId: string): Promise<TeamRole | null> {
  const [m] = await q
    .select({ role: schema.teamMember.role })
    .from(schema.teamMember)
    .where(and(eq(schema.teamMember.teamId, teamId), eq(schema.teamMember.userId, userId)));
  return m?.role ?? null;
}

/** 404 für Nichtmitglieder (Teams sind nicht erratbar), 403 bei zu geringer Rolle */
export async function assertTeam(teamId: string, userId: string, min: TeamRole, q: Q = db): Promise<TeamRole> {
  const role = await teamRole(q, teamId, userId);
  if (!role) throw new HTTPException(404, { message: trK("Team nicht gefunden") });
  if (!teamRoleAtLeast(role, min)) throw new HTTPException(403, { message: trK("Dafür fehlen dir die Rechte im Team") });
  return role;
}

export async function isBlocked(q: Q, teamId: string, userId: string): Promise<boolean> {
  const [b] = await q
    .select({ u: schema.teamAccessBlock.userId })
    .from(schema.teamAccessBlock)
    .where(and(eq(schema.teamAccessBlock.teamId, teamId), eq(schema.teamAccessBlock.userId, userId)));
  return !!b;
}

/** Protokolleintrag für Verwaltungsänderungen (L04) */
export async function audit(
  tx: Q,
  e: { teamId?: string | null; boardId?: string | null; actorId: string | null; action: string; targetType: string; targetId?: string | null; before?: unknown; after?: unknown },
): Promise<void> {
  await tx.insert(schema.auditEvent).values({
    teamId: e.teamId ?? null,
    boardId: e.boardId ?? null,
    actorId: e.actorId,
    action: e.action,
    targetType: e.targetType,
    targetId: e.targetId ?? null,
    before: (e.before ?? null) as never,
    after: (e.after ?? null) as never,
  });
}

/** Boards ohne aktiven direkten Besitzer verhindern: Anzahl direkter Besitzer (Teammitglieder) */
export async function ownerCount(q: Q, boardId: string): Promise<number> {
  const rows = await q
    .select({ userId: schema.boardAccess.userId })
    .from(schema.boardAccess)
    .where(and(eq(schema.boardAccess.boardId, boardId), eq(schema.boardAccess.role, 'owner')));
  return rows.length;
}

export const canManage = (role: Role | null) => roleAtLeast(role, 'owner');

/** Offene Teameinladungen dieser Adresse annehmen (bei Registrierung und Anmeldung über den Link) */
/**
 * Gruppen einer Person im Team setzen bzw. ergänzen (Mitgliederverwaltung, geplante Gruppen aus
 * Einladungen). Unbekannte oder gelöschte Gruppen entfallen still – eine gleichnamige neue Gruppe
 * erbt nichts (L01). Boards der Gruppen erfahren die Änderung; wer Zugriff verliert, wird bereinigt.
 */
export async function setMemberGroups(
  tx: Tx,
  teamId: string,
  userId: string,
  groupIds: string[],
  actorId: string | null,
  mode: 'set' | 'add' = 'set',
): Promise<{ added: string[]; removed: string[] }> {
  const teamGroups = await tx.select({ id: schema.teamGroup.id, name: schema.teamGroup.name }).from(schema.teamGroup).where(eq(schema.teamGroup.teamId, teamId));
  const names = new Map(teamGroups.map((g) => [g.id, g.name]));
  const wanted = [...new Set(groupIds)].filter((id) => names.has(id));
  const current = teamGroups.length
    ? (
        await tx
          .select({ id: schema.groupMember.groupId })
          .from(schema.groupMember)
          .where(and(eq(schema.groupMember.userId, userId), inArray(schema.groupMember.groupId, teamGroups.map((g) => g.id))))
      ).map((r) => r.id)
    : [];
  const added = wanted.filter((g) => !current.includes(g));
  const removed = mode === 'set' ? current.filter((g) => !wanted.includes(g)) : [];
  if (!added.length && !removed.length) return { added, removed };
  if (removed.length) await tx.delete(schema.groupMember).where(and(eq(schema.groupMember.userId, userId), inArray(schema.groupMember.groupId, removed)));
  if (added.length) await tx.insert(schema.groupMember).values(added.map((groupId) => ({ groupId, userId }))).onConflictDoNothing();
  for (const g of added) for (const b of await boardsOfGroup(tx, g)) await emitEvent(tx, { boardId: b, type: 'members.changed', actorId });
  for (const g of removed) for (const b of await boardsOfGroup(tx, g)) await cleanupLostAccess(tx, b, [userId], actorId);
  const final = mode === 'set' ? wanted : [...new Set([...current, ...wanted])];
  await audit(tx, {
    teamId,
    actorId,
    action: 'member.groups',
    targetType: 'user',
    targetId: userId,
    before: { groups: current.map((g) => names.get(g)) },
    after: { groups: final.map((g) => names.get(g)), added: added.map((g) => names.get(g)), removed: removed.map((g) => names.get(g)) },
  });
  return { added, removed };
}

/**
 * Genau diese Teameinladung annehmen (F03). Andere offene Einladungen derselben Adresse bleiben offen.
 * Gibt 'joined', 'already' (schon Mitglied) oder 'blocked' (Teamsperre) zurück; die Einladung ist danach weg.
 */
export async function acceptTeamInvitation(userId: string, invitationId: string): Promise<'joined' | 'already' | 'blocked' | 'missing'> {
  return db.transaction(async (tx) => {
    const [inv] = await tx
      .select()
      .from(schema.teamInvitation)
      .where(and(eq(schema.teamInvitation.id, invitationId), gt(schema.teamInvitation.expiresAt, new Date())))
      .for('update');
    if (!inv) return 'missing';
    await tx.delete(schema.teamInvitation).where(eq(schema.teamInvitation.id, inv.id));
    const blocked = await tx
      .select({ u: schema.teamAccessBlock.userId })
      .from(schema.teamAccessBlock)
      .where(and(eq(schema.teamAccessBlock.teamId, inv.teamId), eq(schema.teamAccessBlock.userId, userId)));
    if (blocked.length) return 'blocked';
    const joined = await tx
      .insert(schema.teamMember)
      .values({ teamId: inv.teamId, userId, role: inv.role, invitedBy: inv.invitedBy })
      .onConflictDoNothing()
      .returning({ userId: schema.teamMember.userId });
    if (!joined.length) return 'already';
    await audit(tx, { teamId: inv.teamId, actorId: userId, action: 'member.join', targetType: 'user', targetId: userId, after: { role: inv.role } });
    // Geplante Gruppen werden erst jetzt wirksam (L01)
    if (inv.groupIds.length) await setMemberGroups(tx, inv.teamId, userId, inv.groupIds, inv.invitedBy, 'add');
    return 'joined';
  });
}


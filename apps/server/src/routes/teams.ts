import { trK } from '../locale.js';
/*
 * Teams, Gruppen und Teameinladungen (Bericht „Teams, Gruppen, Berechtigungen“, Paket 1).
 *
 * Teamzugehörigkeit öffnet keine Boards. Boardrechte entstehen nur aus Freigaben (grants.ts).
 * Rollen: Besitzer > Administrator > Mitglied. Administratoren verwalten Mitglieder, Einladungen
 * und Gruppen, dürfen aber keine Besitzer ernennen oder herabstufen. Mindestens ein Besitzer bleibt.
 */
import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { HTTPException } from 'hono/http-exception';
import { and, asc, count, eq, gt, inArray, sql as dsql, TransactionRollbackError } from 'drizzle-orm';
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import {
  adoptBoardsSchema,
  createTeamSchema,
  emergencyBlockSchema,
  recoverBoardSchema,
  groupMembersSchema,
  groupSchema,
  memberGroupsSchema,
  PROTOCOL_ACTIONS,
  PROTOCOL_CATEGORIES,
  protocolCategory,
  ROLE_LABELS,
  type GroupImpact,
  type ProtocolCategory,
  type ProtocolPage,
  removeTeamMemberSchema,
  TEAM_ROLE_LABELS,
  teamInviteSchema,
  teamMemberRoleSchema,
  teamRoleAtLeast,
  updateGroupSchema,
  updateTeamSchema,
  type GroupBoards,
  type GroupColor,
  type OwnerlessBoard,
  type TeamExternal,
  type ProtocolEntry,
  type Team,
  type TeamGroup,
  type TeamInvitation,
  type TeamMember,
  type TeamRole,
  type MyTeamInvitation,
  type Role,
  profileHeadline,
} from '@kaba/shared';
import { noGuests, requireUser, uuidParam, type AppEnv } from '../access.js';
import { auth } from '../auth.js';
import { config } from '../config.js';
import { db, schema, type Tx } from '../db/index.js';
import { emitEvent } from '../events.js';
import { acceptTeamInvitation, assertTeam, audit, boardsOfGroup, cleanupLostAccess, effectiveRole, grantUser, isBlocked, setMemberGroups, teamRole } from '../grants.js';
import { notify } from '../collab.js';
import { boardDto } from '../serialize.js';
import { enqueueMail, renderMail } from '../mail.js';
import { signupContext } from '../setup.js';
import { registrationNotice } from '../registrationNotice.js';
import { signOutOrphanGuests } from './boards.js';

const TEAM_INVITE_DAYS = 14;
const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

/** Teamzeile sperren: Rollenwechsel und Austritte laufen nacheinander (letzter Besitzer, L03) */
async function lockTeam(tx: Tx, teamId: string) {
  await tx.execute(dsql`select id from team where id = ${teamId} for update`);
}

async function ownerIds(tx: Tx, teamId: string): Promise<string[]> {
  const rows = await tx
    .select({ id: schema.teamMember.userId })
    .from(schema.teamMember)
    .where(and(eq(schema.teamMember.teamId, teamId), eq(schema.teamMember.role, 'owner')));
  return rows.map((r) => r.id);
}

/** Boards des Teams, deren einziger Besitzer diese Person ist (müssen vor dem Austritt übergeben werden) */
export async function soleOwnedBoards(q: Tx | typeof db, teamId: string, userId: string): Promise<{ id: string; title: string }[]> {
  const rows = (await q.execute(dsql`
    select b.id, b.title from board b
    join board_access a on a.board_id = b.id and a.user_id = ${userId} and a.role = 'owner'
    where b.team_id = ${teamId}
      and not exists (select 1 from board_access o where o.board_id = b.id and o.role = 'owner' and o.user_id <> ${userId})
    order by b.title`)) as unknown as { id: string; title: string }[];
  return rows;
}

/** Alle Gruppen müssen zu diesem Team gehören (M01: keine fremden Gruppen über IDs) */
async function assertTeamGroups(teamId: string, groupIds: string[]): Promise<void> {
  const ids = [...new Set(groupIds)];
  if (!ids.length) return;
  const rows = await db
    .select({ id: schema.teamGroup.id })
    .from(schema.teamGroup)
    .where(and(eq(schema.teamGroup.teamId, teamId), inArray(schema.teamGroup.id, ids)));
  if (rows.length !== ids.length) throw new HTTPException(400, { message: trK("Mindestens eine Gruppe gehört nicht zu diesem Team.") });
}

async function groupNames(q: Tx | typeof db, ids: string[]): Promise<string[]> {
  if (!ids.length) return [];
  const rows = await q.select({ name: schema.teamGroup.name }).from(schema.teamGroup).where(inArray(schema.teamGroup.id, ids)).orderBy(asc(schema.teamGroup.name));
  return rows.map((r) => r.name);
}

/** Einladungs-E-Mail ins Team (neu oder erneut gesendet) */
async function sendTeamInvite(
  tx: Tx,
  o: { teamId: string; email: string; role: TeamRole; token: string; inviterName: string; accountExists: boolean },
): Promise<string> {
  const [t] = await tx.select({ name: schema.team.name }).from(schema.team).where(eq(schema.team.id, o.teamId));
  const inviteUrl = `${config.publicUrl}/team-einladung?token=${o.token}`;
  const mail = await renderMail({
    to: o.email,
    subject: trK("{0} lädt dich ins Team „{1}“ ein", o.inviterName, t?.name ?? ''),
    heading: trK("Einladung ins Team „{0}“", t?.name ?? ''),
    lines: [
      trK("{0} möchte dich als {1} ins Team „{2}“ aufnehmen.", o.inviterName, TEAM_ROLE_LABELS[o.role], t?.name ?? ''),
      trK("Die Teammitgliedschaft allein öffnet noch keine Boards – die gibt dir jemand gezielt frei."),
      trK("Der Link ist {0} Tage gültig.", TEAM_INVITE_DAYS),
    ],
    button: { label: o.accountExists ? trK("Einladung annehmen") : trK("Konto anlegen"), url: inviteUrl },
    footer: trK("Wenn du niemanden mit diesem Namen kennst, kannst du diese E-Mail ignorieren."),
  });
  await enqueueMail(tx, mail);
  return inviteUrl;
}

async function teamDto(teamId: string, userId: string): Promise<Team> {
  const [t] = await db.select().from(schema.team).where(eq(schema.team.id, teamId));
  if (!t) throw new HTTPException(404, { message: trK("Team nicht gefunden") });
  const role = await teamRole(db, teamId, userId);
  const [{ n } = { n: 0 }] = await db.select({ n: count() }).from(schema.teamMember).where(eq(schema.teamMember.teamId, teamId));
  return { id: t.id, name: t.name, description: t.description, myRole: role!, memberCount: n, createdAt: t.createdAt.toISOString() };
}

/** Gemeinsamer Austritt: Mitgliedschaft, Gruppen, persönliche und Link-Freigaben auf Team-Boards (L02) */
async function removeFromTeam(tx: Tx, teamId: string, userId: string, actorId: string, block: boolean) {
  // Gruppen dieser Person im Team (nur deren Boards sind betroffen)
  const groups = await tx
    .select({ id: schema.groupMember.groupId })
    .from(schema.groupMember)
    .innerJoin(schema.teamGroup, eq(schema.teamGroup.id, schema.groupMember.groupId))
    .where(and(eq(schema.teamGroup.teamId, teamId), eq(schema.groupMember.userId, userId)));
  if (groups.length)
    await tx.delete(schema.groupMember).where(and(eq(schema.groupMember.userId, userId), inArray(schema.groupMember.groupId, groups.map((g) => g.id))));
  await tx.delete(schema.teamMember).where(and(eq(schema.teamMember.teamId, teamId), eq(schema.teamMember.userId, userId)));
  // Bereichsmitgliedschaften im Team enden (Bereiche zeigen nur Teammitgliedern Struktur)
  await tx.execute(dsql`delete from area_member where user_id = ${userId} and area_id in (select id from area where team_id = ${teamId})`);
  await revokeTeamBoards(tx, teamId, userId, actorId);
  // Gruppenfreigaben: wer nur über Gruppen Zugriff hatte, wird ebenfalls bereinigt
  for (const g of groups) for (const b of await boardsOfGroup(tx, g.id)) await cleanupLostAccess(tx, b, [userId], actorId);
  if (block) await tx.insert(schema.teamAccessBlock).values({ teamId, userId, createdBy: actorId }).onConflictDoNothing();
  const [u] = await tx.select({ email: schema.user.email }).from(schema.user).where(eq(schema.user.id, userId));
  if (u) await tx.delete(schema.teamInvitation).where(and(eq(schema.teamInvitation.teamId, teamId), eq(schema.teamInvitation.email, u.email.toLowerCase())));
}

type Obj = Record<string, unknown> | null;
interface ProtocolCtx {
  b: Obj;
  a: Obj;
  /** betroffene Person (Name) */
  who: string;
  /** Gruppe (Name zum Zeitpunkt der Änderung) */
  grp: string;
  /** „das Board „X““ oder „ein Board“, je nach Sichtbarkeit (Akkusativ) */
  board: string;
  /** Genitiv: „des Boards „X““ / „eines Boards“ */
  boardGen: string;
  /** Dativ: „dem Board „X““ / „einem Board“ */
  boardDat: string;
  /** Namen zu Personen-IDs in Vorher/Nachher-Listen */
  names: Map<string, string>;
}
const str = (v: unknown) => String(v ?? '');
const teamRoleLabel = (v: unknown) => TEAM_ROLE_LABELS[(v as TeamRole) ?? 'member'] ?? str(v);
const boardRoleLabel = (v: unknown) => ROLE_LABELS[v as Role] ?? str(v);
const list = (v: unknown) => (Array.isArray(v) ? (v as unknown[]).filter((x) => x != null).map(str) : []);

/**
 * Verständliche Protokollsätze (Paket 4, L04): Handelnder, betroffene Person bzw. Gruppe und
 * Vorher/Nachher in Worten. Bereichs- und Ordnernamen bleiben draußen (nur für Mitglieder sichtbar),
 * Boardnamen nur, wenn die betrachtende Person das Board sieht.
 */
const PROTOCOL_TEXT: Record<string, (x: ProtocolCtx) => { text: string; details?: string[] }> = {
  'team.create': () => ({ text: trK("hat das Team angelegt") }),
  'team.branding': () => ({ text: trK("hat das Erscheinungsbild des Teams geändert") }),
  'library.settings': ({ a }) => ({
    text: a?.edit === 'members' ? trK("hat erlaubt, dass alle Mitglieder die Team-Bibliothek ändern") : trK("hat das Ändern der Team-Bibliothek auf Admins beschränkt"),
  }),
  'library.publish': ({ a }) => ({
    text: trK("hat die Freigabe des Bibliotheksordners „{0}“ geändert", str(a?.name)),
    details: [
      a?.mode === 'all' ? trK("Freigegeben für alle Boards des Teams") : a?.mode === 'boards' ? trK("Freigegeben für {0}", Number(a?.boards) === 1 ? '1 Board' : trK("{0} Boards", Number(a?.boards))) : trK("Nur im Team"),
    ],
  }),
  'team.update': ({ a }) => ({
    text: trK("hat Name oder Beschreibung des Teams geändert"),
    details: [a?.name ? trK("Name: „{0}“", str(a.name)) : '', a && 'description' in a ? trK("Beschreibung: {0}", a.description ? `„${str(a.description)}“` : 'leer') : ''].filter(Boolean),
  }),
  'member.add': ({ a, who }) => ({ text: trK("hat {0} als {1} {2}ins Team aufgenommen", who, teamRoleLabel(a?.role), a?.direct ? (trK("direkt (ohne Einladung)") + " ") : '') }),
  'member.join': ({ a }) => ({ text: trK("ist dem Team als {0} beigetreten", teamRoleLabel(a?.role)) }),
  'member.invite': ({ a }) => ({
    text: trK("hat {0} als {1} eingeladen", str(a?.email), teamRoleLabel(a?.role)),
    details: list(a?.groups).length ? [trK("Gruppen nach dem Beitritt: {0}", list(a?.groups).join(', '))] : [],
  }),
  'member.invite.resend': ({ a }) => ({ text: trK("hat die Einladung an {0} erneut gesendet", str(a?.email)) }),
  'member.invite.revoke': ({ b }) => ({ text: trK("hat die Einladung an {0} zurückgezogen", str(b?.email)) }),
  'member.invite.decline': () => ({ text: trK("hat die Einladung ins Team abgelehnt") }),
  'member.role': ({ b, a, who }) => ({ text: trK("hat die Teamrolle von {0} geändert", who), details: [`${teamRoleLabel(b?.role)} → ${teamRoleLabel(a?.role)}`] }),
  'member.remove': ({ b, a, who }) => ({
    text: a?.blocked ? trK("hat {0} aus dem Team entfernt und gesperrt", who) : trK("hat {0} aus dem Team entfernt", who),
    details: b?.role ? [trK("Vorher: {0}", teamRoleLabel(b.role))] : [],
  }),
  'member.leave': ({ b }) => ({ text: trK("hat das Team verlassen"), details: b?.role ? [trK("Vorher: {0}", teamRoleLabel(b.role))] : [] }),
  'member.unblock': ({ who }) => ({ text: trK("hat die Sperre für {0} aufgehoben", who) }),
  'member.groups': ({ a, who }) => ({
    text: trK("hat die Gruppen von {0} geändert", who),
    details: [list(a?.added).length ? trK("Hinzugefügt: {0}", list(a?.added).join(', ')) : '', list(a?.removed).length ? trK("Entfernt: {0}", list(a?.removed).join(', ')) : ''].filter(Boolean),
  }),
  'member.emergency': ({ a, who }) => ({
    text: trK("hat {0} im Notfall gesperrt", who),
    details: [
      Number(a?.boards ?? 0) ? trK("{0} Board(s) jetzt ohne aktiven Besitzer und schreibgeschützt", str(a?.boards)) : '',
      a?.reason ? trK("Grund: {0}", str(a.reason)) : '',
    ].filter(Boolean),
  }),
  'external.revoke': ({ a, who }) => ({ text: a?.blocked ? trK("hat {0} den Teamzugriff entzogen und gesperrt", who) : trK("hat {0} den Teamzugriff entzogen", who), details: [trK("Externe Person")] }),
  'group.create': ({ grp }) => ({ text: trK("hat die Gruppe „{0}“ angelegt", grp) }),
  'group.update': ({ b, a, grp }) =>
    b?.name && a?.name && b.name !== a.name ? { text: trK("hat die Gruppe „{0}“ in „{1}“ umbenannt", str(b.name), str(a.name)) } : { text: trK("hat die Gruppe „{0}“ geändert", grp) },
  'group.delete': ({ grp }) => ({ text: trK("hat die Gruppe „{0}“ gelöscht", grp), details: [trK("Mitgliedschaften und Boardfreigaben der Gruppe sind beendet")] }),
  'group.members': ({ b, a, grp, names }) => {
    const before = list(b?.members);
    const after = list(a?.members);
    const added = after.filter((x) => !before.includes(x)).map((x) => names.get(x) ?? trK("eine Person"));
    const removed = before.filter((x) => !after.includes(x)).map((x) => names.get(x) ?? trK("eine Person"));
    return {
      text: trK("hat die Mitglieder der Gruppe „{0}“ geändert", grp),
      details: [added.length ? trK("Hinzugefügt: {0}", added.join(', ')) : '', removed.length ? trK("Entfernt: {0}", removed.join(', ')) : ''].filter(Boolean),
    };
  },
  'board.adopt': ({ board }) => ({ text: trK("hat {0} ins Team übernommen", board) }),
  'board.transfer': ({ boardGen, who }) => ({ text: trK("hat den Besitz {0} an {1} übergeben", boardGen, who) }),
  'board.recover': ({ boardGen, who }) => ({ text: trK("hat {0} als neuen Besitzer {1} bestimmt", who, boardGen), details: [trK("Wiederherstellung nach Notfallsperre")] }),
  'grant.add': ({ a, board, grp }) => ({ text: trK("hat {0} für die Gruppe „{1}“ freigegeben", board, grp), details: [trK("Rolle: {0}", boardRoleLabel(a?.role))] }),
  'grant.role': ({ b, a, boardDat, grp }) => ({ text: trK("hat die Rolle der Gruppe „{0}“ auf {1} geändert", grp, boardDat), details: [`${boardRoleLabel(b?.role)} → ${boardRoleLabel(a?.role)}`] }),
  'grant.remove': ({ boardGen, grp }) => ({ text: trK("hat die Freigabe {0} für die Gruppe „{1}“ entfernt", boardGen, grp) }),
  // Struktur-Namen erscheinen nicht im Teamprotokoll: Bereiche sind nur für ihre Mitglieder sichtbar (R01)
  'area.create': () => ({ text: trK("hat einen Bereich angelegt") }),
  'area.update': () => ({ text: trK("hat einen Bereich umbenannt oder beschrieben") }),
  'area.delete': () => ({ text: trK("hat einen leeren Bereich entfernt") }),
  'area.member.add': ({ who }) => ({ text: trK("hat {0} in einen Bereich aufgenommen", who) }),
  'area.member.role': ({ who }) => ({ text: trK("hat die Rolle von {0} in einem Bereich geändert", who) }),
  'area.member.remove': ({ who }) => ({ text: trK("hat {0} aus einem Bereich entfernt", who) }),
  'area.member.leave': () => ({ text: trK("hat einen Bereich verlassen") }),
  'area.claim': () => ({ text: trK("hat die Verwaltung eines Bereichs ohne Verwalter übernommen") }),
  'folder.create': () => ({ text: trK("hat einen Ordner angelegt") }),
  'folder.update': () => ({ text: trK("hat einen Ordner umbenannt") }),
  'folder.delete': () => ({ text: trK("hat einen leeren Ordner entfernt") }),
};

/** Sicherheitsrelevante Einträge werden in der Liste hervorgehoben */
const IMPORTANT = new Set(['member.emergency', 'external.revoke', 'board.recover', 'member.unblock', 'group.delete']);

/** Aktionen mit Boardbezug, die trotzdem ins Teamprotokoll gehören (ohne Karteninhalte) */
const TEAM_BOARD_ACTIONS = ['board.adopt', 'board.recover', 'board.transfer'];

const PROTOCOL_PAGE = 50;

/** Zugriff einer Person auf alle Boards des Teams beenden (persönlich und über Links) */
async function revokeTeamBoards(tx: Tx, teamId: string, userId: string, actorId: string): Promise<void> {
  const boards = await tx
    .select({ id: schema.boardGrant.boardId })
    .from(schema.boardGrant)
    .innerJoin(schema.board, eq(schema.board.id, schema.boardGrant.boardId))
    .where(and(eq(schema.board.teamId, teamId), eq(schema.boardGrant.userId, userId)));
  for (const b of new Set(boards.map((x) => x.id))) {
    await tx.delete(schema.boardGrant).where(and(eq(schema.boardGrant.boardId, b), eq(schema.boardGrant.userId, userId)));
    await cleanupLostAccess(tx, b, [userId], actorId);
  }
}

export const teams = new Hono<AppEnv>()
  .use(requireUser)

  .get('/teams', async (c) => {
    const user = c.get('user');
    const rows = await db
      .select({ id: schema.team.id })
      .from(schema.teamMember)
      .innerJoin(schema.team, eq(schema.team.id, schema.teamMember.teamId))
      .where(eq(schema.teamMember.userId, user.id))
      .orderBy(asc(schema.team.name));
    return c.json(await Promise.all(rows.map((r) => teamDto(r.id, user.id))));
  })

  .post('/teams', noGuests, zValidator('json', createTeamSchema), async (c) => {
    const user = c.get('user');
    const { name, description } = c.req.valid('json');
    const t = await db.transaction(async (tx) => {
      const [row] = await tx.insert(schema.team).values({ name, description: description ?? null, createdBy: user.id }).returning();
      await tx.insert(schema.teamMember).values({ teamId: row!.id, userId: user.id, role: 'owner' });
      await audit(tx, { teamId: row!.id, actorId: user.id, action: 'team.create', targetType: 'team', targetId: row!.id, after: { name } });
      return row!;
    });
    return c.json(await teamDto(t.id, user.id), 201);
  })

  /** Teamdetails: Mitglieder für alle Mitglieder; Gruppen, Einladungen und Sperren je nach Rolle */
  .get('/teams/:id', async (c) => {
    const user = c.get('user');
    const teamId = uuidParam(c.req.param('id'));
    const myRole = await assertTeam(teamId, user.id, 'member');
    const admin = teamRoleAtLeast(myRole, 'admin');
    const memberRows = await db
      .select({ m: schema.teamMember, u: schema.user })
      .from(schema.teamMember)
      .innerJoin(schema.user, eq(schema.user.id, schema.teamMember.userId))
      .where(eq(schema.teamMember.teamId, teamId))
      .orderBy(asc(schema.user.name));
    const groupRows = await db.select().from(schema.teamGroup).where(eq(schema.teamGroup.teamId, teamId)).orderBy(asc(schema.teamGroup.name));
    const gm = groupRows.length
      ? await db.select().from(schema.groupMember).where(inArray(schema.groupMember.groupId, groupRows.map((g) => g.id)))
      : [];
    const myGroups = new Set(gm.filter((x) => x.userId === user.id).map((x) => x.groupId));
    // Mitglieder sehen die Gruppen, denen sie angehören; Administratoren alle
    const visibleGroups = groupRows.filter((g) => admin || myGroups.has(g.id));
    const members: TeamMember[] = memberRows.map(({ m, u }) => ({
      id: u.id,
      name: u.name,
      email: u.email,
      image: u.image,
      headline: profileHeadline(u.profile),
      role: m.role,
      groupIds: gm.filter((x) => x.userId === u.id && (admin || myGroups.has(x.groupId))).map((x) => x.groupId),
      createdAt: m.createdAt.toISOString(),
    }));
    const groups: TeamGroup[] = visibleGroups.map((g) => ({
      id: g.id,
      teamId: g.teamId,
      name: g.name,
      description: g.description,
      color: g.color,
      memberIds: gm.filter((x) => x.groupId === g.id).map((x) => x.userId),
    }));
    let invitations: TeamInvitation[] = [];
    let blocks: { userId: string; name: string; email: string; createdAt: string }[] = [];
    if (admin) {
      const groupIdsOfTeam = new Set(groupRows.map((g) => g.id));
      invitations = (
        await db
          .select({ i: schema.teamInvitation, inviter: schema.user.name })
          .from(schema.teamInvitation)
          .leftJoin(schema.user, eq(schema.user.id, schema.teamInvitation.invitedBy))
          .where(eq(schema.teamInvitation.teamId, teamId))
          .orderBy(asc(schema.teamInvitation.email))
      ).map(({ i, inviter }) => ({
        id: i.id,
        email: i.email,
        role: i.role,
        invitedBy: i.invitedBy,
        invitedByName: inviter,
        createdAt: i.createdAt.toISOString(),
        expiresAt: i.expiresAt?.toISOString() ?? null,
        // gelöschte Gruppen entfallen (L01)
        groupIds: i.groupIds.filter((g) => groupIdsOfTeam.has(g)),
      }));
      blocks = (
        await db
          .select({ b: schema.teamAccessBlock, u: schema.user })
          .from(schema.teamAccessBlock)
          .innerJoin(schema.user, eq(schema.user.id, schema.teamAccessBlock.userId))
          .where(eq(schema.teamAccessBlock.teamId, teamId))
      ).map(({ b, u }) => ({ userId: u.id, name: u.name, email: u.email, createdAt: b.createdAt.toISOString() }));
    }
    return c.json({ team: await teamDto(teamId, user.id), members, groups, invitations, blocks });
  })

  .patch('/teams/:id', zValidator('json', updateTeamSchema), async (c) => {
    const user = c.get('user');
    const teamId = uuidParam(c.req.param('id'));
    await assertTeam(teamId, user.id, 'admin');
    const body = c.req.valid('json');
    await db.transaction(async (tx) => {
      await tx.update(schema.team).set({ ...body, updatedAt: new Date() }).where(eq(schema.team.id, teamId));
      await audit(tx, { teamId, actorId: user.id, action: 'team.update', targetType: 'team', targetId: teamId, after: body });
    });
    return c.json(await teamDto(teamId, user.id));
  })

  /* ---------- Mitglieder ---------- */

  /** „Ins Team einladen“: gibt keine Boardrechte. Bestehende Konten mit bestätigter Adresse kommen direkt ins Team. */
  .post('/teams/:id/invitations', zValidator('json', teamInviteSchema), async (c) => {
    const user = c.get('user');
    const teamId = uuidParam(c.req.param('id'));
    const myRole = await assertTeam(teamId, user.id, 'admin');
    const { email, role, unblock, groupIds = [], direct } = c.req.valid('json');
    if (role === 'owner' && myRole !== 'owner') throw new HTTPException(403, { message: trK("Nur Teambesitzer können Besitzer ernennen.") });
    await assertTeamGroups(teamId, groupIds);
    const [existing] = await db.select().from(schema.user).where(eq(schema.user.email, email));
    if (existing?.isAnonymous) throw new HTTPException(400, { message: trK("Gastzugänge können nicht ins Team aufgenommen werden.") });
    if (existing && (await teamRole(db, teamId, existing.id))) throw new HTTPException(409, { message: trK("{0} ist schon im Team.", existing.name) });
    const result = await db.transaction(async (tx) => {
      if (existing) {
        const [blocked] = await tx
          .select({ u: schema.teamAccessBlock.userId })
          .from(schema.teamAccessBlock)
          .where(and(eq(schema.teamAccessBlock.teamId, teamId), eq(schema.teamAccessBlock.userId, existing.id)));
        if (blocked && !unblock) {
          throw new HTTPException(409, { message: trK("Der Zugang von {0} zu diesem Team ist gesperrt. Bestätige ausdrücklich, dass die Sperre aufgehoben werden soll.", existing.name) });
        }
        if (blocked) {
          await tx.delete(schema.teamAccessBlock).where(and(eq(schema.teamAccessBlock.teamId, teamId), eq(schema.teamAccessBlock.userId, existing.id)));
          await audit(tx, { teamId, actorId: user.id, action: 'member.unblock', targetType: 'user', targetId: existing.id });
        }
      }
      // „Direkt aufnehmen“ ist eine eigene, ausdrückliche Aktion – sonst bleibt es eine Einladung, die die Person annimmt (F03)
      if (direct && !existing?.emailVerified) {
        throw new HTTPException(400, { message: trK("Direkt aufnehmen geht nur bei bestehenden Konten mit bestätigter Adresse. Schicke stattdessen eine Einladung.") });
      }
      if (direct && existing) {
        await tx.insert(schema.teamMember).values({ teamId, userId: existing.id, role, invitedBy: user.id });
        await audit(tx, { teamId, actorId: user.id, action: 'member.add', targetType: 'user', targetId: existing.id, after: { role, direct: true } });
        if (groupIds.length) await setMemberGroups(tx, teamId, existing.id, groupIds, user.id, 'add');
        return { status: 'added' as const };
      }
      const token = randomBytes(24).toString('base64url');
      const expiresAt = new Date(Date.now() + TEAM_INVITE_DAYS * 86_400_000);
      await tx
        .insert(schema.teamInvitation)
        .values({ teamId, email, role, tokenHash: hashToken(token), expiresAt, invitedBy: user.id, groupIds })
        .onConflictDoUpdate({
          target: [schema.teamInvitation.teamId, schema.teamInvitation.email],
          set: { role, tokenHash: hashToken(token), expiresAt, invitedBy: user.id, groupIds, createdAt: new Date() },
        });
      const inviteUrl = await sendTeamInvite(tx, { teamId, email, role, token, inviterName: user.name, accountExists: !!existing });
      await audit(tx, { teamId, actorId: user.id, action: 'member.invite', targetType: 'invitation', after: { email, role, groups: await groupNames(tx, groupIds) } });
      return { status: 'invited' as const, inviteUrl };
    });
    return c.json(result);
  })

  /** Einladung erneut senden: neuer Link, neue Gültigkeit; der alte Link verfällt */
  .post('/teams/:id/invitations/:invId/resend', async (c) => {
    const user = c.get('user');
    const teamId = uuidParam(c.req.param('id'));
    const myRole = await assertTeam(teamId, user.id, 'admin');
    const invId = uuidParam(c.req.param('invId'));
    const result = await db.transaction(async (tx) => {
      const [inv] = await tx.select().from(schema.teamInvitation).where(and(eq(schema.teamInvitation.teamId, teamId), eq(schema.teamInvitation.id, invId)));
      if (!inv) throw new HTTPException(404, { message: trK("Diese Einladung gibt es nicht mehr.") });
      if (inv.role === 'owner' && myRole !== 'owner') throw new HTTPException(403, { message: trK("Einladungen als Besitzer erneuert nur ein Teambesitzer.") });
      const token = randomBytes(24).toString('base64url');
      const expiresAt = new Date(Date.now() + TEAM_INVITE_DAYS * 86_400_000);
      await tx.update(schema.teamInvitation).set({ tokenHash: hashToken(token), expiresAt, invitedBy: user.id }).where(eq(schema.teamInvitation.id, invId));
      const [existing] = await tx.select({ id: schema.user.id }).from(schema.user).where(eq(schema.user.email, inv.email));
      const inviteUrl = await sendTeamInvite(tx, { teamId, email: inv.email, role: inv.role, token, inviterName: user.name, accountExists: !!existing });
      await audit(tx, { teamId, actorId: user.id, action: 'member.invite.resend', targetType: 'invitation', targetId: invId, after: { email: inv.email } });
      return { expiresAt: expiresAt.toISOString(), inviteUrl };
    });
    return c.json(result);
  })

  .delete('/teams/:id/invitations/:invId', async (c) => {
    const user = c.get('user');
    const teamId = uuidParam(c.req.param('id'));
    await assertTeam(teamId, user.id, 'admin');
    await db.transaction(async (tx) => {
      const [inv] = await tx
        .delete(schema.teamInvitation)
        .where(and(eq(schema.teamInvitation.teamId, teamId), eq(schema.teamInvitation.id, uuidParam(c.req.param('invId')))))
        .returning();
      if (inv) await audit(tx, { teamId, actorId: user.id, action: 'member.invite.revoke', targetType: 'invitation', targetId: inv.id, before: { email: inv.email } });
    });
    return c.body(null, 204);
  })

  .patch('/teams/:id/members/:userId', zValidator('json', teamMemberRoleSchema), async (c) => {
    const user = c.get('user');
    const teamId = uuidParam(c.req.param('id'));
    const target = c.req.param('userId');
    const { role } = c.req.valid('json');
    const myRole = await assertTeam(teamId, user.id, 'admin');
    await db.transaction(async (tx) => {
      await lockTeam(tx, teamId);
      const current = await teamRole(tx, teamId, target);
      if (!current) throw new HTTPException(404, { message: trK("Diese Person ist nicht im Team.") });
      // Administratoren: keine Besitzer ernennen oder herabstufen, sich selbst nicht befördern
      if (myRole !== 'owner' && (role === 'owner' || current === 'owner')) {
        throw new HTTPException(403, { message: trK("Besitzer ernennt oder ändert nur ein Teambesitzer.") });
      }
      if (current === 'owner' && role !== 'owner') {
        const owners = await ownerIds(tx, teamId);
        if (owners.length <= 1) throw new HTTPException(409, { message: trK("Ein Team braucht mindestens einen Besitzer. Ernenne zuerst eine andere Person.") });
      }
      await tx.update(schema.teamMember).set({ role }).where(and(eq(schema.teamMember.teamId, teamId), eq(schema.teamMember.userId, target)));
      await audit(tx, { teamId, actorId: user.id, action: 'member.role', targetType: 'user', targetId: target, before: { role: current }, after: { role } });
    });
    return c.json({ ok: true });
  })

  /** Gruppen einer Person setzen (Mitgliederverwaltung); Wirkung wie beim Gruppendialog */
  .put('/teams/:id/members/:userId/groups', zValidator('json', memberGroupsSchema), async (c) => {
    const user = c.get('user');
    const teamId = uuidParam(c.req.param('id'));
    const target = c.req.param('userId');
    await assertTeam(teamId, user.id, 'admin');
    const { groupIds } = c.req.valid('json');
    await assertTeamGroups(teamId, groupIds);
    const r = await db.transaction(async (tx) => {
      if (!(await teamRole(tx, teamId, target))) throw new HTTPException(404, { message: trK("Diese Person ist nicht im Team.") });
      return setMemberGroups(tx, teamId, target, groupIds, user.id, 'set');
    });
    return c.json(r);
  })

  /**
   * „Aus dem Team entfernen“ bzw. selbst verlassen (L02): Teamzugang, Gruppen, persönliche und
   * Link-Freigaben auf Boards des Teams enden. Mit `block` zusätzlich gesperrt (kein Wiederbeitritt
   * über alte Links). Allein besessene Boards müssen vorher übergeben werden (L03).
   */
  .delete('/teams/:id/members/:userId', zValidator('json', removeTeamMemberSchema.optional().default({})), async (c) => {
    const user = c.get('user');
    const teamId = uuidParam(c.req.param('id'));
    const target = c.req.param('userId');
    const self = target === user.id;
    const myRole = await assertTeam(teamId, user.id, self ? 'member' : 'admin');
    const { block } = c.req.valid('json') ?? {};
    await db.transaction(async (tx) => {
      await lockTeam(tx, teamId);
      const current = await teamRole(tx, teamId, target);
      if (!current) throw new HTTPException(404, { message: trK("Diese Person ist nicht im Team.") });
      if (!self && current === 'owner' && myRole !== 'owner') throw new HTTPException(403, { message: trK("Besitzer entfernt nur ein Teambesitzer.") });
      if (!self && current === 'admin' && myRole !== 'owner') throw new HTTPException(403, { message: trK("Administratoren entfernt nur ein Teambesitzer.") });
      if (current === 'owner' && (await ownerIds(tx, teamId)).length <= 1) {
        throw new HTTPException(409, { message: trK("Ein Team braucht mindestens einen Besitzer. Ernenne zuerst eine andere Person.") });
      }
      const sole = await soleOwnedBoards(tx, teamId, target);
      if (sole.length) {
        // Boardnamen nur, soweit die handelnde Person sie sehen darf (U03)
        const visible = [];
        for (const b of sole) if (await effectiveRole(tx, b.id, user.id)) visible.push(b);
        throw new HTTPException(409, {
          message: trK("{0} alleiniger Besitzer von {1} im Team. {2} {3} zuerst an jemand anderen{4}.", self ? trK("Du bist") : trK("Diese Person ist"), sole.length === 1 ? '1 Board' : trK("{0} Boards", sole.length), self ? trK("Übergib") : trK("Sie muss"), sole.length === 1 ? 'es' : 'sie', self ? '' : (" " + trK("übergeben – oder ein Teambesitzer sperrt sie im Notfall sofort"))),
          cause: { boards: visible, emergencyPossible: !self && myRole === 'owner' },
        });
      }
      await removeFromTeam(tx, teamId, target, user.id, !!block && !self);
      await audit(tx, { teamId, actorId: user.id, action: self ? 'member.leave' : 'member.remove', targetType: 'user', targetId: target, before: { role: current }, after: { blocked: !!block && !self } });
    });
    await signOutOrphanGuests([target]);
    return c.body(null, 204);
  })

  /* ---------- Gruppen ---------- */

  .post('/teams/:id/groups', zValidator('json', groupSchema), async (c) => {
    const user = c.get('user');
    const teamId = uuidParam(c.req.param('id'));
    await assertTeam(teamId, user.id, 'admin');
    const body = c.req.valid('json');
    const row = await db.transaction(async (tx) => {
      const [g] = await tx
        .insert(schema.teamGroup)
        .values({ teamId, name: body.name, description: body.description ?? null, color: body.color as GroupColor })
        .onConflictDoNothing()
        .returning();
      if (!g) throw new HTTPException(409, { message: trK("Eine Gruppe „{0}“ gibt es in diesem Team schon.", body.name) });
      await audit(tx, { teamId, actorId: user.id, action: 'group.create', targetType: 'group', targetId: g.id, after: { name: g.name } });
      return g;
    });
    return c.json({ id: row.id, teamId, name: row.name, description: row.description, color: row.color, memberIds: [] } satisfies TeamGroup, 201);
  })

  .patch('/groups/:id', zValidator('json', updateGroupSchema), async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const [g] = await db.select().from(schema.teamGroup).where(eq(schema.teamGroup.id, id));
    if (!g) throw new HTTPException(404);
    await assertTeam(g.teamId, user.id, 'admin');
    const body = c.req.valid('json');
    await db.transaction(async (tx) => {
      try {
        await tx
          .update(schema.teamGroup)
          .set({ ...body, color: body.color as GroupColor | undefined, updatedAt: new Date() })
          .where(eq(schema.teamGroup.id, id));
      } catch (e) {
        if ((e as { code?: string }).code === '23505') throw new HTTPException(409, { message: trK("Eine Gruppe „{0}“ gibt es in diesem Team schon.", body.name) });
        throw e;
      }
      await audit(tx, { teamId: g.teamId, actorId: user.id, action: 'group.update', targetType: 'group', targetId: id, before: { name: g.name }, after: { name: body.name ?? g.name } });
    });
    return c.json({ ok: true });
  })

  /**
   * Auswirkungen einer Gruppenlöschung vorab (L01, U03): Boards nur mit Namen, soweit die
   * betrachtende Person sie sieht; je Board, wer dadurch den Zugriff ganz verliert.
   */
  .get('/groups/:id/impact', async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const [g] = await db.select().from(schema.teamGroup).where(eq(schema.teamGroup.id, id));
    if (!g) throw new HTTPException(404);
    await assertTeam(g.teamId, user.id, 'admin');
    const [{ n } = { n: 0 }] = await db.select({ n: count() }).from(schema.groupMember).where(eq(schema.groupMember.groupId, id));
    const rows = (await db.execute(dsql`
      select b.id, b.title, gr.role, exists (select 1 from board_access a where a.board_id = b.id and a.user_id = ${user.id}) as visible
      from board_grant gr join board b on b.id = gr.board_id
      where gr.group_id = ${id} and gr.source = 'group'
      order by b.title`)) as unknown as { id: string; title: string; role: Role; visible: boolean }[];
    const visible = rows.filter((r) => r.visible);
    // Wer verliert den Zugriff ganz? Probeweise ohne die Gruppenfreigaben rechnen und zurückrollen –
    // so gilt exakt dieselbe Regel wie in der Sicht board_access (Links, Notfallsperre usw.).
    const losing = new Map<string, string[]>();
    if (visible.length && n > 0) {
      await db
        .transaction(async (tx) => {
          await tx.delete(schema.boardGrant).where(and(eq(schema.boardGrant.groupId, id), eq(schema.boardGrant.source, 'group')));
          for (const b of visible) {
            const r = (await tx.execute(dsql`
              select u.name from group_member gm join "user" u on u.id = gm.user_id
              where gm.group_id = ${id}
                and not exists (select 1 from board_access a where a.board_id = ${b.id} and a.user_id = gm.user_id)
              order by u.name`)) as unknown as { name: string }[];
            losing.set(b.id, r.map((x) => x.name));
          }
          tx.rollback();
        })
        .catch((e: unknown) => {
          if (!(e instanceof TransactionRollbackError)) throw e;
        });
    }
    const boards: GroupImpact['boards'] = visible.map((b) => ({ id: b.id, title: b.title, role: b.role, losing: losing.get(b.id) ?? [] }));
    const visibleIds = boards.map((b) => b.id);
    const [{ rules } = { rules: 0 }] = visibleIds.length
      ? ((await db.execute(dsql`
          select count(*)::int as rules from reminder_rule r
          where r.board_id in (${dsql.join(visibleIds.map((b) => dsql`${b}`), dsql`, `)})
            and exists (select 1 from jsonb_array_elements(r.stages) s where s->'recipients'->'groups' ? ${id})`)) as unknown as { rules: number }[])
      : [];
    const out: GroupImpact = { members: n, boards, hiddenBoards: rows.some((r) => !r.visible), reminderRules: rules };
    return c.json(out);
  })

  /** Gruppe löschen: entfernt ihre Mitgliedschaften und Freigaben, keine Boards oder Personen (L01) */
  .delete('/groups/:id', async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const [g] = await db.select().from(schema.teamGroup).where(eq(schema.teamGroup.id, id));
    if (!g) throw new HTTPException(404);
    await assertTeam(g.teamId, user.id, 'admin');
    const lost = await db.transaction(async (tx) => {
      const members = await tx.select({ id: schema.groupMember.userId }).from(schema.groupMember).where(eq(schema.groupMember.groupId, id));
      const grants = await tx
        .select({ boardId: schema.boardGrant.boardId })
        .from(schema.boardGrant)
        .where(and(eq(schema.boardGrant.groupId, id), eq(schema.boardGrant.source, 'group')));
      await tx.delete(schema.teamGroup).where(eq(schema.teamGroup.id, id));
      const all: string[] = [];
      for (const gr of grants) all.push(...(await cleanupLostAccess(tx, gr.boardId, members.map((m) => m.id), user.id)));
      await audit(tx, { teamId: g.teamId, actorId: user.id, action: 'group.delete', targetType: 'group', targetId: id, before: { name: g.name } });
      return all;
    });
    await signOutOrphanGuests(lost);
    return c.body(null, 204);
  })

  /** Mitglieder einer Gruppe setzen (nur Teammitglieder); wer dadurch Zugriff verliert, wird bereinigt */
  .put('/groups/:id/members', zValidator('json', groupMembersSchema), async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const [g] = await db.select().from(schema.teamGroup).where(eq(schema.teamGroup.id, id));
    if (!g) throw new HTTPException(404);
    await assertTeam(g.teamId, user.id, 'admin');
    const ids = [...new Set(c.req.valid('json').userIds)];
    if (ids.length) {
      const inTeam = await db
        .select({ id: schema.teamMember.userId })
        .from(schema.teamMember)
        .where(and(eq(schema.teamMember.teamId, g.teamId), inArray(schema.teamMember.userId, ids)));
      if (inTeam.length !== ids.length) throw new HTTPException(400, { message: trK("Gruppen enthalten nur Mitglieder dieses Teams.") });
    }
    await db.transaction(async (tx) => {
      const before = (await tx.select({ id: schema.groupMember.userId }).from(schema.groupMember).where(eq(schema.groupMember.groupId, id))).map((r) => r.id);
      const removed = before.filter((u) => !ids.includes(u));
      const added = ids.filter((u) => !before.includes(u));
      if (removed.length) await tx.delete(schema.groupMember).where(and(eq(schema.groupMember.groupId, id), inArray(schema.groupMember.userId, removed)));
      if (added.length) await tx.insert(schema.groupMember).values(added.map((userId) => ({ groupId: id, userId }))).onConflictDoNothing();
      // Betroffene Boards: Live-Abgleich und Bereinigung für alle, die Zugriff verloren haben
      const grants = await tx
        .select({ boardId: schema.boardGrant.boardId })
        .from(schema.boardGrant)
        .where(and(eq(schema.boardGrant.groupId, id), eq(schema.boardGrant.source, 'group')));
      for (const gr of grants) {
        if (removed.length) await cleanupLostAccess(tx, gr.boardId, removed, user.id);
        else if (added.length) await emitEvent(tx, { boardId: gr.boardId, type: 'members.changed', actorId: user.id });
      }
      await audit(tx, { teamId: g.teamId, actorId: user.id, action: 'group.members', targetType: 'group', targetId: id, before: { members: before }, after: { name: g.name, members: ids } });
    });
    return c.json({ ok: true });
  })

  /* ---------- Boards übernehmen ---------- */

  /**
   * Bestehende Boards ohne Team ins Team übernehmen (G02). Nur Besitzer des Boards, die Mitglied des
   * Teams sind. Alle weiteren Besitzer müssen bereits Teammitglieder sein (keine stille Herabstufung).
   * Freigaben bleiben unverändert; geprüft wird, dass sich keine effektive Rolle ändert.
   */
  .post('/teams/:id/adopt', zValidator('json', adoptBoardsSchema), async (c) => {
    const user = c.get('user');
    const teamId = uuidParam(c.req.param('id'));
    await assertTeam(teamId, user.id, 'member');
    const { boardIds } = c.req.valid('json');
    const adopted: string[] = [];
    await db.transaction(async (tx) => {
      for (const boardId of boardIds) {
        await tx.execute(dsql`select id from board where id = ${boardId} for update`);
        const [b] = await tx.select().from(schema.board).where(eq(schema.board.id, boardId));
        if (!b || (await effectiveRole(tx, boardId, user.id)) !== 'owner') throw new HTTPException(404, { message: trK("Board nicht gefunden oder du bist nicht Besitzer.") });
        if (b.teamId) throw new HTTPException(409, { message: trK("„{0}“ gehört schon zu einem Team.", b.title) });
        const owners = await tx
          .select({ id: schema.boardGrant.userId, name: schema.user.name })
          .from(schema.boardGrant)
          .innerJoin(schema.user, eq(schema.user.id, schema.boardGrant.userId))
          .where(and(eq(schema.boardGrant.boardId, boardId), eq(schema.boardGrant.source, 'user'), eq(schema.boardGrant.role, 'owner')));
        const outside = [];
        for (const o of owners) if (!(await teamRole(tx, teamId, o.id!))) outside.push(o.name);
        if (outside.length) {
          throw new HTTPException(409, {
            message: trK("„{0}“: {1} {2} Besitzer, aber nicht im Team. Lade {3} zuerst ins Team ein oder ändere die Rolle.", b.title, outside.join(', '), outside.length === 1 ? trK("ist") : 'sind', outside.length === 1 ? trK("die Person") : 'sie'),
          });
        }
        const before = await tx.select().from(schema.boardAccess).where(eq(schema.boardAccess.boardId, boardId));
        await tx.update(schema.board).set({ teamId, updatedAt: new Date() }).where(eq(schema.board.id, boardId));
        const after = await tx.select().from(schema.boardAccess).where(eq(schema.boardAccess.boardId, boardId));
        const key = (r: { userId: string; role: string }) => `${r.userId}:${r.role}`;
        if (before.map(key).sort().join() !== after.map(key).sort().join()) {
          throw new HTTPException(409, { message: trK("„{0}“: Die Übernahme würde Rechte verändern und wurde abgebrochen.", b.title) });
        }
        await audit(tx, { teamId, boardId, actorId: user.id, action: 'board.adopt', targetType: 'board', targetId: boardId, after: { title: b.title } });
        await emitEvent(tx, { boardId, type: 'board.updated', actorId: user.id });
        adopted.push(boardId);
      }
    });
    return c.json({ adopted });
  })

  /** Boardfreigaben einer Gruppe – nur Boards, die die betrachtende Person selbst sieht (U03) */
  .get('/groups/:id/boards', async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const [g] = await db.select().from(schema.teamGroup).where(eq(schema.teamGroup.id, id));
    if (!g) throw new HTTPException(404);
    await assertTeam(g.teamId, user.id, 'admin');
    const rows = (await db.execute(dsql`
      select b.id, b.title, g.role, exists (select 1 from board_access a where a.board_id = b.id and a.user_id = ${user.id}) as visible
      from board_grant g join board b on b.id = g.board_id
      where g.group_id = ${id} and g.source = 'group' and b.archived_at is null
      order by b.title`)) as unknown as { id: string; title: string; role: Role; visible: boolean }[];
    const out: GroupBoards = { boards: rows.filter((r) => r.visible).map((r) => ({ id: r.id, title: r.title, role: r.role })), hidden: rows.some((r) => !r.visible) };
    return c.json(out);
  })

  /* ---------- Externe Personen ---------- */

  /** Personen mit Zugriff auf Boards des Teams, die nicht im Team sind (registrierte Externe und Linkgäste) */
  .get('/teams/:id/externals', async (c) => {
    const user = c.get('user');
    const teamId = uuidParam(c.req.param('id'));
    await assertTeam(teamId, user.id, 'admin');
    const rows = (await db.execute(dsql`
      select u.id, u.name, u.email, u.is_anonymous as guest, count(distinct a.board_id)::int as board_count
      from board_access a
      join board b on b.id = a.board_id and b.team_id = ${teamId}
      join "user" u on u.id = a.user_id
      where not exists (select 1 from team_member tm where tm.team_id = ${teamId} and tm.user_id = a.user_id)
      group by u.id, u.name, u.email, u.is_anonymous
      order by u.name`)) as unknown as { id: string; name: string; email: string; guest: boolean; board_count: number }[];
    const out: TeamExternal[] = rows.map((r) => ({ id: r.id, name: r.name, email: r.guest ? '' : r.email, guest: r.guest, boardCount: r.board_count }));
    return c.json(out);
  })

  /** „Teamzugriff entziehen“ für externe Personen (L02): alle Freigaben auf Boards des Teams enden, optional mit Sperre */
  .post('/teams/:id/externals/:userId/revoke', zValidator('json', removeTeamMemberSchema.optional().default({})), async (c) => {
    const user = c.get('user');
    const teamId = uuidParam(c.req.param('id'));
    const target = c.req.param('userId');
    await assertTeam(teamId, user.id, 'admin');
    if (await teamRole(db, teamId, target)) throw new HTTPException(400, { message: trK("Diese Person ist Teammitglied. Entferne sie über die Mitgliederliste.") });
    const { block } = c.req.valid('json') ?? {};
    await db.transaction(async (tx) => {
      await revokeTeamBoards(tx, teamId, target, user.id);
      if (block) await tx.insert(schema.teamAccessBlock).values({ teamId, userId: target, createdBy: user.id }).onConflictDoNothing();
      await audit(tx, { teamId, actorId: user.id, action: 'external.revoke', targetType: 'user', targetId: target, after: { blocked: !!block } });
    });
    await signOutOrphanGuests([target]);
    return c.body(null, 204);
  })

  /* ---------- Notfall und Wiederherstellung (L03) ---------- */

  /**
   * Notfallsperre durch einen Teambesitzer: sofort, auch wenn die Person Boards allein besitzt.
   * Diese Boards bleiben erhalten, sind aber ohne aktiven Besitzer und schreibgeschützt, bis ein
   * Teambesitzer über die Wiederherstellung einen neuen Besitzer bestimmt.
   */
  .post('/teams/:id/members/:userId/emergency', zValidator('json', emergencyBlockSchema.optional().default({})), async (c) => {
    const user = c.get('user');
    const teamId = uuidParam(c.req.param('id'));
    const target = c.req.param('userId');
    await assertTeam(teamId, user.id, 'owner');
    if (target === user.id) throw new HTTPException(400, { message: trK("Du kannst dich nicht selbst sperren.") });
    const { reason } = c.req.valid('json') ?? {};
    const orphaned = await db.transaction(async (tx) => {
      await lockTeam(tx, teamId);
      const current = await teamRole(tx, teamId, target);
      if (!current) throw new HTTPException(404, { message: trK("Diese Person ist nicht im Team.") });
      if (current === 'owner' && (await ownerIds(tx, teamId)).length <= 1) {
        throw new HTTPException(409, { message: trK("Die letzte Besitzerin bzw. der letzte Besitzer des Teams kann nicht gesperrt werden.") });
      }
      const sole = await soleOwnedBoards(tx, teamId, target);
      if (sole.length) {
        await tx
          .update(schema.board)
          .set({ ownerMissingSince: new Date(), ownerMissingUser: target })
          .where(inArray(schema.board.id, sole.map((b) => b.id)));
      }
      await removeFromTeam(tx, teamId, target, user.id, true);
      for (const b of sole) {
        const [row] = await tx.select().from(schema.board).where(eq(schema.board.id, b.id));
        if (row) await emitEvent(tx, { boardId: b.id, type: 'board.updated', actorId: user.id, payload: boardDto(row) });
        await emitEvent(tx, { boardId: b.id, type: 'members.changed', actorId: user.id });
      }
      await audit(tx, {
        teamId,
        actorId: user.id,
        action: 'member.emergency',
        targetType: 'user',
        targetId: target,
        before: { role: current },
        after: { blocked: true, boards: sole.length, reason: reason ?? null },
      });
      return sole;
    });
    await signOutOrphanGuests([target]);
    return c.json({ ownerless: orphaned.length });
  })

  /** Boards ohne aktiven Besitzer (nur Verwaltungsdaten, keine Inhalte) */
  .get('/teams/:id/ownerless', async (c) => {
    const user = c.get('user');
    const teamId = uuidParam(c.req.param('id'));
    await assertTeam(teamId, user.id, 'owner');
    const rows = await db
      .select({ b: schema.board, formerName: schema.user.name })
      .from(schema.board)
      .leftJoin(schema.user, eq(schema.user.id, schema.board.ownerMissingUser))
      .where(and(eq(schema.board.teamId, teamId), dsql`${schema.board.ownerMissingSince} is not null`))
      .orderBy(asc(schema.board.title));
    const out: OwnerlessBoard[] = rows.map(({ b, formerName }) => ({ id: b.id, title: b.title, since: b.ownerMissingSince!.toISOString(), formerOwner: formerName }));
    return c.json(out);
  })

  /** Wiederherstellung: ein Teambesitzer bestimmt einen aktiven Besitzer (auch sich selbst); protokolliert */
  .post('/teams/:id/ownerless/:boardId/recover', zValidator('json', recoverBoardSchema), async (c) => {
    const user = c.get('user');
    const teamId = uuidParam(c.req.param('id'));
    const boardId = uuidParam(c.req.param('boardId'));
    await assertTeam(teamId, user.id, 'owner');
    const { userId: target } = c.req.valid('json');
    await db.transaction(async (tx) => {
      await tx.execute(dsql`select id from board where id = ${boardId} for update`);
      const [b] = await tx.select().from(schema.board).where(eq(schema.board.id, boardId));
      if (!b || b.teamId !== teamId || !b.ownerMissingSince) throw new HTTPException(404, { message: trK("Dieses Board wartet nicht auf eine Wiederherstellung.") });
      if (!(await teamRole(tx, teamId, target)) || (await isBlocked(tx, teamId, target))) {
        throw new HTTPException(400, { message: trK("Neuer Besitzer kann nur ein aktives Teammitglied sein.") });
      }
      await grantUser(tx, boardId, target, 'owner', user.id);
      const [row] = await tx
        .update(schema.board)
        .set({ ownerMissingSince: null, ownerMissingUser: null, updatedAt: new Date() })
        .where(eq(schema.board.id, boardId))
        .returning();
      await audit(tx, { teamId, boardId, actorId: user.id, action: 'board.recover', targetType: 'user', targetId: target, after: { title: b.title } });
      await emitEvent(tx, { boardId, type: 'board.updated', actorId: user.id, payload: boardDto(row!) });
      await emitEvent(tx, { boardId, type: 'members.changed', actorId: user.id });
      await notify(tx, { userIds: [target], type: 'invited', boardId, cardId: null, actorId: user.id, text: trK("Du bist jetzt Besitzer dieses Boards (Wiederherstellung durch die Teamverwaltung).") });
    });
    return c.json({ ok: true });
  })

  /**
   * Protokoll des Teams (Administratoren und Besitzer), seitenweise und filterbar (Paket 4):
   * `cat` Kategorie, `person` Handelnder oder Betroffener, `days` Zeitraum, `cursor` für „Mehr laden“.
   */
  .get('/teams/:id/protocol', async (c) => {
    const user = c.get('user');
    const teamId = uuidParam(c.req.param('id'));
    await assertTeam(teamId, user.id, 'admin');
    const cat = c.req.query('cat') as ProtocolCategory | undefined;
    if (cat && !PROTOCOL_CATEGORIES.includes(cat)) throw new HTTPException(400, { message: trK("Unbekannte Kategorie") });
    const person = c.req.query('person');
    const days = Number(c.req.query('days') ?? 0);
    const cursor = Number(c.req.query('cursor') ?? 0);
    const e = schema.auditEvent;
    const conds = [
      eq(e.teamId, teamId),
      // Team-Ereignisse; mit Boardbezug nur Übernahme/Übergabe/Wiederherstellung und Gruppenfreigaben (R03)
      dsql`(${e.boardId} is null or ${e.action} in (${dsql.join(TEAM_BOARD_ACTIONS.map((a) => dsql`${a}`), dsql`, `)}) or (${e.targetType} = 'group' and ${e.action} like 'grant.%'))`,
    ];
    if (cat) conds.push(inArray(e.action, PROTOCOL_ACTIONS[cat]));
    if (person) conds.push(dsql`(${e.actorId} = ${person} or (${e.targetType} = 'user' and ${e.targetId} = ${person}))`);
    if (Number.isFinite(days) && days > 0) conds.push(gt(e.createdAt, new Date(Date.now() - days * 86_400_000)));
    if (Number.isFinite(cursor) && cursor > 0) conds.push(dsql`${e.id} < ${cursor}`);
    const rows = await db
      .select({ e, actorName: schema.user.name })
      .from(e)
      .leftJoin(schema.user, eq(schema.user.id, e.actorId))
      .where(and(...conds))
      .orderBy(dsql`${e.id} desc`)
      .limit(PROTOCOL_PAGE + 1);
    const page = rows.slice(0, PROTOCOL_PAGE);

    // Namen auflösen: betroffene Personen, Mitgliederlisten von Gruppen
    const userIds = new Set<string>();
    for (const { e: x } of page) {
      if (x.targetType === 'user' && x.targetId) userIds.add(x.targetId);
      for (const side of [x.before, x.after] as Obj[]) for (const m of list(side?.members)) userIds.add(m);
    }
    const names = new Map<string, string>(
      userIds.size ? (await db.select({ id: schema.user.id, name: schema.user.name }).from(schema.user).where(inArray(schema.user.id, [...userIds]))).map((u) => [u.id, u.name]) : [],
    );
    const groupIds = [...new Set(page.filter((r) => r.e.targetType === 'group' && r.e.targetId).map((r) => r.e.targetId!))];
    const currentGroups = new Map(
      groupIds.length ? (await db.select({ id: schema.teamGroup.id, name: schema.teamGroup.name }).from(schema.teamGroup).where(inArray(schema.teamGroup.id, groupIds))).map((g) => [g.id, g.name]) : [],
    );
    const boardIds = [...new Set(page.map((r) => r.e.boardId).filter((b): b is string => !!b))];
    const visibleBoards = new Map(
      boardIds.length
        ? (
            await db
              .select({ id: schema.board.id, title: schema.board.title })
              .from(schema.boardAccess)
              .innerJoin(schema.board, eq(schema.board.id, schema.boardAccess.boardId))
              .where(and(eq(schema.boardAccess.userId, user.id), inArray(schema.boardAccess.boardId, boardIds)))
          ).map((b) => [b.id, b.title])
        : [],
    );

    const entries: ProtocolEntry[] = page.map(({ e: x, actorName }) => {
      const b = x.before as Obj;
      const a = x.after as Obj;
      const who = x.targetType === 'user' && x.targetId ? (names.get(x.targetId) ?? trK("eine gelöschte Person")) : trK("eine Person");
      const grp = str(a?.name ?? b?.name ?? (x.targetId ? currentGroups.get(x.targetId) : '') ?? '') || trK("ohne Namen");
      const title = x.boardId ? visibleBoards.get(x.boardId) : undefined;
      const board = title ? trK("das Board „{0}“", title) : trK("ein Board");
      const boardGen = title ? trK("des Boards „{0}“", title) : trK("eines Boards");
      const boardDat = title ? trK("dem Board „{0}“", title) : trK("einem Board");
      const fn = PROTOCOL_TEXT[x.action];
      const r = fn ? fn({ b, a, who, grp, board, boardGen, boardDat, names }) : { text: x.action };
      return {
        id: String(x.id),
        actorId: x.actorId,
        actorName,
        action: x.action,
        category: protocolCategory(x.action),
        targetType: x.targetType,
        targetId: x.targetId,
        targetName: x.targetType === 'user' ? who : x.targetType === 'group' ? grp : null,
        summary: r.text,
        details: r.details ?? [],
        important: IMPORTANT.has(x.action) || (x.action === 'member.remove' && !!a?.blocked),
        createdAt: x.createdAt.toISOString(),
      };
    });
    const out: ProtocolPage = { entries, nextCursor: rows.length > PROTOCOL_PAGE ? String(page[page.length - 1]!.e.id) : null };
    return c.json(out);
  });

/* ---------- Teameinladung annehmen (öffentlich bzw. mit Anmeldung) ---------- */

async function findTeamInvitation(token: string) {
  if (!token || token.length > 200) return null;
  const [row] = await db
    .select({ inv: schema.teamInvitation, teamName: schema.team.name, inviterName: schema.user.name })
    .from(schema.teamInvitation)
    .innerJoin(schema.team, eq(schema.team.id, schema.teamInvitation.teamId))
    .leftJoin(schema.user, eq(schema.user.id, schema.teamInvitation.invitedBy))
    .where(and(eq(schema.teamInvitation.tokenHash, hashToken(token)), gt(schema.teamInvitation.expiresAt, new Date())));
  return row ?? null;
}

const INVALID = trK("Der Einladungslink ist ungültig, abgelaufen oder wurde schon benutzt. Bitte lass dich erneut einladen.");

export const teamInvites = new Hono()
  .get('/team-invitations/:token', async (c) => {
    const row = await findTeamInvitation(c.req.param('token'));
    if (!row) return c.json({ error: INVALID }, 404);
    const [existing] = await db.select({ id: schema.user.id }).from(schema.user).where(eq(schema.user.email, row.inv.email));
    return c.json({
      email: row.inv.email,
      role: row.inv.role,
      teamName: row.teamName,
      inviterName: row.inviterName,
      expiresAt: row.inv.expiresAt?.toISOString() ?? null,
      accountExists: !!existing,
      // Vor der Annahme sichtbar: welche Gruppen mit dem Beitritt wirksam werden (F03)
      groups: await groupNames(db, row.inv.groupIds),
    });
  })

  .post('/team-invitations/:token/register', async (c) => {
    const body = z
      .object({ name: z.string().trim().min(1).max(100), password: z.string().min(8).max(200) })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: trK("Bitte Name und Passwort (mindestens 8 Zeichen) angeben.") }, 400);
    const row = await findTeamInvitation(c.req.param('token'));
    if (!row) return c.json({ error: INVALID }, 404);
    const [existing] = await db.select({ id: schema.user.id }).from(schema.user).where(eq(schema.user.email, row.inv.email));
    if (existing) return c.json({ error: trK("Für diese Adresse gibt es schon ein Konto. Melde dich an, um die Einladung anzunehmen.") }, 409);
    const response = await signupContext.run({ kind: 'invite', email: row.inv.email }, () =>
      auth.api.signUpEmail({
        body: { name: body.data.name, email: row.inv.email, password: body.data.password },
        headers: c.req.raw.headers,
        asResponse: true,
      }),
    );
    await registrationNotice(response, { teamId: row.inv.teamId, invitedBy: row.inv.invitedBy });
    return response;
  })

  .post('/team-invitations/:token/accept', async (c) => {
    const session = await auth.api.getSession({ headers: c.req.raw.headers });
    if (!session) throw new HTTPException(401, { message: trK("Nicht angemeldet") });
    const row = await findTeamInvitation(c.req.param('token'));
    if (!row) return c.json({ error: INVALID }, 404);
    if (session.user.email.toLowerCase() !== row.inv.email) {
      return c.json({ error: trK("Diese Einladung gilt für {0}. Du bist als {1} angemeldet.", row.inv.email, session.user.email) }, 403);
    }
    await db.update(schema.user).set({ emailVerified: true }).where(eq(schema.user.id, session.user.id));
    // Nur genau diese Einladung (F03)
    const r = await acceptTeamInvitation(session.user.id, row.inv.id);
    if (r === 'blocked') return c.json({ error: trK("Dein Zugang zu diesem Team ist gesperrt. Bitte wende dich an die Teamverwaltung.") }, 403);
    return c.json({ teamId: row.inv.teamId });
  })

  /** Offene Teameinladungen an die eigene (bestätigte) Adresse – für bestehende Konten in der App (F03) */
  .get('/me/team-invitations', async (c) => {
    const session = await auth.api.getSession({ headers: c.req.raw.headers });
    if (!session) throw new HTTPException(401, { message: trK("Nicht angemeldet") });
    if (!session.user.emailVerified || (session.user as { isAnonymous?: boolean }).isAnonymous) return c.json([]);
    const rows = await db
      .select({ inv: schema.teamInvitation, teamName: schema.team.name, inviterName: schema.user.name })
      .from(schema.teamInvitation)
      .innerJoin(schema.team, eq(schema.team.id, schema.teamInvitation.teamId))
      .leftJoin(schema.user, eq(schema.user.id, schema.teamInvitation.invitedBy))
      .where(and(eq(schema.teamInvitation.email, session.user.email.toLowerCase()), gt(schema.teamInvitation.expiresAt, new Date())))
      .orderBy(asc(schema.team.name));
    const out: MyTeamInvitation[] = [];
    for (const r of rows) {
      out.push({
        id: r.inv.id,
        teamId: r.inv.teamId,
        teamName: r.teamName,
        role: r.inv.role,
        inviterName: r.inviterName,
        expiresAt: r.inv.expiresAt?.toISOString() ?? null,
        groups: await groupNames(db, r.inv.groupIds),
      });
    }
    return c.json(out);
  })

  /** Eine Einladung aus der App heraus annehmen oder ablehnen (nur an die eigene bestätigte Adresse) */
  .post('/me/team-invitations/:id/:action{accept|decline}', async (c) => {
    const session = await auth.api.getSession({ headers: c.req.raw.headers });
    if (!session) throw new HTTPException(401, { message: trK("Nicht angemeldet") });
    const id = uuidParam(c.req.param('id'));
    const [inv] = await db.select().from(schema.teamInvitation).where(eq(schema.teamInvitation.id, id));
    if (!inv || !session.user.emailVerified || inv.email !== session.user.email.toLowerCase()) return c.json({ error: INVALID }, 404);
    if (c.req.param('action') === 'decline') {
      await db.transaction(async (tx) => {
        await tx.delete(schema.teamInvitation).where(eq(schema.teamInvitation.id, id));
        await audit(tx, { teamId: inv.teamId, actorId: session.user.id, action: 'member.invite.decline', targetType: 'invitation', targetId: id, before: { email: inv.email } });
      });
      return c.json({ ok: true });
    }
    const r = await acceptTeamInvitation(session.user.id, id);
    if (r === 'missing') return c.json({ error: INVALID }, 404);
    if (r === 'blocked') return c.json({ error: trK("Dein Zugang zu diesem Team ist gesperrt. Bitte wende dich an die Teamverwaltung.") }, 403);
    return c.json({ teamId: inv.teamId });
  });

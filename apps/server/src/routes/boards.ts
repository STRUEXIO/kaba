import { trK } from '../locale.js';
import { boardRelations } from './context.js';
import { boardParticipants } from './participants.js';
import { boardBrands, resolveBoard } from '../branding.js';
import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { HTTPException } from 'hono/http-exception';
import { and, asc, count, desc, eq, inArray, isNotNull, isNull, sql as dsql } from 'drizzle-orm';
import {
  addMemberSchema,
  byPosition,
  createBoardSchema,
  createColumnSchema,
  favoriteSchema,
  groupGrantSchema,
  keyBetween,
  keysBetween,
  labelSchema,
  moveSchema,
  PositionCollisionError,
  updateBoardSchema,
  updateColumnSchema,
  updateMemberSchema,
  transferBoardSchema,
  type BoardSharing,
  type BoardSnapshot,
  type LabelColor,
  type Member,
  type Role,
  patchOf,
  profileHeadline,
  type UserProfile,
  gateProblems,
} from '@kaba/shared';
import { assertBoard, boardRole, noGuests, requireUser, uuidParam, type AppEnv } from '../access.js';
import { accessList, accessSources, assertTeam, audit, directRole, effectiveRole, grantGroup, grantUser, revokeGroup, revokePersonal, teamRole, type PersonalScope } from '../grants.js';
import { db, schema, type Tx } from '../db/index.js';
import { assertPlacementTarget, placementFor, placementOf } from './structure.js';
import { createDefaultRules } from '../reminders.js';
import { INVITE_DAYS, upsertInvitation } from './invites.js';
import { viewsFor } from './views.js';
import { applyBoardTemplate, templateSource } from '../templates.js';
import { emitEvent, eventsAfter, lastEventId } from '../events.js';
import { guardFormDependencies } from '../forms.js';
import { boardDto, cardSummaries, columnDto, labelDto } from '../serialize.js';
import { fieldDto, notify } from '../collab.js';
import { boardRefs } from '../automation.js';
import { config } from '../config.js';
import { enqueueMail, renderMail } from '../mail.js';


/**
 * Personen mit Zugriff (effektive Rolle). Gäste sehen keine E-Mail-Adressen, Gastkonten haben keine.
 * `viaLinkId`: Zugang nur über diesen Gastlink; `external`: nicht im Team des Boards.
 */
export async function boardMembers(boardId: string, viewerIsGuest = false): Promise<Member[]> {
  const rows = (await db.execute(dsql`
    select u.id, u.name, u.email, u.image, u.profile, a.role, u.is_anonymous as guest,
      (select g.link_id from board_grant g where g.board_id = a.board_id and g.user_id = a.user_id and g.source = 'link'
        and not exists (select 1 from board_grant d where d.board_id = a.board_id and d.user_id = a.user_id and d.source = 'user')
        limit 1) as via_link_id,
      (b.team_id is not null and not exists (select 1 from team_member tm where tm.team_id = b.team_id and tm.user_id = a.user_id)) as external
    from board_access a
    join "user" u on u.id = a.user_id
    join board b on b.id = a.board_id
    where a.board_id = ${boardId}
    order by u.name`)) as unknown as {
    id: string;
    name: string;
    email: string;
    image: string | null;
    profile: Partial<UserProfile> | null;
    role: Member['role'];
    guest: boolean;
    via_link_id: string | null;
    external: boolean;
  }[];
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    email: r.guest || viewerIsGuest ? '' : r.email,
    image: r.image,
    headline: r.guest ? '' : profileHeadline(r.profile),
    role: r.role,
    guest: r.guest,
    viaLinkId: r.via_link_id,
    external: r.external,
  }));
}

/** Persönliche Zugänge einer Person entfernen (nur die gewählte Quelle, F02); ohne verbleibenden Zugriff verschwindet auch alles Persönliche (R09) */
export async function removeMember(
  tx: Tx,
  boardId: string,
  target: string,
  actorId: string | null,
  scope: PersonalScope = 'all',
  linkId?: string,
): Promise<{ lost: boolean }> {
  return revokePersonal(tx, boardId, target, actorId, scope, linkId);
}

/** Gäste ohne verbleibendes Board werden abgemeldet (das Konto bleibt für die Namen im Verlauf) */
export async function signOutOrphanGuests(userIds: string[]): Promise<void> {
  if (!userIds.length) return;
  await db.delete(schema.session).where(
    and(
      inArray(schema.session.userId, userIds),
      dsql`exists (select 1 from "user" u where u.id = ${schema.session.userId} and u.is_anonymous)`,
      dsql`not exists (select 1 from board_access m where m.user_id = ${schema.session.userId})`,
    ),
  );
}

export const boards = new Hono<AppEnv>()
  .use(requireUser)

  /** Zugängliche Boards; `?archived=1` = persönliches Archiv (nur archivierte, zugängliche Boards) */
  .get('/boards', async (c) => {
    const user = c.get('user');
    const archived = c.req.query('archived') === '1';
    const rows = await db
      .select({
        board: schema.board,
        role: schema.boardAccess.role,
        favoriteAt: schema.boardUserPref.favoriteAt,
        teamName: schema.team.name,
        inTeam: schema.teamMember.userId,
        areaName: schema.area.name,
        folderName: schema.folder.name,
        areaMember: schema.areaMember.userId,
      })
      .from(schema.boardAccess)
      .innerJoin(schema.board, eq(schema.board.id, schema.boardAccess.boardId))
      .leftJoin(schema.boardUserPref, and(eq(schema.boardUserPref.boardId, schema.board.id), eq(schema.boardUserPref.userId, user.id)))
      .leftJoin(schema.team, eq(schema.team.id, schema.board.teamId))
      .leftJoin(schema.teamMember, and(eq(schema.teamMember.teamId, schema.board.teamId), eq(schema.teamMember.userId, user.id)))
      .leftJoin(schema.area, eq(schema.area.id, schema.board.areaId))
      .leftJoin(schema.folder, eq(schema.folder.id, schema.board.folderId))
      .leftJoin(schema.areaMember, and(eq(schema.areaMember.areaId, schema.board.areaId), eq(schema.areaMember.userId, user.id)))
      .where(and(eq(schema.boardAccess.userId, user.id), archived ? isNotNull(schema.board.archivedAt) : isNull(schema.board.archivedAt)))
      .orderBy(desc(schema.board.updatedAt));
    const brands = await boardBrands(rows.map((r) => ({ id: r.board.id, teamId: r.board.teamId })));
    // Teamnamen nur für Mitglieder des Teams, Bereichs-/Ordnernamen nur für Mitglieder des Bereichs (R02)
    return c.json(
      rows.map((r) => ({
        brand: brands.get(r.board.id) ?? null,
        ...boardDto(r.board, r.role, placementOf(r.board, { areaName: r.areaName, folderName: r.folderName, member: !!r.areaMember && !!r.inTeam })),
        favorite: !!r.favoriteAt,
        teamName: r.inTeam ? r.teamName : null,
      })),
    );
  })

  /** Favorit setzen oder lösen – persönlich, am Konto gespeichert */
  .put('/boards/:id/favorite', zValidator('json', favoriteSchema), async (c) => {
    const user = c.get('user');
    const boardId = uuidParam(c.req.param('id'));
    await assertBoard(boardId, user.id, 'viewer');
    const { favorite } = c.req.valid('json');
    await db
      .insert(schema.boardUserPref)
      .values({ boardId, userId: user.id, favoriteAt: favorite ? new Date() : null })
      .onConflictDoUpdate({ target: [schema.boardUserPref.boardId, schema.boardUserPref.userId], set: { favoriteAt: favorite ? new Date() : null } });
    return c.json({ favorite });
  })

  .post('/boards', noGuests, zValidator('json', createBoardSchema), async (c) => {
    const user = c.get('user');
    const { title, templateId, withCards, areaId, folderId, setupDate } = c.req.valid('json');
    let { teamId } = c.req.valid('json');
    // Ablage im Bereich: das Board gehört zum Team des Bereichs (B01)
    if (areaId && !teamId) {
      const [a] = await db.select({ teamId: schema.area.teamId }).from(schema.area).where(eq(schema.area.id, areaId));
      teamId = a?.teamId ?? null;
    }
    // Neues Board im Team: nur für Mitglieder; es ist zunächst nur für die anlegende Person sichtbar
    if (teamId) await assertTeam(teamId, user.id, 'member');
    const [me] = await db.select({ isAdmin: schema.user.isAdmin }).from(schema.user).where(eq(schema.user.id, user.id));
    let source;
    try {
      source = await templateSource(templateId, user.id, !!me?.isAdmin);
    } catch {
      throw new HTTPException(400, { message: trK("Vorlage nicht gefunden") });
    }
    const created = await db.transaction(async (tx) => {
      // Anlage und Zuordnung gemeinsam: ein ungültiges Ziel bricht alles ab (kein unbemerkt anders abgelegtes Board)
      await assertPlacementTarget(tx, teamId ?? null, areaId ?? null, folderId ?? null, user.id);
      const [b] = await tx
        .insert(schema.board)
        .values({ title, createdBy: user.id, teamId: teamId ?? null, areaId: areaId ?? null, folderId: folderId ?? null, sourceTemplateId: source.id, sourceTemplateVersion: source.version })
        .returning();
      await grantUser(tx, b!.id, user.id, 'owner', user.id);
      await createDefaultRules(tx, b!.id, user.id);
      await applyBoardTemplate(tx, b!.id, source.data, user.id, !!withCards, { setupDate: setupDate ?? null });
      await emitEvent(tx, { boardId: b!.id, type: 'board.updated', actorId: user.id, payload: boardDto(b!) });
      return b!;
    });
    return c.json(boardDto(created, 'owner', await placementFor(db, created, user.id)), 201);
  })

  .get('/boards/:id', async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const role = await assertBoard(id, user.id, 'viewer');
    const [b] = await db.select().from(schema.board).where(eq(schema.board.id, id));
    if (!b) throw new HTTPException(404);
    const last = await lastEventId(id);
    const [cols, cards, labels, members, invites, fields] = await Promise.all([
      db.select().from(schema.column).where(eq(schema.column.boardId, id)),
      cardSummaries(db, { boardId: id }),
      db.select().from(schema.label).where(eq(schema.label.boardId, id)),
      boardMembers(id, !!user.isGuest),
      // Offene Einladungen (E-Mail-Adressen) sehen nur Mitglieder mit Konto
      user.isGuest ? Promise.resolve([]) : db.select().from(schema.invitation).where(eq(schema.invitation.boardId, id)),
      db.select().from(schema.customField).where(eq(schema.customField.boardId, id)),
    ]);
    let teamName: string | null = null;
    if (b.teamId && (await teamRole(db, b.teamId, user.id))) {
      const [t] = await db.select({ name: schema.team.name }).from(schema.team).where(eq(schema.team.id, b.teamId));
      teamName = t?.name ?? null;
    }
    const snapshot: BoardSnapshot = {
      board: { ...boardDto(b, role, await placementFor(db, b, user.id)), teamName },
      columns: cols.map(columnDto).sort(byPosition),
      cards,
      labels: labels.map(labelDto),
      fields: fields.map(fieldDto).sort(byPosition),
      members,
      invitations: invites.map((i) => ({ email: i.email, role: i.role, expiresAt: i.expiresAt?.toISOString() ?? null })),
      views: await viewsFor(id, user.id),
      cardTemplates: (await db.select().from(schema.cardTemplate).where(eq(schema.cardTemplate.boardId, id)))
        .map((t) => ({ id: t.id, boardId: t.boardId, name: t.name, data: t.data, position: t.position }))
        .sort(byPosition),
      branding: await resolveBoard(id),
      // 0.89 (K2): beschreibende Beziehungen (beide Enden im Board) und Titel archivierter Enden
      ...(await boardRelations(db, id)),
      // 0.90 (K3): Beteiligte ohne Konto nur, wenn eingeschaltet
      ...(await boardParticipants(db, id, b.participantsEnabled)),
      lastEventId: last,
    };
    return c.json(snapshot);
  })

  .patch('/boards/:id', zValidator('json', updateBoardSchema), async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    await assertBoard(id, user.id, 'owner');
    const body = c.req.valid('json');
    const b = await db.transaction(async (tx) => {
      const [row] = await tx
        .update(schema.board)
        .set({ ...body, updatedAt: new Date() })
        .where(eq(schema.board.id, id))
        .returning();
      await emitEvent(tx, { boardId: id, type: 'board.updated', actorId: user.id, payload: boardDto(row!) });
      return row!;
    });
    return c.json(boardDto(b));
  })

  .delete('/boards/:id', async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    await assertBoard(id, user.id, 'owner');
    await db.transaction(async (tx) => {
      const [row] = await tx.update(schema.board).set({ archivedAt: new Date() }).where(eq(schema.board.id, id)).returning();
      // Formulare pausieren; Wiederherstellen aktiviert sie nicht automatisch (V02)
      await tx
        .update(schema.boardForm)
        .set({ status: 'paused', pauseReason: 'board_archived', updatedAt: new Date() })
        .where(and(eq(schema.boardForm.boardId, id), eq(schema.boardForm.status, 'active')));
      await emitEvent(tx, { boardId: id, type: 'board.updated', actorId: user.id, payload: boardDto(row!) });
    });
    return c.body(null, 204);
  })

  .get('/boards/:id/events', async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    await assertBoard(id, user.id, 'viewer');
    const after = Number(c.req.query('after') ?? 0);
    const events = await eventsAfter(id, after, 501);
    if (events.length > 500) return c.json({ resync: true, events: [] });
    return c.json({ resync: false, events });
  })

  /* ---------- Spalten ---------- */

  .post('/boards/:id/columns', zValidator('json', createColumnSchema), async (c) => {
    const user = c.get('user');
    const boardId = uuidParam(c.req.param('id'));
    await assertBoard(boardId, user.id, 'editor');
    const { title } = c.req.valid('json');
    const col = await db.transaction(async (tx) => {
      const [last] = await tx
        .select({ position: schema.column.position })
        .from(schema.column)
        .where(eq(schema.column.boardId, boardId))
        .orderBy(desc(schema.column.position))
        .limit(1);
      const [row] = await tx
        .insert(schema.column)
        .values({ boardId, title, position: keyBetween(last?.position ?? null, null) })
        .returning();
      await emitEvent(tx, {
        boardId,
        type: 'column.upserted',
        actorId: user.id,
        entityId: row!.id,
        payload: columnDto(row!),
      });
      return row!;
    });
    return c.json(columnDto(col), 201);
  })

  .patch('/columns/:id', zValidator('json', updateColumnSchema), async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const [col] = await db.select().from(schema.column).where(eq(schema.column.id, id));
    if (!col) throw new HTTPException(404);
    await assertBoard(col.boardId, user.id, 'editor');
    const body = c.req.valid('json');
    // 0.81: Abfrage beim Hineinziehen – nur Felder dieses Boards; Schreibschutz nur Besitzer*innen
    if (body.entryAsk) {
      const ids = new Set((await db.select({ id: schema.customField.id, type: schema.customField.type }).from(schema.customField).where(eq(schema.customField.boardId, col.boardId))).filter((f) => f.type !== 'approval' && f.type !== 'sequence').map((f) => f.id));
      if (!body.entryAsk.fieldIds.every((f) => ids.has(f)) || !body.entryAsk.required.every((f) => body.entryAsk!.fieldIds.includes(f)))
        throw new HTTPException(400, { message: trK("Ein abgefragtes Feld gibt es nicht (oder es lässt sich nicht von Hand setzen).") });
    }
    if (body.locked !== undefined) await assertBoard(col.boardId, user.id, 'owner');
    // 0.82: Summenlimit nur für Zahlenfelder dieses Boards
    if (body.sumLimit) {
      const [lf] = await db.select({ type: schema.customField.type }).from(schema.customField).where(and(eq(schema.customField.id, body.sumLimit.fieldId), eq(schema.customField.boardId, col.boardId)));
      if (!lf || !['number', 'currency', 'formula'].includes(lf.type)) throw new HTTPException(400, { message: trK("Ein Summenlimit braucht ein Zahl-, Betrags- oder berechnetes Feld dieses Boards.") });
    }
    // 0.79: Verbindliche Regeln ändern nur Besitzer*innen (sonst könnte jede Bearbeiterin die Vier-Augen-Prüfung abschalten)
    if (body.entryGate !== undefined || body.exitGate !== undefined) {
      await assertBoard(col.boardId, user.id, 'owner');
      const refs = await boardRefs(db, col.boardId);
      for (const g of [body.entryGate, body.exitGate]) {
        const problems = g ? gateProblems(g, refs) : [];
        if (problems.length) throw new HTTPException(400, { message: problems[0] });
      }
    }
    const row = await db.transaction(async (tx) => {
      const [r] = await tx
        .update(schema.column)
        .set({ ...body, updatedAt: new Date() })
        .where(eq(schema.column.id, id))
        .returning();
      await emitEvent(tx, { boardId: col.boardId, type: 'column.upserted', actorId: user.id, entityId: id, payload: columnDto(r!) });
      return r!;
    });
    return c.json(columnDto(row));
  })

  .post('/columns/:id/move', zValidator('json', moveSchema), async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const [col] = await db.select().from(schema.column).where(eq(schema.column.id, id));
    if (!col) throw new HTTPException(404);
    await assertBoard(col.boardId, user.id, 'editor');
    const { beforeId, afterId, opId } = c.req.valid('json');
    const result = await db.transaction(async (tx) => {
      const others = (await tx.select().from(schema.column).where(eq(schema.column.boardId, col.boardId)))
        .filter((x) => x.id !== id)
        .sort(byPosition);
      const idx = insertionIndex(others, beforeId, afterId);
      const before = others[idx - 1] ?? null;
      const after = others[idx] ?? null;
      try {
        const position = keyBetween(before?.position, after?.position);
        const [r] = await tx.update(schema.column).set({ position }).where(eq(schema.column.id, id)).returning();
        await emitEvent(tx, { boardId: col.boardId, type: 'column.upserted', actorId: user.id, opId, entityId: id, payload: columnDto(r!) });
        return [r!];
      } catch (err) {
        if (!(err instanceof PositionCollisionError)) throw err;
        const ordered = [...others.slice(0, idx), col, ...others.slice(idx)];
        const keys = keysBetween(null, null, ordered.length);
        const updated = [];
        for (const [i, item] of ordered.entries()) {
          const [r] = await tx.update(schema.column).set({ position: keys[i]! }).where(eq(schema.column.id, item.id)).returning();
          updated.push(r!);
          await emitEvent(tx, { boardId: col.boardId, type: 'column.upserted', actorId: user.id, opId, entityId: r!.id, payload: columnDto(r!) });
        }
        return updated;
      }
    });
    return c.json(result.map(columnDto));
  })

  .delete('/columns/:id', async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const [col] = await db.select().from(schema.column).where(eq(schema.column.id, id));
    if (!col) throw new HTTPException(404);
    await assertBoard(col.boardId, user.id, 'editor');
    // Formulare, die hierhin einsortieren: vorher zeigen, danach als reparaturbedürftig markieren (V02)
    const afterForms = await guardFormDependencies(col.boardId, { columnId: id }, c.req.query('formulare') === 'bestaetigt', trK("Die Spalte „{0}“ wurde gelöscht.", col.title));
    const moved = await db.transaction(async (tx) => {
      await tx.execute(dsql`select id from ${schema.column} where ${schema.column.id} = ${id} for update`);
      const cards = await tx
        .select({ id: schema.card.id, archivedAt: schema.card.archivedAt })
        .from(schema.card)
        .where(eq(schema.card.columnId, id))
        .orderBy(asc(schema.card.position));
      if (cards.some((x) => !x.archivedAt)) {
        throw new HTTPException(409, { message: trK("Die Spalte enthält noch Karten. Verschiebe oder archiviere sie zuerst.") });
      }
      let target: typeof schema.column.$inferSelect | undefined;
      if (cards.length) {
        // Archivierte Karten bleiben erhalten: Sie wandern (weiter archiviert) in die Nachbarspalte
        const others = (await tx.select().from(schema.column).where(eq(schema.column.boardId, col.boardId)))
          .filter((x) => x.id !== id)
          .sort(byPosition);
        target = [...others].reverse().find((x) => x.position < col.position) ?? others[0];
        if (!target) {
          throw new HTTPException(409, {
            message: trK("Die letzte Spalte enthält archivierte Karten. Lege zuerst eine andere Spalte an."),
          });
        }
        const [last] = await tx
          .select({ position: schema.card.position })
          .from(schema.card)
          .where(eq(schema.card.columnId, target.id))
          .orderBy(desc(schema.card.position))
          .limit(1);
        const keys = keysBetween(last?.position ?? null, null, cards.length);
        for (const [i, x] of cards.entries()) {
          await tx.update(schema.card).set({ columnId: target.id, position: keys[i]!, columnEnteredAt: new Date() }).where(eq(schema.card.id, x.id));
        }
      }
      await tx.delete(schema.column).where(eq(schema.column.id, id));
      await emitEvent(tx, { boardId: col.boardId, type: 'column.deleted', actorId: user.id, entityId: id });
      return cards.length ? { archivedMoved: cards.length, to: target!.title } : null;
    });
    await afterForms();
    if (moved) return c.json(moved);
    return c.body(null, 204);
  })

  /* ---------- Labels ---------- */

  .post('/boards/:id/labels', zValidator('json', labelSchema), async (c) => {
    const user = c.get('user');
    const boardId = uuidParam(c.req.param('id'));
    await assertBoard(boardId, user.id, 'editor');
    const body = c.req.valid('json');
    const row = await db.transaction(async (tx) => {
      const [r] = await tx.insert(schema.label).values({ boardId, ...body }).returning();
      await emitEvent(tx, { boardId, type: 'label.upserted', actorId: user.id, entityId: r!.id, payload: labelDto(r!) });
      return r!;
    });
    return c.json(labelDto(row), 201);
  })

  .patch('/labels/:id', zValidator('json', patchOf(labelSchema)), async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const [l] = await db.select().from(schema.label).where(eq(schema.label.id, id));
    if (!l) throw new HTTPException(404);
    await assertBoard(l.boardId, user.id, 'editor');
    const row = await db.transaction(async (tx) => {
      const [r] = await tx.update(schema.label).set(c.req.valid('json')).where(eq(schema.label.id, id)).returning();
      await emitEvent(tx, { boardId: l.boardId, type: 'label.upserted', actorId: user.id, entityId: id, payload: labelDto(r!) });
      return r!;
    });
    return c.json(labelDto(row));
  })

  .delete('/labels/:id', async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const [l] = await db.select().from(schema.label).where(eq(schema.label.id, id));
    if (!l) throw new HTTPException(404);
    await assertBoard(l.boardId, user.id, 'editor');
    const afterForms = await guardFormDependencies(l.boardId, { labelId: id }, c.req.query('formulare') === 'bestaetigt', trK("Das Label „{0}“ wurde gelöscht.", l.name || l.color));
    await db.transaction(async (tx) => {
      await tx.delete(schema.label).where(eq(schema.label.id, id));
      await emitEvent(tx, { boardId: l.boardId, type: 'label.deleted', actorId: user.id, entityId: id });
    });
    await afterForms();
    return c.body(null, 204);
  })

  /* ---------- Mitglieder ---------- */

  .post('/boards/:id/members', zValidator('json', addMemberSchema), async (c) => {
    const user = c.get('user');
    const boardId = uuidParam(c.req.param('id'));
    await assertBoard(boardId, user.id, 'owner');
    const { email, role } = c.req.valid('json');
    const [existing] = await db.select().from(schema.user).where(eq(schema.user.email, email));
    // Nur eine bestehende DIREKTE Freigabe zählt (Zugriff über Gruppe oder Link schließt eine persönliche nicht aus, B02)
    if (existing && (await directRole(db, boardId, existing.id))) {
      // Kein stilles Umstufen über das Einladungsformular (Schutz des letzten Besitzers)
      throw new HTTPException(409, { message: trK("{0} hat schon eine persönliche Freigabe. Die Rolle änderst du in der Liste.", existing.name) });
    }
    if (role === 'owner') await assertOwnerCandidate(boardId, existing?.id ?? null);
    const result = await db.transaction(async (tx) => {
      if (existing?.emailVerified) {
        // Bestätigte Adresse: direkt hinzufügen
        await grantUser(tx, boardId, existing.id, role, user.id);
        await audit(tx, { boardId, actorId: user.id, action: 'grant.add', targetType: 'user', targetId: existing.id, after: { role } });
        await notify(tx, { userIds: [existing.id], type: 'invited', boardId, cardId: null, actorId: user.id });
        await emitEvent(tx, { boardId, type: 'members.changed', actorId: user.id });
        return { status: 'added' as const };
      }
      // Sonst Einladungslink: nur wer das Postfach hat, kommt ins Board
      const token = await upsertInvitation(tx, { boardId, email, role, invitedBy: user.id });
      const inviteUrl = `${config.publicUrl}/einladung?token=${token}`;
      const [b] = await tx.select({ title: schema.board.title }).from(schema.board).where(eq(schema.board.id, boardId));
      const title = b?.title ?? trK("einem Board");
      const mail = await renderMail({
        to: email,
        subject: trK("{0} lädt dich zu „{1}“ ein", user.name, title),
        heading: trK("Einladung zu „{0}“", title),
        lines: [
          trK("{0} möchte mit dir im Board „{1}“ zusammenarbeiten.", user.name, title),
          existing
            ? trK("Öffne den Link und melde dich mit deinem Konto an, um die Einladung anzunehmen.")
            : trK("Öffne den Link, um dein Konto anzulegen. Das Board erscheint danach automatisch."),
          trK("Der Link ist {0} Tage gültig und funktioniert nur einmal.", INVITE_DAYS),
        ],
        button: { label: existing ? trK("Einladung annehmen") : trK("Konto anlegen"), url: inviteUrl },
        footer: trK("Wenn du niemanden mit diesem Namen kennst, kannst du diese E-Mail ignorieren."),
      });
      await enqueueMail(tx, mail);
      await emitEvent(tx, { boardId, type: 'members.changed', actorId: user.id });
      return { status: 'invited' as const, inviteUrl };
    });
    return c.json(result);
  })

  .patch('/boards/:id/members/:userId', zValidator('json', updateMemberSchema), async (c) => {
    const user = c.get('user');
    const boardId = uuidParam(c.req.param('id'));
    await assertBoard(boardId, user.id, 'owner');
    const target = c.req.param('userId');
    const { role } = c.req.valid('json');
    if (role === 'owner') {
      const [t] = await db.select({ guest: schema.user.isAnonymous }).from(schema.user).where(eq(schema.user.id, target));
      if (t?.guest) throw new HTTPException(400, { message: trK("Gäste können nicht Besitzer werden – höchstens bearbeiten.") });
      await assertOwnerCandidate(boardId, target);
    }
    if (!(await boardRole(boardId, target))) throw new HTTPException(404, { message: trK("Diese Person hat keinen Zugriff auf das Board.") });
    const result = await db.transaction(async (tx) => {
      await ensureNotLastOwner(tx, boardId, target, role);
      const before = await directRole(tx, boardId, target);
      // Die Rolle gilt als persönliche Freigabe; andere Quellen (Gruppe, Link) bleiben bestehen
      await grantUser(tx, boardId, target, role, user.id);
      await audit(tx, { boardId, actorId: user.id, action: before ? 'grant.role' : 'grant.add', targetType: 'user', targetId: target, before: before ? { role: before } : null, after: { role } });
      await emitEvent(tx, { boardId, type: 'members.changed', actorId: user.id });
      return { effective: await effectiveRole(tx, boardId, target), sources: await accessSources(tx, boardId, target) };
    });
    // Herabstufung ohne Wirkung (andere Quelle gibt mehr): die Oberfläche erklärt es an der Rollenwahl (U03)
    return c.json({ ok: true, effectiveRole: result.effective, sources: result.sources });
  })

  .delete('/boards/:id/members/:userId', async (c) => {
    const user = c.get('user');
    const boardId = uuidParam(c.req.param('id'));
    const target = c.req.param('userId');
    // Jede Person darf sich selbst entfernen; andere nur Besitzer
    await assertBoard(boardId, user.id, target === user.id ? 'viewer' : 'owner');
    // Welche Quelle? `quelle=direkt` (Standard für andere), `link` (optional `link=<id>`), `alle` (Standard für sich selbst: Board verlassen)
    const q = c.req.query('quelle');
    const scope: PersonalScope = q === 'direkt' ? 'user' : q === 'link' ? 'link' : q === 'alle' ? 'all' : target === user.id ? 'all' : 'user';
    const linkId = scope === 'link' && c.req.query('link') ? uuidParam(c.req.query('link')!) : undefined;
    const res = await db.transaction(async (tx) => {
      const before = await directRole(tx, boardId, target);
      // Nur wenn die direkte Freigabe wegfällt, kann der letzte Besitzer verloren gehen (Links geben nie Besitz)
      if (scope !== 'link') await ensureNotLastOwner(tx, boardId, target, null);
      const r = await removeMember(tx, boardId, target, user.id, scope, linkId);
      await audit(tx, {
        boardId,
        actorId: user.id,
        action: 'grant.remove',
        targetType: 'user',
        targetId: target,
        before: { role: before, source: scope === 'user' ? 'direkt' : scope === 'link' ? 'link' : 'alle' },
      });
      return r;
    });
    await signOutOrphanGuests([target]);
    // Weiterhin Zugriff über eine Gruppe? Dann sagt die Oberfläche es (B02)
    const remaining = res.lost ? [] : await accessSources(db, boardId, target);
    return c.json({ removed: true, remaining });
  })

  /* ---------- Freigaben (Personen & Gruppen) ---------- */

  /** Freigabedialog: persönliche Freigaben, Gruppenfreigaben und noch nicht freigegebene Kandidaten des Teams */
  .get('/boards/:id/sharing', async (c) => {
    const user = c.get('user');
    const boardId = uuidParam(c.req.param('id'));
    await assertBoard(boardId, user.id, 'owner');
    const [b] = await db.select({ teamId: schema.board.teamId }).from(schema.board).where(eq(schema.board.id, boardId));
    const people = (await db.execute(dsql`
      with p as (
        select distinct g.user_id from board_grant g where g.board_id = ${boardId} and g.source in ('user', 'link')
      )
      select u.id, u.name, u.email, u.image, u.is_anonymous as guest,
        (select d.role from board_grant d where d.board_id = ${boardId} and d.user_id = u.id and d.source = 'user') as direct,
        (select a.role from board_access a where a.board_id = ${boardId} and a.user_id = u.id) as effective,
        (b.team_id is not null and not exists (select 1 from team_member tm where tm.team_id = b.team_id and tm.user_id = u.id)) as external,
        coalesce((select json_agg(json_build_object('id', sl.id, 'name', sl.name)) from board_grant l join share_link sl on sl.id = l.link_id
          where l.board_id = ${boardId} and l.user_id = u.id and l.source = 'link'), '[]') as links
      from p join "user" u on u.id = p.user_id
      join board b on b.id = ${boardId}
      order by u.name`)) as unknown as {
      id: string;
      name: string;
      email: string;
      image: string | null;
      guest: boolean;
      direct: Role | null;
      effective: Role | null;
      external: boolean;
      links: { id: string; name: string }[];
    }[];
    const groups = (await db.execute(dsql`
      select tg.id, tg.name, tg.color, g.role, (select count(*)::int from group_member gm where gm.group_id = tg.id) as member_count
      from board_grant g join team_group tg on tg.id = g.group_id
      where g.board_id = ${boardId} and g.source = 'group'
      order by tg.name`)) as unknown as { id: string; name: string; color: BoardSharing['groups'][number]['color']; role: Role; member_count: number }[];
    let candidates: BoardSharing['candidates'] = [];
    let teamName: string | null = null;
    if (b?.teamId) {
      const [t] = await db.select({ name: schema.team.name }).from(schema.team).where(eq(schema.team.id, b.teamId));
      teamName = t?.name ?? null;
      const withGrant = new Set(people.filter((p) => p.direct).map((p) => p.id));
      const grantedGroups = new Set(groups.map((g) => g.id));
      const members = await db
        .select({ id: schema.user.id, name: schema.user.name, email: schema.user.email })
        .from(schema.teamMember)
        .innerJoin(schema.user, eq(schema.user.id, schema.teamMember.userId))
        .where(eq(schema.teamMember.teamId, b.teamId))
        .orderBy(asc(schema.user.name));
      const allGroups = (await db.execute(dsql`
        select tg.id, tg.name, tg.color, (select count(*)::int from group_member gm where gm.group_id = tg.id) as member_count
        from team_group tg where tg.team_id = ${b.teamId} order by tg.name`)) as unknown as { id: string; name: string; color: BoardSharing['groups'][number]['color']; member_count: number }[];
      candidates = [
        ...allGroups
          .filter((g) => !grantedGroups.has(g.id))
          .map((g) => ({ kind: 'group' as const, id: g.id, name: g.name, color: g.color, detail: g.member_count === 1 ? trK("1 Mitglied") : trK("{0} Mitglieder", g.member_count) })),
        ...members.filter((m) => !withGrant.has(m.id)).map((m) => ({ kind: 'member' as const, id: m.id, name: m.name, detail: m.email })),
      ];
    }
    const out: BoardSharing = {
      teamId: b?.teamId ?? null,
      teamName,
      people: people.map((p) => ({
        id: p.id,
        name: p.name,
        email: p.guest ? '' : p.email,
        image: p.image,
        direct: p.direct,
        effective: p.effective,
        external: p.external,
        guest: p.guest,
        links: p.links,
      })),
      groups: groups.map((g) => ({ id: g.id, name: g.name, color: g.color, role: g.role, memberCount: g.member_count })),
      candidates,
    };
    return c.json(out);
  })

  /** „Tatsächlichen Zugriff anzeigen“: effektive Rolle und Quellen je Person (nur Besitzer) */
  .get('/boards/:id/access', async (c) => {
    const user = c.get('user');
    const boardId = uuidParam(c.req.param('id'));
    await assertBoard(boardId, user.id, 'owner');
    return c.json(await accessList(db, boardId));
  })

  /** Freigabe für eine Gruppe des Teams setzen oder ändern (höchstens Bearbeiter) */
  .put('/boards/:id/groups/:groupId', zValidator('json', groupGrantSchema), async (c) => {
    const user = c.get('user');
    const boardId = uuidParam(c.req.param('id'));
    const groupId = uuidParam(c.req.param('groupId'));
    await assertBoard(boardId, user.id, 'owner');
    const { role } = c.req.valid('json');
    await db.transaction(async (tx) => {
      const [g] = await tx.select({ name: schema.teamGroup.name, teamId: schema.teamGroup.teamId }).from(schema.teamGroup).where(eq(schema.teamGroup.id, groupId));
      const before = await grantGroup(tx, boardId, groupId, role, user.id);
      await audit(tx, {
        teamId: g?.teamId,
        boardId,
        actorId: user.id,
        action: before ? 'grant.role' : 'grant.add',
        targetType: 'group',
        targetId: groupId,
        before: before ? { role: before, name: g?.name } : null,
        after: { role, name: g?.name },
      });
    });
    return c.json({ ok: true });
  })

  .delete('/boards/:id/groups/:groupId', async (c) => {
    const user = c.get('user');
    const boardId = uuidParam(c.req.param('id'));
    const groupId = uuidParam(c.req.param('groupId'));
    await assertBoard(boardId, user.id, 'owner');
    const lost = await db.transaction(async (tx) => {
      const [g] = await tx.select({ name: schema.teamGroup.name, teamId: schema.teamGroup.teamId }).from(schema.teamGroup).where(eq(schema.teamGroup.id, groupId));
      const l = await revokeGroup(tx, boardId, groupId, user.id);
      await audit(tx, { teamId: g?.teamId, boardId, actorId: user.id, action: 'grant.remove', targetType: 'group', targetId: groupId, before: { name: g?.name } });
      return l;
    });
    await signOutOrphanGuests(lost);
    return c.json({ lost: lost.length });
  })

  /**
   * Besitz übergeben (L03): Die Zielperson (Teammitglied bzw. bei Boards ohne Team: Person mit Konto
   * und Zugriff) wird Besitzer, die eigene persönliche Rolle wird `myRole` – in einer Transaktion.
   */
  .post('/boards/:id/transfer', zValidator('json', transferBoardSchema), async (c) => {
    const user = c.get('user');
    const boardId = uuidParam(c.req.param('id'));
    await assertBoard(boardId, user.id, 'owner');
    const { userId: target, myRole } = c.req.valid('json');
    if (target === user.id) throw new HTTPException(400, { message: trK("Wähle eine andere Person.") });
    const [t] = await db.select({ guest: schema.user.isAnonymous, name: schema.user.name }).from(schema.user).where(eq(schema.user.id, target));
    if (!t) throw new HTTPException(404, { message: trK("Person nicht gefunden") });
    if (t.guest) throw new HTTPException(400, { message: trK("Gäste können nicht Besitzer werden.") });
    await assertOwnerCandidate(boardId, target);
    const [b] = await db.select({ teamId: schema.board.teamId }).from(schema.board).where(eq(schema.board.id, boardId));
    if (!b?.teamId && !(await boardRole(boardId, target))) {
      throw new HTTPException(400, { message: trK("Gib das Board zuerst für diese Person frei.") });
    }
    await db.transaction(async (tx) => {
      await tx.execute(dsql`select id from ${schema.board} where ${schema.board.id} = ${boardId} for update`);
      await grantUser(tx, boardId, target, 'owner', user.id);
      const before = await directRole(tx, boardId, user.id);
      if (myRole === 'none') await tx.delete(schema.boardGrant).where(and(eq(schema.boardGrant.boardId, boardId), eq(schema.boardGrant.userId, user.id), eq(schema.boardGrant.source, 'user')));
      else await grantUser(tx, boardId, user.id, myRole, user.id);
      await audit(tx, { teamId: b?.teamId, boardId, actorId: user.id, action: 'board.transfer', targetType: 'user', targetId: target, before: { role: before }, after: { myRole } });
      await notify(tx, { userIds: [target], type: 'invited', boardId, cardId: null, actorId: user.id, text: trK("Du bist jetzt Besitzer dieses Boards.") });
      await emitEvent(tx, { boardId, type: 'members.changed', actorId: user.id });
    });
    return c.json({ ok: true });
  })

  .delete('/boards/:id/invitations', zValidator('json', addMemberSchema.pick({ email: true })), async (c) => {
    const user = c.get('user');
    const boardId = uuidParam(c.req.param('id'));
    await assertBoard(boardId, user.id, 'owner');
    const { email } = c.req.valid('json');
    await db.transaction(async (tx) => {
      await tx
        .delete(schema.invitation)
        .where(and(eq(schema.invitation.boardId, boardId), eq(schema.invitation.email, email)));
      await emitEvent(tx, { boardId, type: 'members.changed', actorId: user.id });
    });
    return c.body(null, 204);
  });

/**
 * Board braucht immer einen Besitzer. Sperrt die Board-Zeile, damit zwei gleichzeitige
 * Herabstufungen nicht beide „es gibt ja noch einen anderen“ sehen.
 */
async function ensureNotLastOwner(tx: Tx, boardId: string, userId: string, newRole: string | null) {
  await tx.execute(dsql`select id from ${schema.board} where ${schema.board.id} = ${boardId} for update`);
  if (newRole === 'owner') return;
  const owners = await tx
    .select({ userId: schema.boardAccess.userId })
    .from(schema.boardAccess)
    .where(and(eq(schema.boardAccess.boardId, boardId), eq(schema.boardAccess.role, 'owner')));
  if (owners.length === 1 && owners[0]!.userId === userId) {
    throw new HTTPException(409, { message: trK("Ein Board braucht mindestens einen Besitzer.") });
  }
}

/** Besitzer eines Team-Boards können nur Mitglieder dieses Teams werden (B01) */
async function assertOwnerCandidate(boardId: string, userId: string | null) {
  const [b] = await db.select({ teamId: schema.board.teamId }).from(schema.board).where(eq(schema.board.id, boardId));
  if (!b?.teamId) return;
  if (!userId || !(await teamRole(db, b.teamId, userId))) {
    throw new HTTPException(400, { message: trK("Besitzer können nur Mitglieder des Teams werden. Externe Personen erhalten höchstens „Bearbeiter“.") });
  }
}

/**
 * Einfügeindex in einer sortierten Liste (ohne das bewegte Element).
 * afterId = Element, das danach folgen soll; beforeId = Element davor.
 * Unbekannte Nachbarn (veralteter Client) → ans Ende.
 */
export function insertionIndex<T extends { id: string }>(list: T[], beforeId: string | null, afterId: string | null): number {
  if (afterId) {
    const i = list.findIndex((x) => x.id === afterId);
    if (i >= 0) return i;
  }
  if (beforeId) {
    const i = list.findIndex((x) => x.id === beforeId);
    if (i >= 0) return i + 1;
  }
  return list.length;
}

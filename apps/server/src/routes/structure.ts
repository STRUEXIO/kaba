import { trK } from '../locale.js';
/*
 * Boardstruktur: Bereiche und Ordner (Entwicklerbericht „Boards sinnvoll organisieren“).
 *
 * Ablage und Zugriff bleiben getrennt (R01): Bereichsmitgliedschaft zeigt nur die Struktur, Boards
 * öffnen weiterhin nur Freigaben (board_access). Listen, Zähler und Pfade werden immer nach BEIDEN
 * Sichtbarkeiten gefiltert – nie Namen oder Zahlen nicht zugänglicher Boards ausliefern (B03, A07).
 */
import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { HTTPException } from 'hono/http-exception';
import { and, asc, eq, sql as dsql } from 'drizzle-orm';
import {
  areaMemberSchema,
  areaSchema,
  folderSchema,
  placementSchema,
  updateAreaSchema,
  type AreaMember,
  type AreaRole,
  type BoardPlacement,
  type Navigation,
  type NavArea,
} from '@kaba/shared';
import { assertBoard, noGuests, requireUser, uuidParam, type AppEnv } from '../access.js';
import { db, schema, type Tx } from '../db/index.js';
import { emitEvent } from '../events.js';
import { assertTeam, audit, teamRole } from '../grants.js';
import { boardDto } from '../serialize.js';

type Q = Tx | typeof db;

export async function areaRole(q: Q, areaId: string, userId: string): Promise<AreaRole | null> {
  const [m] = await q
    .select({ role: schema.areaMember.role })
    .from(schema.areaMember)
    .where(and(eq(schema.areaMember.areaId, areaId), eq(schema.areaMember.userId, userId)));
  return m?.role ?? null;
}

/** 404 für Nichtmitglieder (Struktur ist nicht erratbar), 403 ohne Verwaltungsrecht */
async function assertArea(q: Q, areaId: string, userId: string, min: AreaRole) {
  const [a] = await q.select().from(schema.area).where(eq(schema.area.id, areaId));
  const role = a ? await areaRole(q, areaId, userId) : null;
  if (!a || !role) throw new HTTPException(404, { message: trK("Bereich nicht gefunden") });
  if (min === 'manager' && role !== 'manager') throw new HTTPException(403, { message: trK("Das dürfen nur Verwalter des Bereichs.") });
  return { area: a, role };
}

const lockArea = (tx: Tx, areaId: string) => tx.execute(dsql`select id from area where id = ${areaId} for update`);

/** Ablage eines Boards aus Sicht einer Person: Pfad nur bei Mitgliedschaft im Bereich (R02) */
export function placementOf(
  b: { areaId: string | null; folderId: string | null; placementVersion: number },
  visible: { areaName: string | null; folderName: string | null; member: boolean },
): BoardPlacement {
  if (!b.areaId) return { kind: 'none', areaId: null, areaName: null, folderId: null, folderName: null, version: b.placementVersion };
  if (!visible.member) return { kind: 'hidden', areaId: null, areaName: null, folderId: null, folderName: null, version: b.placementVersion };
  return { kind: 'visible', areaId: b.areaId, areaName: visible.areaName, folderId: b.folderId, folderName: visible.folderName, version: b.placementVersion };
}

/** Pfad eines Boards für eine Person laden (Board-Stand, nach dem Verschieben) */
export async function placementFor(q: Q, b: typeof schema.board.$inferSelect, userId: string): Promise<BoardPlacement> {
  if (!b.areaId) return placementOf(b, { areaName: null, folderName: null, member: false });
  const [row] = (await q.execute(dsql`
    select a.name as area_name, f.name as folder_name,
      exists (select 1 from area_member m where m.area_id = a.id and m.user_id = ${userId}) as member
    from area a left join folder f on f.id = ${b.folderId}
    where a.id = ${b.areaId}`)) as unknown as { area_name: string; folder_name: string | null; member: boolean }[];
  return placementOf(b, { areaName: row?.area_name ?? null, folderName: row?.folder_name ?? null, member: !!row?.member });
}

/**
 * Ziel einer Ablage prüfen (B01, R01, A02): Bereich im Team des Boards, Person ist Mitglied des
 * Bereichs, Ordner gehört zum Bereich. Sperrt den Bereich gegen gleichzeitiges Entfernen (A08).
 */
export async function assertPlacementTarget(tx: Tx, teamId: string | null, areaId: string | null, folderId: string | null, userId: string): Promise<void> {
  if (!areaId) {
    if (folderId) throw new HTTPException(400, { message: trK("Ein Ordner liegt immer in einem Bereich.") });
    return;
  }
  await lockArea(tx, areaId);
  const [a] = await tx.select().from(schema.area).where(eq(schema.area.id, areaId));
  if (!a || !(await areaRole(tx, areaId, userId))) throw new HTTPException(404, { message: trK("Diesen Bereich gibt es nicht (mehr) oder du gehörst nicht dazu.") });
  if (a.teamId !== teamId) {
    throw new HTTPException(400, { message: teamId ? trK("Der Bereich gehört zu einem anderen Team als das Board.") : trK("Nur Boards eines Teams lassen sich in Bereiche einsortieren. Übernimm das Board zuerst ins Team.") });
  }
  if (folderId) {
    const [f] = await tx.select().from(schema.folder).where(eq(schema.folder.id, folderId));
    if (!f || f.areaId !== areaId) throw new HTTPException(404, { message: trK("Diesen Ordner gibt es in dem Bereich nicht (mehr).") });
  }
}

/** Ist der Bereich bzw. Ordner leer – auch an archivierten und für die Person unsichtbaren Boards (M02)? */
async function hasBoards(tx: Tx, where: { areaId?: string; folderId?: string }): Promise<boolean> {
  const rows = await tx
    .select({ id: schema.board.id })
    .from(schema.board)
    .where(where.folderId ? eq(schema.board.folderId, where.folderId) : eq(schema.board.areaId, where.areaId!))
    .limit(1);
  return rows.length > 0;
}

async function managerCount(tx: Tx, areaId: string): Promise<number> {
  const rows = await tx
    .select({ u: schema.areaMember.userId })
    .from(schema.areaMember)
    .where(and(eq(schema.areaMember.areaId, areaId), eq(schema.areaMember.role, 'manager')));
  return rows.length;
}

/** Strukturänderung: betroffene Personen laden die Navigation neu (personenbezogen, nicht global) */
async function notifyStructure(tx: Tx, areaId: string, extraUserIds: string[] = []) {
  const members = await tx.select({ id: schema.areaMember.userId }).from(schema.areaMember).where(eq(schema.areaMember.areaId, areaId));
  const ids = [...new Set([...members.map((m) => m.id), ...extraUserIds])];
  for (const id of ids) await tx.execute(dsql`select pg_notify('kaba_struct', ${id})`);
}

export const structure = new Hono<AppEnv>()
  .use(requireUser)

  /** Navigation: eigene Bereiche mit Ordnern und Zählern nur sichtbarer, aktiver Boards */
  .get('/nav', async (c) => {
    const user = c.get('user');
    if (user.isGuest) return c.json({ areas: [], teams: [] } satisfies Navigation);
    const areas = (await db.execute(dsql`
      select a.id, a.team_id, t.name as team_name, a.name, a.description, a.icon, a.color, a.version, m.role,
        (select count(*)::int from board b join board_access x on x.board_id = b.id and x.user_id = ${user.id}
          where b.area_id = a.id and b.folder_id is null and b.archived_at is null) as board_count
      from area_member m
      join area a on a.id = m.area_id
      join team t on t.id = a.team_id
      join team_member tm on tm.team_id = a.team_id and tm.user_id = m.user_id
      where m.user_id = ${user.id}
      order by lower(a.name), t.name`)) as unknown as {
      id: string;
      team_id: string;
      team_name: string;
      icon: import('@kaba/shared').SymbolId | null;
      color: string | null;
      name: string;
      description: string | null;
      version: number;
      role: AreaRole;
      board_count: number;
    }[];
    const folders = areas.length
      ? ((await db.execute(dsql`
          select f.id, f.area_id, f.name,
            (select count(*)::int from board b join board_access x on x.board_id = b.id and x.user_id = ${user.id}
              where b.folder_id = f.id and b.archived_at is null) as board_count
          from folder f
          where f.area_id in (select area_id from area_member where user_id = ${user.id})
          order by lower(f.name)`)) as unknown as { id: string; area_id: string; name: string; board_count: number }[])
      : [];
    const teams = await db
      .select({ id: schema.team.id, name: schema.team.name })
      .from(schema.teamMember)
      .innerJoin(schema.team, eq(schema.team.id, schema.teamMember.teamId))
      .where(eq(schema.teamMember.userId, user.id))
      .orderBy(asc(schema.team.name));
    const out: Navigation = {
      areas: areas.map(
        (a): NavArea => ({
          id: a.id,
          teamId: a.team_id,
          teamName: a.team_name,
          name: a.name,
          description: a.description, icon: a.icon, color: a.color,
          myRole: a.role,
          canManage: a.role === 'manager',
          boardCount: a.board_count,
          version: a.version,
          folders: folders.filter((f) => f.area_id === a.id).map((f) => ({ id: f.id, name: f.name, boardCount: f.board_count })),
        }),
      ),
      teams,
    };
    return c.json(out);
  })

  /* ---------- Bereiche ---------- */

  /** Neuer Bereich im Team: jedes Teammitglied mit Konto; wird erster Verwalter (B01) */
  .post('/teams/:id/areas', noGuests, zValidator('json', areaSchema), async (c) => {
    const user = c.get('user');
    const teamId = uuidParam(c.req.param('id'));
    await assertTeam(teamId, user.id, 'member');
    const { name, description, icon, color } = c.req.valid('json');
    const a = await db.transaction(async (tx) => {
      const [row] = await tx.insert(schema.area).values({ teamId, name, icon, color, description: description ?? null, createdBy: user.id }).returning();
      await tx.insert(schema.areaMember).values({ areaId: row!.id, userId: user.id, role: 'manager' });
      await audit(tx, { teamId, actorId: user.id, action: 'area.create', targetType: 'area', targetId: row!.id, after: { name } });
      await notifyStructure(tx, row!.id);
      return row!;
    });
    return c.json({ id: a.id, name: a.name }, 201);
  })

  .patch('/areas/:id', zValidator('json', updateAreaSchema), async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const body = c.req.valid('json');
    await db.transaction(async (tx) => {
      const { area } = await assertArea(tx, id, user.id, 'manager');
      await tx
        .update(schema.area)
        .set({ ...body, updatedAt: new Date(), version: area.version + 1 })
        .where(eq(schema.area.id, id));
      await audit(tx, { teamId: area.teamId, actorId: user.id, action: 'area.update', targetType: 'area', targetId: id, before: { name: area.name }, after: { name: body.name ?? area.name } });
      await notifyStructure(tx, id);
    });
    return c.json({ ok: true });
  })

  /** Bereich entfernen: nur ohne Ordner und ohne Boards – auch archivierte und unsichtbare zählen (M02) */
  .delete('/areas/:id', async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    await db.transaction(async (tx) => {
      const { area } = await assertArea(tx, id, user.id, 'manager');
      await lockArea(tx, id);
      const [f] = await tx.select({ id: schema.folder.id }).from(schema.folder).where(eq(schema.folder.areaId, id)).limit(1);
      if (f || (await hasBoards(tx, { areaId: id }))) {
        // Keine Namen oder Zahlen nennen – auch nicht sichtbare Boards zählen
        throw new HTTPException(409, { message: trK("Der Bereich ist nicht leer. Entferne zuerst alle Ordner; Boards müssen ihre Besitzer verschieben.") });
      }
      await notifyStructure(tx, id);
      await tx.delete(schema.area).where(eq(schema.area.id, id));
      await audit(tx, { teamId: area.teamId, actorId: user.id, action: 'area.delete', targetType: 'area', targetId: id, before: { name: area.name } });
    });
    return c.body(null, 204);
  })

  /* ---------- Mitglieder eines Bereichs (nur Struktur, R03) ---------- */

  .get('/areas/:id/members', async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    await assertArea(db, id, user.id, 'member');
    const rows = await db
      .select({ u: schema.user, role: schema.areaMember.role })
      .from(schema.areaMember)
      .innerJoin(schema.user, eq(schema.user.id, schema.areaMember.userId))
      .where(eq(schema.areaMember.areaId, id))
      .orderBy(asc(schema.user.name));
    return c.json(rows.map(({ u, role }): AreaMember => ({ id: u.id, name: u.name, email: u.email, image: u.image, role })));
  })

  /** Mitglied aufnehmen oder Rolle ändern (Verwalter; nur Teammitglieder) */
  .put('/areas/:id/members/:userId', zValidator('json', areaMemberSchema), async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const target = c.req.param('userId');
    const { role } = c.req.valid('json');
    await db.transaction(async (tx) => {
      const { area } = await assertArea(tx, id, user.id, 'manager');
      await lockArea(tx, id);
      if (!(await teamRole(tx, area.teamId, target))) throw new HTTPException(400, { message: trK("Bereichsmitglieder müssen zum Team gehören.") });
      const before = await areaRole(tx, id, target);
      if (before === 'manager' && role !== 'manager' && (await managerCount(tx, id)) <= 1) {
        throw new HTTPException(409, { message: trK("Ein Bereich braucht mindestens einen Verwalter.") });
      }
      await tx
        .insert(schema.areaMember)
        .values({ areaId: id, userId: target, role })
        .onConflictDoUpdate({ target: [schema.areaMember.areaId, schema.areaMember.userId], set: { role } });
      await audit(tx, { teamId: area.teamId, actorId: user.id, action: before ? 'area.member.role' : 'area.member.add', targetType: 'user', targetId: target, before: before ? { role: before } : null, after: { role, area: area.name } });
      await notifyStructure(tx, id, [target]);
    });
    return c.json({ ok: true });
  })

  /** Entfernen bzw. selbst verlassen: Boardfreigaben bleiben bestehen (R01) */
  .delete('/areas/:id/members/:userId', async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const target = c.req.param('userId');
    await db.transaction(async (tx) => {
      const { area } = await assertArea(tx, id, user.id, target === user.id ? 'member' : 'manager');
      await lockArea(tx, id);
      const before = await areaRole(tx, id, target);
      if (!before) throw new HTTPException(404, { message: trK("Diese Person gehört nicht zum Bereich.") });
      if (before === 'manager' && (await managerCount(tx, id)) <= 1) {
        throw new HTTPException(409, { message: trK("Ein Bereich braucht mindestens einen Verwalter. Ernenne zuerst eine andere Person.") });
      }
      await notifyStructure(tx, id);
      await tx.delete(schema.areaMember).where(and(eq(schema.areaMember.areaId, id), eq(schema.areaMember.userId, target)));
      await audit(tx, { teamId: area.teamId, actorId: user.id, action: target === user.id ? 'area.member.leave' : 'area.member.remove', targetType: 'user', targetId: target, before: { role: before, area: area.name } });
    });
    return c.body(null, 204);
  })

  /** Teambesitzer übernehmen die Verwaltung eines Bereichs ohne Verwalter (z. B. nach Austritten) */
  .get('/teams/:id/areas/unmanaged', async (c) => {
    const user = c.get('user');
    const teamId = uuidParam(c.req.param('id'));
    await assertTeam(teamId, user.id, 'owner');
    const rows = (await db.execute(dsql`
      select a.id, a.name from area a
      where a.team_id = ${teamId}
        and not exists (select 1 from area_member m join team_member tm on tm.team_id = a.team_id and tm.user_id = m.user_id
          where m.area_id = a.id and m.role = 'manager')
      order by lower(a.name)`)) as unknown as { id: string; name: string }[];
    return c.json(rows);
  })

  .post('/areas/:id/claim', async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    await db.transaction(async (tx) => {
      const [a] = await tx.select().from(schema.area).where(eq(schema.area.id, id));
      if (!a) throw new HTTPException(404);
      await assertTeam(a.teamId, user.id, 'owner', tx);
      await lockArea(tx, id);
      if ((await managerCount(tx, id)) > 0) throw new HTTPException(409, { message: trK("Der Bereich hat schon einen Verwalter.") });
      await tx
        .insert(schema.areaMember)
        .values({ areaId: id, userId: user.id, role: 'manager' })
        .onConflictDoUpdate({ target: [schema.areaMember.areaId, schema.areaMember.userId], set: { role: 'manager' } });
      await audit(tx, { teamId: a.teamId, actorId: user.id, action: 'area.claim', targetType: 'area', targetId: id, after: { area: a.name } });
      await notifyStructure(tx, id);
    });
    return c.json({ ok: true });
  })

  /* ---------- Ordner (eine Ebene) ---------- */

  .post('/areas/:id/folders', zValidator('json', folderSchema), async (c) => {
    const user = c.get('user');
    const areaId = uuidParam(c.req.param('id'));
    const { name } = c.req.valid('json');
    const f = await db.transaction(async (tx) => {
      const { area } = await assertArea(tx, areaId, user.id, 'manager');
      await lockArea(tx, areaId);
      const [row] = await tx.insert(schema.folder).values({ areaId, name }).onConflictDoNothing().returning();
      if (!row) throw new HTTPException(409, { message: trK("Einen Ordner „{0}“ gibt es in diesem Bereich schon.", name) });
      await audit(tx, { teamId: area.teamId, actorId: user.id, action: 'folder.create', targetType: 'folder', targetId: row.id, after: { name, area: area.name } });
      await notifyStructure(tx, areaId);
      return row;
    });
    return c.json({ id: f.id, name: f.name }, 201);
  })

  .patch('/folders/:id', zValidator('json', folderSchema), async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const { name } = c.req.valid('json');
    await db.transaction(async (tx) => {
      const [f] = await tx.select().from(schema.folder).where(eq(schema.folder.id, id));
      if (!f) throw new HTTPException(404);
      const { area } = await assertArea(tx, f.areaId, user.id, 'manager');
      try {
        await tx.update(schema.folder).set({ name, updatedAt: new Date(), version: f.version + 1 }).where(eq(schema.folder.id, id));
      } catch (e) {
        if ((e as { code?: string }).code === '23505') throw new HTTPException(409, { message: trK("Einen Ordner „{0}“ gibt es in diesem Bereich schon.", name) });
        throw e;
      }
      await audit(tx, { teamId: area.teamId, actorId: user.id, action: 'folder.update', targetType: 'folder', targetId: id, before: { name: f.name }, after: { name } });
      await notifyStructure(tx, f.areaId);
    });
    return c.json({ ok: true });
  })

  .delete('/folders/:id', async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    await db.transaction(async (tx) => {
      const [f] = await tx.select().from(schema.folder).where(eq(schema.folder.id, id));
      if (!f) throw new HTTPException(404);
      const { area } = await assertArea(tx, f.areaId, user.id, 'manager');
      await lockArea(tx, f.areaId);
      if (await hasBoards(tx, { folderId: id })) {
        throw new HTTPException(409, { message: trK("Der Ordner ist nicht leer. Boards müssen zuerst von ihren Besitzern verschoben werden.") });
      }
      await tx.delete(schema.folder).where(eq(schema.folder.id, id));
      await audit(tx, { teamId: area.teamId, actorId: user.id, action: 'folder.delete', targetType: 'folder', targetId: id, before: { name: f.name } });
      await notifyStructure(tx, f.areaId);
    });
    return c.body(null, 204);
  })

  /* ---------- Board verschieben (B02, D02) ---------- */

  /**
   * Ablage ändern: Boardbesitz, Mitgliedschaft im Zielbereich und erwartete Version prüfen.
   * Rückgängig nutzt dieselbe Operation; eine zwischenzeitliche Änderung ergibt 409 statt
   * stillem Überschreiben. Zugriffsrechte bleiben unverändert.
   */
  .put('/boards/:id/placement', zValidator('json', placementSchema), async (c) => {
    const user = c.get('user');
    const boardId = uuidParam(c.req.param('id'));
    await assertBoard(boardId, user.id, 'owner');
    const { areaId, folderId, expectedVersion } = c.req.valid('json');
    const result = await db.transaction(async (tx) => {
      await tx.execute(dsql`select id from board where id = ${boardId} for update`);
      const [b] = await tx.select().from(schema.board).where(eq(schema.board.id, boardId));
      if (!b) throw new HTTPException(404);
      if (b.placementVersion !== expectedVersion) {
        throw new HTTPException(409, { message: trK("Das Board wurde inzwischen an einen anderen Ort verschoben. Bitte wähle das Ziel erneut.") });
      }
      await assertPlacementTarget(tx, b.teamId, areaId, folderId, user.id);
      const [row] = await tx
        .update(schema.board)
        .set({ areaId, folderId, placementVersion: b.placementVersion + 1 })
        .where(eq(schema.board.id, boardId))
        .returning();
      if (b.teamId) {
        await audit(tx, {
          teamId: b.teamId,
          boardId,
          actorId: user.id,
          action: 'board.place',
          targetType: 'board',
          targetId: boardId,
          before: { areaId: b.areaId, folderId: b.folderId },
          after: { areaId, folderId },
        });
      }
      // Boardmitglieder: neu laden (der Pfad ist personenbezogen und steht nicht im Ereignis)
      await emitEvent(tx, { boardId, type: 'board.updated', actorId: user.id, payload: boardDto(row!) });
      for (const a of new Set([b.areaId, areaId].filter((x): x is string => !!x))) await notifyStructure(tx, a);
      return row!;
    });
    return c.json(boardDto(result, 'owner', await placementFor(db, result, user.id)));
  })

  /* ---------- Archiv (M03) ---------- */

  /** Wiederherstellen: dasselbe Board mit ID, Ablage, Freigaben und Favoriten */
  .post('/boards/:id/restore', async (c) => {
    const user = c.get('user');
    const boardId = uuidParam(c.req.param('id'));
    await assertBoard(boardId, user.id, 'owner');
    const row = await db.transaction(async (tx) => {
      const [r] = await tx.update(schema.board).set({ archivedAt: null, updatedAt: new Date() }).where(eq(schema.board.id, boardId)).returning();
      await emitEvent(tx, { boardId, type: 'board.updated', actorId: user.id, payload: boardDto(r!) });
      if (r!.areaId) await notifyStructure(tx, r!.areaId);
      return r!;
    });
    return c.json(boardDto(row, 'owner', await placementFor(db, row, user.id)));
  });

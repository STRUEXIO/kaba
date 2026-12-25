import { trK } from '../locale.js';
/*
 * Übersichten (0.36/0.37): Konfiguration lesen, anlegen, ändern (mit expectedVersion), kopieren, löschen;
 * Daten der Bausteine gebündelt und vollständige Trefferlisten seitenweise.
 *
 * Drei Einsatzorte: persönlich (nur die eigene Person), Team (lesen: Mitglieder, ändern: Administration),
 * Board (lesen: alle mit Zugriff, ändern: Besitzer). Eine gemeinsame Konfiguration gewährt nie
 * Boardrechte: Daten kommen immer aus `board_access` der betrachtenden Person, und Board-IDs in einer
 * gemeinsamen Konfiguration werden vor der Ausgabe auf die Boards dieser Person beschränkt.
 */
import { randomBytes } from 'node:crypto';
import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { HTTPException } from 'hono/http-exception';
import { and, asc, eq, inArray, or, sql as dsql } from 'drizzle-orm';
import {
  boardDashboardConfig,
  createDashboardSchema,
  dashboardDataSchema,
  dashboardFromTemplate,
  dashboardItemsSchema,
  dashboardMetricItemsSchema,
  dashboardCalendarSchema,
  dashboardGroupItemsSchema,
  dashboardPrefsSchema,
  saveDashboardSchema,
  teamRoleAtLeast,
  DASHBOARD_TEMPLATES,
  type DashBoards,
  type Dashboard,
  type DashboardListItem,
  type DashboardPrefs,
  type DashFilter,
  type Widget,
} from '@kaba/shared';
import { boardRole, noGuests, requireUser, uuidParam, type AppEnv } from '../access.js';
import { readableBoards } from '../cardQuery.js';
import { db, schema, type Tx } from '../db/index.js';
import { calendarFor, dashboardData, dashboardItems, groupItems, metricItems, SourceProblem } from '../dashboard.js';
import { fieldDto } from '../collab.js';
import { assertTeam, teamRole } from '../grants.js';

const MAX_PERSONAL = 20;
const MAX_TEAM = 20;
export const newWidgetId = () => randomBytes(9).toString('base64url');

type Row = typeof schema.dashboard.$inferSelect;
type Q = Tx | typeof db;
const NOT_FOUND = trK("Diese Übersicht gibt es nicht (mehr).");

/** Lese- und Änderungsrecht an einer Übersicht – getrennt von Kartenrechten (T01) */
async function rightsOf(q: Q, d: Row, userId: string): Promise<{ read: boolean; edit: boolean }> {
  if (d.scope === 'personal') return { read: d.ownerId === userId, edit: d.ownerId === userId };
  if (d.scope === 'team') {
    const role = await teamRole(q, d.teamId!, userId);
    return { read: !!role, edit: !!role && teamRoleAtLeast(role, 'admin') };
  }
  const role = await boardRole(d.boardId!, userId);
  return { read: !!role, edit: role === 'owner' };
}

export async function loadDashboard(q: Q, id: string, userId: string, need: 'read' | 'edit', lock = false) {
  const [d] = lock
    ? await q.select().from(schema.dashboard).where(eq(schema.dashboard.id, id)).for('update')
    : await q.select().from(schema.dashboard).where(eq(schema.dashboard.id, id));
  const r = d ? await rightsOf(q, d, userId) : { read: false, edit: false };
  if (!d || !r.read) throw new HTTPException(404, { message: NOT_FOUND });
  if (need === 'edit' && !r.edit) throw new HTTPException(403, { message: d.scope === 'team' ? trK("Gemeinsame Übersichten ändert die Teamadministration.") : trK("Die Boardübersicht ändern die Besitzer des Boards.") });
  return { d, edit: r.edit };
}

/** Board-IDs einer gemeinsamen Konfiguration auf die Boards der betrachtenden Person beschränken – keine Namen oder Anzahl fremder Boards */
export async function visibleConfig(d: Row, userId: string): Promise<{ filter: DashFilter; widgets: Widget[] }> {
  if (d.scope === 'board') {
    const only: DashBoards = { mode: 'selected', ids: [d.boardId!] };
    return { filter: { ...d.filter, boards: only }, widgets: d.widgets.map((w) => ({ ...w, filter: Object.fromEntries(Object.entries(w.filter).filter(([k]) => k !== 'boards')) }) as Widget) };
  }
  if (d.scope === 'personal') return { filter: d.filter, widgets: d.widgets };
  const ids = new Set<string>();
  const collect = (b?: DashBoards) => b?.mode === 'selected' && b.ids.forEach((x) => ids.add(x));
  collect(d.filter.boards);
  const collectFields = (fs?: DashFilter['fields']) => fs?.forEach((c) => c.map.forEach((m) => ids.add(m.boardId)));
  collectFields(d.filter.fields);
  for (const w of d.widgets) {
    collect(w.filter.boards);
    collectFields(w.filter.fields);
    if (w.type === 'boards') w.config.boardIds.forEach((x) => ids.add(x));
    if (w.type === 'metric') w.config.map.forEach((m) => ids.add(m.boardId));
  }
  const ok = new Set(ids.size ? (await readableBoards(userId, { boardIds: [...ids] })).map((b) => b.id) : []);
  const clean = (b: DashBoards): DashBoards => (b.mode === 'selected' ? { mode: 'selected', ids: b.ids.filter((x) => ok.has(x)) } : b);
  // Feldzuordnungen fremder Boards nicht ausliefern; Bedingung ohne sichtbare Zuordnung trifft auf nichts zu
  const cleanFields = (fs?: DashFilter['fields']) => fs?.map((c) => ({ ...c, map: c.map.filter((m) => ok.has(m.boardId)) }));
  return {
    filter: { ...d.filter, boards: clean(d.filter.boards), ...(d.filter.fields ? { fields: cleanFields(d.filter.fields) } : {}) },
    widgets: d.widgets.map(
      (w) =>
        ({
          ...w,
          filter: { ...w.filter, ...(w.filter.boards ? { boards: clean(w.filter.boards) } : {}), ...(w.filter.fields ? { fields: cleanFields(w.filter.fields) } : {}) },
          ...(w.type === 'boards' ? { config: { ...w.config, boardIds: w.config.boardIds.filter((x) => ok.has(x)) } } : {}),
          // 0.82: Kennzahl – Zuordnungen fremder Boards nicht ausliefern
          ...(w.type === 'metric' ? { config: { ...w.config, map: w.config.map.filter((m) => ok.has(m.boardId)) } } : {}),
        }) as Widget,
    ),
  };
}

async function teamName(teamId: string | null): Promise<string | null> {
  if (!teamId) return null;
  const [t] = await db.select({ name: schema.team.name }).from(schema.team).where(eq(schema.team.id, teamId));
  return t?.name ?? null;
}

async function dto(d: Row, userId: string, edit: boolean): Promise<Dashboard> {
  const cfg = await visibleConfig(d, userId);
  return {
    id: d.id,
    scope: d.scope,
    title: d.title,
    version: d.version,
    filter: cfg.filter,
    widgets: cfg.widgets,
    updatedAt: d.updatedAt.toISOString(),
    canEdit: edit,
    teamId: d.teamId,
    teamName: await teamName(d.teamId),
    boardId: d.boardId,
  };
}

/** Betroffene laden Liste bzw. Konfiguration neu (andere Geräte, andere Teammitglieder) */
async function notifyReaders(tx: Tx, d: Pick<Row, 'scope' | 'ownerId' | 'teamId' | 'boardId'>) {
  let users: string[] = [];
  if (d.scope === 'personal') users = [d.ownerId!];
  else if (d.scope === 'team') users = (await tx.select({ id: schema.teamMember.userId }).from(schema.teamMember).where(eq(schema.teamMember.teamId, d.teamId!))).map((x) => x.id);
  else users = (await tx.select({ id: schema.boardAccess.userId }).from(schema.boardAccess).where(eq(schema.boardAccess.boardId, d.boardId!))).map((x) => x.id);
  for (const u of users) await tx.execute(dsql`select pg_notify('kaba_struct', ${u})`);
}

async function prefsOf(userId: string): Promise<DashboardPrefs> {
  const [p] = await db.select().from(schema.dashboardPreference).where(eq(schema.dashboardPreference.userId, userId));
  return { startDashboardId: p?.startDashboardId ?? null, lastDashboardId: p?.lastDashboardId ?? null, mobileOrder: p?.mobileOrder ?? {} };
}

/** Boardübersicht laden – beim ersten Abruf aus der Vorlage angelegt (nur Einstellungen) */
async function boardDashboard(boardId: string): Promise<Row> {
  const [d] = await db.select().from(schema.dashboard).where(eq(schema.dashboard.boardId, boardId));
  if (d) return d;
  const cfg = boardDashboardConfig(newWidgetId);
  await db
    .insert(schema.dashboard)
    .values({ scope: 'board', boardId, title: cfg.title, filter: cfg.filter, widgets: cfg.widgets })
    .onConflictDoNothing();
  const [n] = await db.select().from(schema.dashboard).where(eq(schema.dashboard.boardId, boardId));
  return n!;
}

export const dashboards = new Hono<AppEnv>()
  .use(requireUser)
  .use(noGuests)
  /** Persönliche Übersichten und die gemeinsamen der eigenen Teams */
  .get('/dashboards', async (c) => {
    const user = c.get('user');
    const rows = await db
      .select({ id: schema.dashboard.id, scope: schema.dashboard.scope, title: schema.dashboard.title, teamId: schema.dashboard.teamId, teamName: schema.team.name })
      .from(schema.dashboard)
      .leftJoin(schema.team, eq(schema.team.id, schema.dashboard.teamId))
      .where(
        or(
          and(eq(schema.dashboard.scope, 'personal'), eq(schema.dashboard.ownerId, user.id)),
          and(
            eq(schema.dashboard.scope, 'team'),
            inArray(schema.dashboard.teamId, db.select({ id: schema.teamMember.teamId }).from(schema.teamMember).where(eq(schema.teamMember.userId, user.id))),
          ),
        ),
      )
      .orderBy(asc(schema.dashboard.createdAt));
    const sorted = [...rows.filter((r) => r.scope === 'personal'), ...rows.filter((r) => r.scope === 'team').sort((a, b) => (a.teamName ?? '').localeCompare(b.teamName ?? '', 'de'))];
    const admin = await db
      .select({ id: schema.team.id, name: schema.team.name })
      .from(schema.teamMember)
      .innerJoin(schema.team, eq(schema.team.id, schema.teamMember.teamId))
      .where(and(eq(schema.teamMember.userId, user.id), inArray(schema.teamMember.role, ['admin', 'owner'])))
      .orderBy(asc(schema.team.name));
    return c.json({ dashboards: sorted satisfies DashboardListItem[], prefs: await prefsOf(user.id), templates: DASHBOARD_TEMPLATES, adminTeams: admin });
  })
  .post('/dashboards', zValidator('json', createDashboardSchema), async (c) => {
    const user = c.get('user');
    const body = c.req.valid('json');
    if (body.teamId) await assertTeam(body.teamId, user.id, 'admin');
    const created = await db.transaction(async (tx) => {
      const key = body.teamId ? `dash:t:${body.teamId}` : `dash:${user.id}`;
      await tx.execute(dsql`select pg_advisory_xact_lock(hashtext(${key}))`);
      const [cnt] = (await tx.execute(
        body.teamId
          ? dsql`select count(*)::int as n from dashboard where scope = 'team' and team_id = ${body.teamId}`
          : dsql`select count(*)::int as n from dashboard where scope = 'personal' and owner_id = ${user.id}`,
      )) as unknown as { n: number }[];
      const max = body.teamId ? MAX_TEAM : MAX_PERSONAL;
      if ((cnt?.n ?? 0) >= max) throw new HTTPException(400, { message: trK("Höchstens {0} {1} Übersichten.", max, body.teamId ? 'gemeinsame' : trK("persönliche")) });
      let cfg: { title: string; filter: DashFilter; widgets: Widget[] };
      if (body.copyOf) {
        // Kopie: nur Einstellungen, neue Baustein-IDs; aus gemeinsamen Übersichten nur die eigenen Boards
        const { d: src } = await loadDashboard(tx, body.copyOf, user.id, 'read');
        const v = await visibleConfig(src, user.id);
        cfg = { title: trK("{0} (Kopie)", src.title).slice(0, 80), filter: v.filter, widgets: v.widgets.map((w) => ({ ...w, id: newWidgetId() })) };
      } else cfg = dashboardFromTemplate(body.template, newWidgetId, { teamId: body.teamId });
      const [d] = await tx
        .insert(schema.dashboard)
        .values(
          body.teamId
            ? { scope: 'team', teamId: body.teamId, title: body.title ?? cfg.title, filter: cfg.filter, widgets: cfg.widgets, updatedBy: user.id }
            : { scope: 'personal', ownerId: user.id, title: body.title ?? cfg.title, filter: cfg.filter, widgets: cfg.widgets, updatedBy: user.id },
        )
        .returning();
      await notifyReaders(tx, d!);
      return d!;
    });
    return c.json(await dto(created, user.id, true), 201);
  })
  .get('/boards/:id/dashboard', async (c) => {
    const user = c.get('user');
    const boardId = uuidParam(c.req.param('id'));
    const role = await boardRole(boardId, user.id);
    if (!role) throw new HTTPException(404, { message: trK("Board nicht gefunden") });
    return c.json(await dto(await boardDashboard(boardId), user.id, role === 'owner'));
  })
  .get('/dashboards/:id', async (c) => {
    const user = c.get('user');
    const { d, edit } = await loadDashboard(db, uuidParam(c.req.param('id')), user.id, 'read');
    return c.json(await dto(d, user.id, edit));
  })
  .put('/dashboards/:id', zValidator('json', saveDashboardSchema), async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const body = c.req.valid('json');
    const saved = await db.transaction(async (tx) => {
      const { d } = await loadDashboard(tx, id, user.id, 'edit', true);
      if (d.version !== body.expectedVersion) {
        throw new HTTPException(409, { message: trK("Die Übersicht wurde inzwischen an anderer Stelle geändert."), cause: { current: await dto(d, user.id, true) } });
      }
      let filter = body.filter as DashFilter;
      let widgets = body.widgets as Widget[];
      if (d.scope === 'board') {
        // Boardübersicht zeigt immer genau dieses Board
        filter = { ...filter, boards: { mode: 'selected', ids: [d.boardId!] } };
        widgets = widgets.filter((w) => w.type !== 'boards').map((w) => ({ ...w, filter: Object.fromEntries(Object.entries(w.filter).filter(([k]) => k !== 'boards')) }) as Widget);
      }
      if (d.scope === 'team') {
        // Bereiche und Teams nur, wenn sie zu diesem Team gehören
        const sels = [filter.boards, ...widgets.map((w) => w.filter.boards)].filter(Boolean) as DashBoards[];
        for (const s of sels) {
          if (s.mode === 'team' && s.teamId !== d.teamId) throw new HTTPException(400, { message: trK("Eine Teamübersicht kann nur Boards dieses Teams zeigen.") });
          if (s.mode === 'area') {
            const [a] = await tx.select({ teamId: schema.area.teamId }).from(schema.area).where(eq(schema.area.id, s.areaId));
            if (a?.teamId !== d.teamId) throw new HTTPException(400, { message: trK("Der Bereich gehört nicht zu diesem Team.") });
          }
        }
      }
      const [n] = await tx
        .update(schema.dashboard)
        .set({ title: body.title, filter, widgets, version: d.version + 1, updatedAt: new Date(), updatedBy: user.id })
        .where(eq(schema.dashboard.id, id))
        .returning();
      await notifyReaders(tx, n!);
      return n!;
    });
    return c.json(await dto(saved, user.id, true));
  })
  .delete('/dashboards/:id', async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    await db.transaction(async (tx) => {
      const { d } = await loadDashboard(tx, id, user.id, 'edit', true);
      await tx.delete(schema.dashboard).where(eq(schema.dashboard.id, id));
      await notifyReaders(tx, d);
    });
    return c.body(null, 204);
  })
  .get('/me/dashboard-prefs', async (c) => c.json(await prefsOf(c.get('user').id)))
  .put('/me/dashboard-prefs', zValidator('json', dashboardPrefsSchema), async (c) => {
    const user = c.get('user');
    const body = c.req.valid('json');
    for (const id of [body.startDashboardId, body.lastDashboardId, body.mobileOrder?.dashboardId]) {
      if (!id) continue;
      const { d } = await loadDashboard(db, id, user.id, 'read');
      if (d.scope === 'board' && id !== body.mobileOrder?.dashboardId) throw new HTTPException(400, { message: trK("Boardübersichten öffnest du im Board.") });
    }
    const set: Partial<typeof schema.dashboardPreference.$inferInsert> = { updatedAt: new Date() };
    if (body.startDashboardId !== undefined) set.startDashboardId = body.startDashboardId;
    if (body.lastDashboardId !== undefined) set.lastDashboardId = body.lastDashboardId;
    if (body.mobileOrder) {
      const cur = (await prefsOf(user.id)).mobileOrder;
      const next = { ...cur };
      if (body.mobileOrder.widgetIds.length) next[body.mobileOrder.dashboardId] = body.mobileOrder.widgetIds;
      else delete next[body.mobileOrder.dashboardId];
      set.mobileOrder = next;
    }
    await db
      .insert(schema.dashboardPreference)
      .values({ userId: user.id, ...set })
      .onConflictDoUpdate({ target: schema.dashboardPreference.userId, set });
    return c.json(await prefsOf(user.id));
  })
  /** Auswahlhilfen für Filter: Personen aus gemeinsamen Boards und eigene Felder der gewählten Boards (nur mit Zugriff) */
  .get('/dashboard-options', async (c) => {
    const user = c.get('user');
    const ids = (c.req.query('boardIds') ?? '').split(',').filter((x) => /^[0-9a-f-]{36}$/.test(x)).slice(0, 100);
    const people = (await db.execute(dsql`
      select distinct u.id, u.name from board_access me
      join board_access o on o.board_id = me.board_id
      join "user" u on u.id = o.user_id
      where me.user_id = ${user.id} and not u.is_anonymous
      order by u.name limit 500`)) as unknown as { id: string; name: string }[];
    const boards = ids.length ? await readableBoards(user.id, { boardIds: ids }) : [];
    const fields = boards.length ? await db.select().from(schema.customField).where(inArray(schema.customField.boardId, boards.map((b) => b.id))) : [];
    // 0.84: Labels je Board (Kennzahl auf Labels einschränken)
    const labels = boards.length
      ? await db.select({ id: schema.label.id, name: schema.label.name, color: schema.label.color, boardId: schema.label.boardId }).from(schema.label).where(inArray(schema.label.boardId, boards.map((b) => b.id)))
      : [];
    return c.json({
      people,
      boards: boards
        .map((b) => ({
          id: b.id,
          title: b.title,
          fields: fields.filter((f) => f.boardId === b.id).map(fieldDto),
          labels: labels.filter((l) => l.boardId === b.id).map(({ boardId: _b, ...l }) => l),
        }))
        .sort((a, b) => a.title.localeCompare(b.title, 'de')),
    });
  })
  /** Daten für die sichtbaren Bausteine (auch ungespeicherte im Anpassungsmodus) – immer mit den eigenen Rechten */
  .post('/dashboard-data', zValidator('json', dashboardDataSchema), async (c) => {
    const user = c.get('user');
    const b = c.req.valid('json');
    c.header('Cache-Control', 'no-store');
    return c.json(await dashboardData(user.id, b.filter as DashFilter, b.widgets as Widget[], b.recentBoardIds));
  })
  .post('/dashboard-data/metric-items', zValidator('json', dashboardMetricItemsSchema), async (c) => {
    const user = c.get('user');
    const b = c.req.valid('json');
    c.header('Cache-Control', 'no-store');
    if (b.widget.type !== 'metric') throw new HTTPException(400, { message: trK("Nur für Kennzahlen.") });
    try {
      return c.json(await metricItems(user.id, b.filter as DashFilter, b.widget as Extract<Widget, { type: 'metric' }>, b.group, b.offset, b.limit));
    } catch (e) {
      if (e instanceof SourceProblem) throw new HTTPException(404, { message: e.message });
      throw e;
    }
  })
  /** 0.87: Kalenderbaustein für einen anderen Zeitraum */
  .post('/dashboard-data/calendar', zValidator('json', dashboardCalendarSchema), async (c) => {
    const user = c.get('user');
    const b = c.req.valid('json');
    c.header('Cache-Control', 'no-store');
    if (b.widget.type !== 'calendar') throw new HTTPException(400, { message: trK("Nur für den Kalender.") });
    try {
      return c.json(await calendarFor(user.id, b.filter as DashFilter, b.widget as Extract<Widget, { type: 'calendar' }>, b.anchor));
    } catch (e) {
      if (e instanceof SourceProblem) throw new HTTPException(404, { message: e.message });
      throw e;
    }
  })
  /** 0.87: Karten hinter einer Gruppe (Verteilung, Auslastung, Termintreue) */
  .post('/dashboard-data/group-items', zValidator('json', dashboardGroupItemsSchema), async (c) => {
    const user = c.get('user');
    const b = c.req.valid('json');
    c.header('Cache-Control', 'no-store');
    try {
      return c.json(await groupItems(user.id, b.filter as DashFilter, b.widget as Widget, b.key, b.offset, b.limit));
    } catch (e) {
      if (e instanceof SourceProblem) throw new HTTPException(404, { message: e.message });
      throw e;
    }
  })
  .post('/dashboard-data/items', zValidator('json', dashboardItemsSchema), async (c) => {
    const user = c.get('user');
    const b = c.req.valid('json');
    c.header('Cache-Control', 'no-store');
    try {
      return c.json(await dashboardItems(user.id, b.filter as DashFilter, b.set, b.sort, b.offset, b.limit));
    } catch (e) {
      if (e instanceof SourceProblem) throw new HTTPException(404, { message: e.message });
      throw e;
    }
  });

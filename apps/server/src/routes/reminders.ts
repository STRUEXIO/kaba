import { trK } from '../locale.js';
/*
 * Regeln für Erinnerungen und Übergaben (E03, P09):
 * - persönliche Regeln: jede Person mit Lesezugriff, Empfänger nur sie selbst,
 * - Kartenregeln (auch Ausnahmen zu Boardstandards): Bearbeiter und Besitzer,
 * - Boardstandards: Besitzer.
 * Empfänger nur mit Boardzugriff bzw. Gruppen des Teams; keine externen Adressen.
 */
import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { HTTPException } from 'hono/http-exception';
import { and, asc, desc, eq, inArray, sql as dsql } from 'drizzle-orm';
import {
  localDateOf,
  reminderRuleSchema,
  roleAtLeast,
  snoozeSchema,
  stageTime,
  updateReminderRuleSchema,
  validTimeZone,
  type ReminderPreview,
  type ReminderRule,
  type ReminderRun,
  type Role,
} from '@kaba/shared';
import { assertBoard, assertCard, requireUser, uuidParam, type AppEnv } from '../access.js';
import { db, schema, type Tx } from '../db/index.js';
import { config } from '../config.js';
import { teamRole } from '../grants.js';
import { planCard, planRule, resolveRecipients, rulesForCard, ruleTz, timeRef, waitingState } from '../reminders.js';

type RuleRow = typeof schema.reminderRule.$inferSelect;
type Input = typeof reminderRuleSchema._zod.output;

function ruleDto(r: RuleRow, extra: { next?: string | null; state?: string | null } = {}): ReminderRule {
  return {
    id: r.id,
    boardId: r.boardId,
    cardId: r.cardId,
    scope: r.scope,
    ownerId: r.ownerId,
    overridesRuleId: r.overridesRuleId,
    name: r.name,
    enabled: r.enabled,
    trigger: r.trigger,
    stages: r.stages,
    channels: r.channels,
    onlyOpen: r.onlyOpen,
    includeActor: r.includeActor,
    timeZone: ruleTz(r),
    version: r.version,
    createdBy: r.createdBy,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
    ...extra,
  };
}

/** Darf diese Person die Regel sehen bzw. ändern? */
function canSee(r: RuleRow, userId: string) {
  return r.scope !== 'personal' || r.ownerId === userId;
}
function canEdit(r: Pick<RuleRow, 'scope' | 'ownerId'>, userId: string, role: Role) {
  if (r.scope === 'personal') return r.ownerId === userId;
  if (r.scope === 'card') return roleAtLeast(role, 'editor');
  return roleAtLeast(role, 'owner');
}

/** Empfänger prüfen: Personen mit Zugriff, Gruppen des Teams (nur für Teammitglieder wählbar) */
async function validateRecipients(boardId: string, actorId: string, input: Pick<Input, 'stages' | 'scope'>) {
  if (input.scope === 'personal') {
    for (const s of input.stages) s.recipients = { me: true, users: [], groups: [] };
    return;
  }
  const users = [...new Set(input.stages.flatMap((s) => s.recipients.users))];
  if (users.length) {
    const ok = await db
      .select({ id: schema.boardAccess.userId })
      .from(schema.boardAccess)
      .where(and(eq(schema.boardAccess.boardId, boardId), inArray(schema.boardAccess.userId, users)));
    if (ok.length !== users.length) throw new HTTPException(400, { message: trK("Empfänger müssen Zugriff auf das Board haben.") });
  }
  const groups = [...new Set(input.stages.flatMap((s) => s.recipients.groups))];
  if (groups.length) {
    const [b] = await db.select({ teamId: schema.board.teamId }).from(schema.board).where(eq(schema.board.id, boardId));
    if (!b?.teamId || !(await teamRole(db, b.teamId, actorId))) throw new HTTPException(400, { message: trK("Gruppen als Empfänger wählen nur Mitglieder des Teams.") });
    const ok = await db
      .select({ id: schema.teamGroup.id })
      .from(schema.teamGroup)
      .where(and(eq(schema.teamGroup.teamId, b.teamId), inArray(schema.teamGroup.id, groups)));
    if (ok.length !== groups.length) throw new HTTPException(400, { message: trK("Diese Gruppe gehört nicht zum Team des Boards.") });
  }
}

function checkTrigger(input: Pick<Input, 'trigger'>, columns: string[]) {
  if (input.trigger.type === 'column' && !columns.includes(input.trigger.columnId)) throw new HTTPException(400, { message: trK("Diese Spalte gibt es im Board nicht.") });
}

/** Nächste geplante Ausführung je Regel für eine Karte */
async function nextRuns(cardId: string, ruleIds: string[]) {
  if (!ruleIds.length) return new Map<string, string>();
  const rows = await db
    .select({ ruleId: schema.reminderRun.ruleId, at: dsql<Date>`min(${schema.reminderRun.dueAt})` })
    .from(schema.reminderRun)
    .where(and(eq(schema.reminderRun.cardId, cardId), eq(schema.reminderRun.status, 'pending'), inArray(schema.reminderRun.ruleId, ruleIds)))
    .groupBy(schema.reminderRun.ruleId);
  return new Map(rows.map((r) => [r.ruleId, new Date(r.at).toISOString()]));
}

async function loadRule(id: string) {
  const [r] = await db.select().from(schema.reminderRule).where(eq(schema.reminderRule.id, uuidParam(id)));
  if (!r) throw new HTTPException(404, { message: trK("Regel nicht gefunden") });
  return r;
}

async function create(tx: Tx, boardId: string, cardId: string | null, userId: string, input: Input, tz: string): Promise<RuleRow> {
  const [row] = await tx
    .insert(schema.reminderRule)
    .values({
      boardId,
      cardId,
      scope: input.scope,
      ownerId: input.scope === 'personal' ? userId : null,
      overridesRuleId: input.overridesRuleId ?? null,
      name: input.name ?? null,
      enabled: input.enabled,
      trigger: input.trigger,
      stages: input.stages,
      channels: input.channels,
      onlyOpen: input.onlyOpen,
      includeActor: input.includeActor,
      timeZone: tz,
      createdBy: userId,
    })
    .onConflictDoNothing()
    .returning();
  if (!row) throw new HTTPException(409, { message: trK("Für diesen Boardstandard gibt es auf der Karte schon eine Anpassung.") });
  return row;
}

async function personalTz(userId: string, wanted: string | null | undefined) {
  if (wanted && validTimeZone(wanted)) return wanted;
  const [u] = await db.select({ prefs: schema.user.prefs }).from(schema.user).where(eq(schema.user.id, userId));
  const tz = (u?.prefs as { timeZone?: string } | null)?.timeZone;
  return tz && validTimeZone(tz) ? tz : config.timeZone;
}

export const reminders = new Hono<AppEnv>()
  .use(requireUser)

  /** Wirksame Regeln einer Karte: Boardstandards (mit Hinweis auf Anpassung), Kartenregeln, eigene */
  .get('/cards/:id/reminders', async (c) => {
    const user = c.get('user');
    const card = await assertCard(uuidParam(c.req.param('id')), user.id, 'viewer');
    const rows = await db
      .select()
      .from(schema.reminderRule)
      .where(and(eq(schema.reminderRule.boardId, card.boardId), dsql`(${schema.reminderRule.cardId} is null or ${schema.reminderRule.cardId} = ${card.id})`))
      .orderBy(asc(schema.reminderRule.createdAt));
    const visible = rows.filter((r) => canSee(r, user.id));
    const active = new Set((await rulesForCard(db, card)).map((r) => r.id));
    const next = await nextRuns(card.id, visible.map((r) => r.id));
    return c.json(
      visible.map((r) =>
        ruleDto(r, {
          next: next.get(r.id) ?? null,
          state: !active.has(r.id) ? trK("Für diese Karte angepasst") : (waitingState(r, card) ?? (next.get(r.id) ? null : r.trigger.type === 'due' || r.trigger.type === 'start' || r.trigger.type === 'fixed' ? trK("Keine weitere Erinnerung geplant") : null)),
        }),
      ),
    );
  })

  /** Auswahl für den Regel-Editor: Personen mit Zugriff, Gruppen des Teams (nur für Teammitglieder) */
  .get('/boards/:id/reminder-targets', async (c) => {
    const user = c.get('user');
    const boardId = uuidParam(c.req.param('id'));
    await assertBoard(boardId, user.id, 'viewer');
    const users = await db
      .select({ id: schema.user.id, name: schema.user.name })
      .from(schema.boardAccess)
      .innerJoin(schema.user, eq(schema.user.id, schema.boardAccess.userId))
      .where(eq(schema.boardAccess.boardId, boardId))
      .orderBy(asc(schema.user.name));
    const [b] = await db.select({ teamId: schema.board.teamId }).from(schema.board).where(eq(schema.board.id, boardId));
    const groups =
      b?.teamId && (await teamRole(db, b.teamId, user.id))
        ? await db.select({ id: schema.teamGroup.id, name: schema.teamGroup.name }).from(schema.teamGroup).where(eq(schema.teamGroup.teamId, b.teamId)).orderBy(asc(schema.teamGroup.name))
        : [];
    // Namen der in Regeln genannten Gruppen – auch für Externe, die keine Gruppenliste abrufen (N02).
    // Fehlt eine Gruppe hier, ist sie gelöscht („Empfängergruppe gelöscht“, N01).
    const named = (await db.execute(dsql`
      select distinct g.id, g.name from reminder_rule r
      cross join lateral jsonb_array_elements(r.stages) s
      cross join lateral jsonb_array_elements_text(s->'recipients'->'groups') gid
      join team_group g on g.id::text = gid
      where r.board_id = ${boardId}`)) as unknown as { id: string; name: string }[];
    return c.json({ users, groups, named });
  })

  /** Boardstandards (für alle Mitglieder sichtbar, Besitzer ändern sie) */
  .get('/boards/:id/reminders', async (c) => {
    const user = c.get('user');
    const boardId = uuidParam(c.req.param('id'));
    await assertBoard(boardId, user.id, 'viewer');
    const rows = await db
      .select()
      .from(schema.reminderRule)
      .where(and(eq(schema.reminderRule.boardId, boardId), eq(schema.reminderRule.scope, 'board')))
      .orderBy(asc(schema.reminderRule.createdAt));
    return c.json(rows.map((r) => ruleDto(r)));
  })

  .post('/boards/:id/reminders', zValidator('json', reminderRuleSchema), async (c) => {
    const user = c.get('user');
    const boardId = uuidParam(c.req.param('id'));
    await assertBoard(boardId, user.id, 'owner');
    const input = c.req.valid('json');
    if (input.scope !== 'board') throw new HTTPException(400, { message: trK("Hier nur Boardstandards.") });
    const cols = await db.select({ id: schema.column.id }).from(schema.column).where(eq(schema.column.boardId, boardId));
    checkTrigger(input, cols.map((x) => x.id));
    await validateRecipients(boardId, user.id, input);
    const row = await db.transaction((tx) => create(tx, boardId, null, user.id, input, 'instance'));
    await planRule(row.id);
    return c.json(ruleDto(row), 201);
  })

  /** Kartenregel, Ausnahme zu einem Boardstandard oder persönliche Erinnerung */
  .post('/cards/:id/reminders', zValidator('json', reminderRuleSchema), async (c) => {
    const user = c.get('user');
    const input = c.req.valid('json');
    const cardId = uuidParam(c.req.param('id'));
    const card = await assertCard(cardId, user.id, input.scope === 'personal' ? 'viewer' : 'editor');
    if (input.scope === 'board') throw new HTTPException(400, { message: trK("Boardstandards legst du im Board an.") });
    if (input.overridesRuleId) {
      if (input.scope !== 'card') throw new HTTPException(400, { message: trK("Nur Kartenregeln passen einen Boardstandard an.") });
      const [std] = await db.select().from(schema.reminderRule).where(eq(schema.reminderRule.id, input.overridesRuleId));
      if (!std || std.scope !== 'board' || std.boardId !== card.boardId) throw new HTTPException(404, { message: trK("Boardstandard nicht gefunden") });
    }
    const cols = await db.select({ id: schema.column.id }).from(schema.column).where(eq(schema.column.boardId, card.boardId));
    checkTrigger(input, cols.map((x) => x.id));
    await validateRecipients(card.boardId, user.id, input);
    const tz = input.scope === 'personal' ? await personalTz(user.id, input.timeZone) : 'instance';
    const row = await db.transaction(async (tx) => {
      const r = await create(tx, card.boardId, card.id, user.id, input, tz);
      await planCard(tx, card.id);
      await tx.update(schema.reminderRule).set({ plannedVersion: r.version }).where(eq(schema.reminderRule.id, r.id));
      return r;
    });
    return c.json(ruleDto(row), 201);
  })

  .patch('/reminders/:id', zValidator('json', updateReminderRuleSchema), async (c) => {
    const user = c.get('user');
    const rule = await loadRule(c.req.param('id'));
    const role = await assertBoard(rule.boardId, user.id, 'viewer');
    if (!canSee(rule, user.id)) throw new HTTPException(404, { message: trK("Regel nicht gefunden") });
    if (!canEdit(rule, user.id, role)) throw new HTTPException(403, { message: rule.scope === 'board' ? trK("Boardstandards ändern nur Besitzer.") : trK("Dafür fehlen dir die Rechte") });
    const body = c.req.valid('json');
    const merged = { ...body, scope: rule.scope, stages: body.stages ?? rule.stages, trigger: body.trigger ?? rule.trigger };
    if (body.stages) await validateRecipients(rule.boardId, user.id, merged as Input);
    const cols = await db.select({ id: schema.column.id }).from(schema.column).where(eq(schema.column.boardId, rule.boardId));
    checkTrigger(merged as Input, cols.map((x) => x.id));
    const tz = rule.scope === 'personal' && body.timeZone ? await personalTz(user.id, body.timeZone) : rule.timeZone;
    // Nur Text geändert: keine neue Version (bereits gesendete Stufen bleiben erledigt, T02)
    const timing =
      body.trigger !== undefined ||
      body.onlyOpen !== undefined ||
      tz !== rule.timeZone ||
      (body.stages !== undefined && JSON.stringify(body.stages.map((s) => ({ ...s, text: null }))) !== JSON.stringify(rule.stages.map((s) => ({ ...s, text: null }))));
    const [row] = await db
      .update(schema.reminderRule)
      .set({
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
        ...(body.trigger !== undefined ? { trigger: body.trigger } : {}),
        ...(body.stages !== undefined ? { stages: merged.stages } : {}),
        ...(body.channels !== undefined ? { channels: body.channels } : {}),
        ...(body.onlyOpen !== undefined ? { onlyOpen: body.onlyOpen } : {}),
        ...(body.includeActor !== undefined ? { includeActor: body.includeActor } : {}),
        timeZone: tz,
        version: timing || body.enabled === true ? rule.version + 1 : rule.version,
        updatedAt: new Date(),
      })
      .where(eq(schema.reminderRule.id, rule.id))
      .returning();
    await planRule(row!.id);
    return c.json(ruleDto(row!));
  })

  /** Entfernen; eine Kartenausnahme entfernen = „Auf Boardstandard zurücksetzen“ */
  .delete('/reminders/:id', async (c) => {
    const user = c.get('user');
    const rule = await loadRule(c.req.param('id'));
    const role = await assertBoard(rule.boardId, user.id, 'viewer');
    if (!canSee(rule, user.id)) throw new HTTPException(404, { message: trK("Regel nicht gefunden") });
    if (!canEdit(rule, user.id, role)) throw new HTTPException(403, { message: trK("Dafür fehlen dir die Rechte") });
    await db.transaction(async (tx) => {
      // Ungelesene Meldungen dieser Regel sind überholt: weg damit, damit keine wartende Mail oder
      // aufgeschobene Push sie noch zustellt (F01). Gelesene bleiben im Posteingang.
      await tx.execute(dsql`delete from notification where read_at is null and run_id in (select id from reminder_run where rule_id = ${rule.id})`);
      await tx.delete(schema.reminderRule).where(eq(schema.reminderRule.id, rule.id));
      // Zurücksetzen: der Boardstandard gilt für diese Karte wieder
      if (rule.cardId) await planCard(tx, rule.cardId);
    });
    return c.body(null, 204);
  })

  /** Ausführungshistorie einer Regel für eine Karte (K03): Zeitpunkt, Ergebnis, Grund */
  .get('/reminders/:id/runs', async (c) => {
    const user = c.get('user');
    const rule = await loadRule(c.req.param('id'));
    await assertBoard(rule.boardId, user.id, 'viewer');
    if (!canSee(rule, user.id)) throw new HTTPException(404, { message: trK("Regel nicht gefunden") });
    const cardId = c.req.query('cardId');
    const rows = await db
      .select()
      .from(schema.reminderRun)
      .where(and(eq(schema.reminderRun.ruleId, rule.id), cardId ? eq(schema.reminderRun.cardId, uuidParam(cardId)) : dsql`true`))
      .orderBy(desc(schema.reminderRun.dueAt))
      .limit(50);
    return c.json(
      rows.map(
        (r): ReminderRun => ({
          id: r.id,
          stage: r.stage,
          occurrence: r.occurrence,
          dueAt: r.dueAt.toISOString(),
          status: r.status,
          result: r.result,
          finishedAt: r.finishedAt?.toISOString() ?? null,
        }),
      ),
    );
  })

  /** Vorschau (Testmodus): Zeitpunkte und aktuell passende Empfänger, ohne zu senden (U03, P12) */
  .post('/cards/:id/reminders/preview', zValidator('json', reminderRuleSchema), async (c) => {
    const user = c.get('user');
    const input = c.req.valid('json');
    const card = await assertCard(uuidParam(c.req.param('id')), user.id, 'viewer');
    const tz = input.scope === 'personal' ? await personalTz(user.id, input.timeZone) : 'instance';
    if (input.scope === 'personal') for (const s of input.stages) s.recipients = { me: true, users: [], groups: [] };
    const fake = {
      id: '00000000-0000-0000-0000-000000000000',
      boardId: card.boardId,
      cardId: card.id,
      scope: input.scope,
      ownerId: input.scope === 'personal' ? user.id : null,
      overridesRuleId: null,
      name: null,
      enabled: true,
      trigger: input.trigger,
      stages: input.stages,
      channels: input.channels,
      onlyOpen: input.onlyOpen,
      includeActor: input.includeActor,
      timeZone: tz,
      version: 1,
      plannedVersion: 1,
      legacy: false,
      createdBy: user.id,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as RuleRow;
    const now = Date.now();
    const state = waitingState(fake, card);
    const tr = state ? null : timeRef(fake, card);
    const names = new Map(
      (
        await db
          .select({ id: schema.user.id, name: schema.user.name })
          .from(schema.boardAccess)
          .innerJoin(schema.user, eq(schema.user.id, schema.boardAccess.userId))
          .where(eq(schema.boardAccess.boardId, card.boardId))
      ).map((u) => [u.id, u.name]),
    );
    const out: ReminderPreview = { state: state ?? (tr || ['column', 'event', 'ready'].includes(input.trigger.type) ? null : trK("Kein Termin")), stages: [] };
    for (const s of input.stages) {
      const at = tr ? stageTime(s.offset, tr.base, ruleTz(fake)) : null;
      const ids = await resolveRecipients(db, fake, card, s.recipients);
      const problems: string[] = [];
      if (!ids.length) problems.push(trK("Derzeit keine berechtigten Empfänger"));
      if (s.recipients.owner && !card.ownerId) problems.push(trK("Hauptverantwortliche: niemand gesetzt"));
      if (s.recipients.assignees) {
        const [a] = await db.select({ id: schema.cardAssignee.userId }).from(schema.cardAssignee).where(eq(schema.cardAssignee.cardId, card.id)).limit(1);
        if (!a) problems.push(trK("Zuständige: niemand zugewiesen"));
      }
      out.stages.push({
        at: at?.toISOString() ?? null,
        past: !!at && at.getTime() < now - 60_000,
        recipients: ids.map((id) => ({ id, name: names.get(id) ?? '' })).sort((a, b) => a.name.localeCompare(b.name, 'de')),
        problems,
      });
    }
    return c.json(out);
  })

  /** „Für mich später erinnern“ (K03): persönliche Wiedervorlage, ändert weder Frist noch fremde Regeln */
  .post('/cards/:id/snooze', zValidator('json', snoozeSchema), async (c) => {
    const user = c.get('user');
    const card = await assertCard(uuidParam(c.req.param('id')), user.id, 'viewer');
    const { at, text } = c.req.valid('json');
    const when = new Date(at);
    if (when.getTime() < Date.now() - 60_000) throw new HTTPException(400, { message: trK("Der Zeitpunkt liegt in der Vergangenheit.") });
    const tz = await personalTz(user.id, null);
    const date = localDateOf(when, tz);
    const time = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(when);
    const input = {
      scope: 'personal' as const,
      name: trK("Wiedervorlage"),
      enabled: true,
      trigger: { type: 'fixed' as const, date, time },
      stages: [{ offset: { mode: 'at' as const }, recipients: { me: true, users: [], groups: [] }, text: text ?? trK("Wiedervorlage") }],
      channels: { email: true, push: true },
      onlyOpen: true,
      includeActor: false,
    };
    const row = await db.transaction(async (tx) => {
      const r = await create(tx, card.boardId, card.id, user.id, input as Input, tz);
      await planCard(tx, card.id);
      await tx.update(schema.reminderRule).set({ plannedVersion: r.version }).where(eq(schema.reminderRule.id, r.id));
      return r;
    });
    return c.json(ruleDto(row), 201);
  });

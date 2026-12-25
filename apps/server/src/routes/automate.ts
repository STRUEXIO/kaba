import { trK } from '../locale.js';
import { Hono } from 'hono';
import { withPeople } from '../gates.js';
import { zValidator } from '@hono/zod-validator';
import { HTTPException } from 'hono/http-exception';
import { and, desc, eq, inArray, or } from 'drizzle-orm';
import {
  AUTOMATION_SCHEMA_VERSION,
  automationInputSchema,
  automationApplySchema,
  automationRunSchema,
  automationPreviewSchema,
  describeAction,
  describeCondition,
  evaluateGroup,
  ruleProblems,
  ruleWhen,
  type PredicateResult,
  type RuleRefs,
  builtinInLanguage,
  BUILTIN_TEMPLATES,
  byPosition,
  cardTemplateInputSchema,
  keyBetween,
  saveBoardTemplateSchema,
  type Automation,
  type AutomationInput,
  type BoardTemplateData,
  type BoardTemplateSummary,
  type CardTemplateData,
  patchOf,
  templateSummary,
} from '@kaba/shared';
import { assertBoard, assertCard, boardRole, noGuests, requireUser, uuidParam, type AppEnv } from '../access.js';
import { db, schema } from '../db/index.js';
import { emitEvent } from '../events.js';
import { boardToTemplate } from '../templates.js';
import {
  applyStateRuleToCard,
  applyRuleManually,
  automationCardState,
  boardCardStates,
  notifyRecipients,
  baselineStateRule,
  boardRefs,
  planAutomationRule,
  plannedSummary,
  ruleTimeZone,
  stateRuleMatches,
} from '../automation.js';
import { config } from '../config.js';
import {
  FieldValueError,
  cardDate,
  computeSetDate,
  computeShiftDate,
  dateBoundary,
  dateReachedAt,
  triggerCardDate,
  formatInstantDe,
  minutesText,
  normalizeFieldValue,
  spentMinutes,
  type AutomationAction,
  type AutomationCardState,
  type AutomationPredicate,
  type CustomField,
  type DescribeContext,
} from '@kaba/shared';
import { sql as dsql } from 'drizzle-orm';

/** Namen für die Vorschau (wie bei der Ausführung) */
async function previewNames(boardId: string, refs: RuleRefs): Promise<DescribeContext> {
  const [cols, labels, members] = await Promise.all([
    db.select({ id: schema.column.id, title: schema.column.title }).from(schema.column).where(eq(schema.column.boardId, boardId)),
    db.select({ id: schema.label.id, name: schema.label.name, color: schema.label.color }).from(schema.label).where(eq(schema.label.boardId, boardId)),
    db
      .select({ id: schema.user.id, name: schema.user.name })
      .from(schema.boardAccess)
      .innerJoin(schema.user, eq(schema.user.id, schema.boardAccess.userId))
      .where(eq(schema.boardAccess.boardId, boardId)),
  ]);
  const groups = await db
    .select({ id: schema.teamGroup.id, name: schema.teamGroup.name })
    .from(schema.teamGroup)
    .innerJoin(schema.board, and(eq(schema.board.id, boardId), eq(schema.board.teamId, schema.teamGroup.teamId)));
  return {
    column: (id) => cols.find((c) => c.id === id)?.title,
    label: (id) => {
      const l = labels.find((x) => x.id === id);
      return l ? l.name || l.color : undefined;
    },
    person: (id) => members.find((m) => m.id === id)?.name,
    field: (id) => refs.fields.get(id),
    group: (id) => groups.find((g) => g.id === id)?.name,
  };
}

/** Würde die Aktion an dieser Karte etwas ändern? (nur einfache, sichere Fälle; sonst „unbekannt“) */
function previewAction(x: AutomationAction, s: AutomationCardState, tz: string): { changes: boolean | null; result?: string } {
  switch (x.type) {
    case 'setDate':
    case 'shiftDate': {
      // Gleiche Rechnung wie bei der Ausführung: konkretes Datum und Uhrzeit
      const r = x.type === 'setDate' ? computeSetDate(x, s, { now: new Date(), tz }) : computeShiftDate(x, s, { now: new Date(), tz });
      if (!r.ok) return { changes: false, result: r.waiting };
      return { changes: r.changed, result: r.value ? `→ ${formatInstantDe(r.value.iso, r.value.hasTime, tz)}` : undefined };
    }
    case 'clearDate':
      return { changes: x.which === 'start' ? !!s.startAt : !!s.dueAt };
    case 'setEstimate':
      return { changes: (s.estimateMinutes ?? null) !== x.minutes };
    case 'move':
      return { changes: s.columnId !== x.columnId };
    case 'complete':
      return { changes: !s.done };
    case 'reopen':
      return { changes: s.done };
    case 'addLabel':
      return { changes: !s.labelIds.includes(x.labelId) };
    case 'removeLabel':
      return { changes: s.labelIds.includes(x.labelId) };
    case 'labels':
      return { changes: x.add.some((l) => !s.labelIds.includes(l)) || x.remove.some((l) => s.labelIds.includes(l)) };
    case 'setPriority':
      return { changes: s.priority !== x.value };
    case 'unassignAll':
      return { changes: s.assigneeIds.length > 0 };
    case 'clearField':
      return { changes: s.custom[x.fieldId] !== undefined && s.custom[x.fieldId] !== null };
    case 'createCard':
      return { changes: true, result: `→ „${x.title.replaceAll('{titel}', '…').replaceAll(trK("{Titel}"), '…')}“` };
    case 'calcField': {
      const n = (v: unknown) => (v === null || v === undefined || v === '' ? null : Number(v));
      const cur = n(s.custom[x.fieldId]) ?? 0;
      const op = x.fromFieldId ? n(s.custom[x.fromFieldId]) : x.value;
      if (op === null) return { changes: false, result: trK("Feld für den Wert ist leer") };
      const next = x.op === 'add' ? cur + op : x.op === 'sub' ? cur - op : x.op === 'mul' ? cur * op : op;
      return { changes: next !== n(s.custom[x.fieldId]), result: `→ ${Math.round(next * 100) / 100}`.replace('.', ',') };
    }
    case 'notify':
      return { changes: s.assigneeIds.length > 0 };
    default:
      return { changes: null };
  }
}

/** 0.61: Hinweis je Bedingung – Termingrenze bzw. aktueller Aufwand */
/** 0.81: Folgekarten in andere Boards – Bearbeitungsrecht dort und Spalte im Ziel-Board */
async function assertFollowTargets(actions: AutomationAction[], boardId: string, userId: string) {
  for (const x of actions) {
    if (x.type !== 'createCard' || !x.boardId || x.boardId === boardId) continue;
    const role = await boardRole(x.boardId, userId);
    if (role !== 'owner' && role !== 'editor') throw new HTTPException(400, { message: trK("Folgekarte: Im Ziel-Board brauchst du Bearbeitungsrecht.") });
    const [col] = await db.select({ id: schema.column.id }).from(schema.column).where(and(eq(schema.column.id, x.columnId), eq(schema.column.boardId, x.boardId)));
    if (!col) throw new HTTPException(400, { message: trK("Folgekarte: Die Spalte gehört nicht zum Ziel-Board.") });
  }
}

function predicateNote(p: AutomationPredicate, s: AutomationCardState, tz: string): string | null {
  if (p.type === 'actor') return trK("Geprüft mit dir als auslösender Person");
  if (p.type === 'dateWindow') {
    const d = cardDate(s, p.which);
    if (!d) return p.which === 'start' ? trK("Kein Start gesetzt") : trK("Keine Frist gesetzt");
    return trK("{0} gilt ab {1}", p.which === 'start' ? 'Start' : trK("Frist"), formatInstantDe(dateBoundary(p.which, d, tz).toISOString(), true, tz));
  }
  if (p.type === 'effort') {
    const spent = Math.floor(spentMinutes(s, s.now ?? Date.now(), p.includeRunning));
    const est = s.estimateMinutes ?? 0;
    const running = p.includeRunning && (s.running ?? []).length ? trK(", Timer läuft") : '';
    if (p.measure === 'percent' && !(est > 0)) return trK("Keine Schätzung – Prozentangabe nicht auswertbar");
    return est > 0 ? trK("Aktuell {0} von {1} ({2} %{3})", minutesText(spent), minutesText(est), Math.round((spent / est) * 100), running) : trK("Aktuell {0}{1}", minutesText(spent), running);
  }
  if (p.type === 'predecessors') return (s.predecessorsTotal ?? 0) ? trK("{0} von {1} Vorgängern erledigt", s.predecessorsDone ?? 0, s.predecessorsTotal) : trK("Keine Vorgänger");
  if (p.type === 'ready') {
    if (s.ready) return trK("Startbereit");
    const why: string[] = [];
    const total = s.predecessorsTotal ?? 0;
    if (!total) why.push(trK("keine Vorgänger"));
    else if ((s.predecessorsDone ?? 0) < total) why.push(trK("{0} von {1} Vorgängern erledigt", s.predecessorsDone ?? 0, total));
    if (s.done) why.push(trK("Karte ist erledigt"));
    if (s.blocked) why.push('blockiert');
    if (s.startAt && dateBoundary('start', { iso: s.startAt, hasTime: !!s.startHasTime }, tz).getTime() > (s.now ?? Date.now()) && s.startHasTime) why.push(trK("Start noch nicht erreicht"));
    if (s.startAt && !s.startHasTime && s.startAt.slice(0, 10) > new Date(s.now ?? Date.now()).toLocaleDateString('sv-SE', { timeZone: tz })) why.push(trK("Start noch nicht erreicht"));
    return trK("Nicht startbereit: {0}", why.join(', ') || trK("wird gleich neu geprüft"));
  }
  if (p.type === 'dwell' && s.columnEnteredAt) return trK("In dieser Spalte seit {0}", formatInstantDe(s.columnEnteredAt, true, tz));
  if (p.type === 'inactive' && s.lastActivityAt) return trK("Zuletzt von einer Person bearbeitet: {0}", formatInstantDe(s.lastActivityAt, true, tz));
  return null;
}

function timingNote(t: AutomationInput['trigger'], s: AutomationCardState, tz: string): string | null {
  if (t.type !== 'dateReached') return null;
  const td = triggerCardDate(s, t);
  const at = dateReachedAt(td.which, t.offset, td.date, tz);
  if (!at) return t.fieldId ? trK("Wartet auf Datum: Das Datumsfeld ist leer.") : t.which === 'start' ? trK("Wartet auf Datum: Kein Start gesetzt.") : trK("Wartet auf Datum: Keine Frist gesetzt.");
  const text = formatInstantDe(at.toISOString(), true, tz);
  return at.getTime() < Date.now() ? trK("Zeitpunkt für diese Karte: {0} – bereits vergangen, wird nicht nachgeholt.", text) : trK("Zeitpunkt für diese Karte: {0}.", text);
}

const summary = (t: { id: string; name: string; description: string; data: BoardTemplateData }, extra: Pick<BoardTemplateSummary, 'builtIn' | 'shared' | 'createdBy'>) =>
  templateSummary(t, extra);

type AutomationRow = typeof schema.automation.$inferSelect;

function automationDto(a: AutomationRow, refs: RuleRefs, planned?: Automation['planned']): Automation {
  const when = ruleWhen(a);
  return {
    id: a.id,
    boardId: a.boardId,
    name: a.name,
    enabled: a.enabled,
    trigger: a.trigger,
    conditions: a.conditions,
    when,
    actions: a.actions,
    mode: a.mode,
    once: a.once,
    timeZone: ruleTimeZone(a),
    ...(planned ? { planned } : {}),
    schemaVersion: a.schemaVersion,
    revision: a.revision,
    runCount: a.runCount,
    lastRunAt: a.lastRunAt?.toISOString() ?? null,
    lastError: a.lastError,
    problems: ruleProblems({ trigger: a.trigger, when, actions: a.actions }, refs),
  };
}

/**
 * Regel prüfen (0.59): Verweise nur über IDs des Boards (`ruleProblems`), Feldwerte typgerecht,
 * keine offensichtliche Schleife. „Sobald erfüllt“ kommt mit Paket B.
 */
function validateAutomation(a: { trigger: AutomationInput['trigger']; when: NonNullable<AutomationInput['when']>; actions: AutomationInput['actions']; mode?: string }, refs: RuleRefs) {
  const bad = (msg: string) => {
    throw new HTTPException(400, { message: msg });
  };
  if ((a.mode === 'state') !== (a.trigger.type === 'stateMet')) bad(trK("„Sobald erfüllt“ und Auslöser passen nicht zusammen."));
  for (const x of a.actions)
    if (x.type === 'notify' && x.recipients && !x.recipients.assignees && !x.recipients.owner && !x.recipients.watchers && !x.recipients.users.length && !x.recipients.groups.length)
      bad(trK("Wähle mindestens einen Empfänger für die Nachricht."));
  const problems = ruleProblems(a, refs);
  if (problems.length) bad(problems[0]!);
  for (const x of a.actions) {
    if (x.type === 'labels' && x.add.some((l) => x.remove.includes(l))) bad(trK("Ein Label kann nicht gleichzeitig hinzugefügt und entfernt werden."));
    if (x.type === 'labels' && !x.add.length && !x.remove.length) bad(trK("Wähle mindestens ein Label."));
    if (x.type === 'fieldOptions' && !x.add.length && !x.remove.length) bad(trK("Wähle mindestens eine Auswahl."));
    if (x.type === 'setField') {
      const f = refs.fields.get(x.fieldId)!;
      try {
        const v = normalizeFieldValue(f as CustomField, x.value);
        if (v === null) bad(trK("„{0}“: Wert fehlt – zum Leeren „Feld leeren“ wählen.", f.name));
        if (f.type === 'person' && !refs.members.has(String(v))) bad(trK("Die Person ist nicht im Board."));
      } catch (err) {
        if (err instanceof FieldValueError) bad(`„${f.name}“: ${err.message}`);
        throw err;
      }
    }
  }
  // Offensichtliche Schleife: „kommt in Spalte X“ → „nach X verschieben“
  if (a.trigger.type === 'moved' && a.actions.some((x) => x.type === 'move' && x.columnId === (a.trigger as { columnId: string }).columnId))
    bad(trK("Die Regel würde die Karte in dieselbe Spalte verschieben, die sie auslöst."));
}

/** Eingabe → gespeicherte Form: Version 2 mit `when`, Version 1 bleibt `conditions` */
function stored(body: AutomationInput) {
  const v2 = (body.schemaVersion ?? 1) >= 2 || !!body.when;
  return v2
    ? {
        schemaVersion: AUTOMATION_SCHEMA_VERSION,
        when: body.when ?? { op: 'all' as const, items: body.conditions },
        conditions: [],
        // Zustandsregel genau dann, wenn der Auslöser „Sobald erfüllt“ ist (0.60)
        mode: body.trigger.type === 'stateMet' ? ('state' as const) : ('event' as const),
        once: body.trigger.type === 'stateMet' ? !!body.once : false,
      }
    : { schemaVersion: 1, when: null, conditions: body.conditions, mode: 'event' as const, once: false };
}

export const automate = new Hono<AppEnv>()
  .use(requireUser)

  /* ---------- Board-Vorlagen ---------- */

  .get('/templates', async (c) => {
    const user = c.get('user');
    const rows = await db
      .select()
      .from(schema.boardTemplate)
      .where(or(eq(schema.boardTemplate.shared, true), eq(schema.boardTemplate.createdBy, user.id)))
      .orderBy(desc(schema.boardTemplate.createdAt));
    const list: BoardTemplateSummary[] = [
      ...builtinInLanguage(BUILTIN_TEMPLATES).map((t) => summary(t, { builtIn: true, shared: true, createdBy: null })),
      ...rows.map((t) => summary(t, { builtIn: false, shared: t.shared, createdBy: t.createdBy })),
    ];
    return c.json(list);
  })

  .post('/boards/:id/save-as-template', noGuests, zValidator('json', saveBoardTemplateSchema), async (c) => {
    const user = c.get('user');
    const boardId = uuidParam(c.req.param('id'));
    await assertBoard(boardId, user.id, 'editor');
    const body = c.req.valid('json');
    const [me] = await db.select({ isAdmin: schema.user.isAdmin }).from(schema.user).where(eq(schema.user.id, user.id));
    if (body.shared && !me?.isAdmin) throw new HTTPException(403, { message: trK("Nur Admins können Vorlagen für alle freigeben.") });
    const data = await boardToTemplate(boardId, body.includeCards);
    const [t] = await db
      .insert(schema.boardTemplate)
      .values({ name: body.name, description: body.description, data, shared: body.shared, createdBy: user.id })
      .returning();
    return c.json(summary(t!, { builtIn: false, shared: t!.shared, createdBy: t!.createdBy }), 201);
  })

  .delete('/templates/:id', async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const [t] = await db.select().from(schema.boardTemplate).where(eq(schema.boardTemplate.id, id));
    const [me] = await db.select({ isAdmin: schema.user.isAdmin }).from(schema.user).where(eq(schema.user.id, user.id));
    if (!t || (t.createdBy !== user.id && !me?.isAdmin)) throw new HTTPException(404, { message: trK("Vorlage nicht gefunden") });
    await db.delete(schema.boardTemplate).where(eq(schema.boardTemplate.id, id));
    return c.body(null, 204);
  })

  /* ---------- Kartenvorlagen ---------- */

  .post('/boards/:id/card-templates', zValidator('json', cardTemplateInputSchema), async (c) => {
    const user = c.get('user');
    const boardId = uuidParam(c.req.param('id'));
    await assertBoard(boardId, user.id, 'editor');
    const { name, data } = c.req.valid('json');
    const row = await db.transaction(async (tx) => {
      const existing = (await tx.select({ id: schema.cardTemplate.id, position: schema.cardTemplate.position }).from(schema.cardTemplate).where(eq(schema.cardTemplate.boardId, boardId))).sort(byPosition);
      const [r] = await tx
        .insert(schema.cardTemplate)
        .values({ boardId, name, data, position: keyBetween(existing.at(-1)?.position ?? null, null), createdBy: user.id })
        .returning();
      await emitEvent(tx, { boardId, type: 'templates.changed', actorId: user.id });
      return r!;
    });
    return c.json({ id: row.id, boardId, name: row.name, data: row.data, position: row.position }, 201);
  })

  /** Karte als Vorlage speichern */
  .post('/cards/:id/save-as-template', async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const card = await assertCard(id, user.id, 'editor');
    const body = (await c.req.json().catch(() => ({}))) as { name?: string };
    const name = (body.name ?? card.title).trim().slice(0, 60) || trK("Vorlage");
    const [labels, items] = await Promise.all([
      db.select({ id: schema.cardLabel.labelId }).from(schema.cardLabel).where(eq(schema.cardLabel.cardId, id)),
      db.select().from(schema.checklistItem).where(eq(schema.checklistItem.cardId, id)),
    ]);
    const data: CardTemplateData = {
      title: card.title,
      description: card.description,
      labelIds: labels.map((l) => l.id),
      checklist: items.sort(byPosition).map((i) => i.text),
      priority: card.priority,
      custom: card.custom ?? {},
      assignCreator: false,
    };
    const row = await db.transaction(async (tx) => {
      const existing = (await tx.select({ id: schema.cardTemplate.id, position: schema.cardTemplate.position }).from(schema.cardTemplate).where(eq(schema.cardTemplate.boardId, card.boardId))).sort(byPosition);
      const [r] = await tx
        .insert(schema.cardTemplate)
        .values({ boardId: card.boardId, name, data, position: keyBetween(existing.at(-1)?.position ?? null, null), createdBy: user.id })
        .returning();
      await emitEvent(tx, { boardId: card.boardId, type: 'templates.changed', actorId: user.id });
      return r!;
    });
    return c.json({ id: row.id, boardId: row.boardId, name: row.name, data: row.data, position: row.position }, 201);
  })

  .patch('/card-templates/:id', zValidator('json', patchOf(cardTemplateInputSchema)), async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const [t] = await db.select().from(schema.cardTemplate).where(eq(schema.cardTemplate.id, id));
    if (!t) throw new HTTPException(404);
    await assertBoard(t.boardId, user.id, 'editor');
    const body = c.req.valid('json');
    await db.transaction(async (tx) => {
      await tx
        .update(schema.cardTemplate)
        .set({ ...(body.name && { name: body.name }), ...(body.data && { data: body.data }) })
        .where(eq(schema.cardTemplate.id, id));
      await emitEvent(tx, { boardId: t.boardId, type: 'templates.changed', actorId: user.id });
    });
    return c.json({ ok: true });
  })

  .delete('/card-templates/:id', async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const [t] = await db.select().from(schema.cardTemplate).where(eq(schema.cardTemplate.id, id));
    if (!t) throw new HTTPException(404);
    await assertBoard(t.boardId, user.id, 'editor');
    await db.transaction(async (tx) => {
      await tx.delete(schema.cardTemplate).where(eq(schema.cardTemplate.id, id));
      await emitEvent(tx, { boardId: t.boardId, type: 'templates.changed', actorId: user.id });
    });
    return c.body(null, 204);
  })

  /* ---------- Automationen ---------- */

  .get('/boards/:id/automations', async (c) => {
    const user = c.get('user');
    const boardId = uuidParam(c.req.param('id'));
    await assertBoard(boardId, user.id, 'viewer');
    const rows = await db.select().from(schema.automation).where(eq(schema.automation.boardId, boardId));
    const refs = await boardRefs(db, boardId);
    const planned = await plannedSummary(db, rows.map((r) => r.id));
    const list = rows
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map((a) => automationDto(a, refs, planned.get(a.id) ?? (a.trigger.type === 'dateReached' || a.mode === 'state' ? { count: 0, next: null, missed: 0 } : undefined)));
    const ids = list.map((a) => a.id);
    const runs = ids.length
      ? await db
          .select({
            id: schema.automationRun.id,
            automationId: schema.automationRun.automationId,
            cardId: schema.automationRun.cardId,
            ok: schema.automationRun.ok,
            message: schema.automationRun.message,
            result: schema.automationRun.result,
            event: schema.automationRun.event,
            revision: schema.automationRun.revision,
            at: schema.automationRun.at,
            cardTitle: schema.card.title,
          })
          .from(schema.automationRun)
          .leftJoin(schema.card, eq(schema.card.id, schema.automationRun.cardId))
          .where(inArray(schema.automationRun.automationId, ids))
          .orderBy(desc(schema.automationRun.id))
          .limit(30)
      : [];
    return c.json({ automations: list, runs: runs.map((r) => ({ ...r, at: r.at.toISOString() })) });
  })

  .post('/boards/:id/automations', noGuests, zValidator('json', automationInputSchema), async (c) => {
    const user = c.get('user');
    const boardId = uuidParam(c.req.param('id'));
    await assertBoard(boardId, user.id, 'editor');
    const body = c.req.valid('json');
    const refs = await boardRefs(db, boardId);
    const st = stored(body);
    await assertFollowTargets(body.actions, boardId, user.id);
    validateAutomation({ trigger: body.trigger, when: st.when ?? { op: 'all', items: st.conditions }, actions: body.actions, mode: st.mode }, refs);
    const row = await db.transaction(async (tx) => {
      const [r] = await tx
        .insert(schema.automation)
        .values({ name: body.name, enabled: body.enabled, trigger: body.trigger, actions: body.actions, ...st, boardId, createdBy: user.id, timeZone: config.timeZone })
        .returning();
      // Zustandsregel: aktuelle Treffer als Ausgangsbasis – nichts wird rückwirkend ausgeführt
      const matching = r!.enabled ? await baselineStateRule(tx, r!) : 0;
      // 0.61: Zeitpunkte planen (nur künftige)
      await planAutomationRule(tx, r!);
      await emitEvent(tx, { boardId, type: 'automations.changed', actorId: user.id });
      return { r: r!, matching };
    });
    return c.json({ ...automationDto(row.r, refs), matching: row.matching }, 201);
  })

  .patch('/automations/:id', noGuests, zValidator('json', patchOf(automationInputSchema)), async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const [a] = await db.select().from(schema.automation).where(eq(schema.automation.id, id));
    if (!a) throw new HTTPException(404);
    await assertBoard(a.boardId, user.id, 'editor');
    const body = c.req.valid('json');
    const onlyToggle = Object.keys(body).every((k) => k === 'enabled' || k === 'expectedRevision');
    // Ältere Clients kennen Regelversion 2 nicht – sie dürfen deren Teile nicht beim Speichern verlieren
    if (a.schemaVersion >= 2 && !onlyToggle && !body.schemaVersion)
      throw new HTTPException(409, { message: trK("Diese Regel nutzt neuere Funktionen. Bitte lade KaBa neu, um sie zu bearbeiten.") });
    const refs = await boardRefs(db, a.boardId);
    const touchesRule =
      body.trigger !== undefined || body.conditions !== undefined || body.when !== undefined || body.actions !== undefined || body.schemaVersion !== undefined || body.once !== undefined;
    let st: ReturnType<typeof stored> | null = null;
    if (touchesRule) {
      const merged = {
        name: a.name,
        enabled: a.enabled,
        trigger: a.trigger,
        conditions: a.conditions,
        actions: a.actions,
        ...(a.when ? { when: a.when, schemaVersion: a.schemaVersion } : {}),
        once: a.once,
        ...body,
      } as AutomationInput;
      st = stored(merged);
      await assertFollowTargets(merged.actions, a.boardId, user.id);
      validateAutomation({ trigger: merged.trigger, when: st.when ?? { op: 'all', items: st.conditions }, actions: merged.actions, mode: st.mode }, refs);
    }
    const row = await db.transaction(async (tx) => {
      const [r] = await tx
        .update(schema.automation)
        .set({
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
          ...(body.trigger !== undefined ? { trigger: body.trigger } : {}),
          ...(body.actions !== undefined ? { actions: body.actions } : {}),
          ...(st ?? {}),
          ...(body.enabled ? { lastError: null } : {}),
          // 0.81: Folgekarten in andere Boards laufen mit den Rechten der Person, die sie eingerichtet hat
          ...(body.actions?.some((x) => x.type === 'createCard' && !!x.boardId) ? { createdBy: user.id } : {}),
          revision: dsql`${schema.automation.revision} + 1`,
        })
        .where(and(eq(schema.automation.id, id), body.expectedRevision ? eq(schema.automation.revision, body.expectedRevision) : undefined))
        .returning();
      if (!r) return null;
      // Zustandsregel neu angelegt, aktiviert oder geändert: neue Ausgangsbasis (nie rückwirkend)
      const rebase = r.mode === 'state' && r.enabled && (touchesRule || (body.enabled === true && !a.enabled));
      if (rebase) await baselineStateRule(tx, r);
      // 0.61: Zeitpunkte neu planen (Regel geändert, ein- oder ausgeschaltet)
      if (touchesRule || body.enabled !== undefined) await planAutomationRule(tx, r);
      await emitEvent(tx, { boardId: a.boardId, type: 'automations.changed', actorId: user.id });
      return r;
    });
    if (!row) {
      const [cur] = await db.select().from(schema.automation).where(eq(schema.automation.id, id));
      return c.json({ error: trK("Jemand hat die Regel inzwischen geändert. Deine Änderung ist nicht gespeichert – lade die Regel neu."), current: cur ? automationDto(cur, refs) : null }, 409);
    }
    return c.json(automationDto(row, refs));
  })

  /**
   * 0.59: „An Karte prüfen“ – wertet eine (auch ungespeicherte) Regel gegen eine Karte aus. Schreibt
   * nichts und verschickt nichts: Bedingungen je Prädikat, erwartete Aktionen, aktuelle Empfänger.
   */
  .post('/boards/:id/automations/preview', zValidator('json', automationPreviewSchema), async (c) => {
    const user = c.get('user');
    const boardId = uuidParam(c.req.param('id'));
    await assertBoard(boardId, user.id, 'viewer');
    const { cardId, rule } = c.req.valid('json');
    const card = await assertCard(cardId, user.id, 'viewer');
    if (card.boardId !== boardId) throw new HTTPException(404);
    const refs = await boardRefs(db, boardId);
    const st = stored(rule as AutomationInput);
    const when = st.when ?? { op: 'all' as const, items: st.conditions };
    const problems = ruleProblems({ trigger: rule.trigger, when, actions: rule.actions }, refs);
    const state = await automationCardState(db, cardId);
    if (!state) throw new HTTPException(404);
    const names = await previewNames(boardId, refs);
    const details: PredicateResult[] = [];
    const tz = config.timeZone;
    // 0.79: Personenbedingungen prüft die Vorschau mit dir als auslösender Person
    const evalState = await withPeople(db, { ...state, now: Date.now(), timeZone: tz }, when, cardId, boardId, user.id);
    const ok = problems.length ? false : evaluateGroup(when, evalState, refs.fields, details);
    // 0.63: Empfänger je Nachricht wie bei der Ausführung (Boardzugriff, je Person einmal)
    const [cardRow] = await db.select({ id: schema.card.id, boardId: schema.card.boardId, ownerId: schema.card.ownerId }).from(schema.card).where(eq(schema.card.id, cardId));
    const actionRecipients = await Promise.all(
      rule.actions.map(async (x) => (x.type === 'notify' ? (await notifyRecipients(db, cardRow!, x.recipients)).map((id) => names.person(id) ?? 'Person') : null)),
    );
    const all = [...new Set(actionRecipients.flatMap((x) => x ?? []))];
    const warnings: string[] = [];
    if (rule.actions.some((x) => x.type === 'archive')) warnings.push(trK("Archiviert die Karte – sie verschwindet aus dem Board."));
    for (const x of rule.actions)
      if (x.type === 'setDate' && !x.onlyIfEmpty && x.which !== 'field' && (x.which === 'start' ? state.startAt : state.dueAt))
        warnings.push(trK("Überschreibt {0} dieser Karte.", x.which === 'start' ? trK("den vorhandenen Start") : trK("die vorhandene Frist")));
    if (rule.trigger.type === 'stateMet') {
      const n = (await boardCardStates(db, boardId)).filter((c) => !c.archived && evaluateGroup(when, { ...c.state, timeZone: tz }, refs.fields)).length;
      if (n) warnings.push(trK("Derzeit passen {0} – sie bleiben beim Speichern unberührt.", n === 1 ? trK("1 Karte") : trK("{0} Karten", n)));
    }
    return c.json({
      problems,
      archived: state.archived,
      conditionsMet: ok,
      conditions: details.map((d) => ({ text: describeCondition(d.predicate, names), ok: d.ok, depth: d.depth, note: predicateNote(d.predicate, evalState, tz) })),
      actions: rule.actions.map((x, i) => ({
        text: describeAction(x, names),
        ...previewAction(x, evalState, tz),
        ...(actionRecipients[i] ? { recipients: actionRecipients[i] } : {}),
        // Zuweisen löst wie von Hand die übliche Zuweisungsmeldung aus – sichtbar, damit keine Doppelmeldung überrascht
        ...(x.type === 'assign' ? { note: trK("Die Person erhält außerdem die übliche Meldung „Dir zugewiesen“.") } : {}),
      })),
      warnings,
      /** 0.61: „Start/Frist erreicht“ – der konkrete Zeitpunkt für diese Karte */
      timing: timingNote(rule.trigger, evalState, tz),
      recipients: all,
      /** Zustandsregeln: läuft beim nächsten Eintritt, nicht rückwirkend */
      stateNote:
        rule.trigger.type === 'stateMet'
          ? ok
            ? trK("Passt aktuell – eine neue Regel läuft hier erst beim nächsten Eintritt in den Zustand (oder über „Auf bestehende Karten anwenden“).")
            : trK("Passt aktuell nicht – sobald alle Bedingungen erfüllt sind, läuft die Regel einmal.")
          : null,
      timeZone: tz,
    });
  })

  /** 0.60: Karten, die eine Zustandsregel gerade erfüllen, ohne dass sie dort lief (Trefferliste vor dem Anwenden) */
  .get('/automations/:id/matches', async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const [a] = await db.select().from(schema.automation).where(eq(schema.automation.id, id));
    if (!a) throw new HTTPException(404);
    await assertBoard(a.boardId, user.id, 'viewer');
    if (a.mode !== 'state') return c.json({ cards: [] });
    return c.json({ cards: await stateRuleMatches(db, a) });
  })

  /**
   * 0.60: „Auf bestehende Karten anwenden“ – ausdrücklich, nach Trefferliste und Bestätigung. Jede Karte in
   * eigener Transaktion; Karten, die inzwischen nicht mehr passen, werden übersprungen.
   */
  .post('/automations/:id/apply', noGuests, zValidator('json', automationApplySchema), async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const [a] = await db.select().from(schema.automation).where(eq(schema.automation.id, id));
    if (!a) throw new HTTPException(404);
    await assertBoard(a.boardId, user.id, 'editor');
    const { cardIds, expectedRevision } = c.req.valid('json');
    if (a.mode !== 'state') throw new HTTPException(400, { message: trK("Nur „Sobald erfüllt“-Regeln lassen sich auf bestehende Karten anwenden.") });
    if (!a.enabled) throw new HTTPException(409, { message: trK("Die Regel ist pausiert.") });
    if (a.revision !== expectedRevision) throw new HTTPException(409, { message: trK("Die Regel wurde inzwischen geändert. Bitte die Trefferliste neu laden.") });
    const refs = await boardRefs(db, a.boardId);
    const problems = ruleProblems({ trigger: a.trigger, when: ruleWhen(a), actions: a.actions }, refs);
    if (problems.length) throw new HTTPException(409, { message: trK("Regel muss repariert werden: {0}", problems[0]) });
    const result = { done: 0, skipped: 0, failed: 0 };
    for (const cardId of [...new Set(cardIds)]) {
      const r = await db.transaction(async (tx) => {
        const [card] = await tx.select({ boardId: schema.card.boardId }).from(schema.card).where(eq(schema.card.id, cardId));
        if (card?.boardId !== a.boardId) return 'notMatching' as const;
        return applyStateRuleToCard(tx, a, cardId, user.id);
      });
      if (r === 'ok') result.done++;
      else if (r === 'failed') result.failed++;
      else result.skipped++;
    }
    return c.json(result);
  })

  /** 0.63: Knöpfe an der Karte – aktive manuelle Regeln eines Boards (schlank, für die Kartendetails) */
  .get('/boards/:id/automation-buttons', async (c) => {
    const user = c.get('user');
    const boardId = uuidParam(c.req.param('id'));
    await assertBoard(boardId, user.id, 'viewer');
    const rows = await db
      .select({ id: schema.automation.id, name: schema.automation.name, trigger: schema.automation.trigger, createdAt: schema.automation.createdAt })
      .from(schema.automation)
      .where(and(eq(schema.automation.boardId, boardId), eq(schema.automation.enabled, true)));
    return c.json(
      rows
        .filter((r) => r.trigger.type === 'manual')
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
        .map((r) => ({ id: r.id, name: r.name, label: (r.trigger as { label: string }).label })),
    );
  })

  /** 0.63: Knopf an einer Karte ausführen (Bearbeitungsrecht an der Karte) */
  .post('/automations/:id/run', zValidator('json', automationRunSchema), async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const { cardId, opId } = c.req.valid('json');
    const [a] = await db.select().from(schema.automation).where(eq(schema.automation.id, id));
    if (!a || a.trigger.type !== 'manual') throw new HTTPException(404);
    const card = await assertCard(cardId, user.id, 'editor');
    if (card.boardId !== a.boardId) throw new HTTPException(404);
    if (!a.enabled) throw new HTTPException(409, { message: trK("Die Regel ist pausiert.") });
    const r = await db.transaction((tx) => applyRuleManually(tx, a, cardId, user.id, opId));
    if (r.status === 'problem') throw new HTTPException(409, { message: r.message ?? trK("Regel muss repariert werden.") });
    if (r.status === 'notMet') {
      const names = await previewNames(a.boardId, await boardRefs(db, a.boardId));
      const open = (r.open ?? []).map((p) => describeCondition(p, names));
      return c.json({ error: r.message ?? trK("Noch nicht möglich: {0}.", open.join('; ')), open }, 409);
    }
    return c.json({ status: r.status, result: r.result, message: r.message });
  })

  /** 0.60: „Nur einmal je Karte“ zurücksetzen – ausdrücklich, für alle Karten der Regel */
  .post('/automations/:id/reset-once', noGuests, async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const [a] = await db.select().from(schema.automation).where(eq(schema.automation.id, id));
    if (!a) throw new HTTPException(404);
    await assertBoard(a.boardId, user.id, 'editor');
    const n = await db.transaction(async (tx) => {
      const r = await tx.update(schema.automationState).set({ ranOnce: false, updatedAt: new Date() }).where(eq(schema.automationState.automationId, id)).returning();
      await emitEvent(tx, { boardId: a.boardId, type: 'automations.changed', actorId: user.id });
      return r.length;
    });
    return c.json({ reset: n });
  })

  .delete('/automations/:id', noGuests, async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const [a] = await db.select().from(schema.automation).where(eq(schema.automation.id, id));
    if (!a) throw new HTTPException(404);
    await assertBoard(a.boardId, user.id, 'editor');
    await db.transaction(async (tx) => {
      await tx.delete(schema.automation).where(eq(schema.automation.id, id));
      await emitEvent(tx, { boardId: a.boardId, type: 'automations.changed', actorId: user.id });
    });
    return c.body(null, 204);
  });

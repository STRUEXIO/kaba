import { trK } from './locale.js';
import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import {
  addLocalDays,
  AUTOMATION_SCHEMA_VERSION,
  DEFAULT_DASH_FILTER,
  allDayIso,
  isGroup,
  groupHasPersonRef,
  mapRuleRefs,
  ruleRefList,
  type ColumnGate,
  type FieldConfig,
  type FormExpr,
  type ConditionGroup,
  builtinInLanguage,
  BUILTIN_TEMPLATES,
  byPosition,
  keysBetween,
  localDateKey,
  normalizeFieldValue,
  type AutomationAction,
  type AutomationCondition,
  type AutomationTrigger,
  type BoardTemplateData,
  type CardTemplateData,
  type CustomField,
  MAX_PINNED_FIELDS,
} from '@kaba/shared';
import { db, schema, type Tx } from './db/index.js';
import { addWatchers, logActivity } from './collab.js';

/* ---------- Platzhalter ⇄ IDs ---------- */

type IdMap = { col: string[]; label: string[]; field: string[] };

function resolveRef(ref: string, map: IdMap): string {
  const m = /^(col|label|field):(\d+)$/.exec(ref);
  if (!m) return ref;
  const id = map[m[1] as keyof IdMap][Number(m[2])];
  if (!id) throw new Error(trK("Vorlage verweist auf unbekanntes Element {0}", ref));
  return id;
}

/** 0.59: alle Verweise einer Regel (auch Regelversion 2) über `mapRuleRefs` auflösen */
const resolveRule = <T extends Parameters<typeof mapRuleRefs>[0]>(a: T, map: IdMap): T =>
  mapRuleRefs(a, { column: (id) => resolveRef(id, map), label: (id) => resolveRef(id, map), field: (id) => resolveRef(id, map) });

/** Regeln mit festen Personen lassen sich nicht in andere Boards übertragen */
export function hasPersonRef(a: { when?: ConditionGroup | null; actions: AutomationAction[]; trigger: AutomationTrigger }, fields: Map<string, { type: string }>): boolean {
  if (a.actions.some((x) => (x.type === 'assign' && x.userId !== 'actor') || (x.type === 'setField' && fields.get(x.fieldId)?.type === 'person'))) return true;
  // 0.81: Folgekarten in andere Boards gehören zu diesem Board-Bestand
  if (a.actions.some((x) => x.type === 'createCard' && !!x.boardId)) return true;
  // 0.63: feste Empfänger oder Teamgruppen gehören zu diesem Team
  if (a.actions.some((x) => x.type === 'notify' && !!x.recipients && (x.recipients.users.length > 0 || x.recipients.groups.length > 0))) return true;
  const personTest = (fieldId: string, value: unknown) => fields.get(fieldId)?.type === 'person' && value !== undefined && value !== null && value !== '';
  if (a.trigger.type === 'fieldChanged' && (personTest(a.trigger.fieldId, a.trigger.from?.value) || personTest(a.trigger.fieldId, a.trigger.to?.value))) return true;
  const walk = (g: ConditionGroup): boolean =>
    g.items.some((x) => (isGroup(x) ? walk(x) : (x.type === 'assignees' && x.mode === 'includes') || (x.type === 'field' && personTest(x.fieldId, x.test.value))));
  return a.when ? walk(a.when) || groupHasPersonRef(a.when) : false;
}

/** 0.80: Feldverweise einer Feld-Einstellung abbilden; `stripPeople`: Personen/Gruppen leeren (anderes Board/Team) */
export function mapFieldConfig(c0: FieldConfig, field: (id: string) => string, stripPeople: boolean): FieldConfig {
  // Zählerstand der laufenden Nummer gehört zum Board – nie übertragen
  const { counter: _c, ...c1 } = c0;
  // 0.82: Formelverweise abbilden
  const c = c1.formula ? { ...c1, formula: { ...c1.formula, expr: mapExpr(c1.formula.expr, field) } } : c1;
  const a = c.approval;
  if (!a) return c;
  return {
    ...c,
    approval: {
      ...a,
      approvers: stripPeople ? { users: [], groups: [] } : a.approvers,
      second: a.second ? { ...a.second, fieldId: field(a.second.fieldId) } : null,
      resetFields: a.resetFields.map(field),
    },
  };
}

/** 0.82: Verweise einer Formel (Feld-IDs) abbilden */
export function mapExpr(e: FormExpr, field: (id: string) => string): FormExpr {
  if (e.k === 'ref' || e.k === 'sum') return { ...e, q: field(e.q) };
  if (e.k === 'op') return { ...e, a: mapExpr(e.a, field), b: mapExpr(e.b, field) };
  return e;
}

/** 0.79: Verweise einer verbindlichen Spaltenregel abbilden (Spalten, Labels, Felder) */
export function mapGate(g: ColumnGate, m: { column: (id: string) => string; label: (id: string) => string; field: (id: string) => string }): ColumnGate {
  const r = mapRuleRefs({ trigger: { type: 'manual', label: 'x' }, when: g.when, actions: [] }, m);
  return { ...g, when: r.when! };
}

/** 0.79: Verweise einer Spaltenregel (zum Prüfen auf Platzhalter) */
export function gateRefList(g: ColumnGate): string[] {
  return ruleRefList({ trigger: { type: 'manual', label: 'x' }, when: g.when, actions: [] });
}
function mapCardData(d: CardTemplateData, map: IdMap): CardTemplateData {
  return {
    ...d,
    labelIds: d.labelIds?.map((l) => resolveRef(l, map)),
    custom: d.custom ? Object.fromEntries(Object.entries(d.custom).map(([k, v]) => [resolveRef(k, map), v])) : undefined,
  };
}

/* ---------- Board aus Vorlage ---------- */

/** Auslöser, die Regelversion 1 schon kannte */
const LEGACY_TRIGGERS = new Set(['moved', 'created', 'completed', 'checklistDone', 'overdue']);

export async function templateData(templateId: string | undefined, userId: string, isAdmin: boolean): Promise<BoardTemplateData> {
  return (await templateSource(templateId, userId, isAdmin)).data;
}

/** 0.67: Vorlage mit Kennung und Fassung (wird am Board gespeichert; spätere Fassungen ändern bestehende Boards nie) */
export async function templateSource(templateId: string | undefined, userId: string, isAdmin: boolean): Promise<{ id: string; version: number; data: BoardTemplateData }> {
  const id = templateId || 'builtin:simple';
  const builtin = builtinInLanguage(BUILTIN_TEMPLATES).find((t) => t.id === id);
  if (builtin) return { id: builtin.id, version: builtin.version ?? 1, data: builtin.data };
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error(trK("Vorlage nicht gefunden"));
  const [t] = await db.select().from(schema.boardTemplate).where(eq(schema.boardTemplate.id, id));
  if (!t || (!t.shared && t.createdBy !== userId && !isAdmin)) throw new Error(trK("Vorlage nicht gefunden"));
  return { id: t.id, version: 1, data: t.data };
}

/** Legt Spalten, Labels, Felder, Kartenvorlagen, Automationen (und optional Beispielkarten) an */
export async function applyBoardTemplate(tx: Tx, boardId: string, data: BoardTemplateData, userId: string, withCards: boolean, opts: { setupDate?: string | null } = {}) {
  const map: IdMap = { col: [], label: [], field: [] };
  const colKeys = keysBetween(null, null, data.columns.length);
  for (const [i, c] of data.columns.entries()) {
    const [r] = await tx
      .insert(schema.column)
      .values({ boardId, title: c.title, position: colKeys[i]!, wipLimit: c.wipLimit ?? null, entryRule: c.entryRule ?? null, exitRule: c.exitRule ?? null, color: c.color ?? null, icon: c.icon ?? null })
      .returning({ id: schema.column.id });
    map.col.push(r!.id);
  }
  // Verbindliche Spaltenregeln erst nach Labels und Feldern (Platzhalter auflösen) – siehe unten
  for (const l of data.labels) {
    const [r] = await tx.insert(schema.label).values({ boardId, name: l.name, color: l.color }).returning({ id: schema.label.id });
    map.label.push(r!.id);
  }
  if (data.fields?.length) {
    const keys = keysBetween(null, null, data.fields.length);
    // 0.86: angeheftete Felder (Kartenübersicht) – höchstens MAX_PINNED_FIELDS, in Reihenfolge der Vorlage
    const pinnedIdx = new Set(data.fields.map((f, i) => (f.pinned ? i : -1)).filter((i) => i >= 0).slice(0, MAX_PINNED_FIELDS));
    for (const [i, f] of data.fields.entries()) {
      const [r] = await tx
        .insert(schema.customField)
        .values({ boardId, name: f.name, type: f.type, options: f.options ?? [], showOnCard: !!f.showOnCard, pinned: pinnedIdx.has(i), position: keys[i]! })
        .returning({ id: schema.customField.id });
      map.field.push(r!.id);
    }
    // 0.80: Einstellungen (Freigabe) erst danach – sie verweisen auf andere Felder (Platzhalter)
    for (const [i, f] of data.fields.entries()) {
      if (!f.config) continue;
      await tx
        .update(schema.customField)
        .set({ config: mapFieldConfig(f.config, (id) => resolveRef(id, map), true) })
        .where(eq(schema.customField.id, map.field[i]!));
    }
  }
  // 0.79: verbindliche Spaltenregeln mit aufgelösten Platzhaltern
  for (const [i, c] of data.columns.entries()) {
    if (!c.entryGate && !c.exitGate && !c.entryAsk && !c.locked && !c.sumLimit) continue;
    const m = { column: (id: string) => resolveRef(id, map), label: (id: string) => resolveRef(id, map), field: (id: string) => resolveRef(id, map) };
    await tx
      .update(schema.column)
      .set({
        entryGate: c.entryGate ? mapGate(c.entryGate, m) : null,
        exitGate: c.exitGate ? mapGate(c.exitGate, m) : null,
        // 0.81: Abfrage beim Hineinziehen und Schreibschutz
        entryAsk: c.entryAsk ? { fieldIds: c.entryAsk.fieldIds.map(m.field), required: c.entryAsk.required.map(m.field) } : null,
        locked: !!c.locked,
        sumLimit: c.sumLimit ? { ...c.sumLimit, fieldId: m.field(c.sumLimit.fieldId) } : null,
      })
      .where(eq(schema.column.id, map.col[i]!));
  }
  if (data.cardTemplates?.length) {
    const keys = keysBetween(null, null, data.cardTemplates.length);
    for (const [i, { name, ...d }] of data.cardTemplates.entries()) {
      await tx.insert(schema.cardTemplate).values({ boardId, name, data: mapCardData(d, map), position: keys[i]!, createdBy: userId });
    }
  }
  for (const a of data.automations ?? []) {
    const r = resolveRule({ trigger: a.trigger, conditions: a.conditions ?? [], when: a.when ?? null, actions: a.actions }, map);
    // 0.67: neuere Auslöser (z. B. Feld geändert) gibt es nur in Regelversion 2
    const v2 = !!r.when || !LEGACY_TRIGGERS.has(r.trigger.type);
    const when = r.when ?? (v2 ? { op: 'all' as const, items: r.conditions } : null);
    await tx.insert(schema.automation).values({
      boardId,
      name: a.name,
      trigger: r.trigger,
      conditions: v2 ? [] : r.conditions,
      when,
      schemaVersion: v2 ? AUTOMATION_SCHEMA_VERSION : 1,
      mode: r.trigger.type === 'stateMet' ? 'state' : 'event',
      once: r.trigger.type === 'stateMet' ? !!a.once : false,
      actions: r.actions,
      createdBy: userId,
    });
  }
  let createdCards: (string | null)[] = [];
  if (withCards && data.cards?.length) {
    const perCol = new Map<number, number>();
    for (const c of data.cards) perCol.set(c.column, (perCol.get(c.column) ?? 0) + 1);
    const keysByCol = new Map([...perCol].map(([col, n]) => [col, keysBetween(null, null, n)]));
    const used = new Map<number, number>();
    const created: (string | null)[] = [];
    for (const { column, after: _after, dueFromSetup, ...d } of data.cards) {
      const colId = map.col[column];
      if (!colId) {
        created.push(null);
        continue;
      }
      const i = used.get(column) ?? 0;
      used.set(column, i + 1);
      const [card] = await tx
        .insert(schema.card)
        .values({ boardId, columnId: colId, title: d.title, position: keysByCol.get(column)![i]!, createdBy: userId })
        .returning({ id: schema.card.id });
      created.push(card!.id);
      await tx.insert(schema.cardColumnHistory).values({ cardId: card!.id, toColumnId: colId, actorId: userId });
      await fillCard(tx, card!.id, boardId, mapCardData(d, map), userId);
      // 0.67: Frist relativ zum Stichtag der Einrichtung (ohne Stichtag: keine Frist)
      if (dueFromSetup !== undefined && opts.setupDate)
        await tx
          .update(schema.card)
          .set({ dueAt: new Date(allDayIso(addLocalDays(opts.setupDate, dueFromSetup))), dueHasTime: false })
          .where(eq(schema.card.id, card!.id));
    }
    // 0.67: Abhängigkeiten zwischen Beispielkarten (nur vorhandene, nie auf sich selbst)
    for (const [i, c] of data.cards.entries()) {
      const id = created[i];
      if (!id) continue;
      const deps = [...new Set(c.after ?? [])].map((j) => created[j]).filter((x): x is string => !!x && x !== id);
      if (deps.length) await tx.insert(schema.cardDependency).values(deps.map((dependsOnId) => ({ cardId: id, dependsOnId, createdBy: userId }))).onConflictDoNothing();
      // 0.89 (K2): beschreibende Beziehungen auf die neuen Karten abbilden (höchstens eine je Paar)
      for (const r of c.relations ?? []) {
        const other = created[r.to];
        if (!other || other === id) continue;
        const [fromCardId, toCardId] = r.kind === 'related' && other < id ? [other, id] : [id, other];
        await tx.insert(schema.cardRelation).values({ boardId, fromCardId, toCardId, kind: r.kind, createdBy: userId }).onConflictDoNothing();
      }
      // 0.90 (K3): offene Rollenplätze (ohne Personen) – schaltet Beteiligte für das neue Board ein
      if (c.roles?.length) {
        await tx.insert(schema.cardParticipation).values(
          c.roles.slice(0, 10).map((r, k) => ({ boardId, cardId: id, participantId: null, role: r.role, contribution: r.contribution ?? null, position: k, createdBy: userId })),
        );
        await tx.update(schema.board).set({ participantsEnabled: true }).where(eq(schema.board.id, boardId));
      }
    }
    createdCards = created;
  }
  // 0.70: geteilte Ansichten (Labels über Platzhalter; Personen nur „ich“/„niemand“)
  if (data.views?.length) {
    const keys = keysBetween(null, null, data.views.length);
    for (const [i, v] of data.views.entries()) {
      const f = v.config.filter ?? {};
      const labels = f.labels?.map((l) => (l === 'none' ? l : resolveRef(l, map)));
      const assignees = f.assignees?.filter((a) => a === 'me' || a === 'none');
      const config = { ...v.config, filter: { ...f, ...(labels ? { labels } : {}), ...(assignees ? { assignees } : {}) } };
      await tx.insert(schema.savedView).values({ boardId, ownerId: null, name: v.name, config, position: keys[i]!, createdBy: userId });
    }
  }
  // 0.70: Boardübersicht aus der Vorlage (sonst beim ersten Öffnen der Standard)
  if (data.overview?.widgets.length) {
    const { newWidgetId } = await import('./routes/dashboards.js');
    await tx
      .insert(schema.dashboard)
      .values({
        scope: 'board',
        boardId,
        title: trK("Boardübersicht"),
        filter: { ...DEFAULT_DASH_FILTER },
        // 0.82: Kennzahl – „board“ und field:N auf dieses Board abbilden
        widgets: data.overview.widgets.map((w) =>
          w.type === 'metric'
            ? {
                ...w,
                id: newWidgetId(),
                config: { ...w.config, map: w.config.map.map((m) => ({ boardId, fieldId: resolveRef(m.fieldId, map), ...(m.labelIds?.length ? { labelIds: m.labelIds.map((l) => resolveRef(l, map)) } : {}) })) },
              }
            : { ...w, id: newWidgetId() },
        ),
      })
      .onConflictDoNothing();
  }
  // 0.67: Formularentwürfe (nie veröffentlicht; fehlende Labels/Felder legt die Formularvorlage an)
  if (data.forms?.length) {
    const { createFormFromTemplate } = await import('./routes/forms.js');
    for (const f of data.forms) {
      const colId = map.col[f.column];
      if (colId) await createFormFromTemplate(tx, boardId, userId, f.template, colId, f.title);
    }
  }
  // 0.89 (K1): erwartetes Ergebnis und wichtige Bezüge (Karten nur, wenn Beispielkarten mitkommen)
  if (data.context) {
    const refs = data.context.refs
      .map((r) => (r.kind === 'card' ? (createdCards[r.card] ? { kind: 'card' as const, cardId: createdCards[r.card]!, purpose: r.purpose ?? null } : null) : { kind: 'link' as const, url: r.url, title: r.title, purpose: r.purpose ?? null }))
      .filter((r): r is NonNullable<typeof r> => !!r)
      .slice(0, 5);
    if (data.context.outcome) await tx.update(schema.board).set({ outcome: data.context.outcome }).where(eq(schema.board.id, boardId));
    // 0.90: Beschreibung nur setzen, wenn das Board noch keine hat (nie eine vorhandene überschreiben)
    if (data.context.description?.trim()) await tx.update(schema.board).set({ description: data.context.description }).where(and(eq(schema.board.id, boardId), isNull(schema.board.description)));
    if (refs.length)
      await tx.insert(schema.boardContextRef).values(
        refs.map((r, i) => ({ boardId, position: i, kind: r.kind, cardId: r.kind === 'card' ? r.cardId : null, url: r.kind === 'link' ? r.url : null, title: r.kind === 'link' ? r.title : null, purpose: r.purpose, createdBy: userId })),
      );
  }
  // Zustandsregeln: Beispielkarten gelten als Bestand (Ausgangsbasis), nicht als neue Treffer
  const { baselineCardFacts, baselineStateRule, planAutomationRule } = await import('./automation.js');
  // 0.67: Beispielkarten bekommen ihren Ausgangsstand, damit die erste echte Änderung Regeln auslöst
  await baselineCardFacts(tx, boardId);
  for (const r of await tx.select().from(schema.automation).where(eq(schema.automation.boardId, boardId))) {
    if (r.mode === 'state') await baselineStateRule(tx, r);
    // 0.61: Zeitpunkte („Start/Frist erreicht“, zeitabhängige Zustände) planen
    await planAutomationRule(tx, r);
  }
}

/* ---------- Kartenvorlage anwenden ---------- */

export async function applyCardTemplate(tx: Tx, cardId: string, boardId: string, templateId: string, userId: string) {
  const [t] = await tx
    .select()
    .from(schema.cardTemplate)
    .where(and(eq(schema.cardTemplate.id, templateId), eq(schema.cardTemplate.boardId, boardId)));
  if (!t) return;
  await fillCard(tx, cardId, boardId, t.data, userId, true);
}

/** Beschreibung, Labels, Checkliste, Priorität, Frist, Felder, Zuständigkeit setzen */
async function fillCard(tx: Tx, cardId: string, boardId: string, d: CardTemplateData, userId: string, keepTitle = false) {
  const patch: Partial<typeof schema.card.$inferInsert> = {};
  if (d.description) patch.description = d.description;
  if (d.priority) patch.priority = d.priority;
  if (d.recurrence) patch.recurrence = d.recurrence;
  if (d.dueInDays !== undefined && d.dueInDays !== null) {
    const now = new Date();
    patch.dueAt = new Date(allDayIso(localDateKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() + d.dueInDays))));
    patch.dueHasTime = false;
  }
  if (d.custom && Object.keys(d.custom).length) {
    const fields = await tx.select().from(schema.customField).where(eq(schema.customField.boardId, boardId));
    const custom: Record<string, unknown> = {};
    for (const [fid, v] of Object.entries(d.custom)) {
      const f = fields.find((x) => x.id === fid);
      if (!f) continue;
      try {
        const val = normalizeFieldValue(f as unknown as CustomField, v);
        if (val !== null) custom[fid] = val;
      } catch {
        /* ungültige Vorlagenwerte überspringen */
      }
    }
    if (Object.keys(custom).length) patch.custom = custom;
  }
  if (!keepTitle) patch.title = d.title;
  if (Object.keys(patch).length) await tx.update(schema.card).set(patch).where(eq(schema.card.id, cardId));
  if (d.labelIds?.length) {
    const valid = (await tx.select({ id: schema.label.id }).from(schema.label).where(eq(schema.label.boardId, boardId))).map((l) => l.id);
    const ids = d.labelIds.filter((l) => valid.includes(l));
    if (ids.length) await tx.insert(schema.cardLabel).values(ids.map((labelId) => ({ cardId, labelId }))).onConflictDoNothing();
  }
  if (d.checklist?.length) {
    const keys = keysBetween(null, null, d.checklist.length);
    await tx.insert(schema.checklistItem).values(d.checklist.map((text, i) => ({ cardId, text, position: keys[i]! })));
  }
  if (d.assignCreator) {
    const added = await tx.insert(schema.cardAssignee).values({ cardId, userId }).onConflictDoNothing().returning();
    if (added.length) {
      await logActivity(tx, cardId, userId, 'assigned', { userId });
      await addWatchers(tx, cardId, [userId]);
    }
  }
  // 0.66: Wiederholung als Serie (Inhalt der fertigen Karte ist die Vorlage künftiger Vorkommen)
  if (d.recurrence) {
    const { applyLegacyRecurrence } = await import('./series.js');
    await applyLegacyRecurrence(tx, cardId, d.recurrence, userId);
  }
}

/* ---------- Board → Vorlage ---------- */

export async function boardToTemplate(boardId: string, includeCards: boolean, maxCards = 200): Promise<BoardTemplateData> {
  const [cols, labels, fields, cardTpls, autos] = await Promise.all([
    db.select().from(schema.column).where(eq(schema.column.boardId, boardId)),
    db.select().from(schema.label).where(eq(schema.label.boardId, boardId)),
    db.select().from(schema.customField).where(eq(schema.customField.boardId, boardId)),
    db.select().from(schema.cardTemplate).where(eq(schema.cardTemplate.boardId, boardId)),
    db.select().from(schema.automation).where(eq(schema.automation.boardId, boardId)).orderBy(asc(schema.automation.createdAt)),
  ]);
  const columns = cols.sort(byPosition);
  const fieldsSorted = fields.sort(byPosition);
  // IDs → Platzhalter
  const rev = new Map<string, string>([
    ...columns.map((c, i) => [c.id, `col:${i}`] as [string, string]),
    ...labels.map((l, i) => [l.id, `label:${i}`] as [string, string]),
    ...fieldsSorted.map((f, i) => [f.id, `field:${i}`] as [string, string]),
  ]);
  const ph = (id: string) => rev.get(id) ?? id;
  const tplCard = (d: CardTemplateData): CardTemplateData => ({
    ...d,
    labelIds: d.labelIds?.map(ph).filter((x) => x.startsWith('label:')),
    custom: d.custom ? Object.fromEntries(Object.entries(d.custom).filter(([k]) => rev.has(k)).map(([k, v]) => [ph(k), v])) : undefined,
  });
  const data: BoardTemplateData = {
    columns: columns.map((c) => {
      // 0.79: verbindliche Regeln als Platzhalter; mit festen Personen/Gruppen nicht übertragbar
      const gate = (g: ColumnGate | null) => (g && !groupHasPersonRef(g.when) ? mapGate(g, { column: ph, label: ph, field: ph }) : null);
      const entryGate = gate(c.entryGate);
      const exitGate = gate(c.exitGate);
      const entryAsk = c.entryAsk ? { fieldIds: c.entryAsk.fieldIds.map(ph), required: c.entryAsk.required.map(ph) } : null;
      return {
        title: c.title,
        wipLimit: c.wipLimit,
        entryRule: c.entryRule,
        exitRule: c.exitRule,
        ...(c.color ? { color: c.color } : {}),
        ...(c.icon ? { icon: c.icon } : {}),
        ...(entryGate ? { entryGate } : {}),
        ...(exitGate ? { exitGate } : {}),
        ...(entryAsk ? { entryAsk } : {}),
        ...(c.locked ? { locked: true } : {}),
        ...(c.sumLimit ? { sumLimit: { ...c.sumLimit, fieldId: ph(c.sumLimit.fieldId) } } : {}),
      };
    }),
    labels: labels.map((l) => ({ name: l.name, color: l.color })),
    fields: fieldsSorted.map((f) => ({ name: f.name, type: f.type, options: f.options, showOnCard: f.showOnCard, ...(f.pinned ? { pinned: true } : {}), ...(f.config ? { config: mapFieldConfig(f.config, ph, true) } : {}) })),
    cardTemplates: cardTpls.sort(byPosition).map((t) => ({ name: t.name, ...tplCard(t.data) })),
    automations: autos
      // Regeln mit Personen-Bezug lassen sich nicht übertragen (andere Teams)
      .filter((a) => !hasPersonRef(a, new Map(fieldsSorted.map((f) => [f.id, f]))))
      .map((a) => {
        const r = mapRuleRefs({ trigger: a.trigger, conditions: a.conditions, when: a.when, actions: a.actions }, { column: ph, label: ph, field: ph });
        return { name: a.name, trigger: r.trigger, ...(r.when ? { when: r.when } : { conditions: r.conditions }), ...(a.once ? { once: true } : {}), actions: r.actions };
      }),
  };
  // 0.70: geteilte Ansichten und Boardübersicht mitnehmen (ohne Personen-IDs und Feldbedingungen)
  const [views, [dash]] = await Promise.all([
    db.select().from(schema.savedView).where(and(eq(schema.savedView.boardId, boardId), isNull(schema.savedView.ownerId))),
    db.select().from(schema.dashboard).where(eq(schema.dashboard.boardId, boardId)),
  ]);
  if (views.length)
    data.views = views.sort(byPosition).slice(0, 12).map((v) => {
      const f = v.config.filter ?? {};
      const labels = f.labels?.map((l) => (l === 'none' ? l : ph(l))).filter((l) => l === 'none' || l.startsWith('label:'));
      const assignees = f.assignees?.filter((a) => a === 'me' || a === 'none');
      return { name: v.name, config: { ...v.config, filter: { ...f, ...(labels ? { labels } : {}), ...(assignees ? { assignees } : {}) } } };
    });
  if (dash?.widgets.length) {
    const widgets = dash.widgets
      .filter((w) => w.type !== 'boards')
      .map((w) => {
        const { boards: _b, fields: _f, assignees, ...rest } = w.filter as Record<string, unknown> & { assignees?: string[] };
        const a = assignees?.filter((x) => x === 'me' || x === 'none');
        const base = { ...w, filter: { ...rest, ...(a?.length ? { assignees: a } : {}) } } as typeof w;
        // 0.82: Kennzahl – nur Zuordnung dieses Boards, als Platzhalter
        // 0.84: mit Labels als Platzhalter; Zuordnung mit gelöschtem Label fällt weg – sonst zählte die Kopie still alle Karten
        if (base.type === 'metric') {
          const map = base.config.map
            .filter((m) => m.boardId === boardId && (m.labelIds ?? []).every((l) => ph(l).startsWith('label:')))
            .map((m) => ({ boardId: 'board', fieldId: ph(m.fieldId), ...(m.labelIds?.length ? { labelIds: m.labelIds.map(ph) } : {}) }));
          return { ...base, config: { ...base.config, map } };
        }
        return base;
      });
    if (widgets.length) data.overview = { widgets };
  }
  if (includeCards) {
    const cards = (await db.select().from(schema.card).where(and(eq(schema.card.boardId, boardId), isNull(schema.card.archivedAt)))).sort(byPosition);
    const ids = cards.map((c) => c.id);
    const [cl, cls] = ids.length
      ? await Promise.all([
          db.select().from(schema.cardLabel).where(inArray(schema.cardLabel.cardId, ids)),
          db.select().from(schema.checklistItem).where(inArray(schema.checklistItem.cardId, ids)),
        ])
      : [[], []];
    data.cards = cards.slice(0, maxCards).map((c) => ({
      column: columns.findIndex((x) => x.id === c.columnId),
      title: c.title,
      description: c.description,
      priority: c.priority,
      recurrence: c.recurrence ?? undefined,
      labelIds: cl.filter((x) => x.cardId === c.id).map((x) => ph(x.labelId)),
      checklist: cls.filter((x) => x.cardId === c.id).sort(byPosition).map((x) => x.text),
      custom: Object.fromEntries(Object.entries(c.custom ?? {}).filter(([k]) => rev.has(k)).map(([k, v]) => [ph(k), v])),
    }));
    // 0.89 (K2): beschreibende Beziehungen zwischen mitgenommenen Karten (Index statt ID)
    const index = new Map(cards.slice(0, maxCards).map((c, i) => [c.id, i]));
    const rels = ids.length ? await db.select().from(schema.cardRelation).where(eq(schema.cardRelation.boardId, boardId)) : [];
    for (const r of rels) {
      const from = index.get(r.fromCardId);
      const to = index.get(r.toCardId);
      if (from === undefined || to === undefined) continue;
      const card = data.cards[from]!;
      card.relations = [...(card.relations ?? []), { kind: r.kind, to }];
    }
    // 0.90 (K3): Beteiligungen nur als offene Rollenplätze – nie Namen, Organisationen oder Beitragstexte
    const { openRolesFor } = await import('./routes/participants.js');
    const roles = await openRolesFor(db, cards.slice(0, maxCards).map((c) => c.id));
    for (const [i, c] of cards.slice(0, maxCards).entries()) {
      const r = roles.get(c.id);
      if (r?.length) data.cards[i]!.roles = r.slice(0, 10);
    }
  }
  // 0.89 (K1): erwartetes Ergebnis und Bezüge (Karten nur mit Beispielkarten, Links; nie Dateien oder Personen)
  const [b] = await db.select({ outcome: schema.board.outcome, description: schema.board.description }).from(schema.board).where(eq(schema.board.id, boardId));
  const refRows = await db.select().from(schema.boardContextRef).where(eq(schema.boardContextRef.boardId, boardId)).orderBy(asc(schema.boardContextRef.position));
  const cardIndex = new Map((data.cards ?? []).map((_, i) => [i, i]));
  const exportedIds = includeCards
    ? (await db.select({ id: schema.card.id, columnId: schema.card.columnId, position: schema.card.position }).from(schema.card).where(and(eq(schema.card.boardId, boardId), isNull(schema.card.archivedAt))))
        .sort(byPosition)
        .slice(0, maxCards)
        .map((c) => c.id)
    : [];
  const refs: NonNullable<BoardTemplateData['context']>['refs'] = [];
  for (const r of refRows) {
    if (r.kind === 'link' && r.url && r.title) refs.push({ kind: 'link', url: r.url, title: r.title, purpose: r.purpose });
    if (r.kind === 'card' && r.cardId) {
      const i = exportedIds.indexOf(r.cardId);
      if (i >= 0 && cardIndex.has(i)) refs.push({ kind: 'card', card: i, purpose: r.purpose });
    }
  }
  if (b?.outcome || b?.description || refs.length) data.context = { ...(b?.description ? { description: b.description } : {}), outcome: b?.outcome ?? null, refs };
  return data;
}

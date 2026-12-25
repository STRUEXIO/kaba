import { uiRegion } from '@kaba/shared';
import { trK } from './locale.js';
/*
 * Formulare (0.30): Prüfung der Zuordnung gegen das Board, Veröffentlichung, Ausfüllsitzungen und die
 * atomare Kartenanlage aus einer Einsendung (T01–T03). Der fachliche Auswerter liegt in packages/shared/forms.ts.
 */
import { createHash, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { HTTPException } from 'hono/http-exception';
import { and, asc, eq, inArray, isNull, lt, sql as dsql } from 'drizzle-orm';
import {
  allDayIso,
  byPosition,
  checkFormStructure,
  EMBED_ORIGIN,
  evaluateForm,
  FORM_FIELD_COMPAT,
  flattenQuestions,
  FormInputError,
  keysBetween,
  localDateKey,
  normalizeAnswers,
  normalizeFieldValue,
  resolveFormCard,
  resolveOptionMap,
  submissionNumber,
  suggestOptionMap,
  validateForm,
  type CardTemplateSnapshot,
  type CustomField,
  type FieldOption,
  type FormAnswers,
  type FormCardResult,
  type FormDefIssue,
  type FormDefinition,
  type FormEvaluation,
  type FormQuestion,
  type FormUploadInfo,
  type Role,
} from '@kaba/shared';
import { db, schema, type Tx } from './db/index.js';
import { addWatchers, logActivity, notify } from './collab.js';
import { finishCardCreate, insertCard } from './cardCreate.js';
import { storagePath } from './storage.js';
import type { FormAccess } from './db/schema.js';
import { scannerConfigured } from './scan.js';
import { lockCard } from './automation.js';
import { emitCard } from './routes/cards.js';
import { emitEvent } from './events.js';
import { labelDto } from './serialize.js';
import { sha256 } from './tokens.js';

type Q = typeof db | Tx;
type FormRow = typeof schema.boardForm.$inferSelect;
type VersionRow = typeof schema.formVersion.$inferSelect;
type SessionRow = typeof schema.formSession.$inferSelect;

export const INTERNAL_SESSION_DAYS = 30;

/* ---------- Boardkontext ---------- */

export interface BoardCtx {
  board: typeof schema.board.$inferSelect;
  columns: { id: string; title: string; position: string }[];
  labels: { id: string; name: string; color: string }[];
  fields: CustomField[];
  roles: Map<string, Role>;
}

export async function loadBoardCtx(q: Q, boardId: string): Promise<BoardCtx> {
  const [board] = await q.select().from(schema.board).where(eq(schema.board.id, boardId));
  if (!board) throw new HTTPException(404, { message: trK("Board nicht gefunden") });
  const [cols, labels, fields, access] = await Promise.all([
    q.select({ id: schema.column.id, title: schema.column.title, position: schema.column.position }).from(schema.column).where(eq(schema.column.boardId, boardId)),
    q.select({ id: schema.label.id, name: schema.label.name, color: schema.label.color }).from(schema.label).where(eq(schema.label.boardId, boardId)),
    q.select().from(schema.customField).where(eq(schema.customField.boardId, boardId)),
    q.select({ userId: schema.boardAccess.userId, role: schema.boardAccess.role }).from(schema.boardAccess).where(eq(schema.boardAccess.boardId, boardId)),
  ]);
  return {
    board,
    columns: cols.sort(byPosition),
    labels,
    fields: (fields as unknown as CustomField[]).sort(byPosition),
    roles: new Map(access.map((a) => [a.userId, a.role as Role])),
  };
}

export async function cardTemplateSnapshot(q: Q, boardId: string, templateId: string | null | undefined): Promise<CardTemplateSnapshot | null> {
  if (!templateId) return null;
  const [t] = await q
    .select()
    .from(schema.cardTemplate)
    .where(and(eq(schema.cardTemplate.id, templateId), eq(schema.cardTemplate.boardId, boardId)));
  if (!t) return null;
  // Vorlagenoption „Ersteller zuweisen“ gilt für Formulare nicht (T03)
  return { description: t.data.description ?? null, labelIds: t.data.labelIds ?? [], checklist: t.data.checklist ?? [], priority: t.data.priority, dueInDays: t.data.dueInDays ?? null };
}

const editorUp = (r: Role | undefined) => r === 'editor' || r === 'owner';

/* ---------- Auswahloptionen ↔ Feldoptionen ---------- */

/** Auswahl über gespeicherte Options-IDs (F03); Bezeichnungen nur für Meldungen */
function optionMap(q: FormQuestion, field: CustomField, explicit: Record<string, string> | null | undefined): { map: Map<string, string>; missing: string[] } {
  const r = resolveOptionMap(q.options ?? [], field.options as FieldOption[], explicit);
  return { map: r.map, missing: r.missing.map((o) => o.label) };
}

/** Beim Veröffentlichen: fehlende Options-Zuordnungen aus dem eindeutigen Vorschlag festschreiben */
export function freezeOptionMaps(def: FormDefinition, ctx: BoardCtx): FormDefinition {
  const flat = new Map(flattenQuestions(def).map((f) => [f.q.id, f.q]));
  let changed = false;
  const fields = def.mapping.fields.map((m) => {
    if (m.options) return m;
    const field = ctx.fields.find((x) => x.id === m.fieldId);
    const q = flat.get(m.q);
    if (!field || !q || (field.type !== 'select' && field.type !== 'multiselect') || (q.type !== 'choice' && q.type !== 'multichoice')) return m;
    changed = true;
    return { ...m, options: suggestOptionMap(q.options ?? [], field.options as FieldOption[]) };
  });
  return changed ? { ...def, mapping: { ...def.mapping, fields } } : def;
}

/* ---------- Zuordnung prüfen (V01) ---------- */

export function checkMapping(def: FormDefinition, ctx: BoardCtx, snapshotMissing: boolean): FormDefIssue[] {
  const issues: FormDefIssue[] = [];
  const bad = (where: string, message: string, blocking = true) => issues.push({ where, message, blocking });
  const m = def.mapping;
  const flat = new Map(flattenQuestions(def).map((f) => [f.q.id, f]));
  const col = (id: string | null | undefined) => !!id && ctx.columns.some((c) => c.id === id);
  if (!m.columnId || !col(m.columnId)) bad('mapping', trK("Bitte eine Zielspalte wählen."));
  else if (!m.columnConfirmed) bad('mapping', trK("Bitte die Zielspalte bestätigen."));
  const refs = [...m.title.matchAll(/\{\{q:([\w-]+)\}\}/g)].map((x) => x[1]!);
  if (!m.title.trim()) bad('mapping', trK("Der Kartentitel ist leer."));
  for (const r of refs) {
    const f = flat.get(r);
    if (!f) bad('mapping', trK("Der Kartentitel verwendet eine Frage, die es nicht mehr gibt."));
    else if (f.section?.repeat) bad('mapping', trK("Kartentitel: „{0}“ liegt in einem wiederholbaren Abschnitt.", f.q.label));
  }
  for (const id of m.description.questionIds ?? []) if (!flat.has(id) && !def.pages.some((p) => p.items.some((i) => i.id === id))) bad('mapping', trK("Die Beschreibung verwendet eine Frage, die es nicht mehr gibt."));
  for (const f of m.fields) {
    const field = ctx.fields.find((x) => x.id === f.fieldId);
    const fq = flat.get(f.q);
    if (!field) {
      bad('mapping', trK("Ein zugeordnetes Boardfeld gibt es nicht mehr."));
      continue;
    }
    if (!fq) {
      bad('mapping', trK("Feld „{0}“: Die Frage gibt es nicht mehr.", field.name));
      continue;
    }
    if (fq.section?.repeat) bad('mapping', trK("Feld „{0}“: Antworten aus wiederholbaren Abschnitten stehen in der Beschreibung, nicht in Feldern.", field.name));
    if (!FORM_FIELD_COMPAT[fq.q.type].includes(field.type)) bad('mapping', trK("Feld „{0}“ passt nicht zur Frage „{1}“.", field.name, fq.q.label));
    if ((field.type === 'select' || field.type === 'multiselect') && (fq.q.type === 'choice' || fq.q.type === 'multichoice')) {
      const { missing } = optionMap(fq.q, field, f.options);
      if (missing.length)
        bad('mapping', trK("Feld „{0}“: Für {1} ist keine Option des Boardfelds zugeordnet (gelöscht, nicht gewählt oder mehrdeutig).", field.name, missing.map((x) => `„${x}“`).join(', ')));
    }
  }
  const dateQ = (q: string, what: string) => {
    const f = flat.get(q);
    if (!f || (f.q.type !== 'date' && f.q.type !== 'datetime') || f.section?.repeat) bad('mapping', trK("{0}: Bitte eine Datumsfrage wählen.", what));
  };
  if (m.start) dateQ(m.start.q, trK("Beginn"));
  if (m.due && 'q' in m.due) dateQ(m.due.q, trK("Fälligkeit"));
  if (m.coverQ) {
    const f = flat.get(m.coverQ);
    if (!f || f.q.type !== 'file') bad('mapping', trK("Titelbild: Bitte eine Dateifrage wählen."));
  }
  if (m.contactQ) {
    const f = flat.get(m.contactQ);
    if (!f || !['email', 'text', 'phone'].includes(f.q.type) || f.section?.repeat) bad('mapping', trK("Kontaktangabe: Bitte eine E-Mail-, Telefon- oder Textfrage wählen."));
  }
  const labelOk = (id: string) => ctx.labels.some((l) => l.id === id);
  for (const id of m.labelIds) if (!labelOk(id)) bad('mapping', trK("Ein vorgegebenes Label gibt es nicht mehr."));
  for (const id of m.assigneeIds) if (!editorUp(ctx.roles.get(id))) bad('mapping', trK("Eine vorgesehene Person kann im Board nicht mehr bearbeiten."));
  if (snapshotMissing) bad('mapping', trK("Die gewählte Kartenvorlage gibt es nicht mehr."));
  for (const r of def.routes) {
    const w = trK("Regel „{0}“", r.name);
    if (r.columnId && !col(r.columnId)) bad(`route:${r.id}`, trK("{0}: Die Zielspalte gibt es nicht mehr.", w));
    for (const id of r.labels?.ids ?? []) if (!labelOk(id)) bad(`route:${r.id}`, trK("{0}: Ein Label gibt es nicht mehr.", w));
    for (const id of r.assignees?.ids ?? []) if (!editorUp(ctx.roles.get(id))) bad(`route:${r.id}`, trK("{0}: Eine Person kann im Board nicht mehr bearbeiten.", w));
    if (!r.when.items.length) bad(`route:${r.id}`, trK("{0} hat keine Bedingung. Der Standardfall gilt ohnehin, wenn keine Regel passt.", w));
  }
  return issues;
}

/** Gespeicherte Beispielantworten als Tests (U03, V01) */
export function runFormTests(def: FormDefinition, snapshot: CardTemplateSnapshot | null): FormDefIssue[] {
  const issues: FormDefIssue[] = [];
  if (!def.tests.length) issues.push({ where: 'tests', message: trK("Bitte in der Vorschau mindestens eine Beispielantwort als Testfall speichern („Ergebnis prüfen“)."), blocking: true });
  for (const t of def.tests) {
    try {
      const ev = evaluateForm(def, normalizeAnswers(def, t.answers));
      const v = validateForm(def, ev, { savedExample: true });
      const card = resolveFormCard(def, ev, { snapshot });
      const errs = [...v.map((i) => i.message), ...card.errors];
      if (errs.length) issues.push({ where: `test:${t.id}`, message: trK("Testfall „{0}“: {1}", t.name, errs[0]), blocking: true });
    } catch (e) {
      issues.push({ where: `test:${t.id}`, message: trK("Testfall „{0}“ passt nicht mehr zu den Fragen ({1})", t.name, (e as Error).message), blocking: true });
    }
  }
  return issues;
}

export async function fullCheck(q: Q, form: FormRow, def: FormDefinition): Promise<{ issues: FormDefIssue[]; snapshot: CardTemplateSnapshot | null }> {
  const ctx = await loadBoardCtx(q, form.boardId);
  const snapshot = await cardTemplateSnapshot(q, form.boardId, def.mapping.cardTemplateId);
  const issues = [
    ...checkFormStructure(def),
    ...checkMapping(def, ctx, !!def.mapping.cardTemplateId && !snapshot),
    ...runFormTests(def, snapshot),
  ];
  if (!form.access.allTeam && !form.access.groupIds.length && !form.access.userIds.length && !form.publicEnabled)
    issues.push({ where: 'access', message: trK("Unter „Zugang“ festlegen, wer das Formular ausfüllen darf."), blocking: true });
  if (form.publicEnabled && flattenQuestions(def).some((f) => f.q.type === 'file') && !scannerConfigured())
    issues.push({
      where: 'access',
      message: trK("Öffentliche Formulare mit Dateifragen brauchen eine Virenprüfung. Bitte die Administration, KABA_CLAMAV einzurichten – oder entferne die Dateifragen."),
      blocking: true,
    });
  return { issues, snapshot };
}

/* ---------- Simulation („Ergebnis prüfen“) ---------- */

export interface SimulatedCard {
  column: string | null;
  title: string;
  description: string | null;
  labels: string[];
  priority: number;
  assignees: string[];
  start: string | null;
  due: string | null;
  fields: { name: string; value: string }[];
  route: string | null;
  origins: Record<string, string>;
  errors: string[];
  hints: string[];
}

export async function simulate(q: Q, boardId: string, def: FormDefinition, rawAnswers: unknown): Promise<{ ev: FormEvaluation; card: SimulatedCard; issues: { key: string; message: string }[] }> {
  const ctx = await loadBoardCtx(q, boardId);
  const snapshot = await cardTemplateSnapshot(q, boardId, def.mapping.cardTemplateId);
  let answers: FormAnswers;
  try {
    answers = normalizeAnswers(def, rawAnswers);
  } catch (e) {
    throw new HTTPException(400, { message: (e as Error).message });
  }
  const ev = evaluateForm(def, answers);
  const issues = validateForm(def, ev, { uploads: [] });
  const res = resolveFormCard(def, ev, { snapshot });
  const names = new Map((await q.select({ id: schema.user.id, name: schema.user.name }).from(schema.user).where(inArray(schema.user.id, res.assigneeIds.length ? res.assigneeIds : ['-']))).map((u) => [u.id, u.name]));
  const hints: string[] = [];
  const assignees = res.assigneeIds.filter((id) => {
    const ok = editorUp(ctx.roles.get(id));
    if (!ok) hints.push(trK("{0} kann im Board nicht mehr bearbeiten – die Karte bliebe unzugewiesen.", names.get(id) ?? trK("Eine Person")));
    return ok;
  });
  const flat = new Map(flattenQuestions(def).map((f) => [f.q.id, f.q]));
  const fields = res.custom.flatMap((c) => {
    const field = ctx.fields.find((f) => f.id === c.fieldId);
    const qq = flat.get(c.q);
    if (!field || !qq) return [];
    return [{ name: field.name, value: fieldDisplay(qq, field, c.value, optionsOf(def, c)) }];
  });
  const dt = (d: FormCardResult['dueAt'], days: number | null) =>
    d ? (d.hasTime ? new Date(d.iso).toLocaleString(uiRegion(), { timeZone: 'Europe/Berlin' }) : d.iso.slice(0, 10).split('-').reverse().join('.')) : days != null ? trK("in {0} {1} ab Eingang", days, days === 1 ? trK("Tag") : trK("Tagen")) : null;
  return {
    ev,
    issues,
    card: {
      column: ctx.columns.find((c) => c.id === res.columnId)?.title ?? null,
      title: res.title,
      description: res.description,
      labels: res.labelIds.map((id) => ctx.labels.find((l) => l.id === id)?.name || trK("Label")).filter(Boolean),
      priority: res.priority,
      assignees: assignees.map((id) => names.get(id) ?? '?'),
      start: dt(res.startAt, null),
      due: dt(res.dueAt, res.dueInDays),
      fields,
      route: res.routeName,
      origins: res.origins,
      errors: res.errors,
      hints,
    },
  };
}

const optionsOf = (def: FormDefinition, c: { fieldId: string; q: string }) => def.mapping.fields.find((m) => m.fieldId === c.fieldId && m.q === c.q)?.options;

function fieldDisplay(q: FormQuestion, field: CustomField, v: unknown, options?: Record<string, string> | null): string {
  if ((field.type === 'select' || field.type === 'multiselect') && (q.type === 'choice' || q.type === 'multichoice')) {
    // Vorschau zeigt, was im Boardfeld landet (Zieloption), nicht die Formularbeschriftung
    const { map } = optionMap(q, field, options);
    const label = (id: string) => (field.options as FieldOption[]).find((o) => o.id === map.get(id))?.label ?? trK("(nicht zugeordnet)");
    return (Array.isArray(v) ? (v as string[]) : [String(v)]).map(label).join(', ');
  }
  if (Array.isArray(v)) return (v as string[]).map((id) => q.options?.find((o) => o.id === id)?.label ?? '').join(', ');
  if (typeof v === 'boolean') return v ? trK("Ja") : trK("Nein");
  if (typeof v === 'number') return field.type === 'currency' ? v.toLocaleString(uiRegion(), { style: 'currency', currency: 'EUR' }) : v.toLocaleString(uiRegion());
  if (q.type === 'choice') return q.options?.find((o) => o.id === v)?.label ?? String(v);
  return String(v);
}

/** Antwortwert → Boardfeldwert (Auswahl über die gespeicherten Options-IDs) */
function toFieldValue(q: FormQuestion, field: CustomField, v: unknown, options: Record<string, string> | null | undefined): unknown {
  if (q.type === 'choice' && field.type === 'select') return optionMap(q, field, options).map.get(String(v)) ?? Symbol.for('missing');
  if (q.type === 'choice' && field.type === 'text') return q.options?.find((o) => o.id === v)?.label ?? null;
  if (q.type === 'multichoice') {
    const { map } = optionMap(q, field, options);
    const ids = (v as string[]).map((x) => map.get(x));
    return ids.some((x) => !x) ? Symbol.for('missing') : ids;
  }
  if (q.type === 'datetime' && field.type === 'date') return localDateKey(new Date(String(v)));
  if (q.type === 'rating' && field.type === 'number') return v;
  return v;
}

/* ---------- Zugang (A01) ---------- */

export async function canSubmitInternal(q: Q, form: FormRow, board: { teamId: string | null }, userId: string): Promise<boolean> {
  const a: FormAccess = form.access;
  if (a.userIds.includes(userId)) return true;
  if (!board.teamId) return false;
  const [member] = await q
    .select({ role: schema.teamMember.role })
    .from(schema.teamMember)
    .where(and(eq(schema.teamMember.teamId, board.teamId), eq(schema.teamMember.userId, userId)));
  if (!member) return false;
  const [blocked] = await q
    .select({ u: schema.teamAccessBlock.userId })
    .from(schema.teamAccessBlock)
    .where(and(eq(schema.teamAccessBlock.teamId, board.teamId), eq(schema.teamAccessBlock.userId, userId)));
  if (blocked) return false;
  if (a.allTeam) return true;
  if (!a.groupIds.length) return false;
  const g = await q
    .select({ id: schema.groupMember.groupId })
    .from(schema.groupMember)
    .innerJoin(schema.teamGroup, eq(schema.teamGroup.id, schema.groupMember.groupId))
    .where(and(eq(schema.groupMember.userId, userId), inArray(schema.groupMember.groupId, a.groupIds), eq(schema.teamGroup.teamId, board.teamId)));
  return g.length > 0;
}

export type FormClosedReason = 'draft' | 'paused' | 'archived' | 'notYet' | 'closed' | 'full' | 'repair' | 'withdrawn' | 'board';

/** Alle Plätze vergeben? Einsendungen auf der Warteliste belegen keinen (0.108) */
export const placesFull = (f: Pick<FormRow, 'maxSubmissions' | 'submissionCount' | 'waitlistCount'>) => f.maxSubmissions != null && f.submissionCount - f.waitlistCount >= f.maxSubmissions;

/** Wer wartet gerade (Karte nicht archiviert), in der Reihenfolge des Eingangs; `upTo`: nur bis zu dieser Nummer */
export async function waitingCount(q: Q, formId: string, upTo?: number): Promise<number> {
  const [r] = await q
    .select({ n: dsql<number>`count(*)::int` })
    .from(schema.formSubmission)
    .innerJoin(schema.card, eq(schema.card.id, schema.formSubmission.cardId))
    .where(and(eq(schema.formSubmission.formId, formId), eq(schema.formSubmission.waitlisted, true), isNull(schema.card.archivedAt), ...(upTo !== undefined ? [dsql`${schema.formSubmission.seq} <= ${upTo}`] : [])));
  return r?.n ?? 0;
}

/**
 * Kommt die nächste Einsendung auf die Warteliste? Auch wenn wieder ein Platz frei ist, solange noch jemand wartet –
 * sonst überholten Neue die Wartenden. Nachrücken entscheidet immer ein Mensch.
 */
export async function goesToWaitlist(q: Q, f: FormRow): Promise<boolean> {
  return f.waitlist && f.maxSubmissions != null && (placesFull(f) || (await waitingCount(q, f.id)) > 0);
}

export const WAITLIST_LABEL = trK("Warteliste");
/** Label „Warteliste“ des Boards; legt es an, wenn es fehlt (auch nach dem Löschen) */
async function waitlistLabel(tx: Tx, boardId: string): Promise<string> {
  const [hit] = await tx.select({ id: schema.label.id }).from(schema.label).where(and(eq(schema.label.boardId, boardId), eq(schema.label.name, WAITLIST_LABEL))).limit(1);
  if (hit) return hit.id;
  const [r] = await tx.insert(schema.label).values({ boardId, name: WAITLIST_LABEL, color: 'orange' }).returning();
  await emitEvent(tx, { boardId, type: 'label.upserted', actorId: null, entityId: r!.id, payload: labelDto(r!) });
  return r!.id;
}

/** Nachrücken: aus dem Wartelistenplatz wird ein Platz – auch über die Höchstzahl hinaus, das entscheidet die Leitung */
export async function promoteSubmission(form: FormRow, submissionId: string, userId: string): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.select({ id: schema.boardForm.id }).from(schema.boardForm).where(eq(schema.boardForm.id, form.id)).for('update');
    const [s] = await tx
      .update(schema.formSubmission)
      .set({ waitlisted: false, promotedAt: new Date() })
      .where(and(eq(schema.formSubmission.id, submissionId), eq(schema.formSubmission.formId, form.id), eq(schema.formSubmission.waitlisted, true)))
      .returning();
    if (!s) throw new HTTPException(409, { message: trK("Diese Einsendung steht nicht (mehr) auf der Warteliste.") });
    await tx.update(schema.boardForm).set({ waitlistCount: dsql`greatest(${schema.boardForm.waitlistCount} - 1, 0)` }).where(eq(schema.boardForm.id, form.id));
    await lockCard(tx, s.cardId);
    const labels = await tx.select({ id: schema.label.id }).from(schema.label).where(and(eq(schema.label.boardId, form.boardId), eq(schema.label.name, WAITLIST_LABEL)));
    if (labels.length) await tx.delete(schema.cardLabel).where(and(eq(schema.cardLabel.cardId, s.cardId), inArray(schema.cardLabel.labelId, labels.map((l) => l.id))));
    await logActivity(tx, s.cardId, userId, 'automation', { name: trK("Formular „{0}“", form.title), text: trK("Von der Warteliste nachgerückt.") });
    await emitCard(tx, s.cardId, userId);
  });
}

/** Seiten, die das Formular einbetten dürfen – nur solange es öffentlich und aktiv ist. Wirft nie (läuft beim Seitenaufruf). */
export async function embedOriginsOf(token: string): Promise<string[]> {
  try {
    const [f] = await db
      .select({ origins: schema.boardForm.embedOrigins, on: schema.boardForm.publicEnabled, status: schema.boardForm.status })
      .from(schema.boardForm)
      .where(eq(schema.boardForm.linkTokenHash, sha256(token)));
    return f?.on && f.status === 'active' ? f.origins.filter((o) => EMBED_ORIGIN.test(o)) : [];
  } catch {
    return [];
  }
}

/** Laufzeitregeln, die auch für bereits begonnene Sitzungen gelten (V02) */
export function runtimeBlock(form: FormRow, board: { archivedAt: Date | null }, version: VersionRow | null, now = new Date()): FormClosedReason | null {
  if (board.archivedAt) return 'board';
  if (form.status === 'archived') return 'archived';
  if (form.status === 'draft' || !form.activeVersionId) return 'draft';
  if (form.status === 'paused') return 'paused';
  if (form.repairIssues?.length) return 'repair';
  if (version?.withdrawnAt) return 'withdrawn';
  if (form.opensAt && now < form.opensAt) return 'notYet';
  if (form.closesAt && now >= form.closesAt) return 'closed';
  if (!form.waitlist && placesFull(form)) return 'full';
  return null;
}

/**
 * Die Veröffentlichung ist eine Fähigkeit der veröffentlichenden Besitzerin (A03): Ist sie nicht mehr
 * Besitzerin, wird das Formular vorsorglich pausiert, bis eine aktuelle Besitzerin es wieder aufnimmt.
 */
export async function publisherLost(q: Q, form: FormRow): Promise<boolean> {
  if (form.status !== 'active' || !form.publishedBy) return false;
  const [a] = await q
    .select({ role: schema.boardAccess.role })
    .from(schema.boardAccess)
    .where(and(eq(schema.boardAccess.boardId, form.boardId), eq(schema.boardAccess.userId, form.publishedBy)));
  if (a?.role === 'owner') return false;
  setImmediate(
    () =>
      void db
        .update(schema.boardForm)
        .set({ status: 'paused', pauseReason: 'owner_lost', updatedAt: new Date() })
        .where(and(eq(schema.boardForm.id, form.id), eq(schema.boardForm.status, 'active')))
        .catch(() => undefined),
  );
  return true;
}

export const CLOSED_TEXT: Record<FormClosedReason, string> = {
  draft: trK("Dieses Formular ist noch nicht veröffentlicht."),
  paused: trK("Dieses Formular nimmt gerade keine Einsendungen an."),
  archived: trK("Dieses Formular gibt es nicht mehr."),
  notYet: trK("Dieses Formular ist noch nicht geöffnet."),
  closed: trK("Die Einsendefrist für dieses Formular ist abgelaufen."),
  full: trK("Dieses Formular hat die maximale Zahl an Einsendungen erreicht."),
  repair: trK("Dieses Formular wird gerade überarbeitet und nimmt vorübergehend keine Einsendungen an."),
  withdrawn: trK("Diese Fassung des Formulars wurde zurückgezogen. Bitte lade das Formular neu."),
  board: trK("Dieses Formular nimmt keine Einsendungen mehr an."),
};

/* ---------- Uploads ---------- */

export async function sessionUploads(q: Q, sessionId: string): Promise<(typeof schema.formUpload.$inferSelect)[]> {
  return q.select().from(schema.formUpload).where(eq(schema.formUpload.sessionId, sessionId)).orderBy(asc(schema.formUpload.createdAt));
}

export const uploadInfo = (u: typeof schema.formUpload.$inferSelect): FormUploadInfo => ({
  id: u.id,
  key: u.questionKey,
  name: u.filename,
  mime: u.mime,
  size: u.size,
  status: u.status,
});

/** Datei-IDs in den Antworten müssen zu dieser Sitzung und genau dieser Frage gehören (D01) */
export function checkUploadRefs(def: FormDefinition, answers: FormAnswers, uploads: FormUploadInfo[]): void {
  const byId = new Map(uploads.map((u) => [u.id, u]));
  const check = (key: string, v: unknown) => {
    for (const id of Array.isArray(v) ? (v as string[]) : []) {
      const u = byId.get(id);
      if (!u || u.key !== key) throw new FormInputError(trK("Eine Datei gehört nicht zu dieser Frage."));
    }
  };
  for (const f of flattenQuestions(def)) {
    if (f.q.type !== 'file') continue;
    if (f.section?.repeat) {
      const rows = answers[f.section.id];
      for (const r of Array.isArray(rows) ? (rows as { _id: string; [k: string]: unknown }[]) : []) check(`${f.section.id}[${r._id}].${f.q.id}`, r[f.q.id]);
    } else check(f.q.id, answers[f.q.id]);
  }
}

export async function deleteUploadFiles(boardId: string, uploadIds: string[]): Promise<void> {
  await Promise.all(uploadIds.map((id) => rm(storagePath(`${boardId}/${id}`), { recursive: true, force: true }).catch(() => undefined)));
}

/* ---------- Einsendung (T01–T03) ---------- */

const stable = (v: unknown): string =>
  Array.isArray(v) ? `[${v.map(stable).join(',')}]` : v && typeof v === 'object' ? `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`).join(',')}}` : JSON.stringify(v);
export const payloadHash = (a: FormAnswers) => createHash('sha256').update(stable(a)).digest('hex');

export interface SubmitResult {
  number: string;
  cardId: string;
  boardId: string;
  confirmation: string;
  expectation: string | null;
  /** Kartenlink nur, wenn die einsendende Person das Board sieht (E02) */
  canOpenCard: boolean;
  /** 0.108: Platz auf der Warteliste (1 = als Nächste), sonst null */
  waitlist: number | null;
}

export class FormSubmitError extends HTTPException {}

/**
 * Atomar: Sitzung sperren, Antworten normalisieren und vollständig prüfen, Karte mit allen Werten anlegen,
 * Dateien übernehmen, Einsendung und Kontingent schreiben – erst danach Automationen und ein Ereignis.
 */
export async function submitSession(input: { sessionId: string; userId: string | null; rawAnswers: unknown; attempt: string; contact?: string | null }): Promise<SubmitResult> {
  return db.transaction(async (tx) => {
    const [session] = await tx.select().from(schema.formSession).where(eq(schema.formSession.id, input.sessionId)).for('update');
    if (!session || (input.userId && session.userId !== input.userId)) throw new HTTPException(404, { message: trK("Sitzung nicht gefunden") });
    const [form] = await tx.select().from(schema.boardForm).where(eq(schema.boardForm.id, session.formId)).for('update');
    const [version] = await tx.select().from(schema.formVersion).where(eq(schema.formVersion.id, session.versionId));
    if (!form || !version) throw new HTTPException(404, { message: trK("Formular nicht gefunden") });
    const def = version.definition;

    let answers: FormAnswers;
    try {
      answers = normalizeAnswers(def, input.rawAnswers);
    } catch (e) {
      throw new HTTPException(400, { message: (e as Error).message });
    }
    const hash = payloadHash(answers);

    // Wiederholung desselben Abgabeversuchs: dieselbe Bestätigung (T02)
    if (session.submittedAt) {
      const [prev] = await tx.select().from(schema.formSubmission).where(eq(schema.formSubmission.sessionId, session.id));
      if (prev && prev.attempt === input.attempt && prev.payloadHash === hash) return confirmation(tx, prev, def, input.userId, form.boardId);
      throw new HTTPException(409, { message: trK("Diese Einsendung ist bereits eingegangen. Für eine weitere Anfrage das Formular neu öffnen.") });
    }
    if (session.expiresAt < new Date()) throw new HTTPException(410, { message: trK("Die Sitzung ist abgelaufen. Bitte das Formular neu öffnen.") });

    const ctx = await loadBoardCtx(tx, form.boardId);
    if (await publisherLost(tx, form)) throw new HTTPException(409, { message: CLOSED_TEXT.paused });
    const block = runtimeBlock(form, ctx.board, version);
    if (block) throw new HTTPException(block === 'full' || block === 'closed' ? 410 : 409, { message: CLOSED_TEXT[block] });
    if (input.userId && !(await canSubmitInternal(tx, form, ctx.board, input.userId)))
      throw new HTTPException(403, { message: trK("Du darfst dieses Formular nicht mehr einsenden.") });

    const uploads = await sessionUploads(tx, session.id);
    const infos = uploads.filter((u) => !u.attachmentId).map(uploadInfo);
    try {
      checkUploadRefs(def, answers, infos);
    } catch (e) {
      throw new HTTPException(400, { message: (e as Error).message });
    }
    const ev = evaluateForm(def, answers);
    const issues = validateForm(def, ev, { uploads: infos });
    if (issues.length) throw new HTTPException(422, { message: trK("Bitte die markierten Angaben prüfen."), cause: { issues } });
    const res = resolveFormCard(def, ev, { snapshot: version.snapshot, uploads: infos });
    if (res.errors.length) throw new HTTPException(422, { message: res.errors[0]!, cause: { issues: [] } });

    // Verweise gegen das Board prüfen: fehlende Ziele blockieren, nie still umleiten (Z03, V02)
    const repair: string[] = [];
    const column = ctx.columns.find((c) => c.id === res.columnId);
    if (!column) repair.push(trK("Die Zielspalte gibt es nicht mehr."));
    const labelIds = res.labelIds.filter((id) => ctx.labels.some((l) => l.id === id));
    if (labelIds.length !== res.labelIds.length) repair.push(trK("Ein zugeordnetes Label gibt es nicht mehr."));
    const flat = new Map(flattenQuestions(def).map((f) => [f.q.id, f.q]));
    const custom: Record<string, unknown> = {};
    for (const c of res.custom) {
      const field = ctx.fields.find((f) => f.id === c.fieldId);
      const qq = flat.get(c.q);
      if (!field || !qq) {
        repair.push(trK("Ein zugeordnetes Boardfeld gibt es nicht mehr."));
        continue;
      }
      const v = toFieldValue(qq, field, c.value, optionsOf(def, c));
      if (v === Symbol.for('missing')) {
        repair.push(trK("Im Feld „{0}“ fehlt eine Auswahl.", field.name));
        continue;
      }
      try {
        const n = normalizeFieldValue(field, v);
        if (n !== null) custom[field.id] = n;
      } catch {
        repair.push(trK("Der Wert für „{0}“ passt nicht mehr zum Feld.", field.name));
      }
    }
    if (repair.length) {
      // Formular als reparaturbedürftig markieren (außerhalb dieser Transaktion, damit es bestehen bleibt)
      setImmediate(() => void markRepair(form.id, repair));
      throw new HTTPException(409, { message: CLOSED_TEXT.repair, cause: { repair: true } });
    }

    // Kontingent (A13): Die Formularzeile ist seit dem Anfang gesperrt – Zählen und Entscheiden sind damit atomar
    const waitlisted = await goesToWaitlist(tx, form);
    if (!waitlisted && placesFull(form)) throw new HTTPException(410, { message: CLOSED_TEXT.full });
    const seq = form.submissionCount + 1;
    await tx
      .update(schema.boardForm)
      .set({ submissionCount: seq, ...(waitlisted ? { waitlistCount: form.waitlistCount + 1 } : {}) })
      .where(eq(schema.boardForm.id, form.id));
    if (waitlisted) labelIds.push(await waitlistLabel(tx, form.boardId));
    const number = submissionNumber(seq);

    const actorId = input.userId;
    const cardId = await insertCard(tx, {
      boardId: form.boardId,
      columnId: column!.id,
      columnTitle: column!.title,
      title: res.title,
      placement: def.mapping.placement,
      actorId,
      activity: { form: form.title, formId: form.id, number },
    });

    // Werte setzen
    const patch: Partial<typeof schema.card.$inferInsert> = { description: res.description, priority: res.priority, custom };
    if (res.startAt) {
      patch.startAt = new Date(res.startAt.iso);
      patch.startHasTime = res.startAt.hasTime;
    }
    if (res.dueAt) {
      patch.dueAt = new Date(res.dueAt.iso);
      patch.dueHasTime = res.dueAt.hasTime;
    } else if (res.dueInDays != null) {
      const now = new Date();
      patch.dueAt = new Date(allDayIso(localDateKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() + res.dueInDays))));
      patch.dueHasTime = false;
    }
    if (labelIds.length) await tx.insert(schema.cardLabel).values(labelIds.map((labelId) => ({ cardId, labelId }))).onConflictDoNothing();
    if (res.checklist.length) {
      const keys = keysBetween(null, null, res.checklist.length);
      await tx.insert(schema.checklistItem).values(res.checklist.map((text, i) => ({ cardId, text, position: keys[i]! })));
    }
    // Zuständige: nur aktuell berechtigte Personen; sonst unzugewiesen mit Hinweis (Z03)
    const assignees: string[] = [];
    const lost: string[] = [];
    for (const id of res.assigneeIds) (editorUp(ctx.roles.get(id)) ? assignees : lost).push(id);
    if (assignees.length) {
      await tx.insert(schema.cardAssignee).values(assignees.map((userId) => ({ cardId, userId }))).onConflictDoNothing();
      await addWatchers(tx, cardId, assignees);
    }
    if (lost.length) {
      await logActivity(tx, cardId, null, 'automation', { name: trK("Formular „{0}“", form.title), text: trK("Eine vorgesehene Person hat keinen Zugriff mehr auf das Board. Die Karte ist nicht zugewiesen.") });
      const owners = [...ctx.roles].filter(([, r]) => r === 'owner').map(([id]) => id);
      await notify(tx, { userIds: owners, type: 'automation', boardId: form.boardId, cardId, actorId: null, text: trK("Formular „{0}“: Eine vorgesehene Person hat keinen Zugriff mehr. Bitte die Zuordnung prüfen.", form.title) });
    }
    // Dateien: geprüfte Uploads werden normale Anhänge (gleiche ID, gleicher Speicherort)
    const used = new Set(res.files);
    const files = uploads.filter((u) => used.has(u.id) && u.status === 'ready');
    if (files.length) {
      await tx.insert(schema.attachment).values(
        files.map((u) => ({
          id: u.id,
          cardId,
          boardId: form.boardId,
          uploaderId: actorId,
          filename: u.filename,
          mime: u.mime,
          size: u.size,
          width: u.width,
          height: u.height,
          placeholder: u.placeholder,
          variants: u.variants,
          storageKey: u.storageKey,
          status: 'ready' as const,
        })),
      );
      for (const u of files) await tx.update(schema.formUpload).set({ attachmentId: u.id }).where(eq(schema.formUpload.id, u.id));
      const cover = files.find((u) => u.id === res.coverUpload && u.variants?.webp);
      if (cover) patch.cover = { type: 'image', attachmentId: cover.id, size: 'half', focusX: 0.5, focusY: 0.5 };
    }
    await tx.update(schema.card).set(patch).where(eq(schema.card.id, cardId));
    if (assignees.length) await notify(tx, { userIds: assignees, type: 'assigned', boardId: form.boardId, cardId, actorId });
    // Einsendende Person beobachtet die Karte nur, wenn sie das Board sieht
    if (actorId && ctx.roles.has(actorId)) await addWatchers(tx, cardId, [actorId]);

    const [sub] = await tx
      .insert(schema.formSubmission)
      .values({
        formId: form.id,
        versionId: version.id,
        cardId,
        sessionId: session.id,
        seq,
        attempt: input.attempt,
        payloadHash: hash,
        answers: ev.active,
        result: {
          route: res.routeName,
          routeId: res.routeId,
          origins: res.origins,
          version: version.number,
          removed: ev.removed,
          files: files.map((f) => ({ id: f.id, name: f.filename })),
          assigneesSkipped: lost.length,
        },
        submitterId: actorId,
        // Kontaktangabe ist ungeprüft und wird nie als Identität behandelt (F01, T03)
        contact: (def.mapping.contactQ && typeof ev.active[def.mapping.contactQ] === 'string' ? String(ev.active[def.mapping.contactQ]).slice(0, 300) : null) ?? input.contact ?? null,
        waitlisted,
      })
      .returning();
    await tx.update(schema.formSession).set({ submittedAt: new Date(), answers }).where(eq(schema.formSession.id, session.id));

    // Interne Meldung über bestehende Wege (E03): Empfänger jetzt auflösen, auf Boardzugriff begrenzt (notify),
    // Zuständige bekommen schon „zugewiesen“ – nicht doppelt melden
    const toNotify = new Set(form.notify.userIds);
    if (form.notify.groupIds.length) {
      const gm = await tx.select({ id: schema.groupMember.userId }).from(schema.groupMember).where(inArray(schema.groupMember.groupId, form.notify.groupIds));
      for (const g of gm) toNotify.add(g.id);
    }
    for (const a of assignees) toNotify.delete(a);
    if (toNotify.size) await notify(tx, { userIds: [...toNotify], type: 'form', boardId: form.boardId, cardId, actorId, text: `${form.title} · ${number}${waitlisted ? (" " + trK("(Warteliste)")) : ''}` });

    await finishCardCreate(tx, {
      boardId: form.boardId,
      cardId,
      columnId: column!.id,
      actorId,
      origin: { type: 'form', formId: form.id, form: form.title, number },
    });
    return confirmation(tx, sub!, def, actorId, form.boardId);
  });
}

async function confirmation(q: Q, sub: typeof schema.formSubmission.$inferSelect, def: FormDefinition, userId: string | null, boardId: string): Promise<SubmitResult> {
  let canOpen = false;
  if (userId) {
    const [a] = await q.select({ r: schema.boardAccess.role }).from(schema.boardAccess).where(and(eq(schema.boardAccess.boardId, boardId), eq(schema.boardAccess.userId, userId)));
    canOpen = !!a;
  }
  return {
    number: submissionNumber(sub.seq),
    cardId: canOpen ? sub.cardId : '',
    boardId: canOpen ? boardId : '',
    confirmation: def.confirmation.text,
    expectation: def.confirmation.expectation ?? null,
    canOpenCard: canOpen,
    waitlist: sub.waitlisted ? await waitingCount(q, sub.formId, sub.seq) : null,
  };
}

export async function markRepair(formId: string, reasons: string[]): Promise<void> {
  await db.update(schema.boardForm).set({ repairIssues: reasons, updatedAt: new Date() }).where(eq(schema.boardForm.id, formId));
}

/* ---------- Aufräumen (D01, V03) ---------- */

/** Abgelaufene, nicht eingesandte Sitzungen und nicht übernommene Dateien entfernen */
export async function cleanupFormSessions(now = new Date()): Promise<number> {
  const expired = await db
    .select({ id: schema.formSession.id, boardId: schema.boardForm.boardId })
    .from(schema.formSession)
    .innerJoin(schema.boardForm, eq(schema.boardForm.id, schema.formSession.formId))
    .where(and(lt(schema.formSession.expiresAt, now), isNull(schema.formSession.submittedAt)))
    .limit(500);
  // Eingesandte Sitzungen: Dateien verborgener Fragen (nicht übernommen) nach einem Tag löschen
  const orphan = await db
    .select({ id: schema.formUpload.id, boardId: schema.boardForm.boardId })
    .from(schema.formUpload)
    .innerJoin(schema.formSession, eq(schema.formSession.id, schema.formUpload.sessionId))
    .innerJoin(schema.boardForm, eq(schema.boardForm.id, schema.formSession.formId))
    .where(and(isNull(schema.formUpload.attachmentId), lt(schema.formUpload.createdAt, new Date(now.getTime() - 86_400_000)), dsql`${schema.formSession.submittedAt} is not null`))
    .limit(500);
  for (const s of expired) {
    const ups = await db.select({ id: schema.formUpload.id }).from(schema.formUpload).where(and(eq(schema.formUpload.sessionId, s.id), isNull(schema.formUpload.attachmentId)));
    await deleteUploadFiles(s.boardId, ups.map((u) => u.id));
    await db.delete(schema.formSession).where(eq(schema.formSession.id, s.id));
  }
  for (const u of orphan) {
    await deleteUploadFiles(u.boardId, [u.id]);
    await db.delete(schema.formUpload).where(eq(schema.formUpload.id, u.id));
  }
  return expired.length + orphan.length;
}

export const newAttempt = () => randomUUID();
export type { FormRow, VersionRow, SessionRow };

/* ---------- Abhängigkeiten im Board (V02) ---------- */

/** Aktive Formulare, deren veröffentlichte Version eine Spalte, ein Label oder ein Feld (bzw. Feldoptionen) nutzt */
export async function formDependencies(
  q: Q,
  boardId: string,
  what: { columnId?: string; labelId?: string; fieldId?: string; fieldOptions?: { id: string; label: string }[] },
): Promise<{ id: string; title: string }[]> {
  const rows = await q
    .select({ id: schema.boardForm.id, title: schema.boardForm.title, def: schema.formVersion.definition })
    .from(schema.boardForm)
    .innerJoin(schema.formVersion, eq(schema.formVersion.id, schema.boardForm.activeVersionId))
    .where(and(eq(schema.boardForm.boardId, boardId), inArray(schema.boardForm.status, ['active', 'paused'])));
  const hit = (d: FormDefinition): boolean => {
    const m = d.mapping;
    if (what.columnId && (m.columnId === what.columnId || d.routes.some((r) => r.columnId === what.columnId))) return true;
    if (what.labelId && (m.labelIds.includes(what.labelId) || d.routes.some((r) => r.labels?.ids.includes(what.labelId!)))) return true;
    if (what.fieldId) {
      const maps = m.fields.filter((f) => f.fieldId === what.fieldId);
      if (!maps.length) return false;
      if (!what.fieldOptions) return true;
      // Optionen geändert: betroffen, wenn eine zugeordnete Auswahl danach kein Ziel mehr hat (über Options-IDs, F03)
      const flat = new Map(flattenQuestions(d).map((f) => [f.q.id, f.q]));
      return maps.some((f) => {
        const q = flat.get(f.q);
        return !!q?.options?.length && resolveOptionMap(q.options, what.fieldOptions!, f.options).missing.length > 0;
      });
    }
    return false;
  };
  return rows.filter((r) => hit(r.def)).map((r) => ({ id: r.id, title: r.title }));
}

/** Vor dem Löschen: Abhängigkeit zeigen; nach Bestätigung die Formulare als reparaturbedürftig markieren */
export async function guardFormDependencies(
  boardId: string,
  what: Parameters<typeof formDependencies>[2],
  confirmed: boolean,
  reason: string,
): Promise<() => Promise<void>> {
  const deps = await formDependencies(db, boardId, what);
  if (deps.length && !confirmed)
    throw new HTTPException(409, {
      message: trK("Das wird von {0} {1} verwendet. Danach nehmen {2} keine Einsendungen mehr an, bis die Kartenanlage angepasst ist.", deps.length === 1 ? trK("dem Formular") : trK("den Formularen"), deps.map((d) => `„${d.title}“`).join(', '), deps.length === 1 ? 'es' : 'sie'),
      cause: { formDeps: deps },
    });
  return async () => {
    for (const d of deps) await markRepair(d.id, [reason]);
  };
}

/**
 * Einmalige Übernahme (0.42, F03): veröffentlichte Versionen und Entwürfe ohne Options-IDs erhalten die heute
 * eindeutige Namenszuordnung. Mehrdeutige oder fehlende Treffer bleiben offen und führen zur Reparaturmeldung.
 */
export async function backfillOptionMaps(): Promise<number> {
  const needs = (d: FormDefinition) => d.mapping.fields.some((m) => !m.options);
  const forms = await db.select({ id: schema.boardForm.id, boardId: schema.boardForm.boardId, draft: schema.boardForm.draft }).from(schema.boardForm);
  const versions = await db.select({ id: schema.formVersion.id, formId: schema.formVersion.formId, definition: schema.formVersion.definition }).from(schema.formVersion);
  const ctxs = new Map<string, Promise<BoardCtx>>();
  const ctxOf = (boardId: string) => {
    if (!ctxs.has(boardId)) ctxs.set(boardId, loadBoardCtx(db, boardId));
    return ctxs.get(boardId)!;
  };
  const boardOf = new Map(forms.map((f) => [f.id, f.boardId]));
  let n = 0;
  for (const v of versions) {
    const boardId = boardOf.get(v.formId);
    if (!boardId || !needs(v.definition)) continue;
    const next = freezeOptionMaps(v.definition, await ctxOf(boardId));
    if (next === v.definition) continue;
    await db.update(schema.formVersion).set({ definition: next }).where(eq(schema.formVersion.id, v.id));
    n++;
  }
  for (const f of forms) {
    if (!needs(f.draft)) continue;
    const next = freezeOptionMaps(f.draft, await ctxOf(f.boardId));
    if (next === f.draft) continue;
    // Revision bleibt: ein offener Editor überschreibt höchstens mit dem gleichwertigen alten Stand
    await db.update(schema.boardForm).set({ draft: next }).where(eq(schema.boardForm.id, f.id));
    n++;
  }
  return n;
}

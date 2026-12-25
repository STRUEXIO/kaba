import { trK } from '../locale.js';
import { Hono } from 'hono';
import { formulaRefs, groupHasPersonRef, ruleRefList, type ColumnGate } from '@kaba/shared';
import { gateRefList, hasPersonRef, mapFieldConfig } from '../templates.js';
import { zValidator } from '@hono/zod-validator';
import { HTTPException } from 'hono/http-exception';
import {
  cardImportBodySchema,
  importPlanBodySchema,
  isTrelloExport,
  kabaImportBodySchema,
  planTrelloImport,
  summarizeTrello,
  trelloImportOptionsSchema,
  type BoardTemplateData,
  type ImportPlan,
  type KabaBoardFile,
} from '@kaba/shared';
import { assertBoard, noGuests, requireUser, uuidParam, type AppEnv } from '../access.js';
import { createDefaultRules } from '../reminders.js';
import { emitEvent } from '../events.js';
import { boardDto } from '../serialize.js';
import { applyBoardTemplate, boardToTemplate } from '../templates.js';
import { assertPlacementTarget, placementFor } from './structure.js';
import { config } from '../config.js';
import { applyImport, importContacts } from '../import.js';
import { db, schema } from '../db/index.js';
import { assertTeam, grantUser } from '../grants.js';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { importIntoBoard, undoCardImport } from '../cardImport.js';
import { opAlreadyApplied } from '../events.js';

const SOURCE_LABEL = { text: trK("einer Textliste"), csv: trK("einer CSV-Datei"), xlsx: trK("einer Excel-Datei"), planner: trK("Microsoft Planner"), asana: 'Asana', jira: 'Jira', todoist: 'Todoist', ticktick: 'TickTick' } as const;
/** Große JSON-Körper (bis 5000 bzw. 2000 Karten) – aber nicht unbegrenzt */
const MAX_JSON = 20 * 1024 * 1024;
const tooLarge = (len: number) => {
  if (len > MAX_JSON) throw new HTTPException(413, { message: trK("Der Import ist zu groß (max. 20 MB).") });
};

/** Team aus dem Bereich ableiten und Mitgliedschaft prüfen (wie „Neues Board“) */
async function resolveTeam(userId: string, teamId: string | null | undefined, areaId: string | null | undefined) {
  let t = teamId ?? null;
  if (areaId && !t) {
    const [a] = await db.select({ teamId: schema.area.teamId }).from(schema.area).where(eq(schema.area.id, areaId));
    t = a?.teamId ?? null;
  }
  if (t) await assertTeam(t, userId, 'member');
  return t;
}

/** Verweise im Plan müssen auf Spalten, Labels bzw. Personen des Plans zeigen */
function checkPlan(plan: ImportPlan) {
  const cols = new Set(plan.columns.map((c) => c.key));
  const labels = new Set(plan.labels.map((l) => l.key));
  const members = new Set(plan.members.map((m) => m.key));
  if (cols.size !== plan.columns.length || labels.size !== plan.labels.length || members.size !== plan.members.length)
    throw new HTTPException(400, { message: trK("Doppelte Schlüssel im Import.") });
  for (const c of plan.cards) {
    if (!cols.has(c.columnKey)) throw new HTTPException(400, { message: trK("Karte „{0}“ verweist auf eine unbekannte Spalte.", c.title) });
    if (c.labelKeys.some((k) => !labels.has(k))) throw new HTTPException(400, { message: trK("Karte „{0}“ verweist auf ein unbekanntes Label.", c.title) });
    if (c.memberKeys.some((k) => !members.has(k))) throw new HTTPException(400, { message: trK("Karte „{0}“ verweist auf eine unbekannte Person.", c.title) });
  }
}

/** Nur Personen zuordnen, die man ohnehin kennt (wie beim Trello-Import) */
async function checkedMemberMap(userId: string, raw: Record<string, string | null>, keys?: Set<string>) {
  const entries = Object.entries(raw).filter((e): e is [string, string] => !!e[1] && (!keys || keys.has(e[0])));
  const memberMap = new Map<string, string>();
  if (!entries.length) return memberMap;
  const allowed = new Set((await importContacts(userId)).map((p) => p.id));
  for (const [k, v] of entries) {
    if (!allowed.has(v)) throw new HTTPException(400, { message: trK("Zuordnung zu einer unbekannten Person.") });
    memberMap.set(k, v);
  }
  return memberMap;
}

const PH = /^(col|label|field):\d+$/;
/**
 * KaBa-Datei: Regeln nur mit Platzhaltern übernehmen; Zuweisungen an bestimmte Personen
 * gibt es auf einer anderen Instanz nicht (nur „wer verschiebt“).
 */
export function cleanFileTemplate(t: BoardTemplateData): BoardTemplateData {
  // 0.59: alle Verweise (auch Regelversion 2) müssen Platzhalter sein; Personen-Bezüge fallen weg
  const fieldTypes = new Map((t.fields ?? []).map((f, i) => [`field:${i}`, { type: f.type }]));
  const automations = (t.automations ?? [])
    .map((a) => ({ ...a, actions: a.actions.filter((x) => x.type !== 'assign' || x.userId === 'actor') }))
    .filter(
      (a) =>
        a.actions.length > 0 &&
        ruleRefList({ trigger: a.trigger, conditions: a.conditions ?? [], when: a.when ?? null, actions: a.actions }).every((r) => PH.test(r)) &&
        !hasPersonRef({ trigger: a.trigger, when: a.when ?? null, actions: a.actions }, fieldTypes),
    );
  const card = <T extends { labelIds?: string[]; custom?: Record<string, unknown> }>(c: T): T => ({
    ...c,
    labelIds: c.labelIds?.filter((l) => PH.test(l)),
    custom: c.custom ? Object.fromEntries(Object.entries(c.custom).filter(([k]) => PH.test(k))) : undefined,
  });
  // 0.79: verbindliche Spaltenregeln nur mit Platzhaltern und ohne feste Personen/Gruppen
  const gate = (g: ColumnGate | null | undefined) => (g && gateRefList(g).every((r) => PH.test(r)) && !groupHasPersonRef(g.when) ? g : null);
  const ask = (a: { fieldIds: string[]; required: string[] } | null | undefined) => (a && [...a.fieldIds, ...a.required].every((r) => PH.test(r)) ? a : null);
  const columns = t.columns.map((c) => ({ ...c, entryGate: gate(c.entryGate), exitGate: gate(c.exitGate), entryAsk: ask(c.entryAsk), sumLimit: c.sumLimit && PH.test(c.sumLimit.fieldId) ? c.sumLimit : null }));
  // 0.80: Feld-Einstellungen nur mit Platzhaltern, ohne feste Personen/Gruppen
  const fields = t.fields?.map((f) => {
    const a = f.config?.approval;
    const formulaOk = !f.config?.formula || formulaRefs(f.config.formula.expr).every((r) => PH.test(r));
    const ok = formulaOk && (!a || [...a.resetFields, ...(a.second ? [a.second.fieldId] : [])].every((r) => PH.test(r)));
    return { ...f, config: f.config && ok ? mapFieldConfig(f.config, (id) => id, true) : null };
  });
  return {
    ...t,
    columns,
    fields,
    automations,
    cardTemplates: t.cardTemplates?.map(card),
    cards: t.cards?.filter((c) => c.column < t.columns.length).map(card),
  };
}

export const imports = new Hono<AppEnv>()
  .use(requireUser)

  .get('/import/contacts', noGuests, async (c) => c.json(await importContacts(c.get('user').id)))

  /** Multipart: file = Trello-JSON, options = JSON (trelloImportOptionsSchema) */
  .post('/import/trello', noGuests, async (c) => {
    const user = c.get('user');
    const len = Number(c.req.header('content-length') ?? 0);
    if (len > config.maxUploadBytes + 64 * 1024) throw new HTTPException(413, { message: trK("Datei zu groß (max. {0} MB)", Math.round(config.maxUploadBytes / 1048576)) });
    const body = await c.req.parseBody();
    const file = body.file;
    if (!(file instanceof File)) throw new HTTPException(400, { message: trK("Bitte die JSON-Datei aus Trello auswählen.") });
    let data: unknown;
    try {
      data = JSON.parse(await file.text());
    } catch {
      throw new HTTPException(400, { message: trK("Die Datei ist kein gültiges JSON.") });
    }
    if (!isTrelloExport(data)) throw new HTTPException(400, { message: trK("Das sieht nicht nach einem Trello-Export aus (Board-Menü → Drucken, Exportieren und Teilen → Als JSON exportieren).") });
    let rawOpts: unknown = {};
    try {
      rawOpts = JSON.parse(typeof body.options === 'string' ? body.options : '{}');
    } catch {
      /* Standardwerte */
    }
    const parsed = trelloImportOptionsSchema.safeParse({ title: summarizeTrello(data).boardName, ...(rawOpts as object) });
    if (!parsed.success) throw new HTTPException(400, { message: trK("Ungültige Import-Einstellungen.") });
    const opts = parsed.data;

    const memberMap = await checkedMemberMap(user.id, opts.memberMap);
    const plan = planTrelloImport(data, { includeArchived: opts.includeArchived, includeComments: opts.includeComments });
    if (plan.cards.length > 20_000) throw new HTTPException(400, { message: trK("Das Board ist zu groß für einen Import (über 20 000 Karten).") });
    let teamId = opts.teamId ?? null;
    if (opts.areaId && !teamId) {
      const [a] = await db.select({ teamId: schema.area.teamId }).from(schema.area).where(eq(schema.area.id, opts.areaId));
      teamId = a?.teamId ?? null;
    }
    if (teamId) await assertTeam(teamId, user.id, 'member');
    const result = await applyImport(plan, { userId: user.id, title: opts.title, memberMap, teamId, areaId: opts.areaId ?? null, folderId: opts.folderId ?? null });
    return c.json(result, 201);
  })

  /** Text- oder CSV-Import: der Browser schickt den fertigen Plan (siehe boardImport.ts) */
  .post('/import/plan', noGuests, async (c, next) => {
    tooLarge(Number(c.req.header('content-length') ?? 0));
    await next();
  }, zValidator('json', importPlanBodySchema), async (c) => {
    const user = c.get('user');
    const body = c.req.valid('json');
    const plan = body.plan as ImportPlan;
    checkPlan(plan);
    const memberMap = await checkedMemberMap(user.id, body.memberMap, new Set(plan.members.map((m) => m.key)));
    const teamId = await resolveTeam(user.id, body.teamId, body.areaId);
    const result = await applyImport(plan, {
      userId: user.id,
      title: body.title,
      memberMap,
      teamId,
      areaId: body.areaId ?? null,
      folderId: body.folderId ?? null,
      source: SOURCE_LABEL[body.source],
      noteUnmapped: true,
    });
    return c.json(result, 201);
  })

  /**
   * 0.88: Karten in ein bestehendes Board importieren (Einfügen ins Kartenfeld, Dialog „Karten importieren …“).
   * Jede Karte läuft wie von Hand angelegt (Regeln, Automationen, Meldungen); alles oder nichts.
   */
  .post('/boards/:id/import', async (c, next) => {
    tooLarge(Number(c.req.header('content-length') ?? 0));
    await next();
  }, zValidator('json', cardImportBodySchema), async (c) => {
    const user = c.get('user');
    const boardId = uuidParam(c.req.param('id'));
    await assertBoard(boardId, user.id, 'editor');
    const body = c.req.valid('json');
    if (await opAlreadyApplied(body.opId)) return c.json({ duplicate: true }, 200);
    if (!body.plan.cards.length) throw new HTTPException(400, { message: trK("Keine Karten zum Importieren.") });
    checkPlan(body.plan as ImportPlan);
    if (new Set(body.plan.cards.map((k) => k.key)).size !== body.plan.cards.length) throw new HTTPException(400, { message: trK("Doppelte Schlüssel im Import.") });
    const result = await importIntoBoard(body.plan as ImportPlan, {
      boardId,
      userId: user.id,
      columnId: body.columnId,
      useSourceColumns: body.useSourceColumns,
      placement: body.placement,
      memberMap: body.memberMap,
      source: body.source,
      opId: body.opId,
    });
    return c.json(result, 201);
  })

  /** „Rückgängig“ im Hinweis nach dem Import: die eben angelegten eigenen Karten archivieren */
  .post('/boards/:id/import/undo', zValidator('json', z.object({ cardIds: z.array(z.string().uuid()).min(1).max(500) })), async (c) => {
    const user = c.get('user');
    const boardId = uuidParam(c.req.param('id'));
    await assertBoard(boardId, user.id, 'editor');
    const archived = await undoCardImport(boardId, user.id, c.req.valid('json').cardIds);
    return c.json({ archived });
  })

  /** KaBa-Datei: Spalten, Regeln, Labels, Felder, Vorlagen, Automationen und offene Karten */
  .get('/boards/:id/export', noGuests, async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    await assertBoard(id, user.id, 'editor');
    const [b] = await db.select().from(schema.board).where(eq(schema.board.id, id));
    if (!b) throw new HTTPException(404);
    const file: KabaBoardFile = {
      format: 'kaba-board',
      version: 1,
      exportedAt: new Date().toISOString(),
      title: b.title,
      description: b.description,
      template: await boardToTemplate(id, true, 2000),
    };
    const name = (b.title.replace(/[^\p{L}\p{N} _-]+/gu, '').trim() || 'board').slice(0, 80);
    c.header('Content-Disposition', `attachment; filename="board.kaba.json"; filename*=UTF-8''${encodeURIComponent(name)}.kaba.json`);
    c.header('Cache-Control', 'no-store');
    return c.json(file);
  })

  .post('/import/kaba', noGuests, async (c, next) => {
    tooLarge(Number(c.req.header('content-length') ?? 0));
    await next();
  }, zValidator('json', kabaImportBodySchema), async (c) => {
    const user = c.get('user');
    const body = c.req.valid('json');
    const teamId = await resolveTeam(user.id, body.teamId, body.areaId);
    const data = cleanFileTemplate(body.file.template as BoardTemplateData);
    let created;
    try {
      created = await db.transaction(async (tx) => {
        await assertPlacementTarget(tx, teamId, body.areaId ?? null, body.folderId ?? null, user.id);
        const [b] = await tx
          .insert(schema.board)
          .values({
            title: body.title,
            description: body.file.description?.trim() ? body.file.description : null,
            createdBy: user.id,
            teamId,
            areaId: body.areaId ?? null,
            folderId: body.folderId ?? null,
          })
          .returning();
        await grantUser(tx, b!.id, user.id, 'owner', user.id);
        await createDefaultRules(tx, b!.id, user.id);
        await applyBoardTemplate(tx, b!.id, data, user.id, body.withCards);
        await emitEvent(tx, { boardId: b!.id, type: 'board.updated', actorId: user.id, payload: boardDto(b!) });
        return b!;
      });
    } catch (err) {
      if (err instanceof HTTPException) throw err;
      if (err instanceof Error && /unbekanntes Element/.test(err.message)) throw new HTTPException(400, { message: trK("Die Datei verweist auf Spalten oder Labels, die es darin nicht gibt.") });
      throw err;
    }
    return c.json(boardDto(created, 'owner', await placementFor(db, created, user.id)), 201);
  });

import { trK } from '../locale.js';
/*
 * Formulare (0.30): Verwaltung (Boardbesitzer), interne Ausfüllsitzungen und Originaleinsendung.
 * Der öffentliche Formularlink folgt in 0.31 (P02: erst, wenn Uploadschutz und Kontingente stehen).
 */
import { entryBrand } from '../branding.js';
import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { HTTPException } from 'hono/http-exception';
import { and, asc, desc, eq, gt, inArray, isNull } from 'drizzle-orm';
import {
  blankFormDefinition,
  checkFormStructure,
  createFormSchema,
  flattenQuestions,
  builtinInLanguage,
  FORM_TEMPLATES,
  formAccessSchema,
  formNotifySchema,
  formDefinitionSchema,
  formSessionSaveSchema,
  formSubmitSchema,
  keysBetween,
  normalizeAnswers,
  publicDefinition,
  publishFormSchema,
  saveFormDraftSchema,
  submissionNumber,
  type FieldType,
  type FormAnswers,
  type FormDefinition,
  type FormDetail,
  type FormSummary,
  type FormTemplate,
  type FormFillState,
  type FormSubmissionView,
  type FormWaitlistEntry,
  EMBED_ORIGIN,
} from '@kaba/shared';
import { z } from 'zod';
import { assertBoard, assertCard, boardRole, noGuests, requireUser, uuidParam, type AppEnv } from '../access.js';
import { db, schema, type Tx } from '../db/index.js';
import { emitEvent } from '../events.js';
import { labelDto } from '../serialize.js';
import { acceptUpload, discardSession, removeUpload, saveSessionAnswers, sendUpload } from '../formSessions.js';
import { importContacts } from '../import.js';
import { randomBytes } from 'node:crypto';
import { config } from '../config.js';
import { decryptSecret, encryptSecret, smtpView } from '../settings.js';
import { sha256 } from '../tokens.js';
import { scannerConfigured } from '../scan.js';
import { fieldDto } from '../collab.js';
import {
  canSubmitInternal,
  goesToWaitlist,
  promoteSubmission,
  waitingCount,
  CLOSED_TEXT,
  freezeOptionMaps,
  fullCheck,
  INTERNAL_SESSION_DAYS,
  loadBoardCtx,
  runtimeBlock,
  publisherLost,
  sessionUploads,
  simulate,
  submitSession,
  uploadInfo,
  type FormRow,
} from '../forms.js';


async function loadForm(id: string): Promise<FormRow> {
  const [f] = await db.select().from(schema.boardForm).where(eq(schema.boardForm.id, uuidParam(id)));
  if (!f) throw new HTTPException(404, { message: trK("Formular nicht gefunden") });
  return f;
}

/** Verwaltung nur für Boardbesitzer (A01) */
async function manageable(id: string, userId: string): Promise<FormRow> {
  const f = await loadForm(id);
  const role = await assertBoard(f.boardId, userId, 'viewer').catch(() => {
    throw new HTTPException(404, { message: trK("Formular nicht gefunden") });
  });
  if (role !== 'owner') throw new HTTPException(403, { message: trK("Formulare verwalten nur Boardbesitzer.") });
  return f;
}

const stableJson = (v: unknown) => JSON.stringify(v);

/** Neuer öffentlicher Link: nicht erratbar, gehasht gespeichert, verschlüsselt zum erneuten Kopieren */
function newFormLink(gen: number) {
  const token = randomBytes(24).toString('base64url');
  return { token, values: { linkTokenHash: sha256(token), linkTokenEnc: encryptSecret(token), linkGen: gen + 1, linkCreatedAt: new Date() } };
}

async function mailEnabled() {
  const s = await smtpView();
  return s.enabled && !!s.host;
}

async function summaryOf(f: FormRow): Promise<FormSummary> {
  const [active] = f.activeVersionId ? await db.select().from(schema.formVersion).where(eq(schema.formVersion.id, f.activeVersionId)) : [];
  return {
    id: f.id,
    boardId: f.boardId,
    title: f.title,
    status: f.status,
    pauseReason: f.pauseReason,
    activeVersion: active?.number ?? null,
    hasDraftChanges: !active || stableJson(active.definition) !== stableJson(f.draft),
    submissionCount: f.submissionCount,
    waiting: f.waitlistCount ? await waitingCount(db, f.id) : 0,
    repairIssues: f.repairIssues ?? [],
    fillPath: `/f/${f.id}`,
    updatedAt: f.updatedAt.toISOString(),
  };
}

/* ---------- Vorlagen auflösen ---------- */

/** „label:Name“ und „field:Name“ in IDs übersetzen, Fehlendes anlegen (im Dialog angekündigt) */
/** 0.67: Formularentwurf aus einer Formularvorlage (Boardvorlagen); unbekannte Vorlage → nichts */
export async function createFormFromTemplate(tx: Tx, boardId: string, userId: string, template: string, columnId: string, title: string): Promise<void> {
  const tpl = builtinInLanguage(FORM_TEMPLATES).find((t) => t.key === template);
  if (!tpl) return;
  const def = await instantiate(tx, boardId, userId, tpl, columnId, title);
  await tx.insert(schema.boardForm).values({ boardId, title, draft: def, createdBy: userId });
}

async function instantiate(tx: Tx, boardId: string, userId: string, tpl: FormTemplate, columnId: string, title: string): Promise<FormDefinition> {
  const ctx = await loadBoardCtx(tx, boardId);
  const labelId = new Map<string, string>();
  for (const l of tpl.needs.labels) {
    let hit = ctx.labels.find((x) => x.name.trim().toLowerCase() === l.name.toLowerCase());
    if (!hit) {
      const [r] = await tx.insert(schema.label).values({ boardId, name: l.name, color: l.color }).returning();
      await emitEvent(tx, { boardId, type: 'label.upserted', actorId: userId, entityId: r!.id, payload: labelDto(r!) });
      hit = r!;
    }
    labelId.set(l.name, hit.id);
  }
  const fieldId = new Map<string, string>();
  const fieldKeys = keysBetween(ctx.fields.at(-1)?.position ?? null, null, tpl.needs.fields.length);
  for (const [i, f] of tpl.needs.fields.entries()) {
    let hit = ctx.fields.find((x) => x.name.trim().toLowerCase() === f.name.toLowerCase() && x.type === f.type);
    if (!hit) {
      const [r] = await tx
        .insert(schema.customField)
        .values({ boardId, name: f.name, type: f.type as FieldType, options: [], showOnCard: true, position: fieldKeys[i]! })
        .returning();
      await emitEvent(tx, { boardId, type: 'field.upserted', actorId: userId, entityId: r!.id, payload: fieldDto(r!) });
      hit = r! as unknown as (typeof ctx.fields)[number];
    }
    fieldId.set(f.name, hit.id);
  }
  const def = structuredClone(tpl.definition) as FormDefinition;
  const lab = (x: string) => (x.startsWith('label:') ? (labelId.get(x.slice(6)) ?? x) : x);
  const fld = (x: string) => (x.startsWith('field:') ? (fieldId.get(x.slice(6)) ?? x) : x);
  def.title = title;
  def.mapping = { ...def.mapping, columnId, columnConfirmed: true, labelIds: def.mapping.labelIds.map(lab), fields: def.mapping.fields.map((f) => ({ ...f, fieldId: fld(f.fieldId) })) };
  def.routes = def.routes.map((r) => ({ ...r, labels: r.labels ? { ...r.labels, ids: r.labels.ids.map(lab) } : r.labels }));
  return def;
}

/* ---------- Routen ---------- */

export const forms = new Hono<AppEnv>()
  .use(requireUser)

  /* Verwaltung */

  .get('/boards/:id/forms', async (c) => {
    const user = c.get('user');
    const boardId = uuidParam(c.req.param('id'));
    const role = await assertBoard(boardId, user.id, 'editor');
    const rows = await db.select().from(schema.boardForm).where(eq(schema.boardForm.boardId, boardId)).orderBy(desc(schema.boardForm.updatedAt));
    return c.json({ canManage: role === 'owner', forms: await Promise.all(rows.filter((f) => f.status !== 'archived' || role === 'owner').map(summaryOf)) });
  })

  .get('/form-templates', (c) =>
    c.json(builtinInLanguage(FORM_TEMPLATES).map((t) => ({ key: t.key, name: t.name, summary: t.summary, needs: t.needs, questions: flattenQuestions(t.definition).length }))),
  )

  .post('/boards/:id/forms', noGuests, zValidator('json', createFormSchema), async (c) => {
    const user = c.get('user');
    const boardId = uuidParam(c.req.param('id'));
    const role = await assertBoard(boardId, user.id, 'owner');
    if (role !== 'owner') throw new HTTPException(403);
    const body = c.req.valid('json');
    const tpl: FormTemplate | null = body.template ? (builtinInLanguage(FORM_TEMPLATES).find((t) => t.key === body.template) ?? null) : null;
    if (body.template && !tpl) throw new HTTPException(400, { message: trK("Vorlage nicht gefunden") });
    const row = await db.transaction(async (tx) => {
      const [col] = await tx.select().from(schema.column).where(and(eq(schema.column.id, body.columnId), eq(schema.column.boardId, boardId)));
      if (!col) throw new HTTPException(400, { message: trK("Die Zielspalte gehört nicht zu diesem Board.") });
      let def: FormDefinition;
      if (tpl) def = await instantiate(tx, boardId, user.id, tpl, col.id, body.title);
      else {
        const b = blankFormDefinition();
        def = { ...b, title: body.title, mapping: { ...b.mapping, columnId: col.id, columnConfirmed: true } } as FormDefinition;
      }
      const [r] = await tx.insert(schema.boardForm).values({ boardId, title: body.title, draft: def, createdBy: user.id }).returning();
      return r!;
    });
    return c.json(await summaryOf(row), 201);
  })

  .get('/forms/:id', async (c) => {
    const user = c.get('user');
    const f = await manageable(c.req.param('id'), user.id);
    const ctx = await loadBoardCtx(db, f.boardId);
    const [versions, members, groups, templates] = await Promise.all([
      db
        .select({ id: schema.formVersion.id, number: schema.formVersion.number, publishedAt: schema.formVersion.publishedAt, withdrawnAt: schema.formVersion.withdrawnAt, by: schema.user.name })
        .from(schema.formVersion)
        .leftJoin(schema.user, eq(schema.user.id, schema.formVersion.publishedBy))
        .where(eq(schema.formVersion.formId, f.id))
        .orderBy(desc(schema.formVersion.number)),
      db
        .select({ id: schema.user.id, name: schema.user.name, role: schema.boardAccess.role })
        .from(schema.boardAccess)
        .innerJoin(schema.user, eq(schema.user.id, schema.boardAccess.userId))
        .where(eq(schema.boardAccess.boardId, f.boardId)),
      ctx.board.teamId
        ? db.select({ id: schema.teamGroup.id, name: schema.teamGroup.name }).from(schema.teamGroup).where(eq(schema.teamGroup.teamId, ctx.board.teamId))
        : Promise.resolve([]),
      db.select({ id: schema.cardTemplate.id, name: schema.cardTemplate.name }).from(schema.cardTemplate).where(eq(schema.cardTemplate.boardId, f.boardId)),
    ]);
    // Einzelne Konten: Teammitglieder bzw. bereits ausgewählte
    const teamPeople = ctx.board.teamId
      ? await db
          .select({ id: schema.user.id, name: schema.user.name })
          .from(schema.teamMember)
          .innerJoin(schema.user, eq(schema.user.id, schema.teamMember.userId))
          .where(eq(schema.teamMember.teamId, ctx.board.teamId))
      : [];
    const extra = f.access.userIds.filter((id) => !teamPeople.some((p) => p.id === id) && !members.some((m) => m.id === id));
    const extraPeople = extra.length ? await db.select({ id: schema.user.id, name: schema.user.name }).from(schema.user).where(inArray(schema.user.id, extra)) : [];
    // Weitere bekannte Personen: wer schon ein Board mit dir teilt (wie beim Import)
    const contacts = await importContacts(user.id);
    const people = new Map<string, string>();
    for (const p of [...teamPeople, ...members, ...contacts, ...extraPeople]) people.set(p.id, p.name);
    const detail: FormDetail = {
      ...(await summaryOf(f)),
      draft: f.draft,
      draftRevision: f.draftRevision,
      access: f.access,
      opensAt: f.opensAt?.toISOString() ?? null,
      closesAt: f.closesAt?.toISOString() ?? null,
      closedMessage: f.closedMessage,
      maxSubmissions: f.maxSubmissions,
      dailyLimit: f.dailyLimit,
      waitlist: f.waitlist,
      placesTaken: f.submissionCount - f.waitlistCount,
      embedOrigins: f.embedOrigins,
      notify: f.notify,
      publicEnabled: f.publicEnabled,
      publicUrl: f.publicEnabled && f.linkTokenEnc ? `${config.publicUrl}/formular/${decryptSecret(f.linkTokenEnc)}` : null,
      scanner: scannerConfigured(),
      mailEnabled: await mailEnabled(),
      versions: versions.map((v) => ({ id: v.id, number: v.number, publishedAt: v.publishedAt.toISOString(), publishedBy: v.by, withdrawnAt: v.withdrawnAt?.toISOString() ?? null })),
      board: {
        id: ctx.board.id,
        title: ctx.board.title,
        teamId: ctx.board.teamId,
        columns: ctx.columns.map((x) => ({ id: x.id, title: x.title })),
        labels: ctx.labels.map((l) => ({ id: l.id, name: l.name, color: l.color as never })),
        fields: ctx.fields.map((x) => ({ id: x.id, name: x.name, type: x.type, options: x.options })),
        assignable: members.filter((m) => m.role === 'owner' || m.role === 'editor').map((m) => ({ id: m.id, name: m.name })),
        groups,
        people: [...people].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name, 'de')),
        cardTemplates: templates,
      },
    };
    return c.json(detail);
  })

  .put('/forms/:id/draft', zValidator('json', saveFormDraftSchema), async (c) => {
    const user = c.get('user');
    const f = await manageable(c.req.param('id'), user.id);
    if (f.status === 'archived') throw new HTTPException(409, { message: trK("Das Formular ist archiviert.") });
    const { definition, revision } = c.req.valid('json');
    const [r] = await db
      .update(schema.boardForm)
      .set({ draft: definition as FormDefinition, draftRevision: revision + 1, title: definition.title, updatedAt: new Date() })
      .where(and(eq(schema.boardForm.id, f.id), eq(schema.boardForm.draftRevision, revision)))
      .returning();
    if (!r) {
      const [cur] = await db.select({ revision: schema.boardForm.draftRevision }).from(schema.boardForm).where(eq(schema.boardForm.id, f.id));
      throw new HTTPException(409, { message: trK("Das Formular wurde inzwischen an anderer Stelle geändert."), cause: { revision: cur?.revision } });
    }
    return c.json({ revision: r.draftRevision, issues: checkFormStructure(r.draft) });
  })

  .post('/forms/:id/check', async (c) => {
    const user = c.get('user');
    const f = await manageable(c.req.param('id'), user.id);
    return c.json({ issues: (await fullCheck(db, f, f.draft)).issues });
  })

  /** Vorschau und „Ergebnis prüfen“ mit realer Logik, ohne Kartenanlage (U03) */
  .post('/forms/:id/simulate', zValidator('json', z.object({ definition: formDefinitionSchema, answers: z.record(z.string(), z.unknown()) })), async (c) => {
    const user = c.get('user');
    const f = await manageable(c.req.param('id'), user.id);
    const { definition, answers } = c.req.valid('json');
    const r = await simulate(db, f.boardId, definition as FormDefinition, answers);
    return c.json({
      pages: r.ev.pages,
      visible: [...r.ev.visible],
      required: [...r.ev.required],
      removed: r.ev.removed,
      calc: r.ev.calc,
      issues: r.issues,
      card: r.card,
    });
  })

  .post('/forms/:id/publish', zValidator('json', publishFormSchema), async (c) => {
    const user = c.get('user');
    const f0 = await manageable(c.req.param('id'), user.id);
    const { revision } = c.req.valid('json');
    const result = await db.transaction(async (tx) => {
      const [f] = await tx.select().from(schema.boardForm).where(eq(schema.boardForm.id, f0.id)).for('update');
      if (!f || f.draftRevision !== revision) throw new HTTPException(409, { message: trK("Der Entwurf wurde inzwischen geändert. Bitte neu laden.") });
      if (f.status === 'archived') throw new HTTPException(409, { message: trK("Das Formular ist archiviert.") });
      // Auswahlzuordnungen als Options-IDs festschreiben – spätere Umbenennungen ändern nichts mehr (F03)
      const definition = freezeOptionMaps(f.draft, await loadBoardCtx(tx, f.boardId));
      const { issues, snapshot } = await fullCheck(tx, f, definition);
      const blocking = issues.filter((i) => i.blocking);
      if (blocking.length) throw new HTTPException(422, { message: trK("Vor der Veröffentlichung gibt es noch etwas zu tun."), cause: { issues: blocking } });
      const [last] = await tx.select({ n: schema.formVersion.number }).from(schema.formVersion).where(eq(schema.formVersion.formId, f.id)).orderBy(desc(schema.formVersion.number)).limit(1);
      const [v] = await tx
        .insert(schema.formVersion)
        .values({ formId: f.id, number: (last?.n ?? 0) + 1, definition, snapshot, publishedBy: user.id })
        .returning();
      if (definition !== f.draft) await tx.update(schema.boardForm).set({ draft: definition, draftRevision: f.draftRevision + 1 }).where(eq(schema.boardForm.id, f.id));
      // Atomar umschalten; Link bleibt gleich (V01)
      const [r] = await tx
        .update(schema.boardForm)
        .set({ activeVersionId: v!.id, status: f.status === 'paused' && f.pauseReason !== 'repair' ? 'paused' : 'active', pauseReason: f.status === 'paused' && f.pauseReason !== 'repair' ? f.pauseReason : null, repairIssues: null, publishedBy: user.id, updatedAt: new Date() })
        .where(eq(schema.boardForm.id, f.id))
        .returning();
      return r!;
    });
    return c.json(await summaryOf(result));
  })

  .put(
    '/forms/:id/settings',
    zValidator(
      'json',
      z.object({
        access: formAccessSchema,
        opensAt: z.string().datetime({ offset: true }).nullable(),
        closesAt: z.string().datetime({ offset: true }).nullable(),
        closedMessage: z.string().trim().max(500).nullable(),
        maxSubmissions: z.number().int().min(1).max(1_000_000).nullable(),
        dailyLimit: z.number().int().min(1).max(100_000).nullable().optional(),
        notify: formNotifySchema.optional(),
        publicEnabled: z.boolean().optional(),
        waitlist: z.boolean().optional(),
        embedOrigins: z.array(z.string().regex(EMBED_ORIGIN, trK("Bitte nur die Adresse der Webseite angeben, z. B. https://www.beispiel.de"))).max(10).optional(),
      }),
    ),
    async (c) => {
      const user = c.get('user');
      const f = await manageable(c.req.param('id'), user.id);
      const b = c.req.valid('json');
      if (b.opensAt && b.closesAt && b.opensAt >= b.closesAt) throw new HTTPException(400, { message: trK("Das Ende muss nach dem Beginn liegen.") });
      const [board] = await db.select({ teamId: schema.board.teamId }).from(schema.board).where(eq(schema.board.id, f.boardId));
      if ((b.access.allTeam || b.access.groupIds.length) && !board?.teamId) throw new HTTPException(400, { message: trK("Team und Gruppen gibt es nur bei Boards in einem Team.") });
      if (b.access.groupIds.length) {
        const g = await db.select({ id: schema.teamGroup.id }).from(schema.teamGroup).where(and(inArray(schema.teamGroup.id, b.access.groupIds), eq(schema.teamGroup.teamId, board!.teamId!)));
        if (g.length !== new Set(b.access.groupIds).size) throw new HTTPException(400, { message: trK("Unbekannte Gruppe.") });
      }
      if (b.notify?.groupIds.length) {
        if (!board?.teamId) throw new HTTPException(400, { message: trK("Gruppen gibt es nur bei Boards in einem Team.") });
        const g = await db.select({ id: schema.teamGroup.id }).from(schema.teamGroup).where(and(inArray(schema.teamGroup.id, b.notify.groupIds), eq(schema.teamGroup.teamId, board.teamId)));
        if (g.length !== new Set(b.notify.groupIds).size) throw new HTTPException(400, { message: trK("Unbekannte Gruppe.") });
      }
      if (b.access.userIds.length) {
        const u = await db.select({ id: schema.user.id }).from(schema.user).where(and(inArray(schema.user.id, b.access.userIds), eq(schema.user.isAnonymous, false)));
        if (u.length !== new Set(b.access.userIds).size) throw new HTTPException(400, { message: trK("Unbekannte Person.") });
      }
      const [r] = await db
        .update(schema.boardForm)
        .set({
          access: b.access,
          opensAt: b.opensAt ? new Date(b.opensAt) : null,
          closesAt: b.closesAt ? new Date(b.closesAt) : null,
          closedMessage: b.closedMessage || null,
          maxSubmissions: b.maxSubmissions,
          ...(b.dailyLimit !== undefined ? { dailyLimit: b.dailyLimit } : {}),
          ...(b.notify ? { notify: b.notify } : {}),
          ...(b.waitlist !== undefined ? { waitlist: b.waitlist && b.maxSubmissions !== null } : {}),
          ...(b.embedOrigins ? { embedOrigins: [...new Set(b.embedOrigins)] } : {}),
          ...(b.publicEnabled !== undefined ? { publicEnabled: b.publicEnabled } : {}),
          // Erstes Einschalten: Link erzeugen (danach bleibt er, bis er ersetzt wird)
          ...(b.publicEnabled && !f.linkTokenHash ? newFormLink(f.linkGen).values : {}),
          updatedAt: new Date(),
        })
        .where(eq(schema.boardForm.id, f.id))
        .returning();
      return c.json(await summaryOf(r!));
    },
  )

  /** Link ersetzen: alter Link und seine Sitzungen werden ungültig (A03) */
  .post('/forms/:id/link', async (c) => {
    const user = c.get('user');
    const f = await manageable(c.req.param('id'), user.id);
    const link = newFormLink(f.linkGen);
    await db.update(schema.boardForm).set({ ...link.values, updatedAt: new Date() }).where(eq(schema.boardForm.id, f.id));
    return c.json({ publicUrl: `${config.publicUrl}/formular/${link.token}` });
  })

  .post('/forms/:id/:action{pause|resume|archive}', async (c) => {
    const user = c.get('user');
    const f = await manageable(c.req.param('id'), user.id);
    const action = c.req.param('action');
    const set: Partial<FormRow> =
      action === 'pause'
        ? { status: 'paused', pauseReason: 'manual' }
        : action === 'archive'
          ? { status: 'archived', pauseReason: null }
          : // Wieder aufnehmen: die aktuelle Besitzerin bestätigt die Veröffentlichung (A03)
            { status: f.activeVersionId ? 'active' : 'draft', pauseReason: null, publishedBy: user.id };
    if (action === 'resume') {
      if (f.status === 'archived') throw new HTTPException(409, { message: trK("Archivierte Formulare lassen sich nicht wieder aufnehmen. Kopiere es stattdessen.") });
      const [b] = await db.select({ a: schema.board.archivedAt }).from(schema.board).where(eq(schema.board.id, f.boardId));
      if (b?.a) throw new HTTPException(409, { message: trK("Das Board ist archiviert.") });
      if (f.repairIssues?.length) throw new HTTPException(409, { message: trK("Bitte zuerst die Zuordnung reparieren und neu veröffentlichen.") });
    }
    const [r] = await db.update(schema.boardForm).set({ ...set, updatedAt: new Date() }).where(eq(schema.boardForm.id, f.id)).returning();
    return c.json(await summaryOf(r!));
  })

  /** 0.108: Wer wartet, in der Reihenfolge des Eingangs */
  .get('/forms/:id/waitlist', async (c) => {
    const f = await manageable(c.req.param('id'), c.get('user').id);
    const rows = await db
      .select({ id: schema.formSubmission.id, seq: schema.formSubmission.seq, at: schema.formSubmission.createdAt, contact: schema.formSubmission.contact, by: schema.user.name, cardId: schema.card.id, title: schema.card.title })
      .from(schema.formSubmission)
      .innerJoin(schema.card, eq(schema.card.id, schema.formSubmission.cardId))
      .leftJoin(schema.user, eq(schema.user.id, schema.formSubmission.submitterId))
      .where(and(eq(schema.formSubmission.formId, f.id), eq(schema.formSubmission.waitlisted, true), isNull(schema.card.archivedAt)))
      .orderBy(asc(schema.formSubmission.seq))
      .limit(200);
    return c.json(rows.map((r) => ({ id: r.id, number: submissionNumber(r.seq), at: r.at.toISOString(), who: r.by ?? r.contact, contact: r.contact, cardId: r.cardId, title: r.title })) satisfies FormWaitlistEntry[]);
  })

  .post('/forms/:id/waitlist/:sid/promote', async (c) => {
    const user = c.get('user');
    const f = await manageable(c.req.param('id'), user.id);
    await promoteSubmission(f, uuidParam(c.req.param('sid')), user.id);
    return c.body(null, 204);
  })

  /** Kopie: neuer Entwurf ohne Veröffentlichung, Einsendungen oder Zugriff (V01) */
  .post('/forms/:id/copy', async (c) => {
    const user = c.get('user');
    const f = await manageable(c.req.param('id'), user.id);
    const def = { ...structuredClone(f.draft), title: trK("{0} (Kopie)", f.draft.title).slice(0, 200) };
    const [r] = await db.insert(schema.boardForm).values({ boardId: f.boardId, title: def.title, draft: def, createdBy: user.id }).returning();
    return c.json(await summaryOf(r!), 201);
  })

  .get('/forms/:id/versions/:vid', async (c) => {
    const user = c.get('user');
    const f = await manageable(c.req.param('id'), user.id);
    const [v] = await db.select().from(schema.formVersion).where(and(eq(schema.formVersion.id, uuidParam(c.req.param('vid'))), eq(schema.formVersion.formId, f.id)));
    if (!v) throw new HTTPException(404);
    return c.json({ number: v.number, definition: v.definition, publishedAt: v.publishedAt.toISOString(), withdrawnAt: v.withdrawnAt?.toISOString() ?? null });
  })

  /** Alte Version als neuen Entwurf übernehmen */
  .post('/forms/:id/versions/:vid/restore', async (c) => {
    const user = c.get('user');
    const f = await manageable(c.req.param('id'), user.id);
    const [v] = await db.select().from(schema.formVersion).where(and(eq(schema.formVersion.id, uuidParam(c.req.param('vid'))), eq(schema.formVersion.formId, f.id)));
    if (!v) throw new HTTPException(404);
    const [r] = await db
      .update(schema.boardForm)
      .set({ draft: v.definition, draftRevision: f.draftRevision + 1, title: v.definition.title, updatedAt: new Date() })
      .where(eq(schema.boardForm.id, f.id))
      .returning();
    return c.json({ revision: r!.draftRevision });
  })

  /** Version zurückziehen: laufende Sitzungen dieser Version können nicht mehr einsenden (V02) */
  .post('/forms/:id/versions/:vid/withdraw', async (c) => {
    const user = c.get('user');
    const f = await manageable(c.req.param('id'), user.id);
    const vid = uuidParam(c.req.param('vid'));
    if (vid === f.activeVersionId) throw new HTTPException(409, { message: trK("Die aktive Version lässt sich nicht zurückziehen. Pausiere das Formular oder veröffentliche zuerst eine neue Version.") });
    const [v] = await db
      .update(schema.formVersion)
      .set({ withdrawnAt: new Date() })
      .where(and(eq(schema.formVersion.id, vid), eq(schema.formVersion.formId, f.id), isNull(schema.formVersion.withdrawnAt)))
      .returning();
    if (!v) throw new HTTPException(404);
    return c.body(null, 204);
  })

  /* Ausfüllen (intern, mit Anmeldung) */

  .get('/forms/:id/fill', async (c) => {
    const user = c.get('user');
    const f = await loadForm(c.req.param('id'));
    const [board] = await db.select().from(schema.board).where(eq(schema.board.id, f.boardId));
    if (!board) throw new HTTPException(404);
    const allowed = !user.isGuest && (await canSubmitInternal(db, f, board, user.id));
    if (!allowed) throw new HTTPException(403, { message: trK("Dieses Formular ist für dich nicht freigegeben.") });
    // Begonnene Sitzung fortsetzen – sie bleibt an ihre Version gebunden (V02)
    const now = new Date();
    let [session] = await db
      .select()
      .from(schema.formSession)
      .where(and(eq(schema.formSession.formId, f.id), eq(schema.formSession.userId, user.id), isNull(schema.formSession.submittedAt), gt(schema.formSession.expiresAt, now)))
      .orderBy(desc(schema.formSession.updatedAt))
      .limit(1);
    let version = session ? (await db.select().from(schema.formVersion).where(eq(schema.formVersion.id, session.versionId)))[0] : undefined;
    const active = f.activeVersionId ? (await db.select().from(schema.formVersion).where(eq(schema.formVersion.id, f.activeVersionId)))[0] : undefined;
    const closed = (await publisherLost(db, f)) ? 'paused' : runtimeBlock(f, board, version?.withdrawnAt ? version : (active ?? null));
    const state: FormFillState = {
      form: { id: f.id, title: f.title, boardTitle: board.title },
      closed: closed ? (closed === 'closed' && f.closedMessage ? f.closedMessage : CLOSED_TEXT[closed]) : null,
      withdrawn: !!version?.withdrawnAt,
      waitlist: await goesToWaitlist(db, f),
      newerVersion: false,
      definition: null,
      session: null,
      brand: await entryBrand(f.boardId, { kind: 'f', token: f.id }),
    };
    if (closed && closed !== 'withdrawn') return c.json(state);
    if (!session || version?.withdrawnAt) {
      if (!active) return c.json({ ...state, closed: CLOSED_TEXT.draft });
      const compatible = session && version?.withdrawnAt ? session.answers : {};
      [session] = await db
        .insert(schema.formSession)
        .values({ formId: f.id, versionId: active.id, userId: user.id, answers: {}, expiresAt: new Date(now.getTime() + INTERNAL_SESSION_DAYS * 86_400_000) })
        .returning();
      version = active;
      // Zurückgezogene Version: kompatible Antworten als Vorschlag, nie automatisch absenden (V02)
      if (Object.keys(compatible ?? {}).length) {
        const keep: FormAnswers = {};
        const ids = new Set(flattenQuestions(active.definition).map((x) => x.q.id));
        for (const [k, v] of Object.entries(compatible!)) if (ids.has(k) && !Array.isArray(v)) keep[k] = v;
        try {
          normalizeAnswers(active.definition, keep);
          await db.update(schema.formSession).set({ answers: keep }).where(eq(schema.formSession.id, session!.id));
          session!.answers = keep;
        } catch {
          /* nicht übernehmbar */
        }
      }
    }
    const uploads = await sessionUploads(db, session!.id);
    return c.json({
      ...state,
      closed: null,
      newerVersion: !!active && active.id !== version!.id,
      definition: publicDefinition(version!.definition),
      session: {
        id: session!.id,
        revision: session!.revision,
        answers: session!.answers,
        expiresAt: session!.expiresAt.toISOString(),
        uploads: uploads.filter((u) => !u.attachmentId).map(uploadInfo),
      },
    } satisfies FormFillState);
  })

  .put('/form-sessions/:id', zValidator('json', formSessionSaveSchema), async (c) => {
    const user = c.get('user');
    const { session, def } = await ownSession(c.req.param('id'), user.id);
    const { answers, revision } = c.req.valid('json');
    return c.json(await saveSessionAnswers(session, def, answers, revision));
  })

  .delete('/form-sessions/:id', async (c) => {
    const user = c.get('user');
    const { session, boardId } = await ownSession(c.req.param('id'), user.id);
    await discardSession(session, boardId);
    return c.body(null, 204);
  })

  .post('/form-sessions/:id/uploads', async (c) => {
    const user = c.get('user');
    const { session, def, boardId } = await ownSession(c.req.param('id'), user.id);
    return c.json(await acceptUpload(c, session, def, boardId, false), 201);
  })

  .get('/form-sessions/:id/uploads/:uid', async (c) => {
    const user = c.get('user');
    const { session } = await ownSession(c.req.param('id'), user.id, true);
    return sendUpload(c, session, uuidParam(c.req.param('uid')));
  })

  .delete('/form-sessions/:id/uploads/:uid', async (c) => {
    const user = c.get('user');
    const { session, boardId } = await ownSession(c.req.param('id'), user.id);
    await removeUpload(session, boardId, uuidParam(c.req.param('uid')));
    return c.body(null, 204);
  })

  .post('/form-sessions/:id/submit', zValidator('json', formSubmitSchema), async (c) => {
    const user = c.get('user');
    const sid = uuidParam(c.req.param('id'));
    const { answers, attempt } = c.req.valid('json');
    return c.json(await submitSession({ sessionId: sid, userId: user.id, rawAnswers: answers, attempt }), 201);
  })

  /* Originaleinsendung über die Kartenrechte (M03, A14) */

  .get('/cards/:id/submission', async (c) => {
    const user = c.get('user');
    const cardId = uuidParam(c.req.param('id'));
    const card = await assertCard(cardId, user.id, 'viewer');
    const [s] = await db
      .select({ sub: schema.formSubmission, v: schema.formVersion, form: schema.boardForm.title, by: schema.user.name })
      .from(schema.formSubmission)
      .innerJoin(schema.formVersion, eq(schema.formVersion.id, schema.formSubmission.versionId))
      .innerJoin(schema.boardForm, eq(schema.boardForm.id, schema.formSubmission.formId))
      .leftJoin(schema.user, eq(schema.user.id, schema.formSubmission.submitterId))
      .where(eq(schema.formSubmission.cardId, cardId));
    if (!s) throw new HTTPException(404, { message: trK("Diese Karte stammt nicht aus einem Formular.") });
    const result = s.sub.result as { route?: string | null; files?: { id: string; name: string }[] };
    const view: FormSubmissionView = {
      number: submissionNumber(s.sub.seq),
      formTitle: s.form,
      version: s.v.number,
      at: s.sub.createdAt.toISOString(),
      submitter: s.by,
      contact: s.sub.contact,
      submissionId: s.sub.id,
      formId: s.sub.formId,
      waitlist: s.sub.waitlisted ? await waitingCount(db, s.sub.formId, s.sub.seq) : null,
      canManage: !user.isGuest && (await boardRole(card.boardId, user.id)) === 'owner',
      route: result.route ?? null,
      definition: publicDefinition(s.v.definition),
      answers: s.sub.answers,
      files: result.files ?? [],
    };
    return c.json(view);
  });

async function ownSession(id: string, userId: string, allowSubmitted = false) {
  const [session] = await db.select().from(schema.formSession).where(eq(schema.formSession.id, uuidParam(id)));
  if (!session || session.userId !== userId) throw new HTTPException(404, { message: trK("Sitzung nicht gefunden") });
  if (!allowSubmitted && session.submittedAt) throw new HTTPException(409, { message: trK("Diese Einsendung ist bereits eingegangen.") });
  if (!allowSubmitted && session.expiresAt < new Date()) throw new HTTPException(410, { message: trK("Die Sitzung ist abgelaufen. Bitte das Formular neu öffnen.") });
  const [v] = await db.select().from(schema.formVersion).where(eq(schema.formVersion.id, session.versionId));
  const [f] = await db.select({ boardId: schema.boardForm.boardId }).from(schema.boardForm).where(eq(schema.boardForm.id, session.formId));
  if (!v || !f) throw new HTTPException(404);
  return { session, def: v.definition, boardId: f.boardId };
}


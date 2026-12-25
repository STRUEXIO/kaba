import { trK } from '../locale.js';
import { Hono } from 'hono';
import { emitCard as emitCardCentral } from './cards.js';
import { zValidator } from '@hono/zod-validator';
import { HTTPException } from 'hono/http-exception';
import { and, asc, count, desc, eq, inArray, isNotNull, isNull, sql as dsql } from 'drizzle-orm';
import {
  COMMENT_FORMAT_RICH,
  commentEditSchema,
  commentExcerpt,
  commentMentionIds,
  commentSchema,
  isEmptyCommentBody,
  sanitizeCommentHtml,
  createFieldSchema,
  FieldValueError,
  keyBetween,
  MAX_PINNED_FIELDS,
  normalizeFieldValue,
  setFieldValueSchema,
  updateFieldSchema,
  approvalDecisionSchema,
} from '@kaba/shared';
import { assertBoard, assertCard, assertNotLocked, boardRole, requireUser, uuidParam, type AppEnv } from '../access.js';
import { activityDto, addWatchers, commentDto, logActivity, fieldDto, notificationDtos, notify, watcherIds } from '../collab.js';
import { cardTx, db, schema, type Tx } from '../db/index.js';
import { guardFormDependencies } from '../forms.js';
import { ApprovalError, decide, fieldConfigProblem, nextNumber, recomputeBoardFormulas } from '../approvals.js';
import { columnDto } from '../serialize.js';
import { emitEvent, opAlreadyApplied } from '../events.js';
import { cardSummary } from '../serialize.js';
import { removeAttachmentFiles } from '../storage.js';

async function loadComment(row: typeof schema.comment.$inferSelect) {
  const atts = await db.select().from(schema.attachment).where(and(eq(schema.attachment.commentId, row.id), eq(schema.attachment.draft, false)));
  return commentDto(row, atts);
}

/** 0.59: zentral (Automationen-Abgleich, Erinnerungen, Live-Ereignis) – siehe routes/cards.ts */
const emitCard = (tx: Tx, cardId: string, actorId: string) => emitCardCentral(tx, cardId, actorId);

/** Höchstens MAX_PINNED_FIELDS angeheftete Felder je Board (Boardzeile gesperrt gegen gleichzeitiges Anheften) */
async function assertPinLimit(tx: Tx, boardId: string, exceptId: string | null) {
  await tx.execute(dsql`select 1 from board where id = ${boardId} for update`);
  const rows = await tx
    .select({ id: schema.customField.id })
    .from(schema.customField)
    .where(and(eq(schema.customField.boardId, boardId), eq(schema.customField.pinned, true)));
  if (rows.filter((r) => r.id !== exceptId).length >= MAX_PINNED_FIELDS)
    throw new HTTPException(409, { message: trK("Es lassen sich höchstens {0} Felder anheften. Löse zuerst ein anderes.", MAX_PINNED_FIELDS) });
}

export const collab = new Hono<AppEnv>()
  .use(requireUser)

  /* ---------- Kommentare ---------- */

  .get('/cards/:id/comments', async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    await assertCard(id, user.id, 'viewer');
    const rows = await db
      .select()
      .from(schema.comment)
      .where(and(eq(schema.comment.cardId, id), isNull(schema.comment.deletedAt)))
      .orderBy(asc(schema.comment.createdAt));
    const atts = rows.length
      ? await db
          .select()
          .from(schema.attachment)
          .where(and(eq(schema.attachment.cardId, id), isNotNull(schema.attachment.commentId), eq(schema.attachment.draft, false)))
      : [];
    const [w] = await db
      .select({ n: count() })
      .from(schema.cardWatcher)
      .where(and(eq(schema.cardWatcher.cardId, id), eq(schema.cardWatcher.userId, user.id)));
    return c.json({ comments: rows.map((r) => commentDto(r, atts)), watching: (w?.n ?? 0) > 0 });
  })

  /**
   * Kommentar veröffentlichen – Text und Anhänge in einer Transaktion: Entweder erscheint der
   * vollständige Kommentar mit allen Dateien oder gar nichts. Dieselbe `clientId` liefert beim
   * erneuten Senden den schon angelegten Kommentar zurück (keine Doppelten).
   */
  .post('/cards/:id/comments', zValidator('json', commentSchema), async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const card = await assertCard(id, user.id, 'commenter');
    const input = c.req.valid('json');
    const format = input.format;
    const body = format === COMMENT_FORMAT_RICH ? sanitizeCommentHtml(input.body) : input.body.trim();
    const attachmentIds = [...new Set(input.attachmentIds)];
    if (isEmptyCommentBody(body, format) && !attachmentIds.length) throw new HTTPException(400, { message: trK("Kommentar ist leer") });

    if (input.clientId) {
      const [dup] = await db
        .select()
        .from(schema.comment)
        .where(and(eq(schema.comment.authorId, user.id), eq(schema.comment.clientId, input.clientId)));
      if (dup) return c.json(await loadComment(dup), 200);
    }

    const members = await db
      .select({ id: schema.boardAccess.userId })
      .from(schema.boardAccess)
      .where(eq(schema.boardAccess.boardId, card.boardId));
    const memberSet = new Set(members.map((m) => m.id));
    // Erwähnungen: im neuen Format aus dem Inhalt (Personen-IDs), sonst wie bisher aus der Liste
    const wanted = format === COMMENT_FORMAT_RICH ? commentMentionIds(body) : input.mentionIds;
    const mentions = [...new Set(wanted)].filter((m) => memberSet.has(m) && m !== user.id);

    let created: typeof schema.comment.$inferSelect;
    let atts: (typeof schema.attachment.$inferSelect)[];
    try {
      ({ created, atts } = await cardTx(id, async (tx) => {
        // Anhänge sperren und prüfen: eigene Entwürfe dieser Karte, noch keinem Kommentar zugeordnet
        const atts = attachmentIds.length
          ? await tx
              .select()
              .from(schema.attachment)
              .where(inArray(schema.attachment.id, attachmentIds))
              .for('update')
          : [];
        const ok = atts.filter((a) => a.cardId === id && a.draft && a.uploaderId === user.id && a.commentId === null);
        if (ok.length !== attachmentIds.length) {
          throw new HTTPException(409, { message: trK("Mindestens eine Datei fehlt oder gehört schon zu einem anderen Kommentar. Bitte entferne sie und lade sie erneut hoch.") });
        }
        const [r] = await tx
          .insert(schema.comment)
          .values({ cardId: id, boardId: card.boardId, authorId: user.id, body, format, mentionIds: mentions, clientId: input.clientId ?? null })
          .returning();
        let published: (typeof schema.attachment.$inferSelect)[] = [];
        if (atts.length) {
          published = await tx
            .update(schema.attachment)
            .set({ draft: false, commentId: r!.id })
            .where(inArray(schema.attachment.id, attachmentIds))
            .returning();
          for (const a of published) await logActivity(tx, id, user.id, 'attachment', { filename: a.filename, commentId: r!.id });
        }
        const text = commentExcerpt(body, format, published.map((a) => ({ isImage: a.mime.startsWith('image/') && !!a.variants?.webp })));
        const watchers = await watcherIds(tx, id);
        await addWatchers(tx, id, [user.id]);
        if (mentions.length) {
          await notify(tx, { userIds: mentions, type: 'mentioned', boardId: card.boardId, cardId: id, actorId: user.id, text, commentId: r!.id });
        }
        await notify(tx, {
          userIds: watchers.filter((w) => !mentions.includes(w)),
          type: 'comment',
          boardId: card.boardId,
          cardId: id,
          actorId: user.id,
          text,
          commentId: r!.id,
        });
        await emitEvent(tx, { boardId: card.boardId, type: 'comment.changed', actorId: user.id, entityId: id });
        await emitCard(tx, id, user.id);
        return { created: r!, atts: published };
      }));
    } catch (e) {
      // Gleichzeitig zweimal gesendet: die andere Anfrage hat den Kommentar schon angelegt
      if (input.clientId && (e as { code?: string }).code === '23505') {
        const [dup] = await db
          .select()
          .from(schema.comment)
          .where(and(eq(schema.comment.authorId, user.id), eq(schema.comment.clientId, input.clientId)));
        if (dup) return c.json(await loadComment(dup), 200);
      }
      throw e;
    }
    return c.json(commentDto(created, atts), 201);
  })

  .patch('/comments/:id', zValidator('json', commentEditSchema), async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const [cm] = await db.select().from(schema.comment).where(eq(schema.comment.id, id));
    if (!cm || cm.deletedAt) throw new HTTPException(404);
    if (cm.authorId !== user.id) throw new HTTPException(403, { message: trK("Nur eigene Kommentare können bearbeitet werden") });
    await assertBoard(cm.boardId, user.id, 'commenter');
    const input = c.req.valid('json');
    const format = input.format ?? cm.format;
    const body = format === COMMENT_FORMAT_RICH ? sanitizeCommentHtml(input.body) : input.body.trim();
    const [{ n } = { n: 0 }] = await db
      .select({ n: count() })
      .from(schema.attachment)
      .where(and(eq(schema.attachment.commentId, id), eq(schema.attachment.draft, false)));
    if (isEmptyCommentBody(body, format) && !n) throw new HTTPException(400, { message: trK("Kommentar ist leer") });
    const members = await db
      .select({ id: schema.boardAccess.userId })
      .from(schema.boardAccess)
      .where(eq(schema.boardAccess.boardId, cm.boardId));
    const memberSet = new Set(members.map((m) => m.id));
    const mentionIds = format === COMMENT_FORMAT_RICH ? commentMentionIds(body).filter((m) => memberSet.has(m) && m !== user.id) : cm.mentionIds;
    const row = await cardTx(cm.cardId, async (tx) => {
      const [r] = await tx
        .update(schema.comment)
        .set({ body, format, mentionIds, editedAt: new Date() })
        .where(eq(schema.comment.id, id))
        .returning();
      await emitEvent(tx, { boardId: cm.boardId, type: 'comment.changed', actorId: user.id, entityId: cm.cardId });
      return r!;
    });
    return c.json(await loadComment(row));
  })

  /** Löscht den Kommentar samt seiner Dateien (sie verschwinden auch unter „Dateien“) */
  .delete('/comments/:id', async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const [cm] = await db.select().from(schema.comment).where(eq(schema.comment.id, id));
    if (!cm || cm.deletedAt) throw new HTTPException(404);
    await assertBoard(cm.boardId, user.id, cm.authorId === user.id ? 'commenter' : 'owner');
    const removed = await cardTx(cm.cardId, async (tx) => {
      await tx.update(schema.comment).set({ deletedAt: new Date() }).where(eq(schema.comment.id, id));
      const atts = await tx.delete(schema.attachment).where(eq(schema.attachment.commentId, id)).returning();
      if (atts.length) {
        const [cd] = await tx.select({ cover: schema.card.cover }).from(schema.card).where(eq(schema.card.id, cm.cardId)).for('update');
        if (cd?.cover?.type === 'image' && atts.some((a) => a.id === (cd.cover as { attachmentId?: string }).attachmentId)) {
          await tx.update(schema.card).set({ cover: null }).where(eq(schema.card.id, cm.cardId));
        }
      }
      await emitEvent(tx, { boardId: cm.boardId, type: 'comment.changed', actorId: user.id, entityId: cm.cardId });
      await emitCard(tx, cm.cardId, user.id);
      return atts;
    });
    for (const a of removed) await removeAttachmentFiles(a.boardId, a.id, a.storageKey);
    return c.body(null, 204);
  })

  .put('/cards/:id/watch', async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    await assertCard(id, user.id, 'viewer');
    const body = (await c.req.json().catch(() => ({}))) as { watching?: boolean };
    if (body.watching === false) {
      await db.delete(schema.cardWatcher).where(and(eq(schema.cardWatcher.cardId, id), eq(schema.cardWatcher.userId, user.id)));
    } else {
      await db.insert(schema.cardWatcher).values({ cardId: id, userId: user.id }).onConflictDoNothing();
    }
    return c.json({ watching: body.watching !== false });
  })

  /* ---------- Verlauf ---------- */

  .get('/cards/:id/activity', async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    await assertCard(id, user.id, 'viewer');
    const rows = await db
      .select()
      .from(schema.cardActivity)
      .where(eq(schema.cardActivity.cardId, id))
      .orderBy(desc(schema.cardActivity.id))
      .limit(200);
    return c.json(rows.map(activityDto));
  })

  /* ---------- Eigene Felder ---------- */

  .post('/boards/:id/fields', zValidator('json', createFieldSchema), async (c) => {
    const user = c.get('user');
    const boardId = uuidParam(c.req.param('id'));
    await assertBoard(boardId, user.id, 'editor');
    const body = c.req.valid('json');
    // 0.80: Freigabefelder legen nur Besitzer*innen an (wer freigeben darf, ist eine Vier-Augen-Entscheidung)
    if (body.type === 'approval') await assertBoard(boardId, user.id, 'owner');
    const problem = await fieldConfigProblem(db, boardId, body.type, body.config);
    if (problem) throw new HTTPException(400, { message: problem });
    // 0.81: Laufende Nummer – Standard „{Präfix}0001“; `backfill` nur als Anfrage, nie gespeichert
    const backfill = body.type === 'sequence' && !!body.config?.backfill;
    if (body.config) {
      const { backfill: _b, ...rest } = body.config;
      body.config = rest;
    }
    if (body.type === 'sequence') body.config = { ...(body.config ?? {}), sequence: body.config?.sequence ?? { prefix: '', digits: 4, yearly: false } };
    const row = await db.transaction(async (tx) => {
      if (body.pinned) await assertPinLimit(tx, boardId, null);
      const [last] = await tx
        .select({ position: schema.customField.position })
        .from(schema.customField)
        .where(eq(schema.customField.boardId, boardId))
        .orderBy(desc(schema.customField.position))
        .limit(1);
      const [r] = await tx
        .insert(schema.customField)
        .values({ boardId, ...body, position: keyBetween(last?.position ?? null, null) })
        .returning();
      if (backfill) {
        // Bestehende Karten (auch archivierte) in der Reihenfolge ihrer Anlage nummerieren
        const cards = await tx.select({ id: schema.card.id, createdAt: schema.card.createdAt }).from(schema.card).where(eq(schema.card.boardId, boardId)).orderBy(asc(schema.card.createdAt), asc(schema.card.id));
        for (const k of cards) {
          const v = await nextNumber(tx, r!.id, k.createdAt);
          await tx.execute(dsql`update card set custom = jsonb_set(custom, ${`{${r!.id}}`}::text[], ${JSON.stringify(v)}::jsonb, true) where id = ${k.id}`);
          // Abgleichsstand mitziehen (sonst sähe die nächste Änderung die Nummer als neue Feldänderung)
          await tx.execute(dsql`update card set automation_facts = jsonb_set(automation_facts, ${`{custom,${r!.id}}`}::text[], ${JSON.stringify(v)}::jsonb, true) where id = ${k.id} and automation_facts is not null`);
          const summary = await cardSummary(tx, k.id);
          if (summary && !summary.archivedAt) await emitEvent(tx, { boardId, type: 'card.upserted', actorId: user.id, entityId: k.id, payload: summary });
        }
      }
      const [fresh] = await tx.select().from(schema.customField).where(eq(schema.customField.id, r!.id));
      await emitEvent(tx, { boardId, type: 'field.upserted', actorId: user.id, entityId: r!.id, payload: fieldDto(fresh!) });
      // 0.82: berechnetes Feld – gleich für alle Karten ausrechnen
      if (body.type === 'formula') await recomputeBoardFormulas(tx, boardId, user.id);
      return fresh!;
    });
    return c.json(fieldDto(row), 201);
  })

  .patch('/fields/:id', zValidator('json', updateFieldSchema), async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const [f] = await db.select().from(schema.customField).where(eq(schema.customField.id, id));
    if (!f) throw new HTTPException(404);
    await assertBoard(f.boardId, user.id, 'editor');
    const patch = c.req.valid('json');
    if (patch.config !== undefined) {
      if (f.type === 'approval') await assertBoard(f.boardId, user.id, 'owner');
      const problem = await fieldConfigProblem(db, f.boardId, f.type, patch.config, f.id);
      if (problem) throw new HTTPException(400, { message: problem });
      // Zählerstand bleibt immer (nie aus der Anfrage)
      const { backfill: _b, ...rest } = patch.config ?? {};
      patch.config = { ...rest, counter: f.config?.counter ?? null } as typeof patch.config;
    }
    const afterForms = patch.options
      ? await guardFormDependencies(f.boardId, { fieldId: id, fieldOptions: patch.options }, c.req.query('formulare') === 'bestaetigt', trK("Im Feld „{0}“ fehlt eine Auswahl.", f.name))
      : async () => undefined;
    const row = await db.transaction(async (tx) => {
      if (patch.pinned && !f.pinned) await assertPinLimit(tx, f.boardId, id);
      const [r] = await tx.update(schema.customField).set(patch).where(eq(schema.customField.id, id)).returning();
      await emitEvent(tx, { boardId: f.boardId, type: 'field.upserted', actorId: user.id, entityId: id, payload: fieldDto(r!) });
      // 0.82: Formel oder Nachkommastellen geändert → neu rechnen
      if (f.type === 'formula' && patch.config !== undefined) await recomputeBoardFormulas(tx, f.boardId, user.id);
      return r!;
    });
    await afterForms();
    return c.json(fieldDto(row));
  })

  .delete('/fields/:id', async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const [f] = await db.select().from(schema.customField).where(eq(schema.customField.id, id));
    if (!f) throw new HTTPException(404);
    await assertBoard(f.boardId, user.id, 'owner');
    const afterForms = await guardFormDependencies(f.boardId, { fieldId: id }, c.req.query('formulare') === 'bestaetigt', trK("Das Feld „{0}“ wurde gelöscht.", f.name));
    await db.transaction(async (tx) => {
      await tx.delete(schema.customField).where(eq(schema.customField.id, id));
      // 0.81: Abfragen beim Hineinziehen ohne dieses Feld
      const asking = await tx.select().from(schema.column).where(eq(schema.column.boardId, f.boardId));
      for (const col of asking) {
        if (!col.entryAsk?.fieldIds.includes(id)) continue;
        const fieldIds = col.entryAsk.fieldIds.filter((x) => x !== id);
        const [r] = await tx
          .update(schema.column)
          .set({ entryAsk: fieldIds.length ? { fieldIds, required: col.entryAsk.required.filter((x) => x !== id) } : null })
          .where(eq(schema.column.id, col.id))
          .returning();
        await emitEvent(tx, { boardId: f.boardId, type: 'column.upserted', actorId: user.id, entityId: col.id, payload: columnDto(r!) });
      }
      // 0.80: Verweise in Freigabe-Einstellungen anderer Felder entfernen (Zweitfreigabe, Verfall)
      const approvals = await tx.select().from(schema.customField).where(and(eq(schema.customField.boardId, f.boardId), eq(schema.customField.type, 'approval')));
      for (const af of approvals) {
        const a = af.config?.approval;
        if (!a || (a.second?.fieldId !== id && !a.resetFields.includes(id))) continue;
        const config = { ...af.config, approval: { ...a, second: a.second?.fieldId === id ? null : a.second, resetFields: a.resetFields.filter((x) => x !== id) } };
        const [r] = await tx.update(schema.customField).set({ config }).where(eq(schema.customField.id, af.id)).returning();
        await emitEvent(tx, { boardId: f.boardId, type: 'field.upserted', actorId: user.id, entityId: af.id, payload: fieldDto(r!) });
      }
      // Werte aus allen Karten entfernen (feldgenau, kein Überschreiben anderer Felder)
      await tx.execute(dsql`update card set custom = custom - ${id} where board_id = ${f.boardId} and custom ? ${id}`);
      await emitEvent(tx, { boardId: f.boardId, type: 'field.deleted', actorId: user.id, entityId: id });
      // 0.82: Formeln ohne das gelöschte Feld neu rechnen (Verweis zählt als leer)
      const rest = await tx.select({ type: schema.customField.type }).from(schema.customField).where(eq(schema.customField.boardId, f.boardId));
      if (rest.some((x) => x.type === 'formula')) await recomputeBoardFormulas(tx, f.boardId, user.id);
      // Summenlimits mit diesem Feld entfernen
      const limited = await tx.select().from(schema.column).where(eq(schema.column.boardId, f.boardId));
      for (const col of limited) {
        if (col.sumLimit?.fieldId !== id) continue;
        const [r] = await tx.update(schema.column).set({ sumLimit: null }).where(eq(schema.column.id, col.id)).returning();
        await emitEvent(tx, { boardId: f.boardId, type: 'column.upserted', actorId: user.id, entityId: col.id, payload: columnDto(r!) });
      }
    });
    await afterForms();
    return c.body(null, 204);
  })

  /** 0.80: Freigeben, Ablehnen, Zurückziehen, Zurücksetzen (nur online; Doppelklick über opId) */
  .post('/cards/:id/approval', zValidator('json', approvalDecisionSchema), async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const card = await assertCard(id, user.id, 'viewer');
    const role = (await boardRole(card.boardId, user.id)) ?? 'viewer';
    if (role !== 'owner') await assertNotLocked(card.columnId);
    const body = c.req.valid('json');
    if (await opAlreadyApplied(body.opId)) return c.json(await cardSummary(db, id));
    try {
      const summary = await cardTx(id, async (tx) => {
        await decide(tx, { cardId: id, fieldId: body.fieldId, decision: body.decision, reason: body.reason, userId: user.id, role });
        return emitCardCentral(tx, id, user.id, body.opId);
      });
      return c.json(summary);
    } catch (err) {
      if (err instanceof ApprovalError) throw new HTTPException(err.status, { message: err.message });
      throw err;
    }
  })

  .put('/cards/:id/fields', zValidator('json', setFieldValueSchema), async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const card = await assertCard(id, user.id, 'editor');
    const { fieldId, value, checkExpected, expected } = c.req.valid('json');
    const [f] = await db
      .select()
      .from(schema.customField)
      .where(and(eq(schema.customField.id, fieldId), eq(schema.customField.boardId, card.boardId)));
    if (!f) throw new HTTPException(400, { message: trK("Feld gehört nicht zu diesem Board") });
    let normalized: unknown;
    try {
      normalized = normalizeFieldValue(fieldDto(f), value);
      if (f.type === 'person' && normalized) {
        const [m] = await db
          .select({ id: schema.boardAccess.userId })
          .from(schema.boardAccess)
          .where(and(eq(schema.boardAccess.boardId, card.boardId), eq(schema.boardAccess.userId, String(normalized))));
        if (!m) throw new FieldValueError(trK("Person ist kein Board-Mitglied"));
      }
    } catch (err) {
      if (err instanceof FieldValueError) throw new HTTPException(400, { message: err.message });
      throw err;
    }
    const stable = (v: unknown) => JSON.stringify(v === undefined ? null : v);
    const summary = await cardTx(id, async (tx) => {
      // Offline gespeicherte Änderung: hat jemand den Wert inzwischen anders gesetzt? Dann nicht still überschreiben
      const [cur] = await tx.select({ custom: schema.card.custom }).from(schema.card).where(eq(schema.card.id, id)).for('update');
      const now = (cur?.custom as Record<string, unknown> | undefined)?.[fieldId];
      if (checkExpected && stable(now) !== stable(expected) && stable(now) !== stable(normalized)) return null;
      // 0.79: Feldänderung im Verlauf – Grundlage für „wer hat … gesetzt“ (Vier-Augen-Prinzip)
      if (stable(now) !== stable(normalized)) await logActivity(tx, id, user.id, 'field', { fieldId, name: f.name, type: f.type, from: now ?? null, to: normalized ?? null });
      if (normalized === null) {
        await tx.execute(dsql`update card set custom = custom - ${fieldId}, updated_at = now() where id = ${id}`);
      } else {
        await tx.execute(
          dsql`update card set custom = jsonb_set(custom, ${`{${fieldId}}`}::text[], ${JSON.stringify(normalized)}::jsonb, true), updated_at = now() where id = ${id}`,
        );
      }
      return emitCard(tx, id, user.id);
    });
    if (!summary) return c.json({ error: trK("„{0}“ wurde inzwischen von jemand anderem geändert.", f.name), card: await cardSummary(db, id) }, 409);
    return c.json(summary);
  })

  /* ---------- Benachrichtigungen ---------- */

  .get('/notifications', async (c) => {
    const user = c.get('user');
    const list = await notificationDtos({ userId: user.id, limit: 100 });
    const [u] = await db
      .select({ n: count() })
      .from(schema.notification)
      .where(and(eq(schema.notification.userId, user.id), isNull(schema.notification.readAt)));
    return c.json({ notifications: list.map(({ userId: _u, ...n }) => n), unread: u?.n ?? 0 });
  })

  .post('/notifications/read', async (c) => {
    const user = c.get('user');
    const body = (await c.req.json().catch(() => ({}))) as { ids?: number[] };
    const where = body.ids?.length
      ? and(eq(schema.notification.userId, user.id), inArray(schema.notification.id, body.ids.map(Number)))
      : eq(schema.notification.userId, user.id);
    await db.update(schema.notification).set({ readAt: new Date() }).where(and(where, isNull(schema.notification.readAt)));
    return c.json({ ok: true });
  });


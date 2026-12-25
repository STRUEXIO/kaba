import { trK } from '../locale.js';
import { officePdf } from '../office.js';
import { serveStored } from '../serveFile.js';
import { Hono, type Context } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { HTTPException } from 'hono/http-exception';
import { and, asc, desc, eq, inArray, isNull, sql as dsql } from 'drizzle-orm';
import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import {
  allDayIso,
  startAfterDueAnyZone,
  localDateKey,
  byPosition,
  cardTitleFromFile,
  checklistCreateSchema,
  checklistUpdateSchema,
  checklistMoveSchema,
  createCardFromFileSchema,
  createCardSchema,
  keyBetween,
  keysBetween,
  moveCardSchema,
  type Recurrence,
  PositionCollisionError,
  setIdsSchema,
  changeIdsSchema,
  updateCardSchema,
  VERSIONED_FIELDS,
  type Cover,
  uploadMime,
  isOfficeFile,
} from '@kaba/shared';
import { assertBoard, assertCard, requireUser, uuidParam, type AppEnv } from '../access.js';
import { config } from '../config.js';
import { cardTx, db, schema, txRetry, type Tx } from '../db/index.js';
import { emitEvent, opAlreadyApplied, opEntity } from '../events.js';
import { attachmentDto, cardDetail, cardSummary } from '../serialize.js';
import { addLargeVariant, fileSize, removeAttachmentFiles, storagePath, storeUpload } from '../storage.js';
import { insertionIndex } from './boards.js';
import { addWatchers, logActivity, notify } from '../collab.js';
import { stopTimersOnCard } from './time.js';
import { automationsForDependents, detectChanges, evaluateStateRules, fireAutomations, lockCard, planAutomationJobs } from '../automation.js';
import { afterCardChange, fireReminderEvent } from '../reminders.js';
import { applyCardTemplate } from '../templates.js';
import { finishCardCreate, insertCard } from '../cardCreate.js';
import { resetRoom } from '../collab/rooms.js';
import { applyLegacyRecurrence, onSeriesCardCompleted } from '../series.js';
import { assertGates, cardHints, GateError, gateHttp } from '../gates.js';

/** GateError → 422 mit Einzelheiten */
async function gateGuard(fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    if (err instanceof GateError) throw gateHttp(err);
    throw err;
  }
}

/**
 * Nach jeder Kartenänderung: Abgleich für Automationen (0.59), Erinnerungen, Live-Ereignis.
 * `opts.automation`: Aufruf aus einer laufenden Regel – deren Abgleich macht die Regelkette selbst.
 */
/**
 * `recompute` (0.85, N01): berechnete Felder neu rechnen, weil sich eine Formel geändert hat – derselbe Weg wie
 * jede Änderung (Freigaben verfallen, Regeln, Verlauf), aber keine Bearbeitung durch die Person an der Karte.
 */
export async function emitCard(tx: Tx, cardId: string, actorId: string | null, opId?: string | null, origin?: Record<string, unknown>, opts?: { automation?: boolean; recompute?: boolean }) {
  // 0.62: Bearbeitung durch eine Person (für „seit … ohne Bearbeitung“); Automationen zählen nicht
  if (!opts?.automation && !opts?.recompute && actorId) await tx.update(schema.card).set({ lastActivityAt: new Date() }).where(eq(schema.card.id, cardId));
  if (!opts?.automation) {
    const events = await detectChanges(tx, cardId, { recompute: opts?.recompute });
    const [c] = await tx.select({ boardId: schema.card.boardId }).from(schema.card).where(eq(schema.card.id, cardId));
    if (c) {
      for (const event of events) await fireAutomations(tx, { boardId: c.boardId, cardId, event, actorId });
      // Zustandsregeln („Sobald erfüllt“, 0.60) nach jeder Änderung neu bewerten
      await evaluateStateRules(tx, { boardId: c.boardId, cardId, actorId });
    }
  }
  const summary = await cardSummary(tx, cardId);
  if (!summary) return null;
  // 0.61: Zeitpunkte der Automationen (Termin verschoben, Timer gestartet …) neu planen
  await planAutomationJobs(tx, summary.boardId, cardId);
  // Erinnerungen: Termine, Erledigt, Archiv oder Vorgänger könnten sich geändert haben (Z03, A02)
  await afterCardChange(tx, cardId, actorId);
  // 0.62: Nachfolger (Vorgänger erledigt/wieder geöffnet) für Automationen neu bewerten
  await automationsForDependents(tx, cardId, actorId);
  await emitEvent(tx, {
    boardId: summary.boardId,
    type: 'card.upserted',
    actorId,
    opId: opId ?? null,
    entityId: cardId,
    // Herkunft (z. B. Formular) nur im Ereignis, nicht im Board-Snapshot (E03)
    payload: origin ? { ...summary, origin } : summary,
  });
  return summary;
}

/**
 * Ganztägige Termine als Kalenderdatum speichern (JJJJ-MM-TTT00:00Z). Ältere Clients schicken
 * noch lokale Mitternacht – dann zählt das Datum in der Zeitzone der Instanz.
 */
function asCalendarDate(iso: string): Date {
  if (/T00:00:00(\.000)?Z$/.test(iso)) return new Date(iso);
  return new Date(allDayIso(localDateKey(new Date(iso))));
}

export const cards = new Hono<AppEnv>()
  .use(requireUser)

  .post('/boards/:id/cards', zValidator('json', createCardSchema), async (c) => {
    const user = c.get('user');
    const boardId = uuidParam(c.req.param('id'));
    await assertBoard(boardId, user.id, 'editor');
    const { columnId, title, placement, opId, templateId, id: clientId, dueAt, dueHasTime } = c.req.valid('json');
    const [col] = await db.select().from(schema.column).where(and(eq(schema.column.id, columnId), eq(schema.column.boardId, boardId)));
    if (!col) throw new HTTPException(400, { message: trK("Spalte gehört nicht zu diesem Board") });
    // Wiederholte Übertragung (z. B. nach Offline-Phase): die damals angelegte Karte zurückgeben
    if (await opAlreadyApplied(opId)) {
      const existing = await opEntity(opId);
      const summary = existing ? await cardSummary(db, existing) : null;
      return c.json(summary ?? { duplicate: true }, 200);
    }
    if (clientId) {
      const [taken] = await db.select({ id: schema.card.id }).from(schema.card).where(eq(schema.card.id, clientId));
      if (taken) throw new HTTPException(409, { message: trK("Diese Karten-ID ist schon vergeben.") });
    }

    const summary = await db.transaction(async (tx) => {
      const cardId = await insertCard(tx, { boardId, columnId, columnTitle: col.title, title, placement, actorId: user.id, id: clientId });
      await addWatchers(tx, cardId, [user.id]);
      if (templateId) await applyCardTemplate(tx, cardId, boardId, templateId, user.id);
      // 0.106: vor Spaltenregel und Automationen – „Frist vorhanden“ ist dann schon erfüllt
      if (dueAt) await tx.update(schema.card).set({ dueAt: new Date(dueAt), dueHasTime: !!dueHasTime }).where(eq(schema.card.id, cardId));
      // 0.79: verbindliche Spaltenregel der Zielspalte gilt auch beim Anlegen (Stand nach der Kartenvorlage)
      await gateGuard(() => assertGates(tx, { boardId, cardId, from: null, to: col, actorId: user.id }));
      return finishCardCreate(tx, { boardId, cardId, columnId, actorId: user.id, opId });
    });
    return c.json(summary, 201);
  })

  /**
   * 0.105: Karte aus einer Datei (Datei in eine Spalte gezogen). Karte und Anhang entstehen in einer Transaktion:
   * nie eine leere Karte ohne Datei, und Spaltenregeln wie „Datei vorhanden“ sehen den Anhang schon. Bilder werden Titelbild.
   */
  .post('/boards/:id/cards/from-file', async (c) => {
    const user = c.get('user');
    const boardId = uuidParam(c.req.param('id'));
    await assertBoard(boardId, user.id, 'editor');
    const { file, fields } = await readUpload(c);
    const parsed = createCardFromFileSchema.safeParse(fields);
    if (!parsed.success) throw new HTTPException(400, { message: trK("Ungültige Angaben zur Karte") });
    const { columnId, placement, opId, id: clientId } = parsed.data;
    const title = parsed.data.title ?? cardTitleFromFile(file.name || '');
    const [col] = await db.select().from(schema.column).where(and(eq(schema.column.id, columnId), eq(schema.column.boardId, boardId)));
    if (!col) throw new HTTPException(400, { message: trK("Spalte gehört nicht zu diesem Board") });
    // Antwort ging verloren und der Browser versucht es noch einmal: keine zweite Karte
    if (await opAlreadyApplied(opId)) {
      const existing = await opEntity(opId);
      const summary = existing ? await cardSummary(db, existing) : null;
      return c.json(summary ?? { duplicate: true }, 200);
    }
    if (clientId) {
      const [taken] = await db.select({ id: schema.card.id }).from(schema.card).where(eq(schema.card.id, clientId));
      if (taken) throw new HTTPException(409, { message: trK("Diese Karten-ID ist schon vergeben.") });
    }
    const attachmentId = crypto.randomUUID();
    try {
      const stored = await storeUpload(boardId, attachmentId, file);
      const summary = await db.transaction(async (tx) => {
        const cardId = await insertCard(tx, { boardId, columnId, columnTitle: col.title, title, placement, actorId: user.id, id: clientId });
        await addWatchers(tx, cardId, [user.id]);
        const [att] = await tx.insert(schema.attachment).values(attachmentValues(attachmentId, cardId, boardId, user.id, file, stored, false)).returning();
        await logActivity(tx, cardId, user.id, 'attachment', { filename: att!.filename });
        if (stored.variants.webp) {
          const cover: Cover = { type: 'image', attachmentId, size: 'half', focusX: 0.5, focusY: 0.5, alt: null };
          await tx.update(schema.card).set({ cover }).where(eq(schema.card.id, cardId));
        }
        await gateGuard(() => assertGates(tx, { boardId, cardId, from: null, to: col, actorId: user.id }));
        return finishCardCreate(tx, { boardId, cardId, columnId, actorId: user.id, opId });
      });
      return c.json(summary, 201);
    } catch (err) {
      await removeAttachmentFiles(boardId, attachmentId).catch(() => undefined);
      throw err;
    }
  })

  .get('/cards/:id', async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    await assertCard(id, user.id, 'viewer');
    const detail = await cardDetail(id);
    if (!detail) throw new HTTPException(404);
    // 0.89 (K4): was für den nächsten Schritt fehlt – aus derselben Auswertung wie das Verschieben.
    // K-R02: ohne gewähltes Ziel nur allgemeingültige Voraussetzungen (nie die rechte Nachbarspalte raten)
    const hints = await cardHints(db, id, user.id);
    return c.json(hints.length ? { ...detail, hints } : detail);
  })

  /** K-R02: Voraussetzungen für ein ausdrücklich gewähltes Ziel (`to` = Spalte desselben Boards) */
  .get('/cards/:id/hints', async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    await assertCard(id, user.id, 'viewer');
    const to = c.req.query('to');
    return c.json({ hints: await cardHints(db, id, user.id, to ? uuidParam(to) : null) });
  })

  .patch('/cards/:id', zValidator('json', updateCardSchema), async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const current = await assertCard(id, user.id, 'editor');
    const body = c.req.valid('json');
    const { expectedVersion, expectedDescriptionRev, opId, completed, cover, ...fields } = body;
    // Schon verarbeitet (Antwort ging verloren): aktuellen Stand statt Konflikt
    if (await opAlreadyApplied(opId)) return c.json(await cardSummary(db, id));

    const touchesVersioned = VERSIONED_FIELDS.some((f) => f in body);
    if (touchesVersioned && expectedVersion === undefined) {
      throw new HTTPException(400, { message: trK("Version fehlt (Titel, Beschreibung, Termine und Erledigt brauchen expectedVersion).") });
    }

    if (cover !== undefined && cover?.type === 'image') {
      if (!cover.attachmentId) throw new HTTPException(400, { message: trK("Bild fehlt") });
      const [att] = await db
        .select()
        .from(schema.attachment)
        .where(and(eq(schema.attachment.id, cover.attachmentId), eq(schema.attachment.cardId, id), eq(schema.attachment.draft, false)));
      if (!att || !att.variants?.webp) throw new HTTPException(400, { message: trK("Dieser Anhang kann kein Cover sein") });
    }

    const result = await db.transaction(async (tx) => {
      // Zeile sperren und frisch lesen: Versionsprüfung, Erledigen und Nachfolger sind damit atomar
      const [cur] = await tx.select().from(schema.card).where(eq(schema.card.id, id)).for('update');
      if (!cur || cur.boardId !== current.boardId) throw new HTTPException(404, { message: trK("Karte nicht gefunden") });
      if (touchesVersioned && expectedVersion !== cur.version) return { conflict: true as const };
      // Gemeinsam Geschriebenes erhöht `version` nicht – darum eigene Prüfung der Beschreibung
      if (fields.description !== undefined && expectedDescriptionRev !== undefined && expectedDescriptionRev !== cur.descriptionRev)
        return { conflict: true as const };

      const patch: Partial<typeof schema.card.$inferInsert> = { updatedAt: new Date() };
      if (fields.title !== undefined) patch.title = fields.title;
      const descriptionChanged = fields.description !== undefined && (fields.description ?? null) !== (cur.description ?? null);
      if (descriptionChanged) {
        patch.description = fields.description;
        patch.descriptionRev = cur.descriptionRev + 1;
        // Gemeinsamer Stand passt nicht mehr (Raum wird nach dem Speichern zurückgesetzt)
        await tx.delete(schema.cardYdoc).where(eq(schema.cardYdoc.cardId, id));
      }
      const hasTime = fields.dueHasTime ?? cur.dueHasTime;
      const startHasTime = fields.startHasTime ?? cur.startHasTime;
      if (fields.startAt !== undefined) patch.startAt = fields.startAt ? (startHasTime ? new Date(fields.startAt) : asCalendarDate(fields.startAt)) : null;
      if (fields.startHasTime !== undefined) patch.startHasTime = fields.startHasTime;
      // Nur Uhrzeit weggenommen: bestehender Start wird zum Kalenderdatum
      if (fields.startAt === undefined && fields.startHasTime === false && cur.startAt) patch.startAt = asCalendarDate(cur.startAt.toISOString());
      // Kein Start → keine Uhrzeit
      if (patch.startAt === null) patch.startHasTime = false;
      if (fields.dueAt !== undefined) {
        patch.dueAt = fields.dueAt ? (hasTime ? new Date(fields.dueAt) : asCalendarDate(fields.dueAt)) : null;
        patch.dueReminderSentAt = null; // neue Frist → neue Erinnerung
      }
      if (fields.dueHasTime !== undefined) patch.dueHasTime = fields.dueHasTime;
      // Nur Uhrzeit weggenommen: bestehende Frist wird zum Kalenderdatum
      if (fields.dueAt === undefined && fields.dueHasTime === false && cur.dueAt) patch.dueAt = asCalendarDate(cur.dueAt.toISOString());
      if (patch.dueAt === null) patch.dueHasTime = false;
      // Start darf nicht nach der Frist liegen (nur prüfen, wenn diese Anfrage einen Termin ändert)
      const touchesDates = ['startAt', 'startHasTime', 'dueAt', 'dueHasTime'].some((f) => f in fields);
      if (touchesDates) {
        const s = patch.startAt !== undefined ? patch.startAt : cur.startAt;
        const d = patch.dueAt !== undefined ? patch.dueAt : cur.dueAt;
        const sTime = patch.startHasTime ?? cur.startHasTime;
        const dTime = patch.dueHasTime ?? cur.dueHasTime;
        if (startAfterDueAnyZone(s?.toISOString() ?? null, sTime, d?.toISOString() ?? null, dTime)) {
          throw new HTTPException(400, { message: trK("Der Start liegt nach der Frist. Wähle einen früheren Start oder eine spätere Frist.") });
        }
      }
      if (fields.priority !== undefined) patch.priority = fields.priority;
      if (fields.blocked !== undefined) {
        patch.blocked = fields.blocked;
        patch.blockedAt = fields.blocked ? (cur.blockedAt ?? new Date()) : null;
        if (!fields.blocked) patch.blockedReason = null;
      }
      if (fields.blockedReason !== undefined) patch.blockedReason = fields.blockedReason;
      if (completed !== undefined) patch.completedAt = completed ? (cur.completedAt ?? new Date()) : null;
      if (cover !== undefined) patch.cover = cover as Cover | null;
      if (fields.recurrence !== undefined) patch.recurrence = fields.recurrence ? withAnchor(fields.recurrence, fields.dueAt !== undefined ? (patch.dueAt ?? null) : cur.dueAt, fields.dueHasTime ?? cur.dueHasTime) : null;
      if (fields.estimateMinutes !== undefined) patch.estimateMinutes = fields.estimateMinutes;
      if (fields.ownerId !== undefined) {
        if (fields.ownerId !== null) {
          const [m] = await tx
            .select({ id: schema.boardAccess.userId })
            .from(schema.boardAccess)
            .where(and(eq(schema.boardAccess.boardId, cur.boardId), eq(schema.boardAccess.userId, fields.ownerId)));
          if (!m) throw new HTTPException(400, { message: trK("Diese Person ist nicht im Board.") });
          // Hauptverantwortlich ist immer auch zuständig
          const added = await tx.insert(schema.cardAssignee).values({ cardId: id, userId: fields.ownerId }).onConflictDoNothing().returning();
          if (added.length) {
            await logActivity(tx, id, user.id, 'assigned', { userId: fields.ownerId });
            await addWatchers(tx, id, [fields.ownerId]);
            await notify(tx, { userIds: [fields.ownerId], type: 'assigned', boardId: cur.boardId, cardId: id, actorId: user.id });
          }
        }
        if (fields.ownerId !== cur.ownerId) await logActivity(tx, id, user.id, 'owner', { userId: fields.ownerId });
        patch.ownerId = fields.ownerId;
      }
      if (touchesVersioned) patch.version = cur.version + 1;
      // R02: ausdrücklich `recurrence: null` beendet die Serie – nur „nicht angegeben“ übernimmt die bisherige
      const legacyRec = fields.recurrence !== undefined ? (patch.recurrence ?? null) : undefined;
      const effectiveRecurrence = legacyRec !== undefined ? legacyRec : cur.recurrence;
      const completing = completed === true && !cur.completedAt;
      // 0.66: Serie – Nachfolger entsteht über die Serie (ältere Karten werden dabei übernommen)
      const spawnsNext = completing && legacyRec !== null && (!!effectiveRecurrence || !!cur.seriesId);
      if (completing && (effectiveRecurrence || cur.seriesId)) patch.recurrence = null; // Nachfolger übernimmt die Wiederholung

      await tx.update(schema.card).set(patch).where(and(eq(schema.card.id, id), eq(schema.card.version, cur.version)));
      if (completed !== undefined && !!completed !== !!cur.completedAt)
        await logActivity(tx, id, user.id, completed ? 'completed' : 'reopened');
      if (fields.dueAt !== undefined && (fields.dueAt ?? null) !== (cur.dueAt?.toISOString() ?? null)) {
        await logActivity(tx, id, user.id, 'due', { dueAt: fields.dueAt, hasTime: fields.dueHasTime ?? cur.dueHasTime });
        // Neue Frist ersetzt die alte Erinnerung (ungelesene „Frist läuft ab“ verschwinden)
        await tx
          .delete(schema.notification)
          .where(and(eq(schema.notification.cardId, id), eq(schema.notification.type, 'due'), isNull(schema.notification.readAt)));
        // … ebenso ungelesene Fristerinnerungen der alten Frist
        await tx.execute(dsql`delete from notification n using reminder_run r
          where n.run_id = r.id and n.card_id = ${id} and n.read_at is null and r.ref like '%|due|%'`);
      }
      if (fields.blocked !== undefined && fields.blocked !== cur.blocked)
        await logActivity(tx, id, user.id, fields.blocked ? 'blocked' : 'unblocked', { reason: fields.blockedReason ?? null });
      if (fields.title !== undefined && fields.title !== cur.title)
        await logActivity(tx, id, user.id, 'renamed', { from: cur.title, to: fields.title });
      if (legacyRec !== undefined) await applyLegacyRecurrence(tx, id, legacyRec, user.id);
      if (spawnsNext) {
        const nextId = await onSeriesCardCompleted(tx, id, user.id, { legacy: effectiveRecurrence });
        if (nextId) await emitCard(tx, nextId, user.id);
      }
      if (completed === true && !cur.completedAt)
        await fireAutomations(tx, { boardId: cur.boardId, cardId: id, event: { type: 'completed' }, actorId: user.id });
      // Erinnerungsregeln für Aufgabenereignisse (Z01)
      if (completed === false && cur.completedAt) await fireReminderEvent(tx, id, { type: 'event', event: 'reopened' }, user.id);
      if (fields.blocked !== undefined && fields.blocked !== cur.blocked) await fireReminderEvent(tx, id, { type: 'event', event: fields.blocked ? 'blocked' : 'unblocked' }, user.id);
      if (fields.ownerId !== undefined && fields.ownerId !== cur.ownerId) await fireReminderEvent(tx, id, { type: 'event', event: 'assigned' }, user.id);
      return { conflict: false as const, descriptionChanged, summary: await emitCard(tx, id, user.id, opId) };
    });
    if (result.conflict) {
      const summary = await cardSummary(db, id);
      const detail = await cardDetail(id);
      return c.json({ conflict: true, message: trK("Jemand anderes hat diese Karte inzwischen geändert."), card: summary, detail }, 409);
    }
    if (result.descriptionChanged) resetRoom(id);
    const summary = result.summary;
    return c.json(summary);
  })

  .post('/cards/:id/move', zValidator('json', moveCardSchema), async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const card = await assertCard(id, user.id, 'editor');
    const { columnId, beforeId, afterId, opId, override } = c.req.valid('json');
    if (await opAlreadyApplied(opId)) return c.json({ duplicate: true, cards: [await cardSummary(db, id)] });
    const [target] = await db
      .select()
      .from(schema.column)
      .where(and(eq(schema.column.id, columnId), eq(schema.column.boardId, card.boardId)));
    if (!target) throw new HTTPException(400, { message: trK("Zielspalte nicht gefunden") });

    const changed = await db.transaction(async (tx) => {
      // 0.79: verbindliche Spaltenregeln (Karte gesperrt, Stand frisch gelesen)
      if (card.columnId !== columnId) {
        const [from] = await tx.select().from(schema.column).where(eq(schema.column.id, card.columnId));
        if (from?.exitGate || target.entryGate) {
          await lockCard(tx, id);
          await gateGuard(() => assertGates(tx, { boardId: card.boardId, cardId: id, from: from ?? null, to: target, actorId: user.id, override: override ?? null }));
        }
      }
      // Zeilen der Zielspalte sperren, damit parallele Verschiebungen sauber serialisiert werden
      const others = (
        await tx
          .select()
          .from(schema.card)
          .where(and(eq(schema.card.columnId, columnId), isNull(schema.card.archivedAt)))
          .for('update')
      )
        .filter((x) => x.id !== id)
        .sort(byPosition);
      const idx = insertionIndex(others, beforeId, afterId);
      const before = others[idx - 1] ?? null;
      const after = others[idx] ?? null;
      const ids: string[] = [];
      try {
        const position = keyBetween(before?.position, after?.position);
        await tx.update(schema.card).set({ columnId, position, updatedAt: new Date() }).where(eq(schema.card.id, id));
        ids.push(id);
      } catch (err) {
        if (!(err instanceof PositionCollisionError)) throw err;
        // Seltener Fall: gleiche Schlüssel → Spalte in einer Transaktion neu verteilen
        const ordered = [...others.slice(0, idx), card, ...others.slice(idx)];
        const keys = keysBetween(null, null, ordered.length);
        for (const [i, item] of ordered.entries()) {
          await tx
            .update(schema.card)
            .set({ columnId, position: keys[i]!, ...(item.id === id ? { updatedAt: new Date() } : {}) })
            .where(eq(schema.card.id, item.id));
          ids.push(item.id);
        }
      }
      if (card.columnId !== columnId) {
        const [fromCol] = await tx.select({ title: schema.column.title }).from(schema.column).where(eq(schema.column.id, card.columnId));
        await logActivity(tx, id, user.id, 'moved', { from: fromCol?.title ?? null, to: target.title });
        await tx.insert(schema.cardColumnHistory).values({
          cardId: id,
          fromColumnId: card.columnId,
          toColumnId: columnId,
          actorId: user.id,
        });
        // Antwort erst nach den Automationen bauen (sonst überschreibt sie neuere Ereignisse)
        await fireAutomations(tx, { boardId: card.boardId, cardId: id, event: { type: 'moved', toColumnId: columnId }, actorId: user.id });
      }
      const out = [];
      for (const cid of ids) out.push(await emitCard(tx, cid, user.id, opId));
      return out;
    });
    return c.json({ duplicate: false, cards: changed });
  })

  .delete('/cards/:id', async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const card = await assertCard(id, user.id, 'editor');
    await db.transaction(async (tx) => {
      // Schon archiviert (z. B. wiederholte Übertragung nach Offline-Phase): nichts doppelt protokollieren
      const [cur] = await tx.select({ archivedAt: schema.card.archivedAt }).from(schema.card).where(eq(schema.card.id, id)).for('update');
      if (cur?.archivedAt) return;
      await tx.update(schema.card).set({ archivedAt: new Date() }).where(eq(schema.card.id, id));
      await stopTimersOnCard(tx, id); // Regel: Archivieren stoppt laufende Timer, die Zeit bleibt gebucht
      await logActivity(tx, id, user.id, 'archived');
      await emitEvent(tx, { boardId: card.boardId, type: 'card.deleted', actorId: user.id, entityId: id });
    });
    return c.body(null, 204);
  })

  .post('/cards/:id/restore', async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    await assertCard(id, user.id, 'editor');
    const summary = await db.transaction(async (tx) => {
      const [cur] = await tx.select({ archivedAt: schema.card.archivedAt }).from(schema.card).where(eq(schema.card.id, id)).for('update');
      if (!cur?.archivedAt) return cardSummary(tx, id);
      await tx.update(schema.card).set({ archivedAt: null }).where(eq(schema.card.id, id));
      await logActivity(tx, id, user.id, 'restored');
      return emitCard(tx, id, user.id);
    });
    return c.json(summary);
  })

  .put('/cards/:id/labels', zValidator('json', setIdsSchema), async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const card = await assertCard(id, user.id, 'editor');
    return c.json(await changeCardLabels(id, card.boardId, user.id, { set: c.req.valid('json').ids }));
  })

  /** Labels hinzufügen/entfernen (0.45): wirkt auf den aktuellen Stand, nicht auf eine alte Liste */
  .patch('/cards/:id/labels', zValidator('json', changeIdsSchema), async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const card = await assertCard(id, user.id, 'editor');
    const { add, remove } = c.req.valid('json');
    return c.json(await changeCardLabels(id, card.boardId, user.id, { add, remove }));
  })

  /** Abhängigkeiten: Karte wartet auf diese Karten (gleiches Board, keine Kreise) */
  .put('/cards/:id/dependencies', zValidator('json', setIdsSchema), async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const card = await assertCard(id, user.id, 'editor');
    const ids = [...new Set(c.req.valid('json').ids)].filter((x) => x !== id);
    if (ids.length > 30) throw new HTTPException(400, { message: trK("Höchstens 30 Abhängigkeiten pro Karte.") });
    const summary = await txRetry(`dependencies ${id}`, async (tx) => {
      // Gleichzeitige Änderungen im selben Board nacheinander prüfen (Kreise)
      await tx.execute(dsql`select pg_advisory_xact_lock(424260, hashtext(${card.boardId}))`);
      await lockCard(tx, id);
      const targets = ids.length
        ? await tx
            .select({ id: schema.card.id, title: schema.card.title })
            .from(schema.card)
            .where(and(eq(schema.card.boardId, card.boardId), inArray(schema.card.id, ids)))
        : [];
      if (targets.length !== ids.length) throw new HTTPException(400, { message: trK("Abhängigkeiten nur zu Karten im selben Board.") });
      const before = await tx.select().from(schema.cardDependency).where(eq(schema.cardDependency.cardId, id));
      const had = new Set(before.map((d) => d.dependsOnId));
      const added = targets.filter((t) => !had.has(t.id));
      for (const t of added) {
        // Wartet t (direkt oder über andere) schon auf diese Karte? Dann entstünde ein Kreis.
        const loop = await tx.execute<{ hit: number }>(dsql`
          with recursive r(cid) as (
            select depends_on_id from card_dependency where card_id = ${t.id}
            union
            select d.depends_on_id from card_dependency d join r on d.card_id = r.cid
          ) select 1 as hit from r where cid = ${id} limit 1`);
        if ([...loop].length) throw new HTTPException(400, { message: trK("„{0}“ wartet bereits (auch über andere Karten) auf diese Karte – das ergäbe einen Kreis.", t.title) });
      }
      const removedIds = before.map((d) => d.dependsOnId).filter((x) => !ids.includes(x));
      if (removedIds.length) await tx.delete(schema.cardDependency).where(and(eq(schema.cardDependency.cardId, id), inArray(schema.cardDependency.dependsOnId, removedIds)));
      if (added.length) await tx.insert(schema.cardDependency).values(added.map((t) => ({ cardId: id, dependsOnId: t.id, createdBy: user.id })));
      if (added.length || removedIds.length) {
        const removedTitles = removedIds.length
          ? (await tx.select({ title: schema.card.title }).from(schema.card).where(inArray(schema.card.id, removedIds))).map((r) => r.title)
          : [];
        await logActivity(tx, id, user.id, 'dependency', { added: added.map((t) => t.title), removed: removedTitles });
      }
      return emitCard(tx, id, user.id);
    });
    return c.json(summary);
  })

  .put('/cards/:id/assignees', zValidator('json', setIdsSchema), async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const card = await assertCard(id, user.id, 'editor');
    return c.json(await changeCardAssignees(id, card.boardId, user.id, { set: c.req.valid('json').ids }));
  })

  /** Zuständige hinzufügen/entfernen (0.45) */
  .patch('/cards/:id/assignees', zValidator('json', changeIdsSchema), async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const card = await assertCard(id, user.id, 'editor');
    const { add, remove } = c.req.valid('json');
    return c.json(await changeCardAssignees(id, card.boardId, user.id, { add, remove }));
  })

  /* ---------- Checkliste ---------- */

  .post('/cards/:id/checklist', zValidator('json', checklistCreateSchema), async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    await assertCard(id, user.id, 'editor');
    const { text, id: clientId } = c.req.valid('json');
    // Offline angelegt und erneut übertragen: vorhandenen Punkt liefern (0.45)
    if (clientId) {
      const [have] = await db.select().from(schema.checklistItem).where(eq(schema.checklistItem.id, clientId));
      if (have && have.cardId !== id) throw new HTTPException(409, { message: trK("Diese ID ist schon vergeben.") });
      if (have) return c.json({ id: have.id, cardId: have.cardId, text: have.text, done: have.done, position: have.position }, 200);
    }
    const item = await cardTx(id, async (tx) => {
      const [last] = await tx
        .select({ position: schema.checklistItem.position })
        .from(schema.checklistItem)
        .where(eq(schema.checklistItem.cardId, id))
        .orderBy(desc(schema.checklistItem.position))
        .limit(1);
      const [row] = await tx
        .insert(schema.checklistItem)
        .values({ ...(clientId ? { id: clientId } : {}), cardId: id, text, position: keyBetween(last?.position ?? null, null) })
        .returning();
      await emitCard(tx, id, user.id);
      return row!;
    });
    return c.json({ id: item.id, cardId: item.cardId, text: item.text, done: item.done, position: item.position }, 201);
  })

  .patch('/checklist/:id', zValidator('json', checklistUpdateSchema), async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const [item] = await db.select().from(schema.checklistItem).where(eq(schema.checklistItem.id, id));
    if (!item) throw new HTTPException(404);
    await assertCard(item.cardId, user.id, 'editor');
    const row = await cardTx(item.cardId, async (tx) => {
      const { expectedText, ...patch } = c.req.valid('json');
      const [current] = await tx.select().from(schema.checklistItem).where(eq(schema.checklistItem.id, id));
      if (!current) throw new HTTPException(404, { message: trK("Der Checklistenpunkt wurde inzwischen gelöscht.") });
      if (patch.text !== undefined && expectedText !== undefined && current.text !== expectedText && current.text !== patch.text) {
        throw new HTTPException(409, { message: trK("Der Checklistenpunkt wurde inzwischen umbenannt. Bitte prüfe die aktuelle Fassung.") });
      }
      const [r] = await tx.update(schema.checklistItem).set(patch).where(eq(schema.checklistItem.id, id)).returning();
      // Letzter offener Punkt abgehakt → „Checkliste komplett“
      if (patch.done === true && !current.done) {
        const items = await tx.select({ done: schema.checklistItem.done }).from(schema.checklistItem).where(eq(schema.checklistItem.cardId, item.cardId));
        if (items.length > 0 && items.every((i) => i.done)) {
          const [cd] = await tx.select({ boardId: schema.card.boardId }).from(schema.card).where(eq(schema.card.id, item.cardId));
          if (cd) await fireAutomations(tx, { boardId: cd.boardId, cardId: item.cardId, event: { type: 'checklistDone' }, actorId: user.id });
        }
      }
      await emitCard(tx, item.cardId, user.id);
      return r!;
    });
    return c.json({ id: row.id, cardId: row.cardId, text: row.text, done: row.done, position: row.position });
  })

  .post('/checklist/:id/move', zValidator('json', checklistMoveSchema), async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const [item] = await db.select().from(schema.checklistItem).where(eq(schema.checklistItem.id, id));
    if (!item) throw new HTTPException(404);
    await assertCard(item.cardId, user.id, 'editor');
    const { beforeId, afterId } = c.req.valid('json');
    if (beforeId === id || afterId === id || (beforeId && beforeId === afterId)) throw new HTTPException(400, { message: trK("Ungültige Reihenfolge.") });
    await cardTx(item.cardId, async (tx) => {
      const all = (await tx.select().from(schema.checklistItem).where(eq(schema.checklistItem.cardId, item.cardId))).sort(byPosition);
      if (!all.some((x) => x.id === id)) throw new HTTPException(404, { message: trK("Der Checklistenpunkt wurde inzwischen gelöscht.") });
      const list = all.filter((x) => x.id !== id);
      for (const anchor of [beforeId, afterId]) {
        if (anchor && !list.some((x) => x.id === anchor)) throw new HTTPException(409, { message: trK("Die Checkliste hat sich geändert. Bitte wähle die Position erneut.") });
      }
      const index = insertionIndex(list, beforeId, afterId);
      try {
        const position = keyBetween(list[index - 1]?.position ?? null, list[index]?.position ?? null);
        await tx.update(schema.checklistItem).set({ position }).where(eq(schema.checklistItem.id, id));
      } catch (e) {
        if (!(e instanceof PositionCollisionError)) throw e;
        list.splice(index, 0, item);
        const positions = keysBetween(null, null, list.length);
        for (let i = 0; i < list.length; i++) await tx.update(schema.checklistItem).set({ position: positions[i]! }).where(eq(schema.checklistItem.id, list[i]!.id));
      }
      await emitCard(tx, item.cardId, user.id);
    });
    return c.body(null, 204);
  })

  .delete('/checklist/:id', async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const [item] = await db.select().from(schema.checklistItem).where(eq(schema.checklistItem.id, id));
    if (!item) throw new HTTPException(404);
    await assertCard(item.cardId, user.id, 'editor');
    await cardTx(item.cardId, async (tx) => {
      await tx.delete(schema.checklistItem).where(eq(schema.checklistItem.id, id));
      await emitCard(tx, item.cardId, user.id);
    });
    return c.body(null, 204);
  })

  /* ---------- Anhänge ---------- */

  .post('/cards/:id/attachments', async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const card = await assertCard(id, user.id, 'editor');
    const { file, fields } = await readUpload(c);
    const asCover = fields['asCover'] === '1';
    const attachmentId = crypto.randomUUID();
    const stored = await storeUpload(card.boardId, attachmentId, file);
    const result = await cardTx(id, async (tx) => {
      const [row] = await tx.insert(schema.attachment).values(attachmentValues(attachmentId, id, card.boardId, user.id, file, stored, false)).returning();
      await logActivity(tx, id, user.id, 'attachment', { filename: row!.filename });
      if (asCover && stored.variants.webp) {
        const cover: Cover = { type: 'image', attachmentId, size: 'half', focusX: 0.5, focusY: 0.5, alt: null };
        await tx.update(schema.card).set({ cover, updatedAt: new Date() }).where(eq(schema.card.id, id));
      }
      await emitCard(tx, id, user.id);
      return row!;
    });
    return c.json(attachmentDto(result), 201);
  })

  /**
   * Datei für einen noch nicht gesendeten Kommentar (ab Rolle „Kommentieren“). Sie bleibt ein
   * Entwurf, bis der Kommentar sie veröffentlicht – bis dahin sieht sie nur, wer sie hochgeladen hat.
   */
  .post('/cards/:id/comment-files', async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const card = await assertCard(id, user.id, 'commenter');
    const { file } = await readUpload(c);
    const attachmentId = crypto.randomUUID();
    const stored = await storeUpload(card.boardId, attachmentId, file);
    const [row] = await db.insert(schema.attachment).values(attachmentValues(attachmentId, id, card.boardId, user.id, file, stored, true)).returning();
    return c.json(attachmentDto(row!), 201);
  })

  .delete('/attachments/:id', async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const [att] = await db.select().from(schema.attachment).where(eq(schema.attachment.id, id));
    if (!att) throw new HTTPException(404);
    // Entwürfe nur durch den Hochladenden; Dateien eigener Kommentare auch ohne Bearbeitungsrecht
    if (att.draft && att.uploaderId !== user.id) throw new HTTPException(404);
    const own = att.uploaderId === user.id && (att.draft || att.commentId !== null);
    const card = await assertCard(att.cardId, user.id, own ? 'commenter' : 'editor');
    await cardTx(att.cardId, async (tx) => {
      await tx.delete(schema.attachment).where(eq(schema.attachment.id, id));
      // Cover-Referenz bereinigen
      if (card.cover?.type === 'image' && card.cover.attachmentId === id) {
        await tx.update(schema.card).set({ cover: null }).where(eq(schema.card.id, card.id));
      }
      if (att.commentId) await emitEvent(tx, { boardId: att.boardId, type: 'comment.changed', actorId: user.id, entityId: att.cardId });
      if (!att.draft) await emitCard(tx, card.id, user.id);
    });
    await removeAttachmentFiles(att.boardId, id, att.storageKey);
    return c.body(null, 204);
  })

  .get('/files/:id/:variant', async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const variant = c.req.param('variant');
    const [att] = await db.select().from(schema.attachment).where(eq(schema.attachment.id, id));
    if (!att) throw new HTTPException(404);
    if (att.draft && att.uploaderId !== user.id) throw new HTTPException(404);
    await assertBoard(att.boardId, user.id, 'viewer');
    // 0.91: Office-Dokumente als PDF (Umwandlung beim ersten Abruf)
    if (variant === 'pdf') {
      if (!isOfficeFile({ mime: att.mime, filename: att.filename })) throw new HTTPException(404);
      const key = await officePdf(att.storageKey, att.filename, att.size, c.req.query('neu') === '1');
      return serveStored(c.req.raw, { key, mime: 'application/pdf', filename: att.filename.replace(/\.[^.]*$/, '') + '.pdf', download: false, cache: 'private, max-age=3600' });
    }
    let key = att.storageKey;
    let mime = att.mime;
    if (variant !== 'orig' && variant !== 'download') {
      const k = att.variants?.webp?.[variant];
      if (!k) throw new HTTPException(404);
      key = k;
      mime = 'image/webp';
    }
    return serveStored(c.req.raw, { key, mime, filename: att.filename, download: variant === 'download', cache: 'private, max-age=31536000, immutable' });
  });

/**
 * Legt bei Erledigung einer wiederkehrenden Karte die nächste an:
 * oben in der ersten Spalte, mit Labels, Zuständigen, Checkliste (offen) und Feldern.
 */
/** Nie gesendete Kommentar-Dateien nach zwei Tagen entfernen */
export async function cleanupDraftAttachments(): Promise<number> {
  const old = await db
    .delete(schema.attachment)
    .where(and(eq(schema.attachment.draft, true), dsql`${schema.attachment.createdAt} < now() - interval '2 days'`))
    .returning({ id: schema.attachment.id, boardId: schema.attachment.boardId });
  for (const a of old) await removeAttachmentFiles(a.boardId, a.id);
  return old.length;
}

/** Datei aus einem Formular-Upload lesen (Größe prüfen, bevor der Körper eingelesen wird) */
export async function readUpload(c: Context<AppEnv>) {
  const len = Number(c.req.header('content-length') ?? 0);
  const tooBig = () => new HTTPException(413, { message: trK("Datei zu groß (max. {0} MB)", Math.round(config.maxUploadBytes / 1048576)) });
  if (len > config.maxUploadBytes + 1024 * 64) throw tooBig();
  const fields = await c.req.parseBody();
  const file = fields['file'];
  if (!(file instanceof File)) throw new HTTPException(400, { message: trK("Keine Datei") });
  if (file.size > config.maxUploadBytes) throw tooBig();
  return { file, fields };
}

function attachmentValues(
  id: string,
  cardId: string,
  boardId: string,
  userId: string,
  file: File,
  stored: Awaited<ReturnType<typeof storeUpload>>,
  draft: boolean,
): typeof schema.attachment.$inferInsert {
  return {
    id,
    cardId,
    boardId,
    uploaderId: userId,
    filename: (file.name || 'datei').replace(/[\\/\r\n"]/g, '_').slice(0, 200),
    mime: uploadMime(file.type, file.name || ''),
    size: file.size,
    width: stored.width,
    height: stored.height,
    placeholder: stored.placeholder,
    variants: stored.variants,
    storageKey: stored.storageKey,
    status: stored.status,
    draft,
  };
}

/**
 * R01: Ankertag monatlicher/jährlicher Serien mit Bezug „Frist“ aus der Frist übernehmen. Bestehende Serien ohne
 * Anker bekommen ihn aus dem aktuellen Stand (ein früher gekürzter Tag lässt sich nicht rekonstruieren).
 */
function withAnchor(rec: Recurrence, dueAt: Date | null, dueHasTime: boolean): Recurrence {
  if (rec.anchorDay || rec.basis !== 'due' || (rec.freq !== 'monthly' && rec.freq !== 'yearly') || !dueAt) return rec;
  return { ...rec, anchorDay: dueHasTime ? dueAt.getDate() : Number(dueAt.toISOString().slice(8, 10)) };
}

/** Ältere Bilder: Großvariante für die Vorschau nachträglich erzeugen (in kleinen Schritten) */
export async function backfillLargeVariants(limit = 20): Promise<number> {
  const rows = await db
    .select()
    .from(schema.attachment)
    .where(
      and(
        eq(schema.attachment.status, 'ready'),
        dsql`${schema.attachment.mime} like 'image/%'`,
        dsql`${schema.attachment.width} > 1280`,
        dsql`(${schema.attachment.variants}->'webp') ? '1280'`,
        dsql`not ((${schema.attachment.variants}->'webp') ? '2048')`,
        dsql`not (${schema.attachment.variants} ? 'noLarge')`,
      ),
    )
    .limit(limit);
  let n = 0;
  for (const a of rows) {
    const v = await addLargeVariant(a.boardId, a.id, a.storageKey, a.width, a.variants);
    if (!v) {
      // Nicht erneut versuchen
      await db.update(schema.attachment).set({ variants: { ...a.variants, noLarge: true } }).where(eq(schema.attachment.id, a.id));
      continue;
    }
    await db.update(schema.attachment).set({ variants: v }).where(eq(schema.attachment.id, a.id));
    n++;
  }
  return n;
}

/* ---------- Labels und Zuständige setzen (PUT und PATCH, 0.45) ---------- */

type IdChange = { set: string[] } | { add: string[]; remove: string[] };

/**
 * Labels ändern (Prüfbericht 0.63, L01): erst die Karte sperren – dieselbe Sperrreihenfolge wie alle anderen
 * Kartenschreibwege –, dann den aktuellen Stand lesen und nur die Unterschiede schreiben. Doppeltes Hinzufügen
 * oder Entfernen ist folgenlos. PUT ersetzt ausdrücklich die ganze Liste; PATCH wirkt als Delta.
 */
async function changeCardLabels(id: string, boardId: string, userId: string, change: IdChange) {
  return txRetry(`labels ${id}`, async (tx) => {
    await lockCard(tx, id);
    const cur = (await tx.select({ id: schema.cardLabel.labelId }).from(schema.cardLabel).where(eq(schema.cardLabel.cardId, id))).map((r) => r.id);
    const wanted = 'set' in change ? change.set : [...new Set([...cur, ...change.add])].filter((x) => !change.remove.includes(x));
    const valid = wanted.length
      ? (await tx.select({ id: schema.label.id }).from(schema.label).where(and(eq(schema.label.boardId, boardId), inArray(schema.label.id, wanted)))).map((l) => l.id)
      : [];
    const removed = cur.filter((x) => !valid.includes(x));
    const added = valid.filter((x) => !cur.includes(x));
    if (removed.length) await tx.delete(schema.cardLabel).where(and(eq(schema.cardLabel.cardId, id), inArray(schema.cardLabel.labelId, removed)));
    if (added.length) await tx.insert(schema.cardLabel).values(added.map((labelId) => ({ cardId: id, labelId }))).onConflictDoNothing();
    return emitCard(tx, id, userId);
  });
}

/** Zuständige ändern – wie Labels: Karte sperren, dann Delta auf dem aktuellen Stand */
async function changeCardAssignees(id: string, boardId: string, userId: string, change: IdChange) {
  return txRetry(`assignees ${id}`, async (tx) => {
    await lockCard(tx, id);
    const [card] = await tx.select({ ownerId: schema.card.ownerId }).from(schema.card).where(eq(schema.card.id, id));
    const before = (await tx.select({ id: schema.cardAssignee.userId }).from(schema.cardAssignee).where(eq(schema.cardAssignee.cardId, id))).map((r) => r.id);
    const wanted = 'set' in change ? change.set : [...new Set([...before, ...change.add])].filter((x) => !change.remove.includes(x));
    const now = wanted.length
      ? (
          await tx
            .select({ id: schema.boardAccess.userId })
            .from(schema.boardAccess)
            .where(and(eq(schema.boardAccess.boardId, boardId), inArray(schema.boardAccess.userId, wanted)))
        ).map((m) => m.id)
      : [];
    const added = now.filter((x) => !before.includes(x));
    const removed = before.filter((x) => !now.includes(x));
    if (removed.length) await tx.delete(schema.cardAssignee).where(and(eq(schema.cardAssignee.cardId, id), inArray(schema.cardAssignee.userId, removed)));
    if (added.length) await tx.insert(schema.cardAssignee).values(added.map((u) => ({ cardId: id, userId: u }))).onConflictDoNothing();
    for (const u of added) await logActivity(tx, id, userId, 'assigned', { userId: u });
    for (const u of removed) await logActivity(tx, id, userId, 'unassigned', { userId: u });
    await addWatchers(tx, id, added);
    await notify(tx, { userIds: added, type: 'assigned', boardId, cardId: id, actorId: userId });
    // Wer nicht mehr zuständig ist, kann nicht hauptverantwortlich sein
    if (card?.ownerId && !now.includes(card.ownerId)) await tx.update(schema.card).set({ ownerId: null }).where(eq(schema.card.id, id));
    if (added.length || removed.length) await fireReminderEvent(tx, id, { type: 'event', event: 'assigned' }, userId);
    return emitCard(tx, id, userId);
  });
}

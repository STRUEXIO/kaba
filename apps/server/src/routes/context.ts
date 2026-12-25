import { trK } from '../locale.js';
/*
 * 0.89 (Entwicklerbriefing „Kontext und Projektübergang“, Etappe A)
 *  K1 Board-Kontext: Boardbeschreibung (maßgeblicher Text), erwartetes Ergebnis, bis zu fünf wichtige Bezüge.
 *     Lesen wie das Board, Ändern wie die Boardbeschreibung (Besitzer*innen), mit Versionsprüfung.
 *  K2 Beziehungen zwischen Karten desselben Boards (beschreibend, keine Sperre) und Relevanz von Unterlagen.
 * Bezüge sind nur Verweise: Titel, Fassung und Status kommen beim Lesen aus dem Original.
 */
import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { HTTPException } from 'hono/http-exception';
import { and, asc, eq, inArray, or } from 'drizzle-orm';
import {
  attachmentRelevanceSchema,
  boardContextSchema,
  createRelationSchema,
  RELATION_VIEW_TEXT,
  RELEVANCE_TEXT,
  relationView,
  roleAtLeast,
  type BoardContext,
  type CardRelation,
  type ContextRef,
  type Role,
} from '@kaba/shared';
import { assertBoard, assertCard, requireUser, uuidParam, type AppEnv } from '../access.js';
import { cardTx, db, pgCode, schema, type Tx } from '../db/index.js';
import { emitEvent } from '../events.js';
import { logActivity } from '../collab.js';
import { emitCard } from './cards.js';
import { fileInBoard, libraryFilePreview } from './library.js';

type Q = Tx | typeof db;

/* ---------- K1: Board-Kontext ---------- */

/**
 * Kontext für eine Person: Karten nur aus diesem Board, Bibliotheksdateien nur, wenn sie im Board verfügbar sind
 * und die Person keine Gastsitzung hat. Nicht mehr erlaubte Ziele: für Bearbeitende ohne Metadaten, sonst gar nicht.
 */
export async function loadContext(q: Q, boardId: string, opts: { role: Role; guest: boolean }): Promise<BoardContext> {
  const [b] = await q
    .select({ description: schema.board.description, outcome: schema.board.outcome, version: schema.board.contextVersion })
    .from(schema.board)
    .where(eq(schema.board.id, boardId));
  if (!b) throw new HTTPException(404, { message: trK("Board nicht gefunden") });
  const canEdit = roleAtLeast(opts.role, 'owner') && !opts.guest;
  const rows = await q.select().from(schema.boardContextRef).where(eq(schema.boardContextRef.boardId, boardId)).orderBy(asc(schema.boardContextRef.position));
  const cardIds = rows.filter((r) => r.kind === 'card' && r.cardId).map((r) => r.cardId!);
  const fileIds = rows.filter((r) => r.kind === 'file' && r.libraryFileId).map((r) => r.libraryFileId!);
  const [cards, files] = await Promise.all([
    cardIds.length
      ? q
          .select({ id: schema.card.id, boardId: schema.card.boardId, title: schema.card.title, archivedAt: schema.card.archivedAt, completedAt: schema.card.completedAt, column: schema.column.title })
          .from(schema.card)
          .leftJoin(schema.column, eq(schema.column.id, schema.card.columnId))
          .where(inArray(schema.card.id, cardIds))
      : [],
    fileIds.length ? q.select().from(schema.libraryFile).where(inArray(schema.libraryFile.id, fileIds)) : [],
  ]);
  const cardById = new Map(cards.map((c) => [c.id, c]));
  const fileById = new Map(files.map((f) => [f.id, f]));
  const refs: ContextRef[] = [];
  for (const r of rows) {
    const gone: ContextRef = { id: r.id, kind: 'unavailable', purpose: null };
    if (r.kind === 'card') {
      const c = r.cardId ? cardById.get(r.cardId) : undefined;
      if (c && c.boardId === boardId)
        refs.push({ id: r.id, kind: 'card', cardId: c.id, title: c.title, archived: !!c.archivedAt, done: !!c.completedAt, columnTitle: c.column ?? null, purpose: r.purpose });
      else if (canEdit) refs.push(gone);
    } else if (r.kind === 'file') {
      const f = r.libraryFileId ? fileById.get(r.libraryFileId) : undefined;
      // Gäste sehen keine Bibliothek; Datei muss im Board (noch) verfügbar sein
      if (f && !opts.guest && (await fileInBoard(q, f, boardId))) refs.push({ id: r.id, kind: 'file', libraryFileId: f.id, file: libraryFilePreview(f), team: !!f.teamId, purpose: r.purpose });
      else if (canEdit) refs.push(gone);
    } else if (r.kind === 'link' && r.url) refs.push({ id: r.id, kind: 'link', url: r.url, title: r.title ?? r.url, purpose: r.purpose });
  }
  return { description: b.description, outcome: b.outcome, refs, version: b.version, canEdit };
}

/* ---------- K2: Beziehungen ---------- */

export async function boardRelations(q: Q, boardId: string): Promise<{ relations: CardRelation[]; relationCards: { id: string; title: string }[] }> {
  const rows = await q.select().from(schema.cardRelation).where(eq(schema.cardRelation.boardId, boardId));
  const relations = rows.map((r) => ({ id: r.id, kind: r.kind, fromId: r.fromCardId, toId: r.toCardId }));
  const ids = [...new Set(rows.flatMap((r) => [r.fromCardId, r.toCardId]))];
  // Archivierte Enden: nur Titel (sie stehen nicht im Board-Stand)
  const archived = ids.length
    ? await q
        .select({ id: schema.card.id, title: schema.card.title, archivedAt: schema.card.archivedAt })
        .from(schema.card)
        .where(and(inArray(schema.card.id, ids), eq(schema.card.boardId, boardId)))
    : [];
  return { relations, relationCards: archived.filter((c) => c.archivedAt).map((c) => ({ id: c.id, title: c.title })) };
}

const relDto = (r: typeof schema.cardRelation.$inferSelect): CardRelation => ({ id: r.id, kind: r.kind, fromId: r.fromCardId, toId: r.toCardId });

/** Satz für den Verlauf einer Karte („Ist Grundlage für „Gestaltung““) */
function relationLine(r: CardRelation, cardId: string, titles: Map<string, string>): string {
  const v = relationView(r, cardId)!;
  return `${RELATION_VIEW_TEXT[v.view]} „${titles.get(v.otherId) ?? trK("Karte")}“`;
}

/** Beide Kartenzeilen in fester Reihenfolge sperren (gegen Deadlocks bei gleichzeitigen Änderungen) */
async function lockPair(tx: Tx, a: string, b: string) {
  for (const id of [a, b].sort()) await tx.select({ id: schema.card.id }).from(schema.card).where(eq(schema.card.id, id)).for('update');
}

export const context = new Hono<AppEnv>()
  .use(requireUser)

  .get('/boards/:id/context', async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const role = await assertBoard(id, user.id, 'viewer');
    return c.json(await loadContext(db, id, { role, guest: !!user.isGuest }));
  })

  /** Ganzer Kontext auf einmal (Beschreibung, Ergebnis, Bezüge) – mit Versionsprüfung, ohne stilles Überschreiben */
  .put('/boards/:id/context', zValidator('json', boardContextSchema), async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    if (user.isGuest) throw new HTTPException(403, { message: trK("Als Gast ist das nicht möglich.") });
    const role = await assertBoard(id, user.id, 'owner');
    const body = c.req.valid('json');
    const result = await db.transaction(async (tx) => {
      const [cur] = await tx.select().from(schema.board).where(eq(schema.board.id, id)).for('update');
      if (!cur) throw new HTTPException(404);
      if (cur.contextVersion !== body.expectedVersion) {
        throw new HTTPException(409, {
          message: trK("Jemand hat „Worum es geht“ inzwischen geändert. Bitte den aktuellen Stand prüfen."),
          cause: { current: await loadContext(tx, id, { role, guest: false }) },
        });
      }
      // Ziele prüfen: Karten aus diesem Board, Dateien im Board verfügbar (keine privaten Dashboard-Links)
      const cardIds = body.refs.filter((r) => r.kind === 'card').map((r) => (r as { cardId: string }).cardId);
      if (cardIds.length) {
        const ok = await tx.select({ id: schema.card.id }).from(schema.card).where(and(inArray(schema.card.id, cardIds), eq(schema.card.boardId, id)));
        if (ok.length !== new Set(cardIds).size) throw new HTTPException(400, { message: trK("Bezüge nur zu Karten dieses Boards.") });
      }
      for (const r of body.refs) {
        if (r.kind !== 'file') continue;
        const [f] = await tx.select().from(schema.libraryFile).where(eq(schema.libraryFile.id, r.libraryFileId));
        if (!f || !(await fileInBoard(tx, f, id))) throw new HTTPException(400, { message: trK("Diese Datei ist in der Bibliothek dieses Boards nicht verfügbar.") });
      }
      const existing = await tx.select().from(schema.boardContextRef).where(eq(schema.boardContextRef.boardId, id));
      const keep = existing.filter((r) => body.keepUnavailable.includes(r.id));
      if (keep.length + body.refs.length > 5) throw new HTTPException(400, { message: trK("Höchstens 5 wichtige Bezüge.") });
      await tx.delete(schema.boardContextRef).where(eq(schema.boardContextRef.boardId, id));
      const all = [
        ...body.refs.map((r) => ({
          kind: r.kind,
          cardId: r.kind === 'card' ? r.cardId : null,
          libraryFileId: r.kind === 'file' ? r.libraryFileId : null,
          url: r.kind === 'link' ? r.url : null,
          title: r.kind === 'link' ? r.title : null,
          purpose: r.purpose,
        })),
        ...keep.map((r) => ({ kind: r.kind, cardId: r.cardId, libraryFileId: r.libraryFileId, url: r.url, title: r.title, purpose: r.purpose })),
      ];
      if (all.length) await tx.insert(schema.boardContextRef).values(all.map((r, i) => ({ ...r, boardId: id, position: i, createdBy: user.id })));
      const [row] = await tx
        .update(schema.board)
        .set({ description: body.description?.trim() ? body.description : null, outcome: body.outcome, contextVersion: cur.contextVersion + 1, updatedAt: new Date() })
        .where(eq(schema.board.id, id))
        .returning();
      // Inhalte nicht ins Ereignis: Lesende laden den Kontext mit ihren eigenen Rechten neu
      await emitEvent(tx, { boardId: id, type: 'context.changed', actorId: user.id, payload: { version: row!.contextVersion } });
      return loadContext(tx, id, { role, guest: false });
    });
    return c.json(result);
  })

  /** Beschreibende Beziehung anlegen (beide Karten im selben Board, höchstens eine je Paar) */
  .post('/boards/:id/relations', zValidator('json', createRelationSchema), async (c) => {
    const user = c.get('user');
    const boardId = uuidParam(c.req.param('id'));
    const body = c.req.valid('json');
    // Rechte wie an der Karte selbst (inkl. schreibgeschützter Spalten) – an beiden Enden
    const a = await assertCard(body.fromId, user.id, 'editor');
    const b = await assertCard(body.toId, user.id, 'editor');
    if (a.boardId !== boardId || b.boardId !== boardId) throw new HTTPException(400, { message: trK("Beziehungen nur zwischen Karten dieses Boards.") });
    const fromId = body.kind === 'related' && body.fromId > body.toId ? body.toId : body.fromId;
    const toId = fromId === body.fromId ? body.toId : body.fromId;
    try {
      const out = await db.transaction(async (tx) => {
        await lockPair(tx, fromId, toId);
        const [row] = await tx.insert(schema.cardRelation).values({ boardId, fromCardId: fromId, toCardId: toId, kind: body.kind, createdBy: user.id }).returning();
        const rel = relDto(row!);
        const titles = new Map([
          [a.id, a.title],
          [b.id, b.title],
        ]);
        for (const cid of [fromId, toId]) await logActivity(tx, cid, user.id, 'relation', { added: relationLine(rel, cid, titles) });
        await emitEvent(tx, { boardId, type: 'relation.upserted', actorId: user.id, entityId: rel.id, payload: rel });
        return rel;
      });
      return c.json(out, 201);
    } catch (e) {
      if (pgCode(e) === '23505') throw new HTTPException(409, { message: trK("Diese beiden Karten sind schon miteinander verbunden. Bitte zuerst die bestehende Beziehung entfernen.") });
      throw e;
    }
  })

  /** Beziehung lösen – die Karten bleiben unverändert */
  .delete('/relations/:id', async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const [r] = await db.select().from(schema.cardRelation).where(eq(schema.cardRelation.id, id));
    if (!r) throw new HTTPException(404, { message: trK("Diese Beziehung gibt es nicht mehr.") });
    await assertBoard(r.boardId, user.id, 'editor');
    await db.transaction(async (tx) => {
      await lockPair(tx, r.fromCardId, r.toCardId);
      const gone = await tx.delete(schema.cardRelation).where(eq(schema.cardRelation.id, id)).returning();
      if (!gone.length) return;
      const titles = new Map(
        (await tx.select({ id: schema.card.id, title: schema.card.title }).from(schema.card).where(or(eq(schema.card.id, r.fromCardId), eq(schema.card.id, r.toCardId)))).map((x) => [x.id, x.title]),
      );
      const rel = relDto(r);
      for (const cid of [r.fromCardId, r.toCardId]) await logActivity(tx, cid, user.id, 'relation', { removed: relationLine(rel, cid, titles) });
      await emitEvent(tx, { boardId: r.boardId, type: 'relation.deleted', actorId: user.id, entityId: id, payload: null });
    });
    return c.body(null, 204);
  })

  /** Relevanz einer Unterlage an dieser Karte – gehört zur Zuordnung, nicht zur Datei */
  .patch('/attachments/:id/relevance', zValidator('json', attachmentRelevanceSchema), async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const [att] = await db.select().from(schema.attachment).where(eq(schema.attachment.id, id));
    if (!att || att.draft) throw new HTTPException(404, { message: trK("Datei nicht gefunden") });
    await assertCard(att.cardId, user.id, 'editor');
    const { relevance } = c.req.valid('json');
    const summary = await cardTx(att.cardId, async (tx) => {
      await tx.update(schema.attachment).set({ relevance }).where(eq(schema.attachment.id, id));
      if ((att.relevance ?? null) !== relevance) await logActivity(tx, att.cardId, user.id, 'relevance', { filename: att.filename, relevance: relevance ? RELEVANCE_TEXT[relevance] : null });
      return emitCard(tx, att.cardId, user.id);
    });
    return c.json(summary);
  });

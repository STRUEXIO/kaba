import { trK } from '../locale.js';
/*
 * 0.90 (Entwicklerbriefing „Kontext und Projektübergang“, Etappe B)
 *  K3 Beteiligte ohne Konto: am Board einschaltbar (Besitzer*innen), Name/Bezeichnung und Organisation – keine
 *     Kontaktdaten. An Karten Rolle und kurzer Beitrag; ohne Person = offener Rollenplatz (z. B. aus Vorlagen).
 * Keine Konten, keine Rechte, keine Nachrichten, keine Einladungen, keine Zusammenführung nach Namen.
 * Lesen wie das Board (auch berechtigte Gäste), Personen pflegen wie Bearbeitende des Boards, Beteiligungen wie
 * die Karte selbst (assertCard). Jede Änderung mit Versionsprüfung und Ereignis in derselben Transaktion.
 * Nur mit Verbindung (keine Ausgangskorb-Unterstützung).
 */
import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { HTTPException } from 'hono/http-exception';
import { and, asc, count, eq, inArray } from 'drizzle-orm';
import {
  PARTICIPANTS_MAX,
  PARTICIPATIONS_PER_CARD_MAX,
  participantSchema,
  participantsEnabledSchema,
  participationSchema,
  updateParticipantSchema,
  updateParticipationSchema,
  type BoardParticipant,
  type CardParticipation,
} from '@kaba/shared';
import { assertBoard, assertCard, requireUser, uuidParam, type AppEnv } from '../access.js';
import { cardTx, db, schema, type Tx } from '../db/index.js';
import { emitEvent } from '../events.js';
import { logActivity } from '../collab.js';
import { boardDto } from '../serialize.js';

type Q = Tx | typeof db;

const personDto = (p: typeof schema.boardParticipant.$inferSelect): BoardParticipant => ({ id: p.id, name: p.name, organization: p.organization, version: p.version });
const partDto = (p: typeof schema.cardParticipation.$inferSelect): CardParticipation => ({
  id: p.id,
  cardId: p.cardId,
  participantId: p.participantId,
  role: p.role,
  contribution: p.contribution,
  version: p.version,
});

/** Für den Board-Stand: nur wenn eingeschaltet (sonst weder Daten noch leere Bereiche) */
export async function boardParticipants(q: Q, boardId: string, enabled: boolean): Promise<{ participants?: BoardParticipant[]; participations?: CardParticipation[] }> {
  if (!enabled) return {};
  const [people, parts] = await Promise.all([
    q.select().from(schema.boardParticipant).where(eq(schema.boardParticipant.boardId, boardId)).orderBy(asc(schema.boardParticipant.name)),
    q.select().from(schema.cardParticipation).where(eq(schema.cardParticipation.boardId, boardId)).orderBy(asc(schema.cardParticipation.position), asc(schema.cardParticipation.createdAt)),
  ]);
  return { participants: people.map(personDto), participations: parts.map(partDto) };
}

async function requireEnabled(q: Q, boardId: string) {
  const [b] = await q.select({ on: schema.board.participantsEnabled }).from(schema.board).where(eq(schema.board.id, boardId));
  if (!b) throw new HTTPException(404, { message: trK("Board nicht gefunden") });
  if (!b.on) throw new HTTPException(400, { message: trK("Beteiligte ohne Konto sind für dieses Board nicht eingeschaltet.") });
}

/** Person muss zu genau diesem Board gehören (nie Personen aus anderen Boards) */
async function personInBoard(q: Q, participantId: string | null, boardId: string) {
  if (!participantId) return null;
  const [p] = await q
    .select()
    .from(schema.boardParticipant)
    .where(and(eq(schema.boardParticipant.id, participantId), eq(schema.boardParticipant.boardId, boardId)));
  if (!p) throw new HTTPException(400, { message: trK("Diese Person gehört nicht zu diesem Board.") });
  return p;
}

export const participants = new Hono<AppEnv>()
  .use(requireUser)

  /** Einschalten (Hinweis zur Sichtbarkeit in der Oberfläche) / Ausschalten – mit vorhandenen Angaben nur bestätigt, dann gelöscht */
  .put('/boards/:id/participants/enabled', zValidator('json', participantsEnabledSchema), async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    if (user.isGuest) throw new HTTPException(403, { message: trK("Als Gast ist das nicht möglich.") });
    await assertBoard(id, user.id, 'owner');
    const { enabled, confirm } = c.req.valid('json');
    const out = await db.transaction(async (tx) => {
      const [b] = await tx.select().from(schema.board).where(eq(schema.board.id, id)).for('update');
      if (!b) throw new HTTPException(404);
      if (b.participantsEnabled === enabled) return boardDto(b);
      if (!enabled) {
        const [people] = await tx.select({ n: count() }).from(schema.boardParticipant).where(eq(schema.boardParticipant.boardId, id));
        const [parts] = await tx.select({ n: count() }).from(schema.cardParticipation).where(eq(schema.cardParticipation.boardId, id));
        if ((people!.n || parts!.n) && !confirm)
          throw new HTTPException(409, {
            message: trK("Beim Ausschalten werden {0} Beteiligte und {1} Beteiligungen an Karten gelöscht.", people!.n, parts!.n),
            cause: { people: people!.n, participations: parts!.n },
          });
        await tx.delete(schema.cardParticipation).where(eq(schema.cardParticipation.boardId, id));
        await tx.delete(schema.boardParticipant).where(eq(schema.boardParticipant.boardId, id));
      }
      const [row] = await tx.update(schema.board).set({ participantsEnabled: enabled, updatedAt: new Date() }).where(eq(schema.board.id, id)).returning();
      const dto = boardDto(row!);
      await emitEvent(tx, { boardId: id, type: 'board.updated', actorId: user.id, payload: dto });
      return dto;
    });
    return c.json(out);
  })

  /* ---------- Personen des Boards ---------- */

  .post('/boards/:id/participants', zValidator('json', participantSchema), async (c) => {
    const user = c.get('user');
    const boardId = uuidParam(c.req.param('id'));
    await assertBoard(boardId, user.id, 'editor');
    const body = c.req.valid('json');
    const out = await db.transaction(async (tx) => {
      await tx.select({ id: schema.board.id }).from(schema.board).where(eq(schema.board.id, boardId)).for('update');
      await requireEnabled(tx, boardId);
      const [n] = await tx.select({ n: count() }).from(schema.boardParticipant).where(eq(schema.boardParticipant.boardId, boardId));
      if (n!.n >= PARTICIPANTS_MAX) throw new HTTPException(400, { message: trK("Höchstens {0} Beteiligte je Board.", PARTICIPANTS_MAX) });
      // Bewusst keine Zusammenführung nach gleichem Namen – zwei „Herr Krause“ können verschiedene Personen sein
      const [row] = await tx.insert(schema.boardParticipant).values({ boardId, name: body.name, organization: body.organization, createdBy: user.id }).returning();
      const dto = personDto(row!);
      await emitEvent(tx, { boardId, type: 'participant.upserted', actorId: user.id, entityId: dto.id, payload: dto });
      return dto;
    });
    return c.json(out, 201);
  })

  .patch('/participants/:id', zValidator('json', updateParticipantSchema), async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const [p] = await db.select().from(schema.boardParticipant).where(eq(schema.boardParticipant.id, id));
    if (!p) throw new HTTPException(404, { message: trK("Diese Person gibt es nicht mehr.") });
    await assertBoard(p.boardId, user.id, 'editor');
    const body = c.req.valid('json');
    const out = await db.transaction(async (tx) => {
      const [cur] = await tx.select().from(schema.boardParticipant).where(eq(schema.boardParticipant.id, id)).for('update');
      if (!cur) throw new HTTPException(404, { message: trK("Diese Person gibt es nicht mehr.") });
      if (cur.version !== body.expectedVersion) throw new HTTPException(409, { message: trK("Jemand hat diese Angaben inzwischen geändert."), cause: { current: personDto(cur) } });
      const [row] = await tx
        .update(schema.boardParticipant)
        .set({ name: body.name, organization: body.organization, version: cur.version + 1, updatedAt: new Date() })
        .where(eq(schema.boardParticipant.id, id))
        .returning();
      const dto = personDto(row!);
      await emitEvent(tx, { boardId: cur.boardId, type: 'participant.upserted', actorId: user.id, entityId: id, payload: dto });
      return dto;
    });
    return c.json(out);
  })

  /** Betroffene Zuordnungen vor dem Löschen (Karten mit Titel und Rolle) */
  .get('/participants/:id/usage', async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const [p] = await db.select().from(schema.boardParticipant).where(eq(schema.boardParticipant.id, id));
    if (!p) throw new HTTPException(404, { message: trK("Diese Person gibt es nicht mehr.") });
    await assertBoard(p.boardId, user.id, 'viewer');
    return c.json(await usageOf(db, id));
  })

  /** Person löschen: entfernt bewusst alle Zuordnungen; ohne Bestätigung 409 mit den betroffenen Karten */
  .delete('/participants/:id', async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const confirm = c.req.query('confirm') === '1';
    const [p] = await db.select().from(schema.boardParticipant).where(eq(schema.boardParticipant.id, id));
    if (!p) return c.body(null, 204);
    await assertBoard(p.boardId, user.id, 'editor');
    await db.transaction(async (tx) => {
      const [cur] = await tx.select().from(schema.boardParticipant).where(eq(schema.boardParticipant.id, id)).for('update');
      if (!cur) return;
      const usage = await usageOf(tx, id);
      if (usage.length && !confirm) throw new HTTPException(409, { message: trK("„{0}“ ist an {1} Karte(n) beteiligt.", cur.name, usage.length), cause: { usage } });
      const gone = await tx.delete(schema.cardParticipation).where(eq(schema.cardParticipation.participantId, id)).returning();
      for (const g of gone) {
        await logActivity(tx, g.cardId, user.id, 'participation', { action: 'removed', role: g.role, participantId: null, person: trK("gelöschte Person") });
        await emitEvent(tx, { boardId: cur.boardId, type: 'participation.deleted', actorId: user.id, entityId: g.id, payload: null });
      }
      await tx.delete(schema.boardParticipant).where(eq(schema.boardParticipant.id, id));
      await emitEvent(tx, { boardId: cur.boardId, type: 'participant.deleted', actorId: user.id, entityId: id, payload: null });
    });
    return c.body(null, 204);
  })

  /* ---------- Beteiligungen an Karten ---------- */

  .post('/cards/:id/participations', zValidator('json', participationSchema), async (c) => {
    const user = c.get('user');
    const cardId = uuidParam(c.req.param('id'));
    const card = await assertCard(cardId, user.id, 'editor');
    const body = c.req.valid('json');
    const out = await cardTx(cardId, async (tx) => {
      await requireEnabled(tx, card.boardId);
      await personInBoard(tx, body.participantId, card.boardId);
      const existing = await tx.select().from(schema.cardParticipation).where(eq(schema.cardParticipation.cardId, cardId));
      if (existing.length >= PARTICIPATIONS_PER_CARD_MAX) throw new HTTPException(400, { message: trK("Höchstens {0} Beteiligungen je Karte.", PARTICIPATIONS_PER_CARD_MAX) });
      const [row] = await tx
        .insert(schema.cardParticipation)
        .values({ boardId: card.boardId, cardId, participantId: body.participantId, role: body.role, contribution: body.contribution, position: existing.length, createdBy: user.id })
        .returning();
      const dto = partDto(row!);
      await logActivity(tx, cardId, user.id, 'participation', { action: 'added', role: dto.role, participantId: dto.participantId });
      await emitEvent(tx, { boardId: card.boardId, type: 'participation.upserted', actorId: user.id, entityId: dto.id, payload: dto });
      return dto;
    });
    return c.json(out, 201);
  })

  .patch('/participations/:id', zValidator('json', updateParticipationSchema), async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const [p] = await db.select().from(schema.cardParticipation).where(eq(schema.cardParticipation.id, id));
    if (!p) throw new HTTPException(404, { message: trK("Diese Beteiligung gibt es nicht mehr.") });
    const card = await assertCard(p.cardId, user.id, 'editor');
    const body = c.req.valid('json');
    const out = await cardTx(p.cardId, async (tx) => {
      const [cur] = await tx.select().from(schema.cardParticipation).where(eq(schema.cardParticipation.id, id)).for('update');
      if (!cur) throw new HTTPException(404, { message: trK("Diese Beteiligung gibt es nicht mehr.") });
      if (cur.version !== body.expectedVersion) throw new HTTPException(409, { message: trK("Jemand hat diese Beteiligung inzwischen geändert."), cause: { current: partDto(cur) } });
      await personInBoard(tx, body.participantId, card.boardId);
      const [row] = await tx
        .update(schema.cardParticipation)
        .set({ participantId: body.participantId, role: body.role, contribution: body.contribution, version: cur.version + 1, updatedAt: new Date() })
        .where(eq(schema.cardParticipation.id, id))
        .returning();
      const dto = partDto(row!);
      await logActivity(tx, p.cardId, user.id, 'participation', { action: !cur.participantId && dto.participantId ? 'assigned' : 'changed', role: dto.role, participantId: dto.participantId });
      await emitEvent(tx, { boardId: card.boardId, type: 'participation.upserted', actorId: user.id, entityId: id, payload: dto });
      return dto;
    });
    return c.json(out);
  })

  /** Beteiligung entfernen – löscht nur die Zuordnung, nie die Person */
  .delete('/participations/:id', async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const [p] = await db.select().from(schema.cardParticipation).where(eq(schema.cardParticipation.id, id));
    if (!p) return c.body(null, 204);
    const card = await assertCard(p.cardId, user.id, 'editor');
    await cardTx(p.cardId, async (tx) => {
      const gone = await tx.delete(schema.cardParticipation).where(eq(schema.cardParticipation.id, id)).returning();
      if (!gone.length) return;
      await logActivity(tx, p.cardId, user.id, 'participation', { action: 'removed', role: p.role, participantId: p.participantId });
      await emitEvent(tx, { boardId: card.boardId, type: 'participation.deleted', actorId: user.id, entityId: id, payload: null });
    });
    return c.body(null, 204);
  });

async function usageOf(q: Q, participantId: string) {
  const rows = await q
    .select({ id: schema.cardParticipation.id, cardId: schema.cardParticipation.cardId, role: schema.cardParticipation.role, title: schema.card.title, archivedAt: schema.card.archivedAt })
    .from(schema.cardParticipation)
    .innerJoin(schema.card, eq(schema.card.id, schema.cardParticipation.cardId))
    .where(eq(schema.cardParticipation.participantId, participantId));
  return rows.map((r) => ({ participationId: r.id, cardId: r.cardId, title: r.title, role: r.role, archived: !!r.archivedAt }));
}

/**
 * Für Vorlagen/Export: nur offene Rollenplätze je Karte – ohne Personen und ohne Beitragstext (der freie Text
 * könnte Namen oder Kontaktangaben enthalten).
 */
export async function openRolesFor(q: Q, cardIds: string[]) {
  const out = new Map<string, { role: string }[]>();
  if (!cardIds.length) return out;
  const rows = await q.select().from(schema.cardParticipation).where(inArray(schema.cardParticipation.cardId, cardIds)).orderBy(asc(schema.cardParticipation.position));
  for (const r of rows) out.set(r.cardId, [...(out.get(r.cardId) ?? []), { role: r.role }]);
  return out;
}

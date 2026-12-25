import { trK } from '../locale.js';
/* 0.66: Serien (wiederkehrende Karten) lesen und ändern */
import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { HTTPException } from 'hono/http-exception';
import { and, eq, isNull } from 'drizzle-orm';
import { seriesCardSchema, seriesCreateSchema, seriesProblems, seriesUpdateSchema, type SeriesRule } from '@kaba/shared';
import { assertBoard, assertCard, requireUser, uuidParam, type AppEnv } from '../access.js';
import { config } from '../config.js';
import { db, schema, txRetry, type Tx } from '../db/index.js';
import { emitCard } from './cards.js';
import { logActivity } from '../collab.js';
import {
  continueSeries,
  createSeriesForCard,
  endSeries,
  resumeSeries,
  seriesForCard,
  skipCard,
  templateFromCard,
  updateSeriesRule,
} from '../series.js';

async function loadSeries(id: string) {
  const [s] = await db.select().from(schema.cardSeries).where(eq(schema.cardSeries.id, id));
  if (!s) throw new HTTPException(404, { message: trK("Serie nicht gefunden") });
  return s;
}

async function checkRule(tx: Tx, boardId: string, rule: SeriesRule) {
  const problems = seriesProblems(rule);
  if (problems.length) throw new HTTPException(400, { message: problems.join(' ') });
  if (rule.targetColumnId) {
    const [col] = await tx
      .select({ id: schema.column.id })
      .from(schema.column)
      .where(and(eq(schema.column.id, rule.targetColumnId), eq(schema.column.boardId, boardId)));
    if (!col) throw new HTTPException(400, { message: trK("Die Zielspalte gehört nicht zu diesem Board.") });
  }
}

/** Offene Karten der Serie neu senden (Spiegel `recurrence`, Serienstand) */
async function emitOpen(tx: Tx, seriesId: string, actorId: string, extra: (string | null)[] = []) {
  const open = await tx
    .select({ id: schema.card.id })
    .from(schema.card)
    .where(and(eq(schema.card.seriesId, seriesId), isNull(schema.card.completedAt), isNull(schema.card.archivedAt)));
  for (const id of new Set([...open.map((o) => o.id), ...extra.filter((x): x is string => !!x)])) await emitCard(tx, id, actorId);
}

export const series = new Hono<AppEnv>()
  .use(requireUser)

  /** Zeitzone neuer Serien (Server, unabhängig vom Gerät) */
  .get('/series-defaults', (c) => c.json({ timeZone: config.timeZone }))

  .get('/series/:id', async (c) => {
    const s = await loadSeries(uuidParam(c.req.param('id')));
    await assertBoard(s.boardId, c.get('user').id, 'viewer');
    return c.json(await seriesForCard(db, s.id));
  })

  /** Serie für eine Karte anlegen (die Karte wird das erste Vorkommen) bzw. Regel der vorhandenen Serie ändern */
  .post('/cards/:id/series', zValidator('json', seriesCreateSchema), async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const card = await assertCard(id, user.id, 'editor');
    const { rule } = c.req.valid('json');
    const seriesId = await txRetry(`series ${id}`, async (tx) => {
      const [cur] = await tx.select().from(schema.card).where(eq(schema.card.id, id)).for('update');
      if (!cur) throw new HTTPException(404, { message: trK("Karte nicht gefunden") });
      if (cur.completedAt || cur.archivedAt) throw new HTTPException(409, { message: trK("Erledigte oder archivierte Karten starten keine Serie.") });
      await checkRule(tx, card.boardId, rule as SeriesRule);
      if (cur.seriesId) {
        const [s] = await tx.select().from(schema.cardSeries).where(eq(schema.cardSeries.id, cur.seriesId)).for('update');
        if (s && s.status !== 'ended') {
          await updateSeriesRule(tx, s, rule as SeriesRule);
          await emitOpen(tx, s.id, user.id, [id]);
          return s.id;
        }
      }
      const s = await createSeriesForCard(tx, cur, rule as SeriesRule, user.id);
      await tx.update(schema.card).set({ version: cur.version + 1 }).where(eq(schema.card.id, id));
      await logActivity(tx, id, user.id, 'series', { action: 'created' });
      await emitCard(tx, id, user.id);
      return s.id;
    });
    return c.json(await seriesForCard(db, seriesId), 201);
  })

  .patch('/series/:id', zValidator('json', seriesUpdateSchema), async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const s0 = await loadSeries(id);
    await assertBoard(s0.boardId, user.id, 'editor');
    const body = c.req.valid('json');
    const result = await txRetry(`series ${id}`, async (tx) => {
      const [s] = await tx.select().from(schema.cardSeries).where(eq(schema.cardSeries.id, id)).for('update');
      if (!s) throw new HTTPException(404, { message: trK("Serie nicht gefunden") });
      if (s.version !== body.expectedVersion) return { conflict: true as const };
      let spawned: string | null = null;
      if (body.rule) {
        if (s.status === 'ended' && body.status !== 'active') throw new HTTPException(409, { message: trK("Die Serie ist beendet. Nimm sie zuerst wieder auf.") });
        await checkRule(tx, s.boardId, body.rule as SeriesRule);
        await updateSeriesRule(tx, s, body.rule as SeriesRule);
        s.rule = body.rule as SeriesRule;
        s.version += 1;
      }
      if (body.status && body.status !== s.status) {
        if (body.status === 'paused') {
          await tx.update(schema.cardSeries).set({ status: 'paused', statusReason: null, version: s.version + 1, updatedAt: new Date() }).where(eq(schema.cardSeries.id, id));
        } else if (body.status === 'ended') {
          await endSeries(tx, id, trK("Beendet"));
        } else {
          spawned = await resumeSeries(tx, s, user.id);
        }
      }
      await emitOpen(tx, id, user.id, [spawned]);
      return { conflict: false as const };
    });
    const dto = await seriesForCard(db, id);
    if (result.conflict) return c.json({ conflict: true, message: trK("Jemand anderes hat die Serie inzwischen geändert."), series: dto }, 409);
    return c.json(dto);
  })

  /**
   * 0.76: Stehengebliebene Erledigungsserie weiterführen – aktiv, aber ohne offene Karte (z. B. aus einem älteren
   * Stand). Legt die nächste Karte an oder beendet die Serie, wenn alle Termine erzeugt sind.
   */
  .post('/series/:id/continue', async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const s0 = await loadSeries(id);
    await assertBoard(s0.boardId, user.id, 'editor');
    const next = await txRetry(`series continue ${id}`, async (tx) => {
      const [s] = await tx.select().from(schema.cardSeries).where(eq(schema.cardSeries.id, id)).for('update');
      if (!s) throw new HTTPException(404, { message: trK("Serie nicht gefunden") });
      if (s.status !== 'active') throw new HTTPException(409, { message: trK("Die Serie ist nicht aktiv. Setze sie zuerst fort.") });
      if (s.rule.mode === 'calendar') throw new HTTPException(409, { message: trK("Kalenderserien legen ihre Karten selbst an.") });
      const nextId = await continueSeries(tx, s, user.id);
      await emitOpen(tx, id, user.id, [nextId]);
      return nextId;
    });
    return c.json({ series: await seriesForCard(db, id), nextCardId: next });
  })

  /** „Dieses Vorkommen auslassen“: Karte archivieren, Termin als Ausnahme, bei Erledigungsserien die nächste anlegen */
  .post('/series/:id/skip-card', zValidator('json', seriesCardSchema), async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const s0 = await loadSeries(id);
    await assertBoard(s0.boardId, user.id, 'editor');
    const { cardId } = c.req.valid('json');
    const next = await txRetry(`series skip ${id}`, async (tx) => {
      const [card] = await tx.select().from(schema.card).where(eq(schema.card.id, cardId)).for('update');
      if (!card || card.seriesId !== id) throw new HTTPException(404, { message: trK("Karte gehört nicht zu dieser Serie") });
      if (card.completedAt || card.archivedAt) throw new HTTPException(409, { message: trK("Nur offene Vorkommen lassen sich auslassen.") });
      const [s] = await tx.select().from(schema.cardSeries).where(eq(schema.cardSeries.id, id)).for('update');
      const nextId = await skipCard(tx, s!, card, user.id);
      await emitCard(tx, cardId, user.id);
      await emitOpen(tx, id, user.id, [nextId]);
      return nextId;
    });
    return c.json({ series: await seriesForCard(db, id), nextCardId: next });
  })

  /** „Diese und künftige“: Inhalt der Karte als Vorlage für künftige Vorkommen übernehmen */
  .post('/series/:id/template-from-card', zValidator('json', seriesCardSchema), async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const s0 = await loadSeries(id);
    await assertBoard(s0.boardId, user.id, 'editor');
    const { cardId } = c.req.valid('json');
    await txRetry(`series template ${id}`, async (tx) => {
      const [card] = await tx.select().from(schema.card).where(eq(schema.card.id, cardId));
      if (!card || card.seriesId !== id) throw new HTTPException(404, { message: trK("Karte gehört nicht zu dieser Serie") });
      const [s] = await tx.select().from(schema.cardSeries).where(eq(schema.cardSeries.id, id)).for('update');
      await tx
        .update(schema.cardSeries)
        .set({ template: await templateFromCard(tx, card), version: s!.version + 1, updatedAt: new Date() })
        .where(eq(schema.cardSeries.id, id));
    });
    return c.json(await seriesForCard(db, id));
  });

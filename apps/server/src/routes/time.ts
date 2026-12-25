import { uiRegion } from '@kaba/shared';
import { trK } from '../locale.js';
import { Hono } from 'hono';
import { emitCard as emitCardCentral } from './cards.js';
import { zValidator } from '@hono/zod-validator';
import { HTTPException } from 'hono/http-exception';
import { and, asc, desc, eq, inArray, isNull } from 'drizzle-orm';
import { manualTimeSchema, type MyCard, type RunningTimer, type TimeEntry } from '@kaba/shared';
import { assertBoard, assertCard, requireUser, uuidParam, type AppEnv } from '../access.js';
import { queryCards } from '../cardQuery.js';
import { cardTx, db, schema, txRetry, type Tx } from '../db/index.js';
import { emitEvent } from '../events.js';
import { cardSummaries, cardSummary } from '../serialize.js';

function entryDto(e: typeof schema.timeEntry.$inferSelect): TimeEntry {
  return {
    id: e.id,
    cardId: e.cardId,
    userId: e.userId,
    startedAt: e.startedAt.toISOString(),
    endedAt: e.endedAt?.toISOString() ?? null,
    minutes: e.endedAt ? e.minutes : Math.floor((Date.now() - e.startedAt.getTime()) / 60_000),
    note: e.note,
  };
}

/** 0.59: zentral (Automationen-Abgleich, Erinnerungen, Live-Ereignis) – siehe routes/cards.ts */
const emitCard = async (tx: Tx, cardId: string, actorId: string) => {
  await emitCardCentral(tx, cardId, actorId);
};

/** Alle laufenden Timer einer Karte beenden (beim Archivieren: Zeit bleibt gebucht) */
export async function stopTimersOnCard(tx: Tx, cardId: string): Promise<void> {
  const runs = await tx
    .select()
    .from(schema.timeEntry)
    .where(and(eq(schema.timeEntry.cardId, cardId), isNull(schema.timeEntry.endedAt)))
    .for('update');
  const end = new Date();
  for (const run of runs) {
    const minutes = Math.max(1, Math.round((end.getTime() - run.startedAt.getTime()) / 60_000));
    await tx.update(schema.timeEntry).set({ endedAt: end, minutes }).where(eq(schema.timeEntry.id, run.id));
  }
}

/** Laufenden Timer der Person beenden (Minuten aufgerundet, mindestens 1) */
async function stopRunning(tx: Tx, userId: string): Promise<string | null> {
  const [run] = await tx
    .select()
    .from(schema.timeEntry)
    .where(and(eq(schema.timeEntry.userId, userId), isNull(schema.timeEntry.endedAt)))
    .for('update');
  if (!run) return null;
  const end = new Date();
  const minutes = Math.max(1, Math.round((end.getTime() - run.startedAt.getTime()) / 60_000));
  await tx.update(schema.timeEntry).set({ endedAt: end, minutes }).where(eq(schema.timeEntry.id, run.id));
  return run.cardId;
}

async function runningOf(userId: string): Promise<RunningTimer | null> {
  const [r] = await db
    .select({ entry: schema.timeEntry, title: schema.card.title })
    .from(schema.timeEntry)
    .innerJoin(schema.card, eq(schema.card.id, schema.timeEntry.cardId))
    .where(and(eq(schema.timeEntry.userId, userId), isNull(schema.timeEntry.endedAt)));
  if (!r) return null;
  return {
    entryId: r.entry.id,
    cardId: r.entry.cardId,
    cardTitle: r.title,
    boardId: r.entry.boardId,
    startedAt: r.entry.startedAt.toISOString(),
  };
}

function csvCell(v: unknown): string {
  const s = v === null || v === undefined ? '' : String(v);
  // Formel-Injektion in Tabellenprogrammen verhindern
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return /[";\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export const time = new Hono<AppEnv>()
  .use(requireUser)

  .get('/cards/:id/time', async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    await assertCard(id, user.id, 'viewer');
    const rows = await db.select().from(schema.timeEntry).where(eq(schema.timeEntry.cardId, id)).orderBy(desc(schema.timeEntry.startedAt));
    return c.json(rows.map(entryDto));
  })

  .post('/cards/:id/timer', async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const card = await assertCard(id, user.id, 'editor');
    await cardTx(id, async (tx) => {
      const prev = await stopRunning(tx, user.id);
      await tx.insert(schema.timeEntry).values({ cardId: id, boardId: card.boardId, userId: user.id });
      if (prev && prev !== id) await emitCard(tx, prev, user.id);
      await emitCard(tx, id, user.id);
    });
    return c.json(await runningOf(user.id));
  })

  .delete('/timer', async (c) => {
    const user = c.get('user');
    await txRetry('timer', async (tx) => {
      const cardId = await stopRunning(tx, user.id);
      if (cardId) await emitCard(tx, cardId, user.id);
    });
    return c.body(null, 204);
  })

  .get('/me/timer', async (c) => c.json(await runningOf(c.get('user').id)))

  .post('/cards/:id/time', zValidator('json', manualTimeSchema), async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const card = await assertCard(id, user.id, 'editor');
    const { minutes, note, date } = c.req.valid('json');
    const day = date ? new Date(`${date}T12:00:00`) : new Date();
    const start = new Date(day.getTime() - minutes * 60_000);
    const row = await cardTx(id, async (tx) => {
      const [r] = await tx
        .insert(schema.timeEntry)
        .values({ cardId: id, boardId: card.boardId, userId: user.id, startedAt: start, endedAt: day, minutes, note: note ?? null })
        .returning();
      await emitCard(tx, id, user.id);
      return r!;
    });
    return c.json(entryDto(row), 201);
  })

  .delete('/time/:id', async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const [e] = await db.select().from(schema.timeEntry).where(eq(schema.timeEntry.id, id));
    if (!e) throw new HTTPException(404);
    await assertBoard(e.boardId, user.id, e.userId === user.id ? 'editor' : 'owner');
    await cardTx(e.cardId, async (tx) => {
      await tx.delete(schema.timeEntry).where(eq(schema.timeEntry.id, id));
      await emitCard(tx, e.cardId, user.id);
    });
    return c.body(null, 204);
  })

  /** CSV für Tabellenprogramme (Semikolon, UTF-8 mit BOM – öffnet in Excel korrekt) */
  .get('/boards/:id/time.csv', async (c) => {
    const user = c.get('user');
    const boardId = uuidParam(c.req.param('id'));
    await assertBoard(boardId, user.id, 'viewer');
    const rows = await db
      .select({ e: schema.timeEntry, card: schema.card.title, person: schema.user.name, board: schema.board.title })
      .from(schema.timeEntry)
      .innerJoin(schema.card, eq(schema.card.id, schema.timeEntry.cardId))
      .innerJoin(schema.user, eq(schema.user.id, schema.timeEntry.userId))
      .innerJoin(schema.board, eq(schema.board.id, schema.timeEntry.boardId))
      .where(eq(schema.timeEntry.boardId, boardId))
      .orderBy(asc(schema.timeEntry.startedAt));
    const fmt = (d: Date) => d.toLocaleString(uiRegion(), { timeZone: 'Europe/Berlin' });
    const lines = [[trK("Datum"), trK("Beginn"), trK("Ende"), trK("Minuten"), trK("Stunden"), 'Person', trK("Karte"), trK("Notiz")].join(';')];
    for (const r of rows) {
      const minutes = entryDto(r.e).minutes;
      lines.push(
        [
          r.e.startedAt.toLocaleDateString(uiRegion(), { timeZone: 'Europe/Berlin' }),
          fmt(r.e.startedAt),
          r.e.endedAt ? fmt(r.e.endedAt) : trK("läuft"),
          minutes,
          (minutes / 60).toFixed(2).replace('.', ','),
          r.person,
          r.card,
          r.e.note,
        ]
          .map(csvCell)
          .join(';'),
      );
    }
    const name = (rows[0]?.board ?? 'board').replace(/[^\p{L}\p{N}_-]+/gu, '_');
    return new Response(`﻿${lines.join('\r\n')}\r\n`, {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(trK("Zeiten_{0}.csv", name))}`,
      },
    });
  })

  /** Alle mir zugewiesenen, offenen Karten über alle Boards */
  /** Meine offenen Karten über alle Boards – über den gemeinsamen Lesedienst (wie Übersicht und Export) */
  .get('/me/cards', async (c) => {
    const user = c.get('user');
    const { boards, cards } = await queryCards(user.id, { assignedTo: user.id });
    if (!cards.length) return c.json([]);
    const boardTitle = new Map(boards.map((b) => [b.id, b.title]));
    const cols = await db
      .select({ id: schema.column.id, title: schema.column.title })
      .from(schema.column)
      .where(inArray(schema.column.id, [...new Set(cards.map((x) => x.columnId))]));
    const colTitle = new Map(cols.map((x) => [x.id, x.title]));
    const list: MyCard[] = cards.map((s) => ({ ...s, boardTitle: boardTitle.get(s.boardId) ?? '', columnTitle: colTitle.get(s.columnId) ?? '' }));
    return c.json(list);
  });

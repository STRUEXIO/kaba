import { trK } from '../locale.js';
/*
 * Exporte (Dashboard-/Export-Konzept E01, Z01): Umfang vorab zählen, dann dieselbe Trefferliste ausgeben.
 * Boardleser mit Konto dürfen ihren sichtbaren Inhalt exportieren; Gäste über Freigabelinks nicht.
 */
import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { eq } from 'drizzle-orm';
import { cardExportSchema } from '@kaba/shared';
import { assertBoard, noGuests, requireUser, uuidParam, type AppEnv } from '../access.js';
import { db, schema } from '../db/index.js';
import { cardsCsv, exportCards } from '../cardExport.js';
import { config } from '../config.js';
import { buildProjectExport } from '../projectExport.js';
import { ZIP_MAX_BYTES, zipStream } from '../zip.js';

export const MAX_EXPORT_CARDS = 5000;

export const exportsRoutes = new Hono<AppEnv>()
  .use(requireUser)
  // Move to Werft (kaba-project-export): whole board incl. files; editors only, like saving as a template
  .get('/boards/:id/export/project.zip', noGuests, async (c) => {
    const user = c.get('user');
    const boardId = uuidParam(c.req.param('id'));
    await assertBoard(boardId, user.id, 'editor');
    const { title, entries, manifest } = await buildProjectExport(boardId, config.version);
    const bytes = manifest.files.reduce((s, f) => s + f.bytes, 0);
    if (bytes > ZIP_MAX_BYTES) return c.json({ error: trK("Die Dateien dieses Boards sind zusammen zu groß für einen Export.") }, 413);
    const name = title.replace(/[^\p{L}\p{N}_-]+/gu, '_');
    return new Response(zipStream(entries), {
      headers: {
        'Content-Type': 'application/zip',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Disposition': `attachment; filename="kaba-projekt.zip"; filename*=UTF-8''${encodeURIComponent(`KaBa-Projekt_${name}.zip`)}`,
      },
    });
  })
  .post('/boards/:id/export/count', noGuests, zValidator('json', cardExportSchema), async (c) => {
    const user = c.get('user');
    const boardId = uuidParam(c.req.param('id'));
    await assertBoard(boardId, user.id, 'viewer');
    const b = c.req.valid('json');
    const cards = await exportCards(user.id, { boardId, ...b });
    return c.json({ count: cards.length, max: MAX_EXPORT_CARDS });
  })
  .post('/boards/:id/export/cards.csv', noGuests, zValidator('json', cardExportSchema), async (c) => {
    const user = c.get('user');
    const boardId = uuidParam(c.req.param('id'));
    await assertBoard(boardId, user.id, 'viewer');
    const b = c.req.valid('json');
    const cards = await exportCards(user.id, { boardId, ...b });
    // Nie still abschneiden: lieber ablehnen und Filter anbieten (E05)
    if (cards.length > MAX_EXPORT_CARDS) return c.json({ error: trK("Zu viele Karten ({0}). Bitte filtere auf höchstens {1}.", cards.length, MAX_EXPORT_CARDS) }, 413);
    const csv = await cardsCsv(boardId, cards, b.fields);
    const [board] = await db.select({ title: schema.board.title }).from(schema.board).where(eq(schema.board.id, boardId));
    const name = (board?.title ?? 'board').replace(/[^\p{L}\p{N}_-]+/gu, '_');
    return new Response(csv, {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(trK("Karten_{0}.csv", name))}`,
        'Cache-Control': 'no-store',
      },
    });
  });

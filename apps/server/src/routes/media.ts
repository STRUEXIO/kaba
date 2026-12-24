/*
 * Medienübersicht (Z02): alle sichtbaren, fertigen Anhänge eines Boards mit Kartenbezug.
 * Keine zweite Dateiablage und keine neuen Links: Vorschau und Download laufen über die
 * bestehenden Dateiwege (/api/files/…) mit deren Rechteprüfung.
 */
import { Hono } from 'hono';
import { and, asc, count, desc, eq, ilike, isNull, like, notLike, or, sql as dsql, type SQL } from 'drizzle-orm';
import type { MediaItem, MediaKind, MediaSort } from '@kaba/shared';
import { assertBoard, requireUser, uuidParam, type AppEnv } from '../access.js';
import { db, schema } from '../db/index.js';
import { attachmentDto } from '../serialize.js';

const MAX = 60;

export const media = new Hono<AppEnv>().use(requireUser).get('/boards/:id/media', async (c) => {
  const user = c.get('user');
  const boardId = uuidParam(c.req.param('id'));
  await assertBoard(boardId, user.id, 'viewer');
  const kind = (['all', 'image', 'av', 'pdf', 'doc'].includes(c.req.query('type') ?? '') ? c.req.query('type') : 'all') as MediaKind;
  const sort = (['new', 'old', 'name'].includes(c.req.query('sort') ?? '') ? c.req.query('sort') : 'new') as MediaSort;
  const q = (c.req.query('q') ?? '').trim().slice(0, 100);
  const archived = c.req.query('archived') === '1';
  const offset = Math.max(0, Math.min(100_000, Number(c.req.query('offset')) || 0));
  const limit = Math.max(1, Math.min(MAX, Number(c.req.query('limit')) || MAX));
  const a = schema.attachment;
  const conds: (SQL | undefined)[] = [
    eq(a.boardId, boardId),
    // Nur fertige, veröffentlichte Dateien – keine Entwürfe aus unversendeten Kommentaren
    eq(a.status, 'ready'),
    eq(a.draft, false),
    archived ? undefined : isNull(schema.card.archivedAt),
    kind === 'image' ? like(a.mime, 'image/%') : kind === 'av' ? or(like(a.mime, 'video/%'), like(a.mime, 'audio/%')) : kind === 'pdf' ? eq(a.mime, 'application/pdf') : kind === 'doc' ? and(notLike(a.mime, 'image/%'), notLike(a.mime, 'video/%'), notLike(a.mime, 'audio/%'), dsql`${a.mime} <> 'application/pdf'`) : undefined,
    q ? or(ilike(a.filename, `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`), ilike(schema.card.title, `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`)) : undefined,
  ];
  const where = and(...conds);
  const [cnt] = await db.select({ n: count() }).from(a).innerJoin(schema.card, eq(schema.card.id, a.cardId)).where(where);
  const rows = await db
    .select({ a, cardTitle: schema.card.title, cardArchived: schema.card.archivedAt, uploaderName: schema.user.name })
    .from(a)
    .innerJoin(schema.card, eq(schema.card.id, a.cardId))
    .leftJoin(schema.user, eq(schema.user.id, a.uploaderId))
    .where(where)
    .orderBy(sort === 'name' ? asc(dsql`lower(${a.filename})`) : sort === 'old' ? asc(a.createdAt) : desc(a.createdAt), asc(a.id))
    .limit(limit)
    .offset(offset);
  const items: MediaItem[] = rows.map((r) => ({ ...attachmentDto(r.a), cardTitle: r.cardTitle, cardArchived: !!r.cardArchived, uploaderName: r.uploaderName }));
  c.header('Cache-Control', 'no-store');
  return c.json({ total: cnt?.n ?? 0, items });
});

import { trK } from '../locale.js';
/*
 * PDF-Berichte (Paket C): Auftrag anlegen, Status abfragen, herunterladen, abbrechen.
 * Boardleser mit Konto exportieren ihren sichtbaren Inhalt; Gäste über Freigabelinks nicht.
 * Vor jedem Download werden die Rechte für alle enthaltenen Quellen erneut geprüft.
 */
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { HTTPException } from 'hono/http-exception';
import { and, asc, desc, eq, inArray, sql as dsql } from 'drizzle-orm';
import { REPORT_LIMITS, reportRequestSchema, reportTemplateSchema, type ReportTemplate } from '@kaba/shared';
import { assertBoard, assertCard, noGuests, requireUser, uuidParam, type AppEnv } from '../access.js';
import { config } from '../config.js';
import { db, schema } from '../db/index.js';
import { exportCards } from '../cardExport.js';
import { storagePath } from '../storage.js';
import { cancelJob, jobDto, pump, sourcesProblem } from '../reports/jobs.js';
import { pdfAvailable } from '../reports/render.js';
import { loadDashboard } from './dashboards.js';

const templateDto = (t: typeof schema.reportTemplate.$inferSelect): ReportTemplate => ({
  id: t.id,
  kind: t.kind,
  name: t.name,
  targetId: (t.boardId ?? t.dashboardId)!,
  config: t.config,
  updatedAt: t.updatedAt.toISOString(),
});

async function ownJob(id: string, userId: string) {
  const [j] = await db.select().from(schema.exportJob).where(eq(schema.exportJob.id, id));
  // Fremde Aufträge sind nicht erratbar
  if (!j || j.userId !== userId) throw new HTTPException(404, { message: trK("Diesen Export gibt es nicht (mehr).") });
  return j;
}

export const reports = new Hono<AppEnv>()
  .use(requireUser)
  .use(noGuests)
  .get('/exports/available', (c) => c.json({ pdf: pdfAvailable() }))
  .post('/exports', zValidator('json', reportRequestSchema), async (c) => {
    const user = c.get('user');
    const req = c.req.valid('json');
    const [existing] = await db
      .select()
      .from(schema.exportJob)
      .where(and(eq(schema.exportJob.userId, user.id), eq(schema.exportJob.requestId, req.requestId)));
    if (existing) return c.json(jobDto(existing));
    if (!pdfAvailable()) throw new HTTPException(503, { message: trK("PDF-Berichte sind auf diesem Server nicht eingerichtet. CSV geht weiterhin.") });
    let title: string;
    let sources: { boardIds: string[]; cardIds: string[]; dashboardId?: string };
    if (req.kind === 'dashboard') {
      const { d } = await loadDashboard(db, req.dashboardId, user.id, 'read');
      title = d.title;
      sources = { boardIds: [], cardIds: [], dashboardId: d.id };
    } else if (req.kind === 'card') {
      const card = await assertCard(req.cardId, user.id, 'viewer');
      const [row] = await db.select({ title: schema.card.title }).from(schema.card).where(eq(schema.card.id, req.cardId));
      title = row?.title ?? trK("Karte");
      sources = { boardIds: [card.boardId], cardIds: [req.cardId] };
    } else {
      await assertBoard(req.boardId, user.id, 'viewer');
      const cards = await exportCards(user.id, { boardId: req.boardId, scope: req.scope, filter: req.filter, cardIds: req.cardIds, includeArchived: req.includeArchived });
      if (cards.length > REPORT_LIMITS.cards) throw new HTTPException(413, { message: trK("Zu viele Karten ({0}). Bitte filtere auf höchstens {1}.", cards.length, REPORT_LIMITS.cards) });
      const max = req.landscape ? REPORT_LIMITS.tableFieldsLandscape : REPORT_LIMITS.tableFieldsPortrait;
      const n = req.fields.filter((f) => f !== 'board').length;
      if (req.layout === 'table' && n > max)
        throw new HTTPException(400, { message: trK("Zu viele Spalten für eine lesbare Tabelle ({0}). Höchstens {1}{2}.", n, max, req.landscape ? '' : (" " + trK("im Hochformat – wähle Querformat, weniger Spalten oder Kartenblätter"))) });
      const [b] = await db.select({ title: schema.board.title }).from(schema.board).where(eq(schema.board.id, req.boardId));
      title = b?.title ?? 'Board';
      sources = { boardIds: [req.boardId], cardIds: cards.map((x) => x.id) };
    }
    // Ein aktiver Auftrag je Person – atomar je Person (Sperre bis Transaktionsende), Wiederholung derselben Anfrage liefert den Auftrag
    const job = await db.transaction(async (tx) => {
      await tx.execute(dsql`select pg_advisory_xact_lock(hashtext(${'export:' + user.id}))`);
      const [same] = await tx.select().from(schema.exportJob).where(and(eq(schema.exportJob.userId, user.id), eq(schema.exportJob.requestId, req.requestId)));
      if (same) return same;
      const [active] = await tx
        .select()
        .from(schema.exportJob)
        .where(and(eq(schema.exportJob.userId, user.id), inArray(schema.exportJob.status, ['queued', 'running'])));
      if (active) throw new HTTPException(409, { message: trK("Ein anderer Export wird gerade erstellt. Bitte warte, bis er fertig ist, oder brich ihn ab."), cause: { job: jobDto(active) } });
      const [j] = await tx
        .insert(schema.exportJob)
        .values({ userId: user.id, requestId: req.requestId, kind: req.kind, title, params: req as unknown as Record<string, unknown>, sources, timeZone: config.timeZone })
        .returning();
      return j!;
    });
    void pump().catch((e) => console.error('Export', e));
    return c.json(jobDto(job), 202);
  })
  .get('/exports', async (c) => {
    const user = c.get('user');
    const rows = await db.select().from(schema.exportJob).where(eq(schema.exportJob.userId, user.id)).orderBy(desc(schema.exportJob.createdAt)).limit(10);
    return c.json(rows.map((r) => jobDto(r)));
  })
  .get('/exports/:id', async (c) => {
    const user = c.get('user');
    const j = await ownJob(uuidParam(c.req.param('id')), user.id);
    return c.json(jobDto(j, j.status === 'done' ? await sourcesProblem(j) : null));
  })
  .get('/exports/:id/download', async (c) => {
    const user = c.get('user');
    const j = await ownJob(uuidParam(c.req.param('id')), user.id);
    if (j.status === 'expired' || (j.expiresAt && j.expiresAt < new Date())) throw new HTTPException(410, { message: trK("Dieser Export ist abgelaufen. Bitte neu erstellen.") });
    if (j.status !== 'done' || !j.fileKey) throw new HTTPException(409, { message: trK("Der Export ist noch nicht fertig.") });
    // Rechte erneut prüfen – bei Entzug keine Datei (Schritt 4)
    const problem = await sourcesProblem(j);
    if (problem) throw new HTTPException(403, { message: trK("{0} Der Bericht ist gesperrt; erstelle bei Bedarf einen neuen.", problem) });
    const file = storagePath(j.fileKey);
    const st = await stat(file).catch(() => null);
    if (!st) throw new HTTPException(410, { message: trK("Die Datei ist nicht mehr vorhanden. Bitte neu erstellen.") });
    const name = `${j.kind === 'card' ? trK("Karte") : j.kind === 'dashboard' ? trK("Uebersicht") : trK("Bericht")}_${j.title.replace(/[^\p{L}\p{N}_-]+/gu, '_').slice(0, 80)}.pdf`;
    return new Response(Readable.toWeb(createReadStream(file)) as ReadableStream, {
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Length': String(st.size),
        // ASCII-Ersatz zuerst: manche Browser ignorieren sonst den Namen mit Umlauten
        'Content-Disposition': `attachment; filename="${name.normalize('NFKD').replace(/[^\x20-\x7e]/g, '').replace(/["\\]/g, '') || trK("Bericht.pdf")}"; filename*=UTF-8''${encodeURIComponent(name)}`,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  })
  /* ---------- Persönliche Berichtsvorlagen ---------- */
  .get('/report-templates', async (c) => {
    const user = c.get('user');
    const boardId = c.req.query('boardId');
    const dashboardId = c.req.query('dashboardId');
    if (boardId) await assertBoard(uuidParam(boardId), user.id, 'viewer');
    if (dashboardId) await loadDashboard(db, uuidParam(dashboardId), user.id, 'read');
    const rows = await db
      .select()
      .from(schema.reportTemplate)
      .where(
        and(
          eq(schema.reportTemplate.userId, user.id),
          boardId ? eq(schema.reportTemplate.boardId, boardId) : dashboardId ? eq(schema.reportTemplate.dashboardId, dashboardId) : undefined,
        ),
      )
      .orderBy(asc(schema.reportTemplate.name));
    return c.json(rows.map(templateDto));
  })
  .post('/report-templates', zValidator('json', reportTemplateSchema), async (c) => {
    const user = c.get('user');
    const b = c.req.valid('json');
    // Vorlage nur für Ziele, die die Person sieht – sie gewährt selbst keine Rechte
    if (b.kind === 'board') await assertBoard(b.targetId, user.id, 'viewer');
    else await loadDashboard(db, b.targetId, user.id, 'read');
    const [cnt] = (await db.execute(dsql`select count(*)::int as n from report_template where user_id = ${user.id}`)) as unknown as { n: number }[];
    if ((cnt?.n ?? 0) >= 100) throw new HTTPException(400, { message: trK("Höchstens 100 Berichtsvorlagen.") });
    const [t] = await db
      .insert(schema.reportTemplate)
      .values({ userId: user.id, kind: b.kind, name: b.name, config: b.config as Record<string, unknown>, ...(b.kind === 'board' ? { boardId: b.targetId } : { dashboardId: b.targetId }) })
      .returning();
    return c.json(templateDto(t!), 201);
  })
  .delete('/report-templates/:id', async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const res = await db.delete(schema.reportTemplate).where(and(eq(schema.reportTemplate.id, id), eq(schema.reportTemplate.userId, user.id))).returning({ id: schema.reportTemplate.id });
    if (!res.length) throw new HTTPException(404, { message: trK("Diese Vorlage gibt es nicht (mehr).") });
    return c.body(null, 204);
  })
  .delete('/exports/:id', async (c) => {
    const user = c.get('user');
    const j = await ownJob(uuidParam(c.req.param('id')), user.id);
    await cancelJob(j);
    return c.body(null, 204);
  });

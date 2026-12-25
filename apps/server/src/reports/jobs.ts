import { trK } from '../locale.js';
/*
 * Exportaufträge (E04/E05): anfordern → vorbereiten → rendern → bereitstellen → aufräumen.
 * Aufträge liegen in der Datenbank (idempotent über requestId), Abarbeitung mit begrenzter Parallelität
 * (FOR UPDATE SKIP LOCKED, auch bei mehreren Instanzen). Dateien höchstens 24 Stunden, nur für den
 * Antragsteller und nur nach erneuter Rechteprüfung aller Quellen.
 */
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { and, eq, inArray, lt, sql as dsql } from 'drizzle-orm';
import { REPORT_LIMITS, type ExportJob, type ReportRequest } from '@kaba/shared';
import { config } from '../config.js';
import { db, schema } from '../db/index.js';
import { readableBoards } from '../cardQuery.js';
import { loadDashboard } from '../routes/dashboards.js';
import { storagePath } from '../storage.js';
import { buildReport, ReportLimit } from './build.js';
import { pageCount, renderPdf, RenderError } from './render.js';

type Row = typeof schema.exportJob.$inferSelect;
const KEEP_MS = 24 * 3600_000;
let running = 0;

export function jobDto(j: Row, blocked: string | null = null): ExportJob {
  return {
    id: j.id,
    kind: j.kind,
    title: j.title,
    status: j.status,
    error: j.error,
    pages: j.pages,
    size: j.size,
    createdAt: j.createdAt.toISOString(),
    finishedAt: j.finishedAt?.toISOString() ?? null,
    expiresAt: j.expiresAt?.toISOString() ?? null,
    blocked,
  };
}

/** Sind alle Quellen noch zugänglich und vorhanden? Sonst ganzen Bericht sperren (Schritt 4) */
export async function sourcesProblem(j: Row): Promise<string | null> {
  const { boardIds, cardIds, dashboardId } = j.sources;
  if (dashboardId) {
    try {
      await loadDashboard(db, dashboardId, j.userId, 'read');
    } catch {
      return trK("Du hast keinen Zugriff mehr auf diese Übersicht.");
    }
  }
  if (boardIds.length) {
    const ok = await readableBoards(j.userId, { boardIds, includeArchivedBoards: true });
    if (ok.length !== new Set(boardIds).size) return trK("Du hast keinen Zugriff mehr auf das Board dieses Berichts.");
  }
  if (cardIds.length) {
    const rows = await db.select({ id: schema.card.id, boardId: schema.card.boardId }).from(schema.card).where(inArray(schema.card.id, cardIds));
    if (rows.length !== new Set(cardIds).size || rows.some((r) => !boardIds.includes(r.boardId))) return trK("Mindestens eine Karte dieses Berichts wurde gelöscht oder verschoben.");
  }
  return null;
}

const fileKeyOf = (id: string) => `exports/${id}.pdf`;

async function removeFile(key: string | null) {
  if (key) await rm(storagePath(key), { force: true }).catch(() => undefined);
}

/** Einen Auftrag rendern; Ergebnis nur speichern, wenn er nicht inzwischen abgebrochen wurde */
async function runJob(j: Row): Promise<void> {
  let status: Row['status'] = 'failed';
  let error: string | null = null;
  let key: string | null = null;
  let size: number | null = null;
  let pages: number | null = null;
  let sources = j.sources;
  try {
    const built = await buildReport(j.userId, j.params as unknown as ReportRequest);
    sources = built.sources;
    const pdf = await renderPdf(built.html, { landscape: built.landscape, title: built.title, compact: built.compact, ...built.header });
    pages = pageCount(pdf);
    size = pdf.length;
    if (size > REPORT_LIMITS.megabytes * 1024 * 1024) throw new ReportLimit(trK("Der Bericht wäre größer als {0} MB. Bitte ohne Bilder oder mit weniger Karten.", REPORT_LIMITS.megabytes));
    if (pages > REPORT_LIMITS.pages) throw new ReportLimit(trK("Der Bericht hätte {0} Seiten (höchstens {1}). Bitte filtere enger oder wähle die Tabelle.", pages, REPORT_LIMITS.pages));
    key = fileKeyOf(j.id);
    await mkdir(path.dirname(storagePath(key)), { recursive: true });
    await writeFile(storagePath(key), pdf);
    status = 'done';
  } catch (e) {
    if (e instanceof ReportLimit || e instanceof RenderError) error = e.message;
    else {
      console.error('Export', j.id, e);
      error = trK("Der Bericht konnte nicht erstellt werden. Bitte versuche es erneut.");
    }
  }
  // Vor der Bereitstellung: Zugriff auf genau die verwendeten Quellen prüfen (F02)
  if (status === 'done') {
    const problem = await sourcesProblem({ ...j, sources }).catch(() => trK("Die Quellen des Berichts ließen sich nicht prüfen."));
    if (problem) {
      await removeFile(key);
      status = 'failed';
      error = trK("{0} Bitte erstelle den Bericht neu.", problem);
      key = size = pages = null;
    }
  }
  // Abschluss nur aus „running“ – ein Abbruch dazwischen wird nie überschrieben
  const now = new Date();
  const [done] = await db
    .update(schema.exportJob)
    .set({ status, error, fileKey: key, size, pages, sources, finishedAt: now, expiresAt: status === 'done' ? new Date(now.getTime() + KEEP_MS) : null })
    .where(and(eq(schema.exportJob.id, j.id), eq(schema.exportJob.status, 'running')))
    .returning({ id: schema.exportJob.id });
  // Abgebrochen oder gelöscht: keine verwaisten Dateien
  if (!done) await removeFile(key);
}

/** Wartende Aufträge abarbeiten (begrenzt) */
export async function pump(): Promise<void> {
  // Arbeiterplatz vor dem ersten await reservieren – parallele Aufrufe sehen nie denselben freien Platz (F05).
  // Die Grenze gilt je Serverinstanz (KABA_PDF_WORKERS).
  while (running < config.pdfWorkers) {
    running++;
    let claimed: Row | null;
    try {
      claimed = await db.transaction(async (tx) => {
        const rows = (await tx.execute(dsql`
          select id from export_job where status = 'queued' order by created_at limit 1 for update skip locked`)) as unknown as { id: string }[];
        if (!rows.length) return null;
        const [j] = await tx.update(schema.exportJob).set({ status: 'running', startedAt: new Date() }).where(eq(schema.exportJob.id, rows[0]!.id)).returning();
        return j ?? null;
      });
    } catch (e) {
      running--;
      throw e;
    }
    if (!claimed) {
      running--;
      return;
    }
    void runJob(claimed)
      .catch((e) => console.error('Export', e))
      .finally(() => {
        running--;
        void pump().catch((e) => console.error('Export', e));
      });
  }
}

/** Belegte Arbeiterplätze (für Tests) */
export const runningJobs = () => running;

/** Abgelaufene Dateien löschen; nach Neustart hängende Aufträge als fehlgeschlagen markieren */
export async function cleanupExports(startup = false): Promise<number> {
  if (startup) {
    const stuck = await db
      .update(schema.exportJob)
      .set({ status: 'failed', error: trK("Der Server wurde während der Erstellung neu gestartet. Bitte erneut erstellen."), finishedAt: new Date() })
      .where(eq(schema.exportJob.status, 'running'))
      .returning({ key: schema.exportJob.fileKey, id: schema.exportJob.id });
    for (const s of stuck) await removeFile(fileKeyOf(s.id));
  }
  const old = await db
    .update(schema.exportJob)
    .set({ status: 'expired', fileKey: null })
    .where(and(eq(schema.exportJob.status, 'done'), lt(schema.exportJob.expiresAt, new Date())))
    .returning({ id: schema.exportJob.id });
  for (const o of old) await removeFile(fileKeyOf(o.id));
  // Aufträge älter als 7 Tage ganz entfernen
  await db.delete(schema.exportJob).where(lt(schema.exportJob.createdAt, new Date(Date.now() - 7 * 86400_000)));
  return old.length;
}

export async function cancelJob(j: Row): Promise<void> {
  await db.update(schema.exportJob).set({ status: 'cancelled', finishedAt: new Date(), fileKey: null }).where(eq(schema.exportJob.id, j.id));
  // Datei aus der Zeile, die gerade galt (nicht aus einem älteren Stand)
  await removeFile(j.fileKey ?? fileKeyOf(j.id));
}

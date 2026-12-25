import { trK } from './locale.js';
/*
 * Ausfüllsitzungen (intern und öffentlich): Entwurf speichern, Dateien annehmen und ausliefern.
 * Öffentliche Uploads: Inhalt prüfen, Bildmetadaten entfernen, Virenprüfung (D01).
 */
import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { and, eq, isNull } from 'drizzle-orm';
import sharp from 'sharp';
import { cleanFormAnswers, evaluateForm, flattenQuestions, FORM_ACCEPT_MIME, normalizeAnswers, type FormAnswers, type FormDefinition, type FormUploadInfo } from '@kaba/shared';
import { db, schema } from './db/index.js';
import { storagePath, storeUpload } from './storage.js';
import { checkUploadRefs, deleteUploadFiles, sessionUploads, uploadInfo, type SessionRow } from './forms.js';
import { scanBuffer, scannerConfigured } from './scan.js';

const MB = 1024 * 1024;
export const FORM_UPLOAD_LIMITS = { files: 10, perFile: 10 * MB, total: 30 * MB };

/** Entwurf speichern: verborgene Antworten entfernen (R03), Versionsprüfung gegen zweites Fenster (E01) */
export async function saveSessionAnswers(session: SessionRow, def: FormDefinition, raw: unknown, revision: number) {
  let answers: FormAnswers;
  try {
    answers = normalizeAnswers(def, raw);
    checkUploadRefs(def, answers, (await sessionUploads(db, session.id)).filter((u) => !u.attachmentId).map(uploadInfo));
  } catch (e) {
    throw new HTTPException(400, { message: (e as Error).message });
  }
  const ev = evaluateForm(def, answers);
  const stored = cleanFormAnswers(def, ev);
  const [r] = await db
    .update(schema.formSession)
    .set({ answers: stored, revision: revision + 1, updatedAt: new Date() })
    .where(and(eq(schema.formSession.id, session.id), eq(schema.formSession.revision, revision), isNull(schema.formSession.submittedAt)))
    .returning();
  if (!r) {
    const [cur] = await db.select().from(schema.formSession).where(eq(schema.formSession.id, session.id));
    throw new HTTPException(409, { message: trK("Der Entwurf wurde in einem anderen Fenster geändert."), cause: { revision: cur?.revision, answers: cur?.answers } });
  }
  return { revision: r.revision, expiresAt: r.expiresAt.toISOString(), removed: ev.removed };
}

export async function discardSession(session: SessionRow, boardId: string) {
  const ups = await sessionUploads(db, session.id);
  await db.delete(schema.formSession).where(eq(schema.formSession.id, session.id));
  await deleteUploadFiles(boardId, ups.filter((u) => !u.attachmentId).map((u) => u.id));
}

/** Tatsächlichen Dateityp am Inhalt erkennen (D01) */
export async function sniff(file: File): Promise<string | null> {
  const b = new Uint8Array(await file.slice(0, 16).arrayBuffer());
  const hex = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  if (hex.startsWith('ffd8ff')) return 'image/jpeg';
  if (hex.startsWith('89504e470d0a1a0a')) return 'image/png';
  if (hex.startsWith('52494646') && hex.slice(16, 24) === '57454250') return 'image/webp';
  if (hex.startsWith('25504446')) return 'application/pdf';
  if (file.type.startsWith('text/plain') || /\.txt$/i.test(file.name)) {
    const head = new Uint8Array(await file.slice(0, 4096).arrayBuffer());
    if (!head.includes(0)) return 'text/plain';
  }
  return null;
}

/** Datei einer Frage annehmen: nur diese Sitzung, diese Frage, erlaubter Typ und Größe */
export async function acceptUpload(c: Context, session: SessionRow, def: FormDefinition, boardId: string, isPublic: boolean): Promise<FormUploadInfo> {
  const len = Number(c.req.header('content-length') ?? 0);
  if (len > FORM_UPLOAD_LIMITS.perFile + 64 * 1024) throw new HTTPException(413, { message: trK("Die Datei ist zu groß (max. 10 MB).") });
  const body = await c.req.parseBody();
  const file = body.file;
  const key = typeof body.key === 'string' ? body.key : '';
  if (!(file instanceof File)) throw new HTTPException(400, { message: trK("Datei fehlt") });
  const m = /^(?:([\w-]+)\[([\w-]{1,64})\]\.)?([\w-]+)$/.exec(key);
  const q = m ? flattenQuestions(def).find((f) => f.q.id === m[3] && (m[1] ? f.section?.id === m[1] && !!f.section.repeat : !f.section?.repeat)) : undefined;
  if (!q || q.q.type !== 'file') throw new HTTPException(400, { message: trK("Unbekannte Dateifrage.") });
  if (isPublic && !scannerConfigured()) throw new HTTPException(503, { message: trK("Dateien können hier gerade nicht angenommen werden.") });
  const accept = (q.q.accept?.length ? q.q.accept : (['image', 'pdf', 'text'] as const)).flatMap((a) => FORM_ACCEPT_MIME[a]);
  const max = Math.min(q.q.maxSizeMb ?? 10, 10) * MB;
  const existing = (await sessionUploads(db, session.id)).filter((u) => !u.attachmentId);
  if (existing.length >= FORM_UPLOAD_LIMITS.files) throw new HTTPException(400, { message: trK("Höchstens {0} Dateien je Einsendung.", FORM_UPLOAD_LIMITS.files) });
  if (existing.filter((u) => u.questionKey === key).length >= (q.q.maxFiles ?? 5)) throw new HTTPException(400, { message: trK("Höchstens {0} Dateien bei dieser Frage.", q.q.maxFiles ?? 5) });
  if (file.size > max) throw new HTTPException(413, { message: trK("Die Datei ist zu groß (max. {0} MB).", Math.round(max / MB)) });
  if (existing.reduce((s, u) => s + u.size, 0) + file.size > FORM_UPLOAD_LIMITS.total) throw new HTTPException(413, { message: trK("Zusammen höchstens 30 MB je Einsendung.") });
  const mime = await sniff(file);
  if (!mime || !accept.includes(mime)) throw new HTTPException(415, { message: trK("Dieser Dateityp ist hier nicht erlaubt.") });
  let buf: Buffer = Buffer.from(await file.arrayBuffer());
  let status: 'ready' | 'failed' = 'ready';
  if (isPublic) {
    // Öffentliche Bilder: Inhalt neu schreiben – Orientierung angleichen, Metadaten (GPS, Kamera) entfernen
    if (mime.startsWith('image/')) {
      try {
        const img = sharp(buf, { failOn: 'error', limitInputPixels: 40_000_000 }).rotate();
        buf = mime === 'image/png' ? await img.png().toBuffer() : mime === 'image/webp' ? await img.webp({ quality: 90 }).toBuffer() : await img.jpeg({ quality: 90 }).toBuffer();
      } catch {
        throw new HTTPException(415, { message: trK("Das Bild ließ sich nicht lesen.") });
      }
    }
    const r = await scanBuffer(buf);
    if (r === 'error') throw new HTTPException(503, { message: trK("Die Dateiprüfung ist gerade nicht erreichbar. Bitte versuche es später noch einmal.") });
    if (r === 'infected') status = 'failed';
  }
  const id = crypto.randomUUID();
  // Abgelehnte Dateien werden nicht gespeichert, nur vermerkt
  const stored = status === 'ready' ? await storeUpload(boardId, id, new File([new Uint8Array(buf)], file.name, { type: mime })) : null;
  const row = {
    id,
    sessionId: session.id,
    questionKey: key,
    filename: file.name.slice(0, 200) || trK("Datei"),
    mime,
    size: buf.length,
    width: stored?.width ?? null,
    height: stored?.height ?? null,
    placeholder: stored?.placeholder ?? null,
    variants: stored?.variants ?? {},
    storageKey: stored?.storageKey ?? '',
    status,
  };
  // Grenzen verbindlich auch bei parallelen Uploads: Sitzung sperren, neu zählen, erst dann eintragen
  let u: typeof schema.formUpload.$inferSelect | undefined;
  try {
    u = await db.transaction(async (tx) => {
      await tx.select({ id: schema.formSession.id }).from(schema.formSession).where(eq(schema.formSession.id, session.id)).for('update');
      const now = (await sessionUploads(tx, session.id)).filter((x) => !x.attachmentId);
      if (now.length >= FORM_UPLOAD_LIMITS.files) throw new HTTPException(400, { message: trK("Höchstens {0} Dateien je Einsendung.", FORM_UPLOAD_LIMITS.files) });
      if (now.filter((x) => x.questionKey === key).length >= (q.q.maxFiles ?? 5)) throw new HTTPException(400, { message: trK("Höchstens {0} Dateien bei dieser Frage.", q.q.maxFiles ?? 5) });
      if (now.reduce((sum, x) => sum + x.size, 0) + buf.length > FORM_UPLOAD_LIMITS.total) throw new HTTPException(413, { message: trK("Zusammen höchstens 30 MB je Einsendung.") });
      const [ins] = await tx.insert(schema.formUpload).values(row).returning();
      return ins;
    });
  } catch (e) {
    if (stored) await deleteUploadFiles(boardId, [id]);
    throw e;
  }
  if (status === 'failed') throw new HTTPException(422, { message: trK("Die Datei wurde bei der Sicherheitsprüfung abgelehnt."), cause: { upload: uploadInfo(u!) } });
  return uploadInfo(u!);
}

export async function sendUpload(c: Context, session: SessionRow, uid: string) {
  const [u] = await db.select().from(schema.formUpload).where(and(eq(schema.formUpload.id, uid), eq(schema.formUpload.sessionId, session.id), eq(schema.formUpload.status, 'ready')));
  if (!u) throw new HTTPException(404);
  const thumb = !!c.req.query('thumb');
  const key = thumb && u.variants?.webp?.['320'] ? u.variants.webp['320'] : thumb && u.variants?.webp?.['640'] ? u.variants.webp['640'] : u.storageKey;
  const mime = key === u.storageKey ? u.mime : 'image/webp';
  c.header('Content-Type', mime);
  c.header('Cache-Control', 'private, no-store');
  c.header('X-Content-Type-Options', 'nosniff');
  if (!mime.startsWith('image/')) c.header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(u.filename)}`);
  return c.body(Readable.toWeb(createReadStream(storagePath(key))) as ReadableStream);
}

export async function removeUpload(session: SessionRow, boardId: string, uid: string) {
  const [u] = await db
    .delete(schema.formUpload)
    .where(and(eq(schema.formUpload.id, uid), eq(schema.formUpload.sessionId, session.id), isNull(schema.formUpload.attachmentId)))
    .returning();
  if (!u) throw new HTTPException(404);
  await deleteUploadFiles(boardId, [u.id]);
}

import { trK } from './locale.js';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import os from 'node:os';
import { uploadMime } from '@kaba/shared';
import path from 'node:path';
import sharp from 'sharp';
import { and, count, eq, like, sql as dsql } from 'drizzle-orm';
import { config } from './config.js';
import { db, schema } from './db/index.js';
import type { AttachmentVariants } from './db/schema.js';
import { VARIANT_WIDTHS } from './serialize.js';

/** Lokaler Dateispeicher (Volume). S3-kompatibler Speicher folgt als Option. */
export function storagePath(key: string): string {
  const p = path.resolve(config.dataDir, 'files', key);
  if (!p.startsWith(path.resolve(config.dataDir, 'files') + path.sep)) throw new Error(trK("Ungültiger Pfad"));
  return p;
}

export async function ensureDataDir(): Promise<void> {
  await mkdir(path.join(config.dataDir, 'files'), { recursive: true });
}

const RASTER = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif', 'image/heic', 'image/heif', 'image/tiff']);

export interface StoredFile {
  storageKey: string;
  width: number | null;
  height: number | null;
  placeholder: string | null;
  variants: AttachmentVariants;
  status: 'ready' | 'failed';
}

export async function storeUpload(boardId: string, attachmentId: string, file: File): Promise<StoredFile> {
  const dir = `${boardId}/${attachmentId}`;
  await mkdir(storagePath(dir), { recursive: true });
  const buf = Buffer.from(await file.arrayBuffer());
  const storageKey = `${dir}/original`;
  await writeFile(storagePath(storageKey), buf);
  const type = uploadMime(file.type, file.name || '');
  if (!RASTER.has(type) && !isHeif(type, file.name || '', buf)) {
    return { storageKey, width: null, height: null, placeholder: null, variants: {}, status: 'ready' };
  }
  const img = await imageVariants(dir, buf, type, file.name || '');
  return { storageKey, ...(img ?? { width: null, height: null, placeholder: null, variants: {} }), status: 'ready' };
}

/**
 * Vorschaubilder (WebP je Breite) und Platzhalter für ein Bild erzeugen. 0.92: HEIC/HEIF (iPhone-Fotos) liest das
 * mitgelieferte libvips nicht (HEVC) – dann dekodiert `heif-convert` (libheif mit libde265) zuerst nach JPEG.
 * libheif wendet Drehung/Spiegelung aus der Datei selbst an, darum danach keine EXIF-Drehung mehr.
 * Gibt null zurück, wenn das Bild nicht lesbar ist (die Datei bleibt normaler Anhang).
 */
export async function imageVariants(
  dir: string,
  buf: Buffer,
  type: string,
  filename: string,
): Promise<Pick<StoredFile, 'width' | 'height' | 'placeholder' | 'variants'> | null> {
  const src = await sharpInput(buf, type, filename);
  if (!src) return null;
  const { input, decoded } = src;
  try {
    const base = sharp(input, { failOn: 'error', limitInputPixels: 100_000_000 });
    const img = decoded ? base : base.rotate();
    const meta = await img.metadata();
    // Nach EXIF-Drehung können Breite und Höhe vertauscht sein
    const swapped = !decoded && (meta.orientation ?? 1) >= 5;
    const width = (swapped ? meta.height : meta.width) ?? null;
    const height = (swapped ? meta.width : meta.height) ?? null;
    const webp: Record<string, string> = {};
    for (const w of VARIANT_WIDTHS) {
      if (width && w > width && Object.keys(webp).length > 0) break;
      const name = `${dir}/w${w}.webp`;
      await img.clone().resize({ width: w, withoutEnlargement: true }).webp({ quality: 80 }).toFile(storagePath(name));
      webp[String(w)] = name;
    }
    const tiny = await img.clone().resize({ width: 24 }).blur(1).webp({ quality: 40 }).toBuffer();
    return { width, height, placeholder: `data:image/webp;base64,${tiny.toString('base64')}`, variants: { webp } };
  } catch (err) {
    console.warn(trK("Bildverarbeitung fehlgeschlagen"), err);
    return null;
  }
}

/**
 * Eingabe für sharp: unverändert, oder bei HEIC/HEIF, das libvips nicht lesen kann, über libheif als JPEG.
 * `decoded` = Drehung ist schon angewendet (danach kein `.rotate()`). null = nicht lesbar.
 */
export async function sharpInput(buf: Buffer, type: string, filename: string): Promise<{ input: Buffer; decoded: boolean } | null> {
  if (!isHeif(type, filename, buf)) return { input: buf, decoded: false };
  // Erst sharp versuchen (AVIF-codierte HEIF kann es), sonst libheif
  // Nur echtes Dekodieren zählt – die Kopfdaten liest libvips auch bei HEVC
  const ok = await sharp(buf, { failOn: 'error', limitInputPixels: 100_000_000 })
    .resize(8)
    .toBuffer()
    .then(() => true)
    .catch(() => false);
  if (ok) return { input: buf, decoded: false };
  const jpg = await decodeHeif(buf);
  return jpg ? { input: jpg, decoded: true } : null;
}

const HEIF_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs', 'mif1', 'msf1']);

/** HEIC/HEIF an Typ, Endung oder Dateikopf (`ftyp`-Marke) erkennen – iPhones schicken oft keinen Typ */
export function isHeif(type: string, filename: string, buf?: Buffer): boolean {
  if (/^image\/(heic|heif)(-sequence)?$/.test(type) || /\.(heic|heif|hif)$/i.test(filename)) return true;
  if (buf && buf.length >= 12 && buf.toString('latin1', 4, 8) === 'ftyp') return HEIF_BRANDS.has(buf.toString('latin1', 8, 12));
  return false;
}

let heifTool: boolean | null = null;
/** Ist `heif-convert` vorhanden? (im Image über libheif-examples) */
export function heifAvailable(): boolean {
  if (heifTool === null) {
    const r = spawnSync(HEIF_CONVERT, ['--version'], { timeout: 10_000 });
    heifTool = !r.error;
  }
  return heifTool;
}
const HEIF_CONVERT = process.env.KABA_HEIF_CONVERT || 'heif-convert';

/** HEIC/HEIF → JPEG (nur das Hauptbild), mit Zeitgrenze; null bei Fehler */
async function decodeHeif(buf: Buffer): Promise<Buffer | null> {
  if (!heifAvailable()) return null;
  const work = await mkdtemp(path.join(os.tmpdir(), 'kaba-heif-'));
  try {
    const input = path.join(work, 'bild.heic');
    const out = path.join(work, 'bild.jpg');
    await writeFile(input, buf);
    await new Promise<void>((resolve, reject) => {
      const child = spawn(HEIF_CONVERT, ['-q', '92', input, out], { stdio: 'ignore', env: { PATH: process.env.PATH ?? '/usr/bin:/bin' } });
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(trK("Zeitgrenze")));
      }, 60_000);
      child.on('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on('exit', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new Error(`heif-convert ${code}`));
      });
    });
    // Ältere libheif schreiben bei mehreren Bildern bild-1.jpg, bild-2.jpg … – das erste nehmen
    const file = existsSync(out) ? out : (await readdir(work)).filter((f) => f.endsWith('.jpg')).sort().map((f) => path.join(work, f))[0];
    return file ? await readFile(file) : null;
  } catch (err) {
    console.warn(trK("HEIC/HEIF nicht lesbar"), err instanceof Error ? err.message : err);
    return null;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/**
 * Binärdateien freigeben (0.54, 0.55 auch ältere Fassungen): Seit der Dateibibliothek können mehrere Einträge (Kartenanhänge,
 * Bibliotheksdateien) dieselbe Binärdatei nutzen. Gelöscht wird erst, wenn keiner mehr darauf zeigt.
 */
export async function releaseStorage(dir: string): Promise<boolean> {
  const prefix = `${dir}/%`;
  const [a] = await db.select({ n: count() }).from(schema.attachment).where(like(schema.attachment.storageKey, prefix));
  const [l] = await db.select({ n: count() }).from(schema.libraryFile).where(like(schema.libraryFile.storageKey, prefix));
  const [v] = await db.select({ n: count() }).from(schema.libraryFileVersion).where(like(schema.libraryFileVersion.storageKey, prefix));
  if ((a?.n ?? 0) + (l?.n ?? 0) + (v?.n ?? 0) > 0) return false;
  await rm(storagePath(dir), { recursive: true, force: true });
  return true;
}

/** Nach dem Löschen eines Anhangs: eigenen Ordner und – bei geteilter Binärdatei (Bibliothek) – deren Ordner freigeben */
export async function removeAttachmentFiles(boardId: string, attachmentId: string, storageKey?: string): Promise<void> {
  const own = `${boardId}/${attachmentId}`;
  await releaseStorage(own);
  const shared = storageKey?.replace(/\/[^/]+$/, '');
  if (shared && shared !== own) await releaseStorage(shared);
}

export async function fileSize(key: string): Promise<number | null> {
  try {
    return (await stat(storagePath(key))).size;
  } catch {
    return null;
  }
}

/**
 * Fehlende Großvariante (2048) für ältere Bilder nachträglich erzeugen – nur, wenn das Original
 * breiter als die größte vorhandene Variante ist.
 */
export async function addLargeVariant(boardId: string, attachmentId: string, storageKey: string, width: number | null, variants: AttachmentVariants): Promise<AttachmentVariants | null> {
  const have = Object.keys(variants.webp ?? {}).map(Number);
  if (!width || have.includes(2048) || width <= Math.max(0, ...have)) return null;
  const name = `${boardId}/${attachmentId}/w2048.webp`;
  try {
    await sharp(storagePath(storageKey), { failOn: 'error', limitInputPixels: 100_000_000 })
      .rotate()
      .resize({ width: 2048, withoutEnlargement: true })
      .webp({ quality: 80 })
      .toFile(storagePath(name));
  } catch {
    return null;
  }
  return { ...variants, webp: { ...(variants.webp ?? {}), '2048': name } };
}

/**
 * 0.92: Bereits hochgeladene HEIC/HEIF-Fotos (vor 0.92 ohne Vorschau) nachträglich mit Vorschaubildern versehen –
 * Kartenanhänge, Bibliotheksdateien und deren Fassungen, in kleinen Schritten. Nicht lesbare Dateien bekommen
 * `noHeif` und werden nicht erneut versucht.
 */
export async function backfillHeif(limit = 10): Promise<number> {
  if (!heifAvailable()) return 0;
  const tables = [
    { t: schema.attachment, name: schema.attachment.filename, extra: eq(schema.attachment.status, 'ready') },
    { t: schema.libraryFile, name: schema.libraryFile.name, extra: undefined },
    { t: schema.libraryFileVersion, name: schema.libraryFileVersion.name, extra: undefined },
  ] as const;
  let n = 0;
  for (const { t, name, extra } of tables) {
    const rows = (await db
      .select({ id: t.id, mime: t.mime, name, storageKey: t.storageKey, variants: t.variants })
      .from(t)
      .where(
        and(
          extra,
          dsql`(${t.mime} in ('image/heic','image/heif') or lower(${name}) ~ '\\.(heic|heif|hif)$')`,
          dsql`not (${t.variants} ? 'webp')`,
          dsql`not (${t.variants} ? 'noHeif')`,
        ),
      )
      .limit(limit)) as { id: string; mime: string; name: string; storageKey: string; variants: AttachmentVariants }[];
    for (const r of rows) {
      const buf = await readFile(storagePath(r.storageKey)).catch(() => null);
      const img = buf ? await imageVariants(r.storageKey.replace(/\/[^/]+$/, ''), buf, r.mime, r.name) : null;
      const mime = r.mime.startsWith('image/') ? r.mime : uploadMime(r.mime, r.name);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const table = t as any;
      if (!img) {
        await db.update(table).set({ variants: { ...r.variants, noHeif: true } }).where(eq(table.id, r.id));
        continue;
      }
      await db.update(table).set({ ...img, mime }).where(eq(table.id, r.id));
      n++;
    }
  }
  return n;
}

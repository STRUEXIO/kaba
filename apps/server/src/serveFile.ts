import { trK } from './locale.js';
import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import { HTTPException } from 'hono/http-exception';
import { fileSize, storagePath } from './storage.js';

/**
 * Gespeicherte Datei ausliefern (Kartenanhänge, Bibliothek, Office-PDF). 0.91: mit Byte-Bereichen (`Range`),
 * damit Videos und Audio springen können – Safari spielt ohne Bereichsanfragen gar kein Video ab.
 */
export async function serveStored(
  req: Request,
  o: { key: string; mime: string; filename: string; download: boolean; cache: string },
): Promise<Response> {
  const size = await fileSize(o.key);
  if (size === null) throw new HTTPException(404, { message: trK("Datei fehlt im Speicher") });
  const mime = o.mime || 'application/octet-stream';
  const inline =
    !o.download && ((mime.startsWith('image/') && mime !== 'image/svg+xml') || mime === 'application/pdf' || mime.startsWith('video/') || mime.startsWith('audio/'));
  const headers: Record<string, string> = {
    'Content-Type': mime,
    'Accept-Ranges': 'bytes',
    'Cache-Control': o.cache,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "sandbox; default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'",
    'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(o.filename)}`,
  };
  const range = parseRange(req.headers.get('range'), size);
  if (range === 'invalid') return new Response(null, { status: 416, headers: { ...headers, 'Content-Range': `bytes */${size}` } });
  if (range && req.method !== 'HEAD') {
    const [start, end] = range;
    const stream = Readable.toWeb(createReadStream(storagePath(o.key), { start, end })) as ReadableStream;
    return new Response(stream, {
      status: 206,
      headers: { ...headers, 'Content-Length': String(end - start + 1), 'Content-Range': `bytes ${start}-${end}/${size}` },
    });
  }
  if (req.method === 'HEAD') return new Response(null, { headers: { ...headers, 'Content-Length': String(size) } });
  return new Response(Readable.toWeb(createReadStream(storagePath(o.key))) as ReadableStream, { headers: { ...headers, 'Content-Length': String(size) } });
}

/** Nur ein Bereich (`bytes=a-b`, `bytes=a-`, `bytes=-n`); mehrere Bereiche → ganze Datei */
export function parseRange(h: string | null, size: number): [number, number] | 'invalid' | null {
  if (!h) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(h.trim());
  if (!m) return null;
  const [, a, b] = m;
  if (a === '' && b === '') return null;
  let start: number;
  let end: number;
  if (a === '') {
    const n = Number(b);
    if (n === 0) return 'invalid';
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(a);
    end = b === '' ? size - 1 : Math.min(Number(b), size - 1);
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= size) return 'invalid';
  return [start, end];
}

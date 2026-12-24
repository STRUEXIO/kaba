/*
 * ZIP ohne Kompression, gestreamt (0.55, Sammel-Download der Dateibibliothek).
 * Bilder und PDFs lassen sich kaum weiter packen; „stored“ spart CPU und hält den Speicher klein.
 * Prüfsumme und Größe stehen im Datendeskriptor hinter jeder Datei (Bit 3), Namen in UTF-8 (Bit 11).
 * Ohne ZIP64 – Gesamtgröße deshalb unter 4 GB halten (`ZIP_MAX_BYTES`).
 */
import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import { crc32 } from 'node:zlib';

export const ZIP_MAX_BYTES = 3.5 * 1024 ** 3;

export interface ZipEntry {
  name: string;
  /** File on disk – or `data` for content built in memory (manifest, JSON) */
  path?: string;
  data?: Buffer;
  mtime: Date;
}

const FLAGS = 0x0808;

function dosTime(d: Date): { time: number; date: number } {
  const y = Math.max(1980, d.getFullYear());
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    date: ((y - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

/** Doppelte Namen eindeutig machen: „Bild.png“, „Bild (2).png“ … */
export function uniqueNames(names: string[]): string[] {
  const seen = new Set<string>();
  return names.map((n) => {
    let out = n;
    const dot = n.lastIndexOf('.');
    const [base, ext] = dot > 0 ? [n.slice(0, dot), n.slice(dot)] : [n, ''];
    for (let i = 2; seen.has(out.toLowerCase()); i++) out = `${base} (${i})${ext}`;
    seen.add(out.toLowerCase());
    return out;
  });
}

async function* zipChunks(entries: ZipEntry[]): AsyncGenerator<Buffer> {
  const central: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const { time, date } = dosTime(e.mtime);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(FLAGS, 6);
    head.writeUInt16LE(0, 8);
    head.writeUInt16LE(time, 10);
    head.writeUInt16LE(date, 12);
    head.writeUInt16LE(name.length, 26);
    yield head;
    yield name;
    let crc = 0;
    let size = 0;
    const source: AsyncIterable<Buffer> | Buffer[] = e.data ? [e.data] : (createReadStream(e.path!) as AsyncIterable<Buffer>);
    for await (const chunk of source) {
      crc = crc32(chunk, crc);
      size += chunk.length;
      yield chunk;
    }
    const desc = Buffer.alloc(16);
    desc.writeUInt32LE(0x08074b50, 0);
    desc.writeUInt32LE(crc >>> 0, 4);
    desc.writeUInt32LE(size, 8);
    desc.writeUInt32LE(size, 12);
    yield desc;
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(FLAGS, 8);
    cd.writeUInt16LE(0, 10);
    cd.writeUInt16LE(time, 12);
    cd.writeUInt16LE(date, 14);
    cd.writeUInt32LE(crc >>> 0, 16);
    cd.writeUInt32LE(size, 20);
    cd.writeUInt32LE(size, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, name);
    offset += 30 + name.length + size + 16;
  }
  const cdBuf = Buffer.concat(central);
  yield cdBuf;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cdBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  yield end;
}

export function zipStream(entries: ZipEntry[]): ReadableStream {
  return Readable.toWeb(Readable.from(zipChunks(entries))) as ReadableStream;
}

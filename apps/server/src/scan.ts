import { trK } from './locale.js';
/*
 * Virenprüfung öffentlicher Uploads über clamd (D01). KABA_CLAMAV=host:port (z. B. clamav:3310).
 * Ohne Scanner lassen sich öffentliche Formulare mit Dateifragen nicht veröffentlichen.
 */
import { connect } from 'node:net';
import type { ScannerStatus } from '@kaba/shared';

let override: ((buf: Buffer) => Promise<ScanResult>) | null = null;
export type ScanResult = 'clean' | 'infected' | 'error';

export function scannerAddress(): { host: string; port: number } | null {
  const v = process.env.KABA_CLAMAV?.trim();
  if (!v) return null;
  const [host, port] = v.includes(':') ? [v.slice(0, v.lastIndexOf(':')), Number(v.slice(v.lastIndexOf(':') + 1))] : [v, 3310];
  return host && Number.isFinite(port) ? { host, port } : null;
}

export const scannerConfigured = () => !!override || !!scannerAddress();

/** Für Tests: eigene Prüfung einsetzen (null = wieder clamd) */
export function setScanner(fn: ((buf: Buffer) => Promise<ScanResult>) | null) {
  override = fn;
}

export function scanBuffer(buf: Buffer, timeoutMs = 30_000): Promise<ScanResult> {
  if (override) return override(buf);
  const addr = scannerAddress();
  if (!addr) return Promise.resolve('error');
  return new Promise((resolve) => {
    let out = '';
    let settled = false;
    const done = (r: ScanResult) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve(r);
    };
    const sock = connect(addr.port, addr.host, () => {
      sock.write('zINSTREAM\0');
      for (let i = 0; i < buf.length; i += 64 * 1024) {
        const chunk = buf.subarray(i, i + 64 * 1024);
        const len = Buffer.alloc(4);
        len.writeUInt32BE(chunk.length);
        sock.write(len);
        sock.write(chunk);
      }
      sock.write(Buffer.alloc(4));
    });
    sock.setTimeout(timeoutMs, () => done('error'));
    sock.on('data', (d) => (out += d.toString()));
    sock.on('end', () => done(/\bOK\b/.test(out) && !/FOUND/.test(out) ? 'clean' : /FOUND/.test(out) ? 'infected' : 'error'));
    sock.on('error', () => done('error'));
  });
}

/** Einen kurzen clamd-Befehl senden (z. B. „VERSION“) und die Antwort lesen */
function clamdCommand(addr: { host: string; port: number }, cmd: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let out = '';
    let settled = false;
    const finish = (err: Error | null) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      if (err) reject(err);
      else resolve(out.replace(/\0/g, '').trim());
    };
    const sock = connect(addr.port, addr.host, () => sock.write(`z${cmd}\0`));
    sock.setTimeout(timeoutMs, () => finish(new Error(trK("keine Antwort (Zeitüberschreitung)"))));
    sock.on('data', (d) => (out += d.toString()));
    sock.on('end', () => finish(null));
    sock.on('error', (e) => finish(e));
  });
}

/**
 * 0.78: Ist der Scanner erreichbar? Antwort von „VERSION“, z. B. „ClamAV 1.4.1/27436/Fri Oct 24 08:21:03 2026“
 * (Programm/Signaturstand/Datum). Ein gemeinsamer Scanner für mehrere Installationen ist ausdrücklich vorgesehen.
 */
export async function scannerStatus(timeoutMs = 3000): Promise<ScannerStatus> {
  if (override) return { state: 'ok', address: 'Test', version: null, signatures: null };
  const addr = scannerAddress();
  if (!addr) return { state: 'off' };
  const address = `${addr.host}:${addr.port}`;
  try {
    const reply = await clamdCommand(addr, 'VERSION', timeoutMs);
    if (!/clamav/i.test(reply)) return { state: 'down', address, error: reply ? trK("Unerwartete Antwort: {0}", reply.slice(0, 80)) : trK("Leere Antwort – ist das ein clamd?") };
    const [prog, sigs, date] = reply.split('/');
    return { state: 'ok', address, version: prog?.trim() || null, signatures: sigs ? `${sigs.trim()}${date ? trK(" vom {0}", date.trim()) : ''}` : null };
  } catch (e) {
    const msg = (e as NodeJS.ErrnoException).code === 'ENOTFOUND' ? trK("Adresse nicht gefunden – gleiches Docker-Netz?") : (e as NodeJS.ErrnoException).code === 'ECONNREFUSED' ? trK("Verbindung abgelehnt – startet der Scanner noch?") : (e as Error).message;
    return { state: 'down', address, error: msg };
  }
}

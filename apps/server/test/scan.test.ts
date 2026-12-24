import { createServer, type Server } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { scanBuffer, scannerStatus } from '../src/scan.js';

/** 0.78: Virenprüfung gegen einen nachgebauten clamd (VERSION, INSTREAM) – auch als gemeinsamer Scanner */
describe('Virenprüfung über clamd', () => {
  let srv: Server;
  let port = 0;
  const EICAR = 'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*';
  beforeAll(async () => {
    srv = createServer((sock) => {
      let buf = Buffer.alloc(0);
      sock.on('data', (d) => {
        buf = Buffer.concat([buf, d]);
        const s = buf.toString('latin1');
        if (s.startsWith('zVERSION\0')) {
          sock.end('ClamAV 1.4.1/27436/Fri Oct 24 08:21:03 2026\0');
        } else if (s.startsWith('zINSTREAM\0') && buf.subarray(-4).readUInt32BE(0) === 0 && buf.length > 14) {
          sock.end(s.includes('EICAR') ? 'stream: Eicar-Test-Signature FOUND\0' : 'stream: OK\0');
        }
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    port = (srv.address() as { port: number }).port;
  });
  afterAll(() => srv.close());

  it('ohne KABA_CLAMAV: nicht eingerichtet', async () => {
    delete process.env.KABA_CLAMAV;
    expect(await scannerStatus()).toEqual({ state: 'off' });
  });

  it('erreichbar: Programm und Signaturstand', async () => {
    process.env.KABA_CLAMAV = `127.0.0.1:${port}`;
    expect(await scannerStatus()).toEqual({ state: 'ok', address: `127.0.0.1:${port}`, version: 'ClamAV 1.4.1', signatures: '27436 vom Fri Oct 24 08:21:03 2026' });
  });

  it('prüft Dateien: sauber und Testvirus', async () => {
    process.env.KABA_CLAMAV = `127.0.0.1:${port}`;
    expect(await scanBuffer(Buffer.from('Hallo Welt'))).toBe('clean');
    expect(await scanBuffer(Buffer.from(EICAR))).toBe('infected');
  });

  it('nicht erreichbar: verständlicher Grund', async () => {
    process.env.KABA_CLAMAV = '127.0.0.1:1';
    const s = await scannerStatus(1000);
    expect(s).toMatchObject({ state: 'down', address: '127.0.0.1:1' });
    expect((s as { error: string }).error).toContain('Verbindung abgelehnt');
    delete process.env.KABA_CLAMAV;
  });
});

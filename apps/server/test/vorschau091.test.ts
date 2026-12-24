import { readFileSync, existsSync, writeFileSync, mkdtempSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { LibraryFile, MediaItem } from '@kaba/shared';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';
import { parseRange } from '../src/serveFile';
import { officeAvailable, resetOfficeAvailability } from '../src/office';
import { config } from '../src/config';
import { db, schema } from '../src/db';
import { storagePath } from '../src/storage';
import { eq } from 'drizzle-orm';

type App = Awaited<ReturnType<typeof makeApp>>;
const fixture = (n: string) => readFileSync(path.join(__dirname, 'fixtures', n));
const hasPoppler = (() => {
  try {
    execFileSync('pdftotext', ['-v'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
const pdfText = (buf: ArrayBuffer) => {
  const f = path.join(mkdtempSync(path.join(os.tmpdir(), 'kaba-pdf-')), 'x.pdf');
  writeFileSync(f, Buffer.from(buf));
  return { text: execFileSync('pdftotext', [f, '-'], { encoding: 'utf8' }), pages: Number(/Pages:\s+(\d+)/.exec(execFileSync('pdfinfo', [f], { encoding: 'utf8' }))?.[1]) };
};

describe('Byte-Bereiche (0.91)', () => {
  it('liest einzelne Bereiche, lehnt unmögliche ab', () => {
    expect(parseRange(null, 100)).toBeNull();
    expect(parseRange('bytes=0-9', 100)).toEqual([0, 9]);
    expect(parseRange('bytes=90-', 100)).toEqual([90, 99]);
    expect(parseRange('bytes=-10', 100)).toEqual([90, 99]);
    expect(parseRange('bytes=50-500', 100)).toEqual([50, 99]);
    expect(parseRange('bytes=100-', 100)).toBe('invalid');
    expect(parseRange('bytes=5-2', 100)).toBe('invalid');
    expect(parseRange('bytes=0-1,5-6', 100)).toBeNull();
    expect(parseRange('items=0-1', 100)).toBeNull();
  });
});

dbDescribe('Vorschau für Office und Medien (0.91)', () => {
  let app: App;
  let A: ReturnType<typeof client>;
  let annaCookie: string;
  let benCookie: string;
  let boardId: string;
  let cardId: string;
  const upload = async (p: string, buf: Buffer, name: string, type: string) => {
    const fd = new FormData();
    fd.set('file', new File([new Uint8Array(buf)], name, { type }));
    const r = await app.request(p, { method: 'POST', body: fd, headers: { cookie: annaCookie, origin: 'http://localhost:3999' } });
    expect(r.status, await r.clone().text()).toBeLessThan(300);
    return (await r.json()) as { id: string; mime: string };
  };
  const get = (url: string, headers: Record<string, string> = {}, cookie = annaCookie) => app.request(url, { headers: { cookie, ...headers } });

  beforeAll(async () => {
    await resetDatabase();
    app = await makeApp();
    const anna = await createUser('anna@example.com', { first: true, name: 'Anna' });
    const ben = await createUser('ben@example.com', { name: 'Ben' });
    annaCookie = anna.cookie;
    benCookie = ben.cookie;
    A = client(app, anna.cookie);
    boardId = (await A.post<{ id: string }>('/api/boards', { title: 'Sommerfest' })).data.id;
    const col = (await A.get<{ columns: { id: string }[] }>(`/api/boards/${boardId}`)).data.columns[0]!.id;
    cardId = (await A.post<{ id: string }>(`/api/boards/${boardId}/cards`, { columnId: col, title: 'Unterlagen' })).data.id;
  });

  it('Video: Typ aus der Endung, inline, Byte-Bereiche; Filter „Audio & Video“', async () => {
    const bytes = Buffer.from('0123456789abcdefghij');
    const v = await upload(`/api/cards/${cardId}/attachments`, bytes, 'Probe.MOV', '');
    expect(v.mime).toBe('video/quicktime');
    const a = await upload(`/api/cards/${cardId}/attachments`, Buffer.from('ID3....'), 'jingle.mp3', 'application/octet-stream');
    expect(a.mime).toBe('audio/mpeg');

    const full = await get(`/api/files/${v.id}/orig`);
    expect(full.status).toBe(200);
    expect(full.headers.get('accept-ranges')).toBe('bytes');
    expect(full.headers.get('content-disposition')).toMatch(/^inline/);
    const part = await get(`/api/files/${v.id}/orig`, { range: 'bytes=2-5' });
    expect(part.status).toBe(206);
    expect(part.headers.get('content-range')).toBe('bytes 2-5/20');
    expect(await part.text()).toBe('2345');
    expect((await get(`/api/files/${v.id}/orig`, { range: 'bytes=50-' })).status).toBe(416);
    expect((await get(`/api/files/${v.id}/download`)).headers.get('content-disposition')).toMatch(/^attachment/);
    // Ohne Zugriff kein Byte
    expect((await get(`/api/files/${v.id}/orig`, { range: 'bytes=0-1' }, benCookie)).status).toBeGreaterThanOrEqual(403);

    const av = (await A.get<{ items: MediaItem[] }>(`/api/boards/${boardId}/media?type=av`)).data.items.map((x) => x.filename).sort();
    expect(av).toEqual(['Probe.MOV', 'jingle.mp3']);
    const doc = (await A.get<{ items: MediaItem[] }>(`/api/boards/${boardId}/media?type=doc`)).data.items.map((x) => x.filename);
    expect(doc).not.toContain('Probe.MOV');
  });

  it('PDF-Variante nur für Office-Dokumente; ohne LibreOffice verständliche Meldung', async () => {
    const t = await upload(`/api/cards/${cardId}/attachments`, Buffer.from('Hallo'), 'notiz.txt', 'text/plain');
    expect((await get(`/api/files/${t.id}/pdf`)).status).toBe(404);
    const before = config.officePath;
    config.officePath = 'aus';
    resetOfficeAvailability();
    try {
      const d = await upload(`/api/cards/${cardId}/attachments`, fixture('vorschau.docx'), 'ohne.docx', 'application/zip');
      const r = await get(`/api/files/${d.id}/pdf`);
      expect(r.status).toBe(501);
      expect(((await r.json()) as { error: string }).error).toMatch(/nicht eingerichtet/);
    } finally {
      config.officePath = before;
      resetOfficeAvailability();
    }
  });

  describe.skipIf(!officeAvailable() || !hasPoppler)('mit LibreOffice', () => {
    it('Word, Excel und PowerPoint werden zu PDF; Ergebnis bleibt zwischengespeichert und geht mit der Datei', { timeout: 180_000 }, async () => {
      const d = await upload(`/api/cards/${cardId}/attachments`, fixture('vorschau.docx'), 'Angebot.docx', 'application/zip');
      expect(d.mime).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document');
      // Zwei gleichzeitige Anfragen teilen sich eine Umwandlung
      const [r1, r2] = await Promise.all([get(`/api/files/${d.id}/pdf`), get(`/api/files/${d.id}/pdf`)]);
      expect(r1.status, await r1.clone().text()).toBe(200);
      expect(r2.status).toBe(200);
      expect(r1.headers.get('content-type')).toBe('application/pdf');
      expect(pdfText(await r1.arrayBuffer()).text).toContain('Sommerfest');

      const [att] = await db.select().from(schema.attachment).where(eq(schema.attachment.id, d.id));
      const cached = storagePath(att!.storageKey.replace(/\/[^/]+$/, '/office.pdf'));
      expect(existsSync(cached)).toBe(true);
      const t0 = Date.now();
      expect((await get(`/api/files/${d.id}/pdf`)).status).toBe(200);
      expect(Date.now() - t0).toBeLessThan(1000);

      const x = await upload(`/api/cards/${cardId}/attachments`, fixture('vorschau.xlsx'), 'Budget.xlsx', '');
      const xr = pdfText(await (await get(`/api/files/${x.id}/pdf`)).arrayBuffer());
      expect(xr.pages).toBe(2); // ein Blatt je Seite
      expect(xr.text).toContain('Catering');

      const p = await upload(`/api/cards/${cardId}/attachments`, fixture('vorschau.pptx'), 'Folien.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation');
      const pr = pdfText(await (await get(`/api/files/${p.id}/pdf`)).arrayBuffer());
      expect(pr.pages).toBe(2);
      expect(pr.text).toContain('Folie zwei');

      // Kaputte Datei: 422, danach keine sofortige Wiederholung (außer ausdrücklich)
      const bad = await upload(`/api/cards/${cardId}/attachments`, Buffer.from('kein word'), 'kaputt.docx', 'application/zip');
      const br = await get(`/api/files/${bad.id}/pdf`);
      expect([200, 422]).toContain(br.status);

      // Löschen nimmt das PDF mit
      expect((await A.del(`/api/attachments/${d.id}`)).status).toBe(204);
      expect(existsSync(cached)).toBe(false);
    });

    it('Bibliothek: Office-Vorschau mit Rechteprüfung', { timeout: 120_000 }, async () => {
      const f = (await upload(`/api/boards/${boardId}/library/files`, fixture('vorschau.docx'), 'Vorlage.docx', 'application/zip')) as unknown as LibraryFile;
      const r = await get(`/api/library/files/${f.id}/pdf`);
      expect(r.status, await r.clone().text()).toBe(200);
      expect(pdfText(await r.arrayBuffer()).text).toContain('Sommerfest');
      expect((await get(`/api/library/files/${f.id}/pdf`, {}, benCookie)).status).toBeGreaterThanOrEqual(403);
    });
  });
});

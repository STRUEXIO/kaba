import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import sharp from 'sharp';
import { CARD_SHEET_DEFAULT, type ExportJob } from '@kaba/shared';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

type App = Awaited<ReturnType<typeof makeApp>>;
const { pdfAvailable, closeRenderer } = await import('../src/reports/render.js');
const hasTools = (() => {
  try {
    execFileSync('pdftotext', ['-v'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
const run = pdfAvailable() && hasTools;
const dir = mkdtempSync(join(tmpdir(), 'kaba-pdf-'));
const pdfText = (buf: Buffer, name: string) => {
  const f = join(dir, name);
  writeFileSync(f, buf);
  return { text: execFileSync('pdftotext', ['-layout', f, '-'], { encoding: 'utf8' }), info: execFileSync('pdfinfo', [f], { encoding: 'utf8' }) };
};

dbDescribe.skipIf(!run)('PDF-Berichte (Paket C, 0.38)', () => {
  let app: App;
  let A: ReturnType<typeof client>;
  let B: ReturnType<typeof client>;
  let annaCookie: string;
  let boardId: string;
  let cardId: string;
  let seq = 0;
  const rid = () => `req_${Date.now()}_${++seq}`;

  const waitDone = async (who: ReturnType<typeof client>, id: string): Promise<ExportJob> => {
    for (let i = 0; i < 120; i++) {
      const j = (await who.get<ExportJob>(`/api/exports/${id}`)).data;
      if (!['queued', 'running'].includes(j.status)) return j;
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error('Zeitüberschreitung');
  };
  const download = async (cookie: string, id: string) => {
    const res = await app.request(`/api/exports/${id}/download`, { headers: { cookie } });
    return { status: res.status, type: res.headers.get('content-type'), disp: res.headers.get('content-disposition'), buf: Buffer.from(await res.arrayBuffer()) };
  };

  beforeAll(async () => {
    await resetDatabase();
    app = await makeApp();
    const anna = await createUser('anna@example.com', { first: true, name: 'Anna Ängström' });
    await createUser('ben@example.com', { name: 'Ben' });
    const ben = await createUser('fremd@example.com', { name: 'Fremd' });
    annaCookie = anna.cookie;
    A = client(app, anna.cookie);
    B = client(app, ben.cookie);
    boardId = (await A.post<{ id: string }>('/api/boards', { title: 'Sommerfest Überlingen' })).data.id;
    await A.post(`/api/boards/${boardId}/members`, { email: 'ben@example.com', role: 'viewer' });
    const cols = (await A.get<{ columns: { id: string }[] }>(`/api/boards/${boardId}`)).data.columns;
    const c = (await A.post<{ id: string; version: number }>(`/api/boards/${boardId}/cards`, { columnId: cols[1]!.id, title: 'Bühnenplan für Größenänderung freigeben' })).data;
    cardId = c.id;
    const long = Array.from({ length: 60 }, (_, i) => `<p>Absatz ${i + 1}: Sehr lange Beschreibung mit Umlauten äöüß und einer langen Adresse https://example.org/${'x'.repeat(120)}</p>`).join('');
    await A.patch(`/api/cards/${cardId}`, { description: `<h2>Ablauf</h2><ul data-type="taskList"><li data-checked="true" data-type="taskItem"><p>Strom</p></li></ul><script>alert(1)</script>${long}`, priority: 4, expectedVersion: c.version });
    await A.post(`/api/cards/${cardId}/checklist`, { text: 'Bühne aufbauen' });
    await A.put(`/api/cards/${cardId}/assignees`, { ids: [anna.id] });
    await A.post(`/api/cards/${cardId}/comments`, { body: 'Bitte bis Freitag =SUMME(A1)' });
    // Bild als Anhang und Titelbild
    const img = await sharp({ create: { width: 1600, height: 900, channels: 3, background: { r: 200, g: 60, b: 60 } } }).jpeg().toBuffer();
    const fd = new FormData();
    fd.set('file', new File([new Uint8Array(img)], 'buehne.jpg', { type: 'image/jpeg' }));
    fd.set('asCover', '1');
    await app.request(`/api/cards/${cardId}/attachments`, { method: 'POST', body: fd, headers: { cookie: anna.cookie, origin: 'http://localhost:3999' } });
    for (let i = 0; i < 99; i++) await A.post(`/api/boards/${boardId}/cards`, { columnId: cols[i % 3]!.id, title: `Aufgabe ${i + 1} – „Zelt“ & Technik` });
  }, 120_000);
  afterAll(async () => closeRenderer());

  it('Kartenblatt: vollständiger Text, eingebettete Schrift, Bild nur auf Wunsch, Kommentar nur auf Wunsch', async () => {
    const r = await A.post<ExportJob>('/api/exports', { kind: 'card', requestId: rid(), cardId, options: { ...CARD_SHEET_DEFAULT, images: true, comments: true } });
    expect(r.status, JSON.stringify(r.data)).toBe(202);
    const j = await waitDone(A, r.data.id);
    expect(j.status, j.error ?? '').toBe('done');
    expect(j.pages).toBeGreaterThanOrEqual(2); // lange Beschreibung läuft über mehrere Seiten
    const d = await download(annaCookie, j.id);
    expect(d.status).toBe(200);
    expect(d.type).toBe('application/pdf');
    expect(decodeURIComponent(d.disp ?? '')).toContain('Karte_Bühnenplan');
    const { text, info } = pdfText(d.buf, 'karte.pdf');
    expect(text).toContain('Bühnenplan für Größenänderung freigeben');
    expect(text).toContain('Absatz 60'); // nichts abgeschnitten
    expect(text).toContain('☑ Strom');
    expect(text).toContain('Bühne aufbauen');
    expect(text).toContain('Anna Ängström');
    expect(text).toContain('Bitte bis Freitag');
    expect(text).toContain('Dringend');
    expect(text).not.toContain('alert(1)');
    expect(text).toMatch(/Seite 1 von \d+/);
    expect(info).toMatch(/Tagged:\s+yes/);
    const imgs = execFileSync('pdfimages', ['-list', join(dir, 'karte.pdf')], { encoding: 'utf8' }).trim().split('\n').length - 2;
    expect(imgs).toBeGreaterThanOrEqual(1);
    // Ohne Kommentare: Kommentar fehlt
    const r2 = await A.post<ExportJob>('/api/exports', { kind: 'card', requestId: rid(), cardId, options: CARD_SHEET_DEFAULT });
    const j2 = await waitDone(A, r2.data.id);
    expect(pdfText((await download(annaCookie, j2.id)).buf, 'karte2.pdf').text).not.toContain('Bitte bis Freitag');
  }, 120_000);

  it('Boardbericht als Tabelle: alle 100 Karten, Gruppen, Zusammenfassung, wiederholter Tabellenkopf; zu viele Spalten abgelehnt', async () => {
    const fields = ['title', 'column', 'status', 'assignees', 'priority', 'due'];
    const tooMany = await A.post('/api/exports', { kind: 'board', requestId: rid(), boardId, scope: 'all', includeArchived: false, fields: [...fields, 'labels', 'start', 'blocked'], layout: 'table', landscape: false, groupBy: 'column', summary: true, options: CARD_SHEET_DEFAULT });
    expect(tooMany.status).toBe(400);
    const r = await A.post<ExportJob>('/api/exports', { kind: 'board', requestId: rid(), boardId, scope: 'all', includeArchived: false, fields, layout: 'table', landscape: false, groupBy: 'column', summary: true, options: CARD_SHEET_DEFAULT });
    expect(r.status).toBe(202);
    const j = await waitDone(A, r.data.id);
    expect(j.status, j.error ?? '').toBe('done');
    const { text } = pdfText((await download(annaCookie, j.id)).buf, 'board.pdf');
    for (let i = 1; i <= 99; i++) expect(text).toContain(`Aufgabe ${i} –`);
    expect(text).toContain('„Zelt“ & Technik');
    expect(text).toContain('100 Karten');
    expect(text).toContain('Archiv ausgeschlossen');
    // Tabellenkopf auf mehreren Seiten
    expect((text.match(/Titel\s+Spalte\s+Status/g) ?? []).length).toBeGreaterThanOrEqual(2);
    // Idempotent: gleiche Anforderung → gleicher Auftrag
    const again = await A.post<ExportJob>('/api/exports', { kind: 'card', requestId: 'req_fest_123', cardId, options: CARD_SHEET_DEFAULT });
    const again2 = await A.post<ExportJob>('/api/exports', { kind: 'card', requestId: 'req_fest_123', cardId, options: CARD_SHEET_DEFAULT });
    expect(again2.data.id).toBe(again.data.id);
    await waitDone(A, again.data.id);
  }, 180_000);

  it('Kanban-Seiten und Dokumentstruktur (Überschriften, Tabellen mit Kopfzellen)', async () => {
    const r = await A.post<ExportJob>('/api/exports', { kind: 'board', requestId: rid(), boardId, scope: 'all', includeArchived: false, fields: ['title', 'status'], layout: 'table', landscape: true, groupBy: 'none', summary: false, kanban: true, options: CARD_SHEET_DEFAULT });
    expect(r.status).toBe(202);
    const j = await waitDone(A, r.data.id);
    expect(j.status, j.error ?? '').toBe('done');
    const d = await download(annaCookie, j.id);
    const { text } = pdfText(d.buf, 'kanban.pdf');
    expect(text).toMatch(/Kanban-Ansicht\s+\(Spalten 1–\d von \d\)/);
    expect(text).toMatch(/Offen \(\d+\)/);
    expect(text).toContain('Aufgabe 99 –');
    const struct = execFileSync('pdfinfo', ['-struct', join(dir, 'kanban.pdf')], { encoding: 'utf8' });
    for (const tag of ['H1', 'H2', 'Table', 'TH', 'TD']) expect(struct).toContain(tag);
    expect(struct).toContain('/Scope /Column');
  }, 120_000);

  it('Rechte: nur der Antragsteller lädt herunter; Fremde dürfen nichts exportieren; Entzug sperrt den Download (A10)', async () => {
    expect((await B.post('/api/exports', { kind: 'card', requestId: rid(), cardId, options: CARD_SHEET_DEFAULT })).status).toBe(404);
    const ben = client(app, (await createUser('ben2@example.com', { name: 'Ben Zwei' })).cookie);
    await A.post(`/api/boards/${boardId}/members`, { email: 'ben2@example.com', role: 'viewer' });
    const r = await ben.post<ExportJob>('/api/exports', { kind: 'card', requestId: rid(), cardId, options: CARD_SHEET_DEFAULT });
    expect(r.status).toBe(202);
    const j = await waitDone(ben, r.data.id);
    expect(j.status).toBe('done');
    // Anna kann Bens Export nicht laden
    expect((await download(annaCookie, j.id)).status).toBe(404);
    // Zugang entziehen → gesperrt
    const members = (await A.get<{ members: { id: string; email: string }[] }>(`/api/boards/${boardId}`)).data.members;
    const benId = members.find((m) => m.email === 'ben2@example.com')!.id;
    await A.del(`/api/boards/${boardId}/members/${benId}?quelle=alle`);
    const st = (await ben.get<ExportJob>(`/api/exports/${j.id}`)).data;
    expect(st.blocked).toMatch(/keinen Zugriff/);
    const res = await ben.raw('GET', `/api/exports/${j.id}/download`);
    expect(res.status).toBe(403);
  }, 120_000);

  it('Ein aktiver Auftrag je Person; Abbrechen hinterlässt keine Datei', async () => {
    const opts = { kind: 'board', boardId, scope: 'all', includeArchived: false, fields: ['title'], layout: 'sheets', landscape: false, groupBy: 'none', summary: false, options: CARD_SHEET_DEFAULT };
    const first = await A.post<ExportJob>('/api/exports', { ...opts, requestId: rid() });
    expect(first.status).toBe(202);
    const second = await A.post<{ details: { job: ExportJob } }>('/api/exports', { ...opts, requestId: rid() });
    expect(second.status).toBe(409);
    expect(second.data.details.job.id).toBe(first.data.id);
    expect((await A.del(`/api/exports/${first.data.id}`)).status).toBe(204);
    const j = await waitDone(A, first.data.id);
    expect(j.status).toBe('cancelled');
    await new Promise((r) => setTimeout(r, 4000));
    expect((await download(annaCookie, first.data.id)).status).toBe(409);
  }, 120_000);
});

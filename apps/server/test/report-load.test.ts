/*
 * Lastmessung PDF (E05): 1000 Karten als Tabelle und als Kartenblätter mit 50 eingebetteten Bildern.
 * Nur mit KABA_LOAD=1 und Chromium.
 */
import { describe, expect, it } from 'vitest';
import sharp from 'sharp';
import { CARD_SHEET_DEFAULT } from '@kaba/shared';
import { client, createUser, hasDb, makeApp, resetDatabase } from './helpers';

const { pdfAvailable, renderPdf, pageCount, closeRenderer } = await import('../src/reports/render.js');

describe.skipIf(!hasDb || !process.env.KABA_LOAD || !pdfAvailable())('Last: PDF mit 1000 Karten', () => {
  it('Tabelle und Kartenblätter mit Bildern', async () => {
    await resetDatabase();
    const app = await makeApp();
    const u = await createUser('last@example.com', { first: true });
    const c = client(app, u.cookie);
    const boardId = (await c.post<{ id: string }>('/api/boards', { title: 'Lastboard' })).data.id;
    const { sql } = await import('../src/db/index.js');
    await sql.unsafe(`
      insert into card (board_id, column_id, position, title, description, due_at, due_has_time, priority)
      select '${boardId}', col.id, lpad(g::text, 8, '0'), 'Karte ' || g || ' mit etwas längerem Titel',
        '<p>Beschreibung ' || g || ': ' || repeat('Text mit Umlauten äöü. ', 20) || '</p>',
        now() + (g % 30) * interval '1 day', false, g % 5
      from generate_series(1, 1000) g
      join lateral (select id from board_column where board_id = '${boardId}' order by position offset (g % 3) limit 1) col on true`);
    const ids = (await sql.unsafe(`select id from card where board_id = '${boardId}' order by position limit 50`)).map((r) => r.id as string);
    for (const [i, id] of ids.entries()) {
      const img = await sharp({ create: { width: 2400, height: 1600, channels: 3, background: { r: (i * 5) % 255, g: 120, b: 200 } } }).jpeg({ quality: 90 }).toBuffer();
      const fd = new FormData();
      fd.set('file', new File([new Uint8Array(img)], `foto-${i}.jpg`, { type: 'image/jpeg' }));
      fd.set('asCover', '1');
      await app.request(`/api/cards/${id}/attachments`, { method: 'POST', body: fd, headers: { cookie: u.cookie, origin: 'http://localhost:3999' } });
    }
    const { buildReport } = await import('../src/reports/build.js');
    const base = { kind: 'board' as const, requestId: 'lasttest01', boardId, scope: 'all' as const, includeArchived: false, groupBy: 'column' as const, summary: true, branding: true, kanban: false };
    const runs: [string, Parameters<typeof buildReport>[1]][] = [
      ['Tabelle 1000 Karten', { ...base, layout: 'table', landscape: false, fields: ['title', 'column', 'status', 'priority', 'due'], options: CARD_SHEET_DEFAULT }],
      ['Kartenblätter 1000 Karten, 50 Bilder', { ...base, layout: 'sheets', landscape: false, fields: ['title'], options: { ...CARD_SHEET_DEFAULT, images: true } }],
    ];
    for (const [name, req] of runs) {
      const rss0 = process.memoryUsage().rss;
      const t0 = Date.now();
      const built = await buildReport(u.id, req);
      const t1 = Date.now();
      const pdf = await renderPdf(built.html, { landscape: built.landscape, title: built.title, ...built.header });
      const t2 = Date.now();
      console.log(`${name}: Daten+HTML ${t1 - t0} ms (${Math.round(built.html.length / 1024)} KB), PDF ${t2 - t1} ms, ${pageCount(pdf)} Seiten, ${Math.round(pdf.length / 1024)} KB, RSS +${Math.round((process.memoryUsage().rss - rss0) / 1048576)} MB`);
      expect(pdf.length).toBeGreaterThan(1000);
    }
    await closeRenderer();
  }, 600_000);
});

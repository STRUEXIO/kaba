import { describe, expect, it } from 'vitest';
import { reportRequestSchema } from '@kaba/shared';

const { page, headerFooter } = await import('../src/reports/html.js');
const { pdfAvailable, renderPdf, pageCount, closeRenderer } = await import('../src/reports/render.js');

/** 0.43: Kompakte PDF-Darstellung – weniger Abstände, gleiche Schriftgrößen */
describe('PDF kompakt (0.43)', () => {
  it('Option ist abwärtskompatibel und setzt nur Abstände', () => {
    const r = reportRequestSchema.parse({ kind: 'dashboard', requestId: 'kompakt-1', dashboardId: '00000000-0000-4000-8000-000000000000', widgetIds: ['w_abcdef'] });
    expect((r as { compact: boolean }).compact).toBe(false);
    const html = page({ title: 'T', accent: '#3b5bdb', landscape: false, body: '<h1>T</h1>', compact: true });
    expect(html).toContain('<body class="compact">');
    // Tabellenschrift wird nicht verkleinert
    expect(html).not.toMatch(/body\.compact table \{[^}]*font-size/);
    expect(page({ title: 'T', accent: '#3b5bdb', landscape: false, body: '' })).toContain('<body>');
    expect(headerFooter('a', 'b', true).headerTemplate).toContain('12mm');
  });

  it.skipIf(!pdfAvailable())('kompakt braucht nicht mehr Seiten als normal', async () => {
    const body = '<h1>Bericht</h1>' + Array.from({ length: 14 }, (_, i) => `<section><h2>Baustein ${i + 1}</h2><p class="meta">Erklärung</p><table><tr><th>A</th><th>B</th></tr>${'<tr><td>Wert</td><td>42</td></tr>'.repeat(4)}</table></section>`).join('');
    const hf = headerFooter('Kopf', 'Stand');
    const normal = pageCount(await renderPdf(page({ title: 'T', accent: '#3b5bdb', landscape: false, body }), { landscape: false, title: 'T', ...hf }));
    const kompakt = pageCount(await renderPdf(page({ title: 'T', accent: '#3b5bdb', landscape: false, body, compact: true }), { landscape: false, title: 'T', compact: true, ...headerFooter('Kopf', 'Stand', true) }));
    expect(kompakt).toBeLessThan(normal);
    await closeRenderer();
  }, 60_000);
});

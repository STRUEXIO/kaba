import { expect, it } from 'vitest';
import { CARD_SHEET_DEFAULT } from '@kaba/shared';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';
import { buildReport } from '../src/reports/build.js';

dbDescribe('Spaltenfarben im Bericht (0.50)', () => {
  it('Kanban-Köpfe und Gruppenüberschriften tragen die Spaltenfarbe', async () => {
    await resetDatabase();
    const app = await makeApp();
    const u = await createUser('farbe@example.com', { first: true });
    const c = client(app, u.cookie);
    const boardId = (await c.post<{ id: string }>('/api/boards', { title: 'Farbbericht', templateId: 'builtin:empty' })).data.id;
    const snap = (await c.get<{ columns: { id: string; title: string }[] }>(`/api/boards/${boardId}`)).data;
    const done = snap.columns.find((x) => x.title === 'Erledigt')!;
    await c.post(`/api/boards/${boardId}/cards`, { columnId: done.id, title: 'Fertig' });
    await c.post(`/api/boards/${boardId}/cards`, { columnId: snap.columns[0]!.id, title: 'Offen' });
    const req = { kind: 'board' as const, requestId: 'farbtest01', boardId, scope: 'all' as const, includeArchived: false, summary: false, branding: false, kanban: true, landscape: true, options: CARD_SHEET_DEFAULT };
    const table = await buildReport(u.id, { ...req, layout: 'table', groupBy: 'column', fields: ['title'] });
    expect(table.html).toMatch(/<th scope="col" style="border-top: 4px solid #10b981; background: #ecfdf5">Erledigt \(1\)<\/th>/);
    expect(table.html).toMatch(/<h2 style="border-left: 6px solid #10b981[^"]*">Erledigt/);
    // Ungefärbte Spalte ohne Stil
    expect(table.html).toContain(`<th scope="col">${snap.columns[0]!.title} (1)</th>`);
    // 0.51: eigene Farbe mit berechneter Fläche, Markenfarbe = Akzent des Boards (ohne Gestaltung der Standard)
    await c.patch(`/api/columns/${snap.columns[0]!.id}`, { color: '#ff0000' });
    await c.patch(`/api/columns/${snap.columns[1]!.id}`, { color: 'brand' });
    const custom = await buildReport(u.id, { ...req, layout: 'table', groupBy: 'column', fields: ['title'] });
    expect(custom.html).toContain(`<th scope="col" style="border-top: 4px solid #ff0000; background: #ffe0e0">${snap.columns[0]!.title} (1)</th>`);
    expect(custom.html).toContain(`<th scope="col" style="border-top: 4px solid #3b5bdb; background:`);
    const sheets = await buildReport(u.id, { ...req, layout: 'sheets', groupBy: 'column', fields: ['title'], kanban: false });
    expect(sheets.html).toMatch(/<h2 style="border-left: 6px solid #10b981[^"]*">Erledigt/);
  });
});

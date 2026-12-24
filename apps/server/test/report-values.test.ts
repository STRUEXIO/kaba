import { expect, it } from 'vitest';
import { CARD_SHEET_DEFAULT } from '@kaba/shared';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';
import { buildReport } from '../src/reports/build.js';
import { cardTable } from '../src/cardExport.js';

dbDescribe('PDF-Werte lesbar (F07, Prüfbericht 0.51)', () => {
  it('Beträge mit zwei Nachkommastellen und €, leer bleibt leer; CSV unverändert importierbar', async () => {
    await resetDatabase();
    const app = await makeApp();
    const u = await createUser('wert@example.com', { first: true });
    const c = client(app, u.cookie);
    const boardId = (await c.post<{ id: string }>('/api/boards', { title: 'Werte' })).data.id;
    const col = (await c.get<{ columns: { id: string }[] }>(`/api/boards/${boardId}`)).data.columns[0]!.id;
    const fieldId = (await c.post<{ id: string }>(`/api/boards/${boardId}/fields`, { name: 'Budget', type: 'currency' })).data.id;
    const numId = (await c.post<{ id: string }>(`/api/boards/${boardId}/fields`, { name: 'Menge', type: 'number' })).data.id;
    const values: [string, number | null][] = [
      ['Leer', null],
      ['Null', 0],
      ['Zwoelf', 12.6],
      ['Gross', 1234567.891],
      ['Negativ', -45.5],
    ];
    const ids: Record<string, string> = {};
    for (const [title, v] of values) {
      const id = (await c.post<{ id: string }>(`/api/boards/${boardId}/cards`, { columnId: col, title })).data.id;
      ids[title] = id;
      if (v !== null) expect((await c.put(`/api/cards/${id}/fields`, { fieldId, value: v })).status).toBe(200);
    }
    await c.put(`/api/cards/${ids.Zwoelf}/fields`, { fieldId: numId, value: 12.5 });

    const cards = (await c.get<{ cards: { id: string; title: string }[] }>(`/api/boards/${boardId}`)).data.cards;
    const byTitle = (t: string) => cards.find((x) => x.title === t)!;
    // Kartenblatt
    const sheet = await buildReport(u.id, { kind: 'card', requestId: 'wert00001', cardId: byTitle('Zwoelf').id, branding: false, options: CARD_SHEET_DEFAULT });
    expect(sheet.html).toMatch(/12,60\u00a0€/);
    // Tabelle
    const table = await buildReport(u.id, { kind: 'board', requestId: 'wert00002', boardId, scope: 'all', includeArchived: false, summary: false, branding: false, kanban: false, landscape: false, layout: 'table', groupBy: 'none', fields: ['title', `f:${fieldId}`, `f:${numId}`], options: CARD_SHEET_DEFAULT });
    const row = (t: string) => new RegExp(`<tr><td>${t}</td><td>([^<]*)</td>`).exec(table.html)?.[1];
    expect(row('Leer')).toBe('');
    expect(row('Null')).toBe('0,00\u00a0€');
    expect(row('Zwoelf')).toBe('12,60\u00a0€');
    expect(row('Gross')).toBe('1.234.567,89\u00a0€');
    expect(row('Negativ')).toBe('-45,50\u00a0€');
    expect(table.html).toContain('<td>12,5</td>');
    // CSV bleibt bei der importierbaren Zahl
    const t = await cardTable(boardId, (await c.get<{ cards: never[] }>(`/api/boards/${boardId}`)).data.cards, ['title', `f:${fieldId}`]);
    expect(t.rows.find((r) => r[0] === 'Zwoelf')![1]).toBe('12,6');
  });
});

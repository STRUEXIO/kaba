import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { isTrelloExport, planTrelloImport, summarizeTrello, trelloColor, trelloCreatedAt } from './trello';

const data = JSON.parse(readFileSync(new URL('../../../apps/server/test/fixtures/trello-beispiel.json', import.meta.url), 'utf8'));

describe('Trello-Export', () => {
  it('erkennt Exporte', () => {
    expect(isTrelloExport(data)).toBe(true);
    expect(isTrelloExport({ foo: 1 })).toBe(false);
    expect(isTrelloExport([])).toBe(false);
  });
  it('Zusammenfassung ohne geschlossene Listen', () => {
    expect(summarizeTrello(data)).toMatchObject({ boardName: 'Sommerfest 2026', lists: 2, closedLists: 1, cards: 3, archivedCards: 1, checklistItems: 3, comments: 2, attachments: 1 });
  });
  it('Plan: Reihenfolge, Checklisten, Kommentare', () => {
    const p = planTrelloImport(data, { includeArchived: false, includeComments: true });
    expect(p.columns.map((c) => c.title)).toEqual(['Ideen', 'In Arbeit']);
    expect(p.cards.filter((c) => c.columnKey === 'lst000000000000000000002').map((c) => c.title)).toEqual(['Zelt mieten', 'Getränke bestellen']);
    expect(p.cards.map((c) => c.title)).not.toContain('In geschlossener Liste');
    expect(p.cards.map((c) => c.title)).not.toContain('Alte Idee');
    const g = p.cards.find((c) => c.title === 'Getränke bestellen')!;
    expect(g.checklist).toEqual([
      { text: 'Getränke: Bier', done: true },
      { text: 'Getränke: Wasser', done: false },
      { text: 'Logistik: Kühlwagen', done: false },
    ]);
    expect(g.comments.map((c) => c.authorName)).toEqual(['Bernd Extern', 'Anna Agentur']);
    expect(p.cards.find((c) => c.title === 'Zelt mieten')!.completed).toBe(true);
    expect(planTrelloImport(data, { includeArchived: true, includeComments: false }).cards.find((c) => c.title === 'Alte Idee')!.archived).toBe(true);
  });
  it('Farben und Zeitstempel', () => {
    expect(trelloColor('green_dark')).toBe('green');
    expect(trelloColor('black')).toBe('gray');
    expect(trelloColor(null)).toBe('gray');
    expect(trelloCreatedAt('65a0f00000000000000000a1')).toBe('2024-01-12T07:53:36.000Z');
  });
});

import { describe, expect, it } from 'vitest';
import { parseCsvImport, parseTextImport } from './boardImport.js';
import { hasSourceColumns, matchImportTargets, pastedTasks } from './cardImport.js';

const board = {
  columns: [
    { id: 'c1', title: 'Offen' },
    { id: 'c2', title: 'In Arbeit' },
    { id: 'c3', title: 'Erledigt' },
  ],
  labels: [
    { id: 'l1', name: 'Einkauf' },
    { id: 'l2', name: '' },
  ],
};

describe('Karten in bestehendes Board (0.88)', () => {
  it('pastedTasks: eine Zeile bleibt eine Karte, zwei Zeilen und Tabellen werden Liste', () => {
    expect(pastedTasks('Eine Aufgabe')).toBeNull();
    expect(pastedTasks('Eine Aufgabe\n   \n')).toBeNull();
    expect(pastedTasks('A\nB')!.plan.cards).toHaveLength(2);
    // Excel-Zeilen mit Überschrift
    const t = pastedTasks('Titel\tFällig\nZelt\t3.11.2027\nBühne\t4.11.2027');
    expect(t!.plan.cards.map((c) => c.title)).toEqual(['Zelt', 'Bühne']);
    // Nur eine Karte mit eingerückter Checkliste ist keine Liste
    expect(pastedTasks('Plakat\n  [ ] A3\n  [ ] Logo')).toBeNull();
  });

  it('hasSourceColumns: nur bei Überschriften oder Spalte/Status in der Tabelle', () => {
    expect(hasSourceColumns(parseTextImport('- A\n- B'))).toBe(false);
    expect(hasSourceColumns(parseTextImport('## Offen\n- A\n- B'))).toBe(false);
    expect(hasSourceColumns(parseTextImport('## Ideen\n- A\n## Später\n- B'))).toBe(true);
    expect(hasSourceColumns(parseCsvImport('Titel;Fällig\nA;3.11.2027\n'))).toBe(false);
    expect(hasSourceColumns(parseCsvImport('Titel;Status\nA;Offen\n'))).toBe(true);
  });

  it('ohne Spaltenübernahme: alles in die Zielspalte – auch wenn das Board „Offen“ hat', () => {
    const t = matchImportTargets(parseTextImport('- A\n- B').plan, board, { columnId: 'c2', useSourceColumns: false });
    expect(t.newColumns).toEqual([]);
    expect(t.counts).toEqual([{ target: 'c2', title: 'In Arbeit', isNew: false, cards: 2 }]);
  });

  it('mit Spaltenübernahme: Namen ohne Groß/klein, fehlende neu (ohne Dubletten, nur mit Karten)', () => {
    const plan = parseTextImport('## in arbeit\n- A\n## Abnahme\n- B\n- C\n## Leer\n').plan;
    const t = matchImportTargets(plan, board, { columnId: 'c1', useSourceColumns: true });
    expect(t.newColumns).toEqual(['Abnahme']);
    expect(t.counts).toEqual([
      { target: 'c2', title: 'In Arbeit', isNew: false, cards: 1 },
      { target: 'neu:abnahme', title: 'Abnahme', isNew: true, cards: 2 },
    ]);
  });

  it('Labels: vorhandene per Name, unbenannte zählen nicht, neue nur wenn benutzt', () => {
    const plan = parseTextImport('- A #einkauf #Neu\n- B #NEU').plan;
    const t = matchImportTargets(plan, board, { columnId: 'c1', useSourceColumns: false });
    expect(Object.values(t.labelFor)).toContainEqual({ id: 'l1' });
    expect(t.newLabels.map((l) => l.name)).toEqual(['Neu']);
  });
});

it('keeps plain English imports in the selected destination column', async () => {
  const { useLanguageProvider, currentLanguage } = await import('./locale.js');
  const previous = currentLanguage();
  try {
    useLanguageProvider(() => 'en');
    expect(hasSourceColumns(parseTextImport('- First task\n- Second task'))).toBe(false);
    expect(hasSourceColumns(parseTextImport('## Review\n- First task'))).toBe(true);
  } finally {
    useLanguageProvider(() => previous);
  }
});

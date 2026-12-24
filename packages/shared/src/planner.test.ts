import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseCsvImport, parseTableImport } from './boardImport.js';
import { excelSerialToText, readXlsx, XlsxError } from './xlsx.js';

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url));
const now = new Date('2026-10-21T10:00:00');

describe('Excel lesen (0.47)', () => {
  it('liest Blätter, Text, Sonderzeichen, Wahrheitswerte und Datumsformate', async () => {
    const sheets = await readXlsx(fixture('planner-beispiel.xlsx'));
    expect(sheets.map((s) => s.name)).toEqual(['Sommerfest 2027', 'Leer']);
    const rows = sheets[0]!.rows;
    expect(rows[0]).toEqual(['Planname', 'Sommerfest 2027']);
    expect(rows[3]).toEqual([]);
    expect(rows[4]![1]).toBe('Aufgabenname');
    expect(rows[5]![7]).toBe('2026-10-01'); // Datum über das Zahlenformat
    expect(rows[5]![10]).toBe('false');
    expect(rows[8]![1]).toBe('Plakat & „Flyer“ <A3>');
    expect(rows[8]![9]).toBe('2027-05-20 14:30');
  });

  it('erkennt Nicht-Excel-Dateien', async () => {
    await expect(readXlsx(new TextEncoder().encode('Titel;Spalte\nA;B'))).rejects.toBeInstanceOf(XlsxError);
  });

  it('Excel-Seriennummern', () => {
    expect(excelSerialToText(46316)).toBe('2026-10-21');
    expect(excelSerialToText(46316.5)).toBe('2026-10-21 12:00');
  });
});

describe('Planner-Export (0.47)', () => {
  it('deutsch: Kopfzeilen überspringen, Bucket, Fortschritt, Priorität, Checkliste, Bezeichnungen, Personen', async () => {
    const [sheet] = await readXlsx(fixture('planner-beispiel.xlsx'));
    const { plan, warnings, mapping } = parseTableImport(sheet!.rows, now);
    expect(warnings.join(' ')).toMatch(/ersten 4 Zeilen/);
    expect(mapping!.map((m) => m.field)).toEqual(expect.arrayContaining(['title', 'column', 'progress', 'priority', 'assignees', 'start', 'due', 'checklist', 'labels', 'description']));
    expect(plan.columns.map((c) => c.title)).toEqual(['Planung', 'Einkauf', 'Werbung']);
    const card = (t: string) => plan.cards.find((c) => c.title === t)!;
    const buehne = card('Bühne buchen');
    expect(buehne.priority).toBe(3);
    expect(buehne.checklist.map((i) => i.text)).toEqual(['Angebot einholen', 'Vertrag unterschreiben']);
    expect(buehne.labelKeys.map((k) => plan.labels.find((l) => l.key === k)!.name)).toEqual(['Technik', 'Wichtig']);
    expect(buehne.memberKeys.map((k) => plan.members.find((m) => m.key === k)!.name)).toEqual(['Anna Ängström', 'Ben Becker']);
    expect(buehne.description).toBe('Große Bühne, 8×6 m');
    expect(buehne.dueAt).not.toBeNull();
    expect(card('Getränke bestellen').dueAt).not.toBeNull(); // Text „15.06.2027“
    expect(card('Termin festlegen')).toMatchObject({ completed: true, priority: 4 });
    expect(card('Plakat & „Flyer“ <A3>')).toMatchObject({ priority: 1, allDay: false });
    expect(plan.members.map((m) => m.name)).toEqual(['Anna Ängström', 'Ben Becker', 'Unbekannt Person']);
  });

  it('englisch: dieselbe Zuordnung', async () => {
    const [sheet] = await readXlsx(fixture('planner-english.xlsx'));
    const { plan } = parseTableImport(sheet!.rows, now);
    expect(plan.columns.map((c) => c.title)).toEqual(['Planning']);
    expect(plan.cards[0]).toMatchObject({ title: 'Book stage', completed: true, priority: 4 });
    expect(plan.cards[0]!.checklist).toEqual([{ text: 'Get quote', done: false }]);
  });

  it('CSV mit Status und Bucket: Bucket ist die Spalte, Status der Fortschritt', () => {
    const { plan } = parseCsvImport('Titel;Bucket;Status\nA;Planung;Abgeschlossen\nB;Planung;Offen', now);
    // „Titel;Bucket;Status“: erste Spalten-Angabe gewinnt, die zweite wird Fortschritt
    expect(plan.columns.map((c) => c.title)).toEqual(['Planung']);
    expect(plan.cards.map((c) => c.completed)).toEqual([true, false]);
  });
});

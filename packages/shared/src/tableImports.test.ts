import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseCsvImport, parseImportDate } from './boardImport.js';
import { importPlanSchema } from './schemas.js';
import { allDayIso, localDateKey } from './dates.js';

const fx = (n: string) => readFileSync(new URL(`./fixtures/${n}`, import.meta.url), 'utf8');
const now = new Date('2026-10-23T10:00:00');

describe('0.71: Import aus Asana und Jira', () => {
  it('Jira-Datumsformat mit Monatsnamen und AM/PM', () => {
    expect(parseImportDate('30/Oct/26', now)).toEqual({ iso: '2026-10-30T00:00:00.000Z', allDay: true });
    const t = parseImportDate('01/Oct/26 4:30 PM', now)!;
    expect(t.allDay).toBe(false);
    expect(new Date(t.iso).getHours()).toBe(16);
    expect(new Date(parseImportDate('01/Okt/26 12:05 AM', now)!.iso).getHours()).toBe(0);
    expect(parseImportDate('01/Foo/26', now)).toBeNull();
  });

  it('Asana: Abschnitte, Unteraufgaben als Checkliste, Abhängigkeiten, Erledigt aus „Completed At“', () => {
    const { plan, warnings, source } = parseCsvImport(fx('asana-export.csv'), now);
    expect(source).toBe('asana');
    expect(plan.columns.map((c) => c.title)).toEqual(['In Arbeit', 'Zu erledigen', 'Erledigt']);
    expect(plan.cards.map((c) => c.title)).toEqual(['Konzept Herbstkampagne', 'Plakat gestalten', 'Druck beauftragen', 'Rückblick Sommer']);
    const konzept = plan.cards[0]!;
    expect(konzept.checklist).toEqual([{ text: 'Zielgruppe festlegen', done: true }]);
    expect(konzept.description).toContain('Budget klären');
    expect(konzept.priority).toBe(3);
    expect(konzept.labelKeys).toHaveLength(2);
    expect(konzept.startAt).toBe('2026-10-05T00:00:00.000Z');
    const plakat = plan.cards[1]!;
    expect(plakat.dependsOn).toEqual([konzept.key]);
    expect(plan.cards[2]!.dependsOn).toEqual([plakat.key]);
    expect(plan.cards[3]!.completed).toBe(true);
    expect(plan.members.map((m) => m.name)).toEqual(['Lena Sommer', 'Tom Berg']);
    expect(warnings.join(' ')).toContain('Asana-Export erkannt. 1 Unteraufgabe wird zur Checkliste der übergeordneten Karte. 2 Abhängigkeiten werden verknüpft.');
    expect(importPlanSchema.safeParse(plan).success).toBe(true);
  });

  it('Jira: Status als Spalte, erledigt aus Status/Resolved, mehrere Label-Spalten, Unteraufgabe, Blockiert-durch, Schlüssel', () => {
    const { plan, warnings, source } = parseCsvImport(fx('jira-export.csv'), now);
    expect(source).toBe('jira');
    expect(plan.columns.map((c) => c.title)).toEqual(['In Progress', 'To Do', 'Done']);
    const login = plan.cards.find((c) => c.title === 'Login mit Passkey')!;
    expect(login.checklist).toEqual([{ text: 'Passkey-Registrierung', done: true }]);
    expect(login.labelKeys.map((k) => plan.labels.find((l) => l.key === k)!.name)).toEqual(['auth', 'web']);
    expect(login.description).toContain('Jira: KABA-12');
    expect(login.dueAt).toBe('2026-10-30T00:00:00.000Z');
    const migration = plan.cards.find((c) => c.title === 'Datenbank-Migration')!;
    expect(login.dependsOn).toEqual([migration.key]);
    expect(migration.priority).toBe(4);
    expect(plan.cards.find((c) => c.title === 'Alte Sitzungen aufräumen')!.completed).toBe(true);
    expect(plan.cards).toHaveLength(3);
    expect(warnings.join(' ')).toContain('Jira-Export erkannt.');
    expect(importPlanSchema.safeParse(plan).success).toBe(true);
  });

  it('Normale Tabellen bleiben wie bisher (keine Unteraufgaben ohne Kennungen)', () => {
    const { plan, source } = parseCsvImport('Titel;Status;Übergeordnete Aufgabe\nA;Offen;\nB;Offen;A', now);
    expect(source).toBeUndefined();
    expect(plan.cards.map((c) => c.title)).toEqual(['A']);
    expect(plan.cards[0]!.checklist).toEqual([{ text: 'B', done: false }]);
  });
});

describe('0.72: Import aus Todoist und TickTick', () => {
  it('Todoist: Abschnitte als Spalten, Einrückung als Checkliste, Notiz, @Labels, Priorität p1, Wiederholung als Hinweis', () => {
    const { plan, warnings, source } = parseCsvImport(fx('todoist-export.csv'), now);
    expect(source).toBe('todoist');
    expect(plan.columns.map((c) => c.title)).toEqual(['Planung', 'Werbung']);
    expect(plan.cards.map((c) => c.title)).toEqual(['Raum buchen', 'Plakat drucken', 'Social-Media-Post']);
    const raum = plan.cards[0]!;
    expect(raum.checklist.map((x) => x.text)).toEqual(['Angebot vergleichen', 'Kaution überweisen']);
    expect(raum.description).toContain('Hausmeister fragt nach Schlüsselübergabe');
    expect(raum.priority).toBe(4);
    expect(raum.dueAt).toBe('2026-11-05T00:00:00.000Z');
    expect(plan.members.map((m) => m.name)).toEqual(['Mia']);
    const plakat = plan.cards[1]!;
    expect(plakat.labelKeys.map((k) => plan.labels.find((l) => l.key === k)!.name)).toEqual(['Druck', 'Orga']);
    expect(plakat.dueAt).toBe('2026-11-20T00:00:00.000Z'); // Deadline vor „every monday“
    expect(plan.cards[2]!.priority).toBe(2);
    expect(warnings[0]).toContain('Todoist-Export erkannt. 2 Unteraufgaben werden zur Checkliste.');
    expect(importPlanSchema.safeParse(plan).success).toBe(true);
  });

  it('TickTick: Metadaten übersprungen, Kanban-Spalten, Checklisten-Inhalt, Unteraufgabe, Ganztags-Frist in Ortszeit, erledigt', () => {
    const { plan, warnings, source } = parseCsvImport(fx('ticktick-backup.csv'), now);
    expect(source).toBe('ticktick');
    expect(plan.title).toBe('Sommerfest');
    expect(plan.columns.map((c) => c.title)).toEqual(['Planung', 'In Arbeit', 'Erledigt']);
    const getr = plan.cards.find((c) => c.title === 'Getränke bestellen')!;
    expect(getr.checklist).toEqual([
      { text: 'Bier', done: false },
      { text: 'Limo', done: true },
      { text: 'Wasser', done: false },
    ]);
    expect(getr.priority).toBe(3);
    expect(getr.allDay).toBe(true);
    // Ganztägig: Kalendertag in der Zeitzone des Geräts (23:00 UTC = 5.11. in Berlin)
    expect(getr.dueAt).toBe(allDayIso(localDateKey(new Date('2026-11-04T23:00:00Z'))));
    const band = plan.cards.find((c) => c.title === 'Band anfragen')!;
    expect(band.allDay).toBe(false);
    expect(band.dueAt).toBe('2026-10-27T10:30:00.000Z');
    expect(band.startAt).toBe('2026-10-27T09:00:00.000Z');
    expect(band.description).toContain('Wiederholung in TickTick');
    expect(band.checklist).toEqual([{ text: 'Setliste abstimmen', done: true }]);
    expect(plan.cards.find((c) => c.title === 'Gema anmelden')!.completed).toBe(true);
    expect(plan.cards).toHaveLength(3);
    expect(warnings[0]).toContain('TickTick-Datensicherung erkannt. 1 Unteraufgabe wird zur Checkliste.');
    expect(importPlanSchema.safeParse(plan).success).toBe(true);
  });
});

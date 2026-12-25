import { describe, expect, it } from 'vitest';
import { parseNaturalDay, splitDueSuffix } from './naturalDate.js';
import { holidayName } from './holidays.js';

const thu = '2026-12-10'; // Donnerstag
describe('natürliche Datumseingabe (0.106)', () => {
  it('Tage', () => {
    expect(parseNaturalDay('heute', thu)).toBe('2026-12-10');
    expect(parseNaturalDay('Morgen', thu)).toBe('2026-12-11');
    expect(parseNaturalDay('übermorgen', thu)).toBe('2026-12-12');
    expect(parseNaturalDay('bis morgen', thu)).toBe('2026-12-11');
  });
  it('Wochentage: nächster nach heute; „nächsten“ = in der nächsten Woche', () => {
    expect(parseNaturalDay('Fr', thu)).toBe('2026-12-11');
    expect(parseNaturalDay('freitag', thu)).toBe('2026-12-11');
    expect(parseNaturalDay('Do', thu)).toBe('2026-12-17');
    expect(parseNaturalDay('Mo.', thu)).toBe('2026-12-14');
    expect(parseNaturalDay('nächsten Freitag', thu)).toBe('2026-12-18');
    expect(parseNaturalDay('next monday', thu)).toBe('2026-12-14');
    expect(parseNaturalDay('friday', thu)).toBe('2026-12-11');
  });
  it('Wochen, Monate, Enden', () => {
    expect(parseNaturalDay('nächste Woche', thu)).toBe('2026-12-14');
    expect(parseNaturalDay('in 3 Tagen', thu)).toBe('2026-12-13');
    expect(parseNaturalDay('in einer Woche', thu)).toBe('2026-12-17');
    expect(parseNaturalDay('in 2 weeks', thu)).toBe('2026-12-24');
    expect(parseNaturalDay('in 1 Monat', '2027-01-31')).toBe('2027-02-28');
    expect(parseNaturalDay('Ende Monat', thu)).toBe('2026-12-31');
    expect(parseNaturalDay('Ende Woche', thu)).toBe('2026-12-11');
    expect(parseNaturalDay('Ende Woche', '2026-12-12')).toBe('2026-12-18');
    expect(parseNaturalDay('nächster Werktag', '2026-12-11')).toBe('2026-12-14');
  });
  it('Kalenderdaten: ohne Jahr dieses Jahr, mehr als einen Monat zurück → nächstes Jahr', () => {
    expect(parseNaturalDay('24.12.', thu)).toBe('2026-12-24');
    expect(parseNaturalDay('5.3.', thu)).toBe('2027-03-05');
    expect(parseNaturalDay('20.11.', thu)).toBe('2026-11-20');
    expect(parseNaturalDay('5.3.28', thu)).toBe('2028-03-05');
    expect(parseNaturalDay('5. März', thu)).toBe('2027-03-05');
    expect(parseNaturalDay('march 5 2027', thu)).toBe('2027-03-05');
    expect(parseNaturalDay('2027-01-05', thu)).toBe('2027-01-05');
    expect(parseNaturalDay('31.2.', thu)).toBeNull();
  });
  it('Unbekanntes → null', () => {
    expect(parseNaturalDay('irgendwann', thu)).toBeNull();
    expect(parseNaturalDay('', thu)).toBeNull();
    expect(parseNaturalDay('in vielen Tagen', thu)).toBeNull();
  });
});

describe('Werktag mit Feiertagen (0.106)', () => {
  it('überspringt Feiertage der Region', () => {
    const bw = (day: string) => !!holidayName(day, 'DE-BW');
    // Mi 23.12.2026 → Do 24.12. ist Werktag (kein gesetzlicher Feiertag)
    expect(parseNaturalDay('nächster Werktag', '2026-12-23', bw)).toBe('2026-12-24');
    // Do 24.12. → 25./26. Feiertage, 27. Sonntag → Mo 28.12.
    expect(parseNaturalDay('nächster Werktag', '2026-12-24', bw)).toBe('2026-12-28');
    expect(parseNaturalDay('nächster Werktag', '2026-12-24')).toBe('2026-12-25');
    // Di 5.1.2027 → 6.1. Heilige Drei Könige in BW
    expect(parseNaturalDay('werktag', '2027-01-05', bw)).toBe('2027-01-07');
  });
});

describe('Frist am Ende eines Kartentitels (0.106)', () => {
  const now = new Date(2026, 11, 10, 22, 30);
  const split = (s: string) => {
    const r = splitDueSuffix(s, now);
    return r && [r.title, r.day, r.dueHasTime];
  };
  it('erkennt Signalwörter, @ und eindeutige Formen', () => {
    expect(split('Bericht schreiben bis Freitag')).toEqual(['Bericht schreiben', '2026-12-11', false]);
    expect(split('Anruf Bank am 5.3.')).toEqual(['Anruf Bank', '2027-03-05', false]);
    expect(split('Angebot @nächsten Montag')).toEqual(['Angebot', '2026-12-14', false]);
    expect(split('Folien morgen')).toEqual(['Folien', '2026-12-11', false]);
    expect(split('Plakat drucken 24.12.')).toEqual(['Plakat drucken', '2026-12-24', false]);
    expect(split('Abrechnung, bis Ende Monat')).toEqual(['Abrechnung', '2026-12-31', false]);
    expect(split('Treffen am 5. März 2027')).toEqual(['Treffen', '2027-03-05', false]);
    expect(splitDueSuffix('Folien morgen', now)!.dueAt).toBe('2026-12-11T00:00:00.000Z');
  });
  it('recognizes English time markers without stripping ordinary titles', () => {
    expect(split('Call tomorrow at 14:30')).toEqual(['Call', '2026-12-11', true]);
    expect(splitDueSuffix('Call tomorrow at 14:30', now)!.dueAt).toBe(new Date(2026, 11, 11, 14, 30).toISOString());
    expect(splitDueSuffix('Meet at 14:30', now)).toBeNull();
  });
  it('mit Uhrzeit', () => {
    for (const s of ['Anruf Bank am 5.3. um 14 Uhr', 'Anruf Bank am 5.3. 14:00', 'Anruf Bank am 5.3., 14.00 Uhr']) expect(split(s)).toEqual(['Anruf Bank', '2027-03-05', true]);
    expect(splitDueSuffix('Anruf morgen 9:30', now)!.dueAt).toBe(new Date(2026, 11, 11, 9, 30).toISOString());
  });
  it('lässt gewöhnliche Titel in Ruhe', () => {
    const plain = ['Kapitel 3.4 lesen', 'Freitagsrunde vorbereiten', 'Agenda Freitag', 'morgen', 'bis Freitag', 'Version 2.0 testen', 'Treffen am Ende', 'Termin am Bahnhof', '@morgen', 'Laden öffnet um 9 Uhr', 'Version 2.10', 'Umbau bis 31.2.', 'Anruf morgen 25:00'];
    for (const s of plain) expect(split(s), s).toBeNull();
  });
});

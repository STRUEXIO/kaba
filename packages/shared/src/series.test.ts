import { describe, expect, it } from 'vitest';
import {
  afterCompletionNext,
  afterCompletionDate,
  DEFAULT_SERIES_COPY,
  describeSeries,
  occurrenceDates,
  seriesDates,
  seriesFromRecurrence,
  seriesProblems,
  toRRule,
  type SeriesPattern,
  type SeriesRule,
} from './series.js';

const rule = (pattern: SeriesPattern, start: string, extra: Partial<SeriesRule> = {}): SeriesRule => ({
  v: 1,
  mode: 'calendar',
  pattern,
  start,
  time: null,
  startOffsetDays: null,
  startTime: 'due',
  end: { type: 'never' },
  skips: [],
  leadDays: 7,
  catchUp: 'skip',
  targetColumnId: null,
  copy: DEFAULT_SERIES_COPY,
  ...extra,
});

describe('Serien: Kalendermuster (0.66)', () => {
  it('zweiter Montag im Monat ≠ alle zwei Wochen montags', () => {
    const r = rule({ freq: 'monthly', interval: 1, monthMode: 'weekday', nth: 2, weekday: 1 }, '2026-11-01');
    expect(seriesDates(r, { limit: 3 })).toEqual(['2026-11-09', '2026-12-14', '2027-01-11']);
    expect(describeSeries(r)).toBe('Monatlich am zweiten Montag · nach Kalenderplan');
    expect(toRRule(r)).toBe('DTSTART;VALUE=DATE:20261101\nRRULE:FREQ=MONTHLY;BYDAY=2MO');
    const w = rule({ freq: 'weekly', interval: 2, weekdays: [1] }, '2026-11-09');
    expect(seriesDates(w, { limit: 3 })).toEqual(['2026-11-09', '2026-11-23', '2026-12-07']);
  });

  it('letzter Montag, fünfter Wochentag fehlt → Monat entfällt', () => {
    expect(seriesDates(rule({ freq: 'monthly', interval: 1, monthMode: 'weekday', nth: -1, weekday: 1 }, '2026-11-01'), { limit: 3 })).toEqual(['2026-11-30', '2026-12-28', '2027-01-25']);
    // fünfter Donnerstag: Okt 2026 (29.), Dez 2026 (31.), Apr 2027 (29.)
    expect(seriesDates(rule({ freq: 'monthly', interval: 1, monthMode: 'weekday', nth: 5, weekday: 4 }, '2026-10-01'), { limit: 3 })).toEqual(['2026-10-29', '2026-12-31', '2027-04-29']);
  });

  it('Monatsende: Anker bleibt, „Monat auslassen“ und „letzter Tag“', () => {
    expect(seriesDates(rule({ freq: 'monthly', interval: 1, day: 31, missingDay: 'last' }, '2027-01-31'), { limit: 4 })).toEqual(['2027-01-31', '2027-02-28', '2027-03-31', '2027-04-30']);
    expect(seriesDates(rule({ freq: 'monthly', interval: 1, day: 31, missingDay: 'skip' }, '2027-01-31'), { limit: 3 })).toEqual(['2027-01-31', '2027-03-31', '2027-05-31']);
    expect(seriesDates(rule({ freq: 'monthly', interval: 1, day: -1 }, '2027-01-01'), { limit: 2 })).toEqual(['2027-01-31', '2027-02-28']);
  });

  it('Schaltjahr: 29.02. bleibt Anker', () => {
    const r = rule({ freq: 'yearly', interval: 1, month: 2, day: 29, missingDay: 'last' }, '2028-02-29');
    expect(seriesDates(r, { limit: 5 })).toEqual(['2028-02-29', '2029-02-28', '2030-02-28', '2031-02-28', '2032-02-29']);
    expect(seriesDates({ ...r, pattern: { ...r.pattern, missingDay: 'skip' } }, { limit: 2 })).toEqual(['2028-02-29', '2032-02-29']);
  });

  it('wöchentlich an mehreren Tagen; Ende nach Datum und Anzahl; Ausnahmen', () => {
    const r = rule({ freq: 'weekly', interval: 1, weekdays: [4, 1] }, '2026-11-04');
    expect(seriesDates(r, { limit: 4 })).toEqual(['2026-11-05', '2026-11-09', '2026-11-12', '2026-11-16']);
    expect(seriesDates({ ...r, end: { type: 'count', count: 3 } }, { limit: 10 })).toEqual(['2026-11-05', '2026-11-09', '2026-11-12']);
    expect(seriesDates({ ...r, end: { type: 'until', date: '2026-11-12' } }, { limit: 10 })).toEqual(['2026-11-05', '2026-11-09', '2026-11-12']);
    // Ausgelassene Termine zählen bei „Anzahl“ mit
    expect(seriesDates({ ...r, end: { type: 'count', count: 3 }, skips: ['2026-11-09'] }, { limit: 10 })).toEqual(['2026-11-05', '2026-11-12']);
    expect(seriesDates(r, { after: '2026-11-09', limit: 1 })).toEqual(['2026-11-12']);
  });

  it('Sommerzeit: Uhrzeit bleibt Ortszeit; Lücke rückt vor', () => {
    const r = rule({ freq: 'daily', interval: 1 }, '2026-10-24', { time: '09:00', startOffsetDays: 1 });
    expect(occurrenceDates(r, '2026-10-24', 'Europe/Berlin').due.iso).toBe('2026-10-24T07:00:00.000Z');
    expect(occurrenceDates(r, '2026-10-26', 'Europe/Berlin').due.iso).toBe('2026-10-26T08:00:00.000Z');
    expect(occurrenceDates(r, '2026-10-26', 'Europe/Berlin').start?.iso).toBe('2026-10-25T08:00:00.000Z');
    // 29.03.2026 02:30 gibt es nicht → 03:30 Sommerzeit
    expect(occurrenceDates({ ...r, time: '02:30' }, '2026-03-29', 'Europe/Berlin').due.iso).toBe('2026-03-29T01:30:00.000Z');
    expect(occurrenceDates({ ...r, time: null }, '2026-03-29', 'Europe/Berlin').due).toEqual({ iso: '2026-03-29T00:00:00.000Z', hasTime: false });
  });

  it('nach Erledigung, Prüfungen, Übergang aus der alten Wiederholung', () => {
    expect(afterCompletionDate({ freq: 'daily', interval: 14 }, '2026-10-22')).toBe('2026-11-05');
    expect(afterCompletionDate({ freq: 'monthly', interval: 1 }, '2027-01-31')).toBe('2027-02-28');
    expect(seriesProblems(rule({ freq: 'weekly', interval: 1, weekdays: [] }, '2026-11-01'))).toContain('Wähle mindestens einen Wochentag.');
    expect(seriesProblems(rule({ freq: 'daily', interval: 1 }, '2026-11-01', { end: { type: 'until', date: '2026-10-01' } }))).toContain('Das Ende liegt vor dem ersten Termin.');
    const old = seriesFromRecurrence({ freq: 'monthly', interval: 1, basis: 'due', anchorDay: 31 }, '2027-02-28', null, '2026-10-22');
    expect(old.mode).toBe('calendarAfterCompletion');
    expect(seriesDates(old, { after: '2027-02-28', limit: 1 })).toEqual(['2027-03-31']);
    expect(seriesFromRecurrence({ freq: 'weekly', interval: 1, basis: 'completion' }, null, null, '2026-10-22').mode).toBe('afterCompletion');
    expect(describeSeries({ ...old, mode: 'afterCompletion', pattern: { freq: 'daily', interval: 14 } })).toBe('14 Tage nach Erledigung');
  });
});

describe('0.76 (S02): Vorschau „Abstand nach Erledigung“ = erzeugte Karte', () => {
  const base = { pattern: { freq: 'daily' as const, interval: 1 } };
  it('Freitag + 1 Tag, Wochenende auf den Arbeitstag danach → Montag, mit Grund', () => {
    expect(afterCompletionNext({ ...base, adjust: { weekends: true, holidays: null, mode: 'after' } }, '2026-10-23')).toEqual({ key: '2026-10-24', day: '2026-10-26', reason: 'Samstag' });
  });
  it('Feiertag + Verschiebung davor; ohne Feiertagsregion zählt der Feiertag nicht', () => {
    // Do 24.12.2026 + 1 = Fr 25.12. (1. Weihnachtstag) → davor: Do 24.12.
    expect(afterCompletionNext({ ...base, adjust: { weekends: true, holidays: 'DE-BW', mode: 'before' } }, '2026-12-24')).toEqual({ key: '2026-12-25', day: '2026-12-24', reason: '1. Weihnachtstag' });
    expect(afterCompletionNext({ ...base, adjust: { weekends: true, holidays: null, mode: 'after' } }, '2026-12-24')).toEqual({ key: '2026-12-25', day: '2026-12-25', reason: null });
  });
  it('ohne Verschiebung', () => {
    expect(afterCompletionNext({ pattern: { freq: 'weekly', interval: 2 } }, '2026-10-23')).toEqual({ key: '2026-11-06', day: '2026-11-06', reason: null });
  });
});

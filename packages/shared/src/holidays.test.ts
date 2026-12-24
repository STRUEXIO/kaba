import { describe, expect, it } from 'vitest';
import { addWorkdays, easterSunday, holidayName, holidaysOf, nearestWorkday, nonWorkingReason } from './holidays.js';
import { adjustedDay, describeSeries, occurrenceDates, seriesDates, seriesProblems, type SeriesRule } from './series.js';
import { DEFAULT_SERIES_COPY } from './series.js';

describe('0.69: Feiertage', () => {
  it('Ostern und bewegliche Feiertage', () => {
    expect(easterSunday(2026)).toBe('2026-04-05');
    expect(easterSunday(2027)).toBe('2027-03-28');
    expect(easterSunday(2030)).toBe('2030-04-21');
    expect(holidayName('2026-04-03', 'DE')).toBe('Karfreitag');
    expect(holidayName('2026-05-14', 'DE')).toBe('Christi Himmelfahrt');
    expect(holidayName('2026-05-25', 'DE')).toBe('Pfingstmontag');
    expect(holidayName('2026-06-04', 'DE-BW')).toBe('Fronleichnam');
    expect(holidayName('2026-06-04', 'DE-BE')).toBeNull();
  });
  it('Länder: BW mit Dreikönig und Allerheiligen, Reformationstag im Norden, Buß- und Bettag nur Sachsen', () => {
    const bw = holidaysOf(2026, 'DE-BW');
    expect(bw.get('2026-01-06')).toBe('Heilige Drei Könige');
    expect(bw.get('2026-11-01')).toBe('Allerheiligen');
    expect(bw.has('2026-10-31')).toBe(false);
    expect(holidayName('2026-10-31', 'DE-NI')).toBe('Reformationstag');
    expect(holidayName('2026-11-18', 'DE-SN')).toBe('Buß- und Bettag');
    expect(holidayName('2027-11-17', 'DE-SN')).toBe('Buß- und Bettag');
    expect(holidayName('2026-03-08', 'DE-BE')).toBe('Internationaler Frauentag');
    expect(holidayName('2022-03-08', 'DE-MV')).toBeNull();
    expect(holidayName('2026-01-06', 'DE')).toBeNull();
    expect(holidaysOf(2026, 'DE').size).toBe(9);
  });
  it('Arbeitstage', () => {
    const r = { weekends: true, holidays: 'DE-BW' as const };
    expect(nonWorkingReason('2026-10-24', r)).toBe('Samstag');
    expect(nearestWorkday('2026-12-25', r, 1)).toBe('2026-12-28');
    expect(nearestWorkday('2026-12-26', r, -1)).toBe('2026-12-24');
    // Do 24.12. + 2 Arbeitstage: 25./26. Feiertage, 27. Sonntag → Di 29.12.
    expect(addWorkdays('2026-12-24', 2, r)).toBe('2026-12-29');
    expect(addWorkdays('2026-06-05', -1, r)).toBe('2026-06-03');
  });
});

describe('0.69: Serien verschieben Wochenenden und Feiertage', () => {
  const base: SeriesRule = {
    v: 1,
    mode: 'calendar',
    pattern: { freq: 'monthly', interval: 1, monthMode: 'day', day: 1, missingDay: 'last' },
    start: '2026-11-01',
    time: '09:00',
    startOffsetDays: null,
    startTime: 'due',
    end: { type: 'never' },
    skips: [],
    leadDays: 7,
    catchUp: 'skip',
    targetColumnId: null,
    copy: DEFAULT_SERIES_COPY,
  };
  it('Monatserster: Allerheiligen (So) → Montag danach, 1. Januar → Freitag davor', () => {
    const after = { ...base, adjust: { weekends: true, holidays: 'DE-BW' as const, mode: 'after' as const } };
    expect(seriesDates(after, { limit: 3 })).toEqual(['2026-11-01', '2026-12-01', '2027-01-01']);
    expect(adjustedDay(after, '2026-11-01')).toBe('2026-11-02');
    expect(adjustedDay(after, '2027-01-01')).toBe('2027-01-04');
    const before = { ...after, adjust: { ...after.adjust, mode: 'before' as const } };
    expect(adjustedDay(before, '2027-01-01')).toBe('2026-12-31');
    expect(occurrenceDates(before, '2027-01-01', 'Europe/Berlin').due.iso).toBe('2026-12-31T08:00:00.000Z');
    expect(describeSeries(after)).toContain('an Wochenenden und Feiertagen (Baden-Württemberg) auf den Arbeitstag danach');
  });
  it('Auslassen: solche Termine entfallen, Anzahl zählt sie mit', () => {
    const skip = { ...base, end: { type: 'count' as const, count: 3 }, adjust: { weekends: true, holidays: null, mode: 'skip' as const } };
    expect(seriesDates(skip, { limit: 5 })).toEqual(['2026-12-01', '2027-01-01']); // 1.11. ist Sonntag
    expect(seriesDates(skip, { limit: 5, includeSkipped: true })).toEqual(['2026-11-01', '2026-12-01', '2027-01-01']);
    expect(seriesProblems({ ...skip, mode: 'afterCompletion' })).toContain('Bei „Abstand nach Erledigung“ lässt sich ein Termin nur verschieben, nicht auslassen.');
  });
});

import { afterAll, describe, expect, it } from 'vitest';
import { allDayIso, calendarDate, formatStart, fromDateInputs, moveToDate, parseTimeInput, shiftStartWithDue, startAfterDue, timeOf } from './dates.js';
import { cardBar } from './timeline.js';

const prevTz = process.env.TZ;
afterAll(() => {
  process.env.TZ = prevTz;
});

describe('Uhrzeit-Eingabe (24 h)', () => {
  it('liest übliche Schreibweisen', () => {
    expect(parseTimeInput('9')).toBe('09:00');
    expect(parseTimeInput('930')).toBe('09:30');
    expect(parseTimeInput('09:30')).toBe('09:30');
    expect(parseTimeInput('9.3')).toBe('09:30');
    expect(parseTimeInput('17,45')).toBe('17:45');
    expect(parseTimeInput('2359')).toBe('23:59');
    expect(parseTimeInput('14 Uhr')).toBe('14:00');
  });
  it('00:00 ist gültig', () => {
    expect(parseTimeInput('0:00')).toBe('00:00');
    expect(parseTimeInput('0000')).toBe('00:00');
    expect(parseTimeInput('0')).toBe('00:00');
  });
  it('lehnt Ungültiges ab', () => {
    for (const v of ['24:00', '12:60', 'ab', '', '1:2:3', '12345', '7pm']) expect(parseTimeInput(v)).toBeNull();
  });
});

for (const tz of ['Europe/Berlin', 'America/New_York', 'Asia/Kolkata']) {
  describe(`Start mit Uhrzeit in ${tz}`, () => {
    it('Zeitpunkt bleibt beim Hin- und Rückweg erhalten, auch 00:00', () => {
      process.env.TZ = tz;
      const iso = fromDateInputs('2026-11-02', '00:00')!;
      // Zeitzone wirkt wirklich (UTC-Wert hängt davon ab)
      expect(iso).toBe({ 'Europe/Berlin': '2026-11-01T23:00:00.000Z', 'America/New_York': '2026-11-02T05:00:00.000Z', 'Asia/Kolkata': '2026-11-01T18:30:00.000Z' }[tz]);
      expect(timeOf(iso)).toBe('00:00');
      expect(calendarDate(iso, true)).toBe('2026-11-02');
      expect(cardBar({ startAt: iso, startHasTime: true, dueAt: allDayIso('2026-11-05'), dueHasTime: false })).toEqual({ start: '2026-11-02', end: '2026-11-05' });
    });
    it('Sommerzeit-Umstellung: lokale Uhrzeit bleibt beim Verschieben', () => {
      process.env.TZ = tz;
      // In Berlin endet die Sommerzeit am 25.10.2026, in New York am 1.11.2026
      const before = fromDateInputs('2026-10-20', '09:30')!;
      for (const target of ['2026-10-26', '2026-11-02', '2026-03-30']) {
        const moved = moveToDate(before, true, target);
        expect(timeOf(moved)).toBe('09:30');
        expect(calendarDate(moved, true)).toBe(target);
      }
    });
    it('Start nach Frist: Zeitpunkte oder Kalendertage', () => {
      process.env.TZ = tz;
      const s = fromDateInputs('2026-10-25', '14:00')!;
      expect(startAfterDue(s, true, fromDateInputs('2026-10-25', '13:00'), true)).toBe(true);
      expect(startAfterDue(s, true, fromDateInputs('2026-10-25', '14:00'), true)).toBe(false);
      // Frist ganztägig am selben Tag: gültig
      expect(startAfterDue(s, true, allDayIso('2026-10-25'), false)).toBe(false);
      expect(startAfterDue(s, true, allDayIso('2026-10-24'), false)).toBe(true);
      // Start ganztägig, Frist mit Uhrzeit am selben Tag: gültig
      expect(startAfterDue(allDayIso('2026-10-25'), false, fromDateInputs('2026-10-25', '00:00'), true)).toBe(false);
      expect(startAfterDue(allDayIso('2026-10-26'), false, fromDateInputs('2026-10-25', '23:59'), true)).toBe(true);
      expect(startAfterDue(null, false, allDayIso('2026-10-01'), false)).toBe(false);
    });
    it('Frist verschieben nimmt den Start mit', () => {
      process.env.TZ = tz;
      const card = { startAt: fromDateInputs('2026-10-20', '08:00'), startHasTime: true, dueAt: allDayIso('2026-10-22'), dueHasTime: false };
      // Frist zwei Tage früher als der Start → Start rückt um dieselben Tage
      const next = shiftStartWithDue(card, allDayIso('2026-10-12'), false)!;
      expect(next.startHasTime).toBe(true);
      expect(calendarDate(next.startAt, true)).toBe('2026-10-10');
      expect(timeOf(next.startAt)).toBe('08:00');
      // Frist später: Start bleibt
      expect(shiftStartWithDue(card, allDayIso('2026-10-30'), false)).toBeUndefined();
      // Gleicher Tag, Frist früher am Tag: Start ganztägig auf den Fristtag
      const sameDay = shiftStartWithDue({ ...card, dueAt: fromDateInputs('2026-10-20', '18:00'), dueHasTime: true }, fromDateInputs('2026-10-20', '07:00'), true);
      expect(sameDay).toEqual({ startAt: allDayIso('2026-10-20'), startHasTime: false });
    });
  });
}

describe('Prüfung am Server (ohne Zeitzone)', () => {
  it('gemischte Termine nur ablehnen, wenn sie überall ungültig sind', async () => {
    const { startAfterDueAnyZone } = await import('./dates.js');
    // 23:30 in New York am 24.10. = 25.10. 03:30 UTC; Frist ganztägig 24.10. → gültig
    expect(startAfterDueAnyZone('2026-10-25T03:30:00.000Z', true, allDayIso('2026-10-24'), false)).toBe(false);
    expect(startAfterDueAnyZone('2026-10-26T13:00:00.000Z', true, allDayIso('2026-10-24'), false)).toBe(true);
    expect(startAfterDueAnyZone(allDayIso('2026-10-25'), false, '2026-10-24T22:30:00.000Z', true)).toBe(false);
    expect(startAfterDueAnyZone(allDayIso('2026-10-27'), false, '2026-10-24T22:30:00.000Z', true)).toBe(true);
    expect(startAfterDueAnyZone(allDayIso('2026-10-25'), false, allDayIso('2026-10-24'), false)).toBe(true);
    expect(startAfterDueAnyZone('2026-10-24T10:00:00.000Z', true, '2026-10-24T09:00:00.000Z', true)).toBe(true);
  });
});

describe('Anzeige', () => {
  it('ganztägig ohne Uhrzeit, sonst mit', () => {
    // Die Formatierer entstehen beim Laden mit der Zeitzone des Prozesses – hier nicht umstellen
    if (prevTz === undefined) delete process.env.TZ;
    else process.env.TZ = prevTz;
    expect(formatStart(allDayIso('2026-11-03'), false)).toBe('3. Nov.');
    expect(formatStart(fromDateInputs('2026-11-03', '07:05')!, true)).toBe('3. Nov., 07:05');
  });
});

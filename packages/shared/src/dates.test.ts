import { describe, expect, it } from 'vitest';
import { allDayIso, calendarDate, dueState, formatDue, fromDateInputs, moveToDate } from './dates';

// Diese Tests laufen in verschiedenen Zeitzonen (siehe test:tz) und müssen überall dasselbe Datum zeigen
describe(`Ganztägige Fristen (R06) – TZ=${process.env.TZ ?? 'lokal'}`, () => {
  it('Datum ohne Uhrzeit bleibt das gewählte Kalenderdatum', () => {
    const iso = fromDateInputs('2026-10-20', null)!;
    expect(iso).toBe('2026-10-20T00:00:00.000Z');
    expect(calendarDate(iso, false)).toBe('2026-10-20');
    expect(formatDue(iso, false)).toBe('20. Okt.');
  });

  it('Zustand bezieht sich auf das Tagesende beim Betrachter', () => {
    const iso = allDayIso('2026-10-20');
    expect(dueState(iso, false, null, new Date(2026, 9, 20, 9, 0))).toBe('soon');
    expect(dueState(iso, false, null, new Date(2026, 9, 20, 23, 30))).toBe('soon');
    expect(dueState(iso, false, null, new Date(2026, 9, 21, 0, 1))).toBe('overdue');
    expect(dueState(iso, false, null, new Date(2026, 9, 18, 12, 0))).toBe('later');
  });

  it('Verschieben auf einen Tag behält die Uhrzeit nur bei Terminen mit Uhrzeit', () => {
    expect(moveToDate(allDayIso('2026-10-20'), false, '2026-10-24')).toBe('2026-10-24T00:00:00.000Z');
    const timed = new Date(2026, 9, 20, 14, 30).toISOString();
    const moved = new Date(moveToDate(timed, true, '2026-10-24'));
    expect([moved.getDate(), moved.getHours(), moved.getMinutes()]).toEqual([24, 14, 30]);
    expect(calendarDate(moveToDate(timed, true, '2026-10-24'), true)).toBe('2026-10-24');
  });
});

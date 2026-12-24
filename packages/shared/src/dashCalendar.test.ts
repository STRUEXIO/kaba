import { describe, expect, it } from 'vitest';
import { allDayIso } from './dates.js';
import { atLocal, calendarEvents, calendarPeriod, cardEvents, layoutDay, layoutWeek, rescheduleEvent, shiftPeriod, weekdayOf } from './dashCalendar.js';

it('zeichnet einen an Mitternacht abgeschnittenen Zeitblock bis zum Tagesende', () => {
  const [slot] = layoutDay([{ startTime: atLocal('2026-11-04', '22:00'), endTime: atLocal('2026-11-05', '00:00') }]);
  expect(slot?.top).toBe(22 * 60);
  expect(slot?.end).toBe(24 * 60);
});

const card = (o: Partial<{ startAt: string | null; startHasTime: boolean; dueAt: string | null; dueHasTime: boolean }> = {}) => ({
  startAt: null,
  startHasTime: false,
  dueAt: null,
  dueHasTime: false,
  ...o,
});

describe('Kalenderbaustein (0.87)', () => {
  it('Zeiträume beginnen montags; Monat als ganze Wochen; Arbeitswoche ohne Wochenende', () => {
    expect(weekdayOf('2026-10-26')).toBe(0);
    const w = calendarPeriod('week', '2026-10-29');
    expect([w.from, w.to, w.days.length]).toEqual(['2026-10-26', '2026-11-01', 7]);
    const ww = calendarPeriod('workweek', '2026-11-01');
    expect([ww.from, ww.to, ww.days]).toEqual(['2026-10-26', '2026-10-30', ['2026-10-26', '2026-10-27', '2026-10-28', '2026-10-29', '2026-10-30']]);
    const m = calendarPeriod('month', '2026-10-15');
    expect([m.from, m.to, m.days.length % 7, m.month]).toEqual(['2026-09-28', '2026-11-01', 0, '2026-10']);
    expect(calendarPeriod('twoWeeks', '2026-10-27').days).toHaveLength(14);
    expect(shiftPeriod('month', '2026-12-20', 1)).toBe('2027-01-01');
    expect(shiftPeriod('month', '2026-01-31', -1)).toBe('2025-12-01');
    expect(shiftPeriod('week', '2026-10-29', -1)).toBe('2026-10-19');
    expect(shiftPeriod('twoWeeks', '2026-10-29', 1)).toBe('2026-11-09');
  });

  it('Einträge je Wahl: Frist, Start, Zeitraum, beides', () => {
    const c = card({ startAt: allDayIso('2026-10-26'), dueAt: allDayIso('2026-10-28') });
    expect(cardEvents(c, 'due').map((e) => [e.kind, e.startDay])).toEqual([['due', '2026-10-28']]);
    expect(cardEvents(c, 'start').map((e) => [e.kind, e.startDay])).toEqual([['start', '2026-10-26']]);
    expect(cardEvents(c, 'both').map((e) => e.kind)).toEqual(['start', 'due']);
    const span = cardEvents(c, 'span');
    expect(span).toHaveLength(1);
    expect([span[0]!.kind, span[0]!.startDay, span[0]!.endDay, span[0]!.timed]).toEqual(['span', '2026-10-26', '2026-10-28', false]);
    // nur Frist → Einzeltermin; Uhrzeit am selben Tag → Fläche
    expect(cardEvents(card({ dueAt: allDayIso('2026-10-28') }), 'span')[0]!.kind).toBe('due');
    const meeting = cardEvents(card({ startAt: atLocal('2026-10-27', '09:00'), startHasTime: true, dueAt: atLocal('2026-10-27', '10:30'), dueHasTime: true }), 'span')[0]!;
    expect([meeting.kind, meeting.timed]).toEqual(['span', true]);
    // Zeitraum mit falscher Reihenfolge wird nicht verschmolzen
    expect(cardEvents(card({ startAt: allDayIso('2026-10-29'), dueAt: allDayIso('2026-10-28') }), 'span')).toHaveLength(2);
  });

  it('Auswahl nach Überschneidung mit dem Zeitraum', () => {
    const cards = [
      card({ dueAt: allDayIso('2026-10-25') }),
      card({ dueAt: allDayIso('2026-10-26') }),
      card({ startAt: allDayIso('2026-10-20'), dueAt: allDayIso('2026-11-03') }),
      card({ dueAt: allDayIso('2026-11-02') }),
    ];
    expect(calendarEvents(cards, 'span', '2026-10-26', '2026-11-01')).toHaveLength(2);
  });

  it('Wochenzeilen: mehrtägige Einträge in freie Zeilen, abgeschnitten an den Rändern', () => {
    const days = calendarPeriod('week', '2026-10-26').days;
    const ev = (s: string, e: string) => ({ startDay: s, endDay: e });
    const out = layoutWeek([ev('2026-10-20', '2026-10-27'), ev('2026-10-27', '2026-10-29'), ev('2026-10-28', '2026-10-28'), ev('2026-10-30', '2026-11-05')], days);
    expect(out.map((x) => [x.col, x.span, x.lane, x.cutStart, x.cutEnd])).toEqual([
      [0, 2, 0, true, false],
      [1, 3, 1, false, false],
      [2, 1, 0, false, false],
      [4, 3, 0, false, true],
    ]);
    // Arbeitswoche: Ende am Samstag → bis Freitag
    const ww = calendarPeriod('workweek', '2026-10-26').days;
    expect(layoutWeek([ev('2026-10-29', '2026-10-31')], ww).map((x) => [x.col, x.span])).toEqual([[3, 2]]);
    expect(layoutWeek([ev('2026-10-31', '2026-11-01')], ww)).toEqual([]);
  });

  it('Zeitraster: Mindestlänge, Überschneidungen nebeneinander', () => {
    const e = (s: string, end: string | null) => ({ startTime: atLocal('2026-10-27', s), endTime: end ? atLocal('2026-10-27', end) : null });
    const out = layoutDay([e('09:00', '10:30'), e('09:30', null), e('11:00', '11:10'), e('10:30', '11:00')]);
    expect(out.map((x) => [x.top, x.end, x.slot, x.slots])).toEqual([
      [540, 630, 0, 2],
      [570, 600, 1, 2],
      [630, 660, 0, 1],
      [660, 690, 0, 1],
    ]);
  });

  it('Umplanen: Frist nimmt Start mit, Start nimmt Frist mit, Zeitraum wandert als Ganzes', () => {
    const c = card({ startAt: allDayIso('2026-10-26'), dueAt: allDayIso('2026-10-27') });
    // Frist auf den 29. – Start bleibt (liegt davor)
    expect(rescheduleEvent(c, 'due', { day: '2026-10-29' })).toEqual({ dueAt: allDayIso('2026-10-29'), dueHasTime: false });
    // Frist vor den Start → Start rückt mit
    expect(rescheduleEvent(c, 'due', { day: '2026-10-20' })).toEqual({ dueAt: allDayIso('2026-10-20'), dueHasTime: false, startAt: allDayIso('2026-10-19'), startHasTime: false });
    // Start hinter die Frist → Frist rückt um dieselben Tage
    expect(rescheduleEvent(c, 'start', { day: '2026-10-30' })).toEqual({ startAt: allDayIso('2026-10-30'), startHasTime: false, dueAt: allDayIso('2026-10-31'), dueHasTime: false });
    expect(rescheduleEvent(c, 'span', { day: '2026-11-02' })).toEqual({ startAt: allDayIso('2026-11-02'), startHasTime: false, dueAt: allDayIso('2026-11-03'), dueHasTime: false });
    expect(rescheduleEvent(c, 'span', { day: '2026-10-26' })).toBeNull();
    // Auf eine Uhrzeit ziehen: Frist bekommt Uhrzeit
    expect(rescheduleEvent(card({ dueAt: allDayIso('2026-10-27') }), 'due', { day: '2026-10-28', time: '14:30' })).toEqual({ dueAt: atLocal('2026-10-28', '14:30'), dueHasTime: true });
    // Termin mit Uhrzeit: Dauer bleibt
    const m = card({ startAt: atLocal('2026-10-27', '09:00'), startHasTime: true, dueAt: atLocal('2026-10-27', '10:30'), dueHasTime: true });
    expect(rescheduleEvent(m, 'span', { day: '2026-10-28', time: '13:00' })).toEqual({ startAt: atLocal('2026-10-28', '13:00'), startHasTime: true, dueAt: atLocal('2026-10-28', '14:30'), dueHasTime: true });
    // Ohne Uhrzeit auf einen anderen Tag: Uhrzeiten bleiben
    expect(rescheduleEvent(m, 'span', { day: '2026-10-29' })).toEqual({ startAt: atLocal('2026-10-29', '09:00'), startHasTime: true, dueAt: atLocal('2026-10-29', '10:30'), dueHasTime: true });
    // Ganztägiger Tageszeitraum auf eine Uhrzeit → eine Stunde
    expect(rescheduleEvent(card({ startAt: allDayIso('2026-10-27'), dueAt: allDayIso('2026-10-27') }), 'span', { day: '2026-10-27', time: '08:00' })).toEqual({
      startAt: atLocal('2026-10-27', '08:00'),
      startHasTime: true,
      dueAt: atLocal('2026-10-27', '09:00'),
      dueHasTime: true,
    });
  });
});

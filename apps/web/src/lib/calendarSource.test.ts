import { describe, expect, it } from 'vitest';
import { addDays, cardDay, cardTime, daysBetween, resolveSource, sourceOptions } from './calendarSource';

const fields = [
  { id: 'f1', name: 'Drehtermin', type: 'date' as const },
  { id: 'f2', name: 'Ort', type: 'text' as const },
];
const card = {
  dueAt: '2031-03-17T00:00:00.000Z',
  dueHasTime: false,
  startAt: '2031-03-10T08:30:00.000Z',
  startHasTime: true,
  custom: { f1: '2031-03-12', f2: 'Halle' } as Record<string, unknown>,
};

describe('0.68: Kalender nach Frist, Start oder Datumsfeld', () => {
  it('Auswahl: Frist, Start und nur Datumsfelder', () => {
    expect(sourceOptions(fields).map((o) => o.label)).toEqual(['Frist', 'Start', 'Drehtermin']);
    expect(resolveSource('field:f1', fields).noun).toBe('„Drehtermin“');
    // gelöschtes Feld → wieder Frist
    expect(resolveSource('field:weg', fields).value).toBe('due');
    expect(resolveSource(null, fields).value).toBe('due');
  });
  it('Tag und Uhrzeit je Quelle', () => {
    expect(cardDay(card, 'due')).toBe('2031-03-17');
    expect(cardDay(card, 'field:f1')).toBe('2031-03-12');
    expect(cardDay(card, 'field:f2')).toBeNull();
    expect(cardDay({ ...card, startAt: null }, 'start')).toBeNull();
    expect(cardTime(card, 'start')).toBe(card.startAt);
    expect(cardTime(card, 'due')).toBeNull();
    expect(cardTime(card, 'field:f1')).toBeNull();
  });
  it('Kalenderrechnung über die Zeitumstellung', () => {
    expect(daysBetween('2026-10-20', '2026-10-30')).toBe(10);
    expect(addDays('2026-10-23', 14)).toBe('2026-11-06');
  });
});

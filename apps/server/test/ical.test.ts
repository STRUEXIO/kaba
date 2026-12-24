import { describe, expect, it } from 'vitest';
import { buildCalendar, escapeText, fold } from '../src/ical';

describe('iCal', () => {
  const ics = buildCalendar({
    name: 'Meine Fristen',
    now: new Date('2026-10-20T10:00:00Z'),
    events: [
      { uid: 'card-1@kaba', title: 'Bericht; Teil 1, final', dueAt: new Date('2026-10-24T00:00:00.000Z'), allDay: true, completed: false, updatedAt: new Date('2026-10-20T09:00:00Z'), description: 'Board: Akademie\nSpalte: Planung' },
      { uid: 'card-2@kaba', title: 'Call', dueAt: new Date('2026-10-21T13:30:00Z'), allDay: false, completed: true, updatedAt: new Date('2026-10-20T09:00:00Z') },
    ],
  });
  it('Grundgerüst mit CRLF', () => {
    expect(ics.startsWith('BEGIN:VCALENDAR\r\nVERSION:2.0\r\n')).toBe(true);
    expect(ics.endsWith('END:VCALENDAR\r\n')).toBe(true);
    expect(ics.split('\r\n').every((l) => !l.includes('\n'))).toBe(true);
  });
  it('ganztägig als DATE mit Ende am Folgetag', () => {
    expect(ics).toContain('DTSTART;VALUE=DATE:20261024\r\nDTEND;VALUE=DATE:20261025');
  });
  it('mit Uhrzeit in UTC, 30 Minuten', () => {
    expect(ics).toContain('DTSTART:20261021T133000Z\r\nDTEND:20261021T140000Z');
    expect(ics).toContain('SUMMARY:✓ Call');
  });
  it('Escaping', () => {
    expect(escapeText('a;b,c\\d\ne')).toBe(String.raw`a\;b\,c\\d\n` + 'e');
    expect(ics).toContain(String.raw`SUMMARY:Bericht\; Teil 1\, final`);
    expect(ics).toContain('DESCRIPTION:Board: Akademie\\nSpalte: Planung');
  });
  it('Falten nach 75 Oktetten, Umlaute bleiben ganz', () => {
    const line = 'SUMMARY:' + 'Ä'.repeat(60);
    const folded = fold(line);
    const parts = folded.split('\r\n ');
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) expect(new TextEncoder().encode(p).length).toBeLessThanOrEqual(75);
    expect(parts.join('')).toBe(line);
  });
});

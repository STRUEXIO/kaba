import { describe, expect, it } from 'vitest';
import { nextRepeat, offsetText, recipientsText, stageTime, triggerBase, zonedTime } from './reminders.js';

const TZ = 'Europe/Berlin';

describe('Erinnerungen: Zeitberechnung (Z02, P02)', () => {
  it('zonedTime: Sommer-, Winterzeit und Lücke der Umstellung', () => {
    expect(zonedTime('2026-07-01', '09:00', TZ).toISOString()).toBe('2026-07-01T07:00:00.000Z');
    expect(zonedTime('2026-12-01', '09:00', TZ).toISOString()).toBe('2026-12-01T08:00:00.000Z');
    expect(zonedTime('2026-12-01', '00:00', TZ).toISOString()).toBe('2026-11-30T23:00:00.000Z');
    // 02:30 gibt es am 28.3.2027 nicht → 03:30 Sommerzeit
    expect(zonedTime('2027-03-28', '02:30', TZ).toISOString()).toBe('2027-03-28T01:30:00.000Z');
    expect(zonedTime('2026-10-01', '09:00', 'America/New_York').toISOString()).toBe('2026-10-01T13:00:00.000Z');
  });

  it('Tagesfrist endet am Tagesende der Regel-Zeitzone; ganztägiger Start um 09:00', () => {
    expect(triggerBase('due', '2026-10-26T00:00:00.000Z', false, TZ).instant.toISOString()).toBe('2026-10-26T23:00:00.000Z');
    expect(triggerBase('start', '2026-10-26T00:00:00.000Z', false, TZ).instant.toISOString()).toBe('2026-10-26T08:00:00.000Z');
    // 00:00 mit Uhrzeit ist ein gültiger Zeitpunkt
    const b = triggerBase('due', '2026-10-25T22:00:00.000Z', true, 'UTC');
    expect(b.date).toBe('2026-10-25');
  });

  it('Dauer und Kalenderregel unterscheiden sich über die Zeitumstellung (25.10.2026)', () => {
    // Frist Sonntag 25.10. 10:00 Winterzeit = 09:00Z
    const base = triggerBase('due', '2026-10-25T09:00:00.000Z', true, TZ);
    const dur = stageTime({ mode: 'duration', minutes: -1440 }, base, TZ);
    const cal = stageTime({ mode: 'calendar', days: -1, time: '10:00' }, base, TZ);
    expect(dur.toISOString()).toBe('2026-10-24T09:00:00.000Z'); // 11:00 Sommerzeit
    expect(cal.toISOString()).toBe('2026-10-24T08:00:00.000Z'); // 10:00 Sommerzeit
    expect(stageTime({ mode: 'calendar', days: 1, time: '09:00' }, base, TZ).toISOString()).toBe('2026-10-26T08:00:00.000Z');
  });

  it('Wiederholung: Werktage, Höchstzahl und Enddatum (Z04)', () => {
    const fri = zonedTime('2026-10-23', '09:00', TZ);
    const rep = { kind: 'weekdays' as const, days: [1, 2, 3, 4, 5], time: '09:00', maxCount: 3 };
    expect(nextRepeat(rep, fri, 1, TZ)!.toISOString()).toBe(zonedTime('2026-10-26', '09:00', TZ).toISOString());
    expect(nextRepeat(rep, fri, 3, TZ)).not.toBeNull();
    expect(nextRepeat(rep, fri, 4, TZ)).toBeNull();
    expect(nextRepeat({ ...rep, until: '2026-10-25' }, fri, 1, TZ)).toBeNull();
    expect(nextRepeat({ kind: 'interval', minutes: 240, maxCount: 2 }, fri, 0, TZ)!.getTime() - fri.getTime()).toBe(4 * 3600_000);
  });

  it('Sätze für Liste und Vorschau', () => {
    expect(offsetText({ type: 'due' }, { mode: 'duration', minutes: -1440 })).toBe('24 Stunden vor Fälligkeit');
    expect(offsetText({ type: 'due' }, { mode: 'calendar', days: 1, time: '09:00' })).toBe('1 Kalendertag danach, 09:00 Uhr');
    expect(offsetText({ type: 'due' }, { mode: 'at' })).toBe('Bei Fälligkeit');
    expect(offsetText({ type: 'column', columnId: 'x' }, { mode: 'duration', minutes: 240 }, 'Prüfung')).toBe('4 Stunden nach Wechsel nach „Prüfung“');
    expect(recipientsText({ assignees: true, owner: true, users: ['u1'], groups: ['g1'] }, { users: { u1: 'Alex' }, groups: { g1: 'Projektleitung' } })).toBe(
      'An alle Zuständigen, Hauptverantwortliche, Gruppe „Projektleitung“ und Alex',
    );
    expect(recipientsText({ users: [], groups: ['weg'] })).toBe('An eine gelöschte Gruppe');
  });
});

describe('0.73: Erinnerung in Arbeitstagen', () => {
  const tz = 'Europe/Berlin';
  it('2 Arbeitstage vor einer Frist am Dienstag nach Ostern überspringen Wochenende und Ostermontag', () => {
    // Frist Di 30.03.2027; Ostermontag 29.03.2027 → 2 Arbeitstage davor = Mi 24.03. (Karfreitag 26.03. zählt nicht)
    const base = triggerBase('due', '2027-03-30T00:00:00.000Z', false, tz);
    const at = stageTime({ mode: 'workdays', days: -2, time: '09:00', holidays: 'DE-BW' }, base, tz);
    expect(at.toISOString()).toBe(zonedTime('2027-03-24', '09:00', tz).toISOString());
    // Ohne Feiertage nur Wochenende: Mo 29.03., Fr 26.03.
    const plain = stageTime({ mode: 'workdays', days: -2, time: '09:00' }, base, tz);
    expect(plain.toISOString()).toBe(zonedTime('2027-03-26', '09:00', tz).toISOString());
  });
  it('lesbarer Satz', () => {
    expect(offsetText({ type: 'due' }, { mode: 'workdays', days: -2, time: '09:00', holidays: 'DE-BW' })).toBe(
      '2 Arbeitstage davor, 09:00 Uhr (ohne Wochenenden und Feiertage in Baden-Württemberg)',
    );
    expect(offsetText({ type: 'start' }, { mode: 'workdays', days: 1, time: '08:00' })).toBe('1 Arbeitstag danach, 08:00 Uhr (ohne Wochenenden)');
  });
});

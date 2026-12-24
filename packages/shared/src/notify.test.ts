import { describe, expect, it } from 'vitest';
import { cardPath, inQuietHours, parseCardTab, localClock, notifyPrefsOf } from './notify';

const prefs = (q: Partial<{ enabled: boolean; from: string; to: string; weekend: boolean }>, tz: string | null = 'Europe/Berlin') => ({
  quiet: { enabled: true, from: '20:00', to: '07:00', weekend: false, ...q },
  timeZone: tz,
});

describe('Ruhezeiten', () => {
  // Di 20.10.2026: Berlin = UTC+2
  it.each([
    ['2026-10-20T17:59:00Z', false], // 19:59 Berlin
    ['2026-10-20T18:00:00Z', true], // 20:00
    ['2026-10-20T23:30:00Z', true], // 01:30
    ['2026-10-21T04:59:00Z', true], // 06:59
    ['2026-10-21T05:00:00Z', false], // 07:00
  ])('%s → %s', (iso, quiet) => expect(inQuietHours(prefs({}), new Date(iso), 'UTC')).toBe(quiet));

  it('Zeitzone der Person zählt', () => {
    // 20:30 in Berlin = 14:30 in New York
    expect(inQuietHours(prefs({}, 'America/New_York'), new Date('2026-10-20T18:30:00Z'), 'Europe/Berlin')).toBe(false);
    expect(inQuietHours(prefs({}, null), new Date('2026-10-20T18:30:00Z'), 'Europe/Berlin')).toBe(true);
  });

  it('Bereich am Tag (12–13 Uhr) und Wochenende', () => {
    expect(inQuietHours(prefs({ from: '12:00', to: '13:00' }), new Date('2026-10-20T10:30:00Z'), 'UTC')).toBe(true);
    expect(inQuietHours(prefs({ enabled: false, weekend: true }), new Date('2026-10-24T10:00:00Z'), 'UTC')).toBe(true); // Samstag
    expect(inQuietHours(prefs({ enabled: false, weekend: true }), new Date('2026-10-23T10:00:00Z'), 'UTC')).toBe(false);
  });

  it('Sommerzeitwechsel: 25.10.2026 02:30 Berlin liegt in 20–7', () => {
    expect(localClock(new Date('2026-10-25T01:30:00Z'), 'Europe/Berlin').minutes).toBe(2 * 60 + 30);
    expect(inQuietHours(prefs({}), new Date('2026-10-25T01:30:00Z'), 'UTC')).toBe(true);
  });

  it('Alte Einstellungen (nur email) werden ergänzt; ungültige Zeitzone verworfen', () => {
    const p = notifyPrefsOf({ email: { comment: true }, timeZone: 'Mars/Olympus' });
    expect(p.email.comment).toBe(true);
    expect(p.email.mentioned).toBe(true);
    expect(p.emailMode).toBe('bundle');
    expect(p.timeZone).toBeNull();
  });
  it('alte Links auf „Aktivität“ landen bei den Kommentaren', () => {
    expect(parseCardTab('aktivitaet')).toBe('kommentare');
    expect(parseCardTab('verlauf')).toBe('verlauf');
    expect(parseCardTab('unsinn')).toBe('uebersicht');
    expect(parseCardTab(null)).toBe('uebersicht');
  });
});

describe('cardPath', () => {
  it('Board, Karte und Kommentar', () => {
    expect(cardPath('b1')).toBe('/b/b1');
    expect(cardPath('b1', 'c1')).toBe('/b/b1?card=c1');
    expect(cardPath('b1', 'c1', 'k1')).toBe('/b/b1?card=c1&cardTab=kommentare&comment=k1');
  });
});

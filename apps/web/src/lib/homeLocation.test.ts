import { describe, expect, it } from 'vitest';
import { resolveHomeLocation } from './homeLocation';

const base = { explicit: null, legacyMine: false, startDashboardId: null, lastPlace: null };
describe('Persönlicher Einstieg', () => {
  it('behält Standard, gespeicherte Orte und die gewählte Startübersicht', () => {
    expect(resolveHomeLocation(base).loc.kind).toBe('alle');
    expect(resolveHomeLocation({ ...base, lastPlace: 'planung' }).loc.kind).toBe('planung');
    expect(resolveHomeLocation({ ...base, startDashboardId: 'dash' })).toEqual({ loc: { kind: 'uebersicht' }, startDash: 'dash' });
  });
  it.each(['planung', 'uebersicht'])('öffnet alle Boards statt ausgeblendetem letzten Ort %s', (lastPlace) => {
    expect(resolveHomeLocation({ ...base, lastPlace, prefs: { showPlanning: false, showOverview: false } }).loc.kind).toBe('alle');
  });
  it('überspringt eine ausgeblendete Startübersicht, ohne ihre Auswahl zu ändern', () => {
    const input = { ...base, startDashboardId: 'dash', lastPlace: 'favoriten', prefs: { showOverview: false } };
    expect(resolveHomeLocation(input)).toEqual({ loc: { kind: 'alle' }, startDash: null });
    expect(resolveHomeLocation({ ...input, prefs: { showOverview: true } }).startDash).toBe('dash');
  });
  it.each(['planung', 'uebersicht'])('erlaubt direkte Links zu ausgeblendetem Bereich %s', (explicit) => {
    expect(resolveHomeLocation({ ...base, explicit, startDashboardId: 'dash', prefs: { showOverview: false, showPlanning: false } })).toEqual({ loc: { kind: explicit }, startDash: null });
  });
  it('wertet beide Schalter unabhängig aus und erhält bestehende Kartenlinks', () => {
    expect(resolveHomeLocation({ ...base, lastPlace: 'planung', prefs: { showOverview: false } }).loc.kind).toBe('planung');
    expect(resolveHomeLocation({ ...base, startDashboardId: 'dash', prefs: { showPlanning: false } }).loc.kind).toBe('uebersicht');
    expect(resolveHomeLocation({ ...base, legacyMine: true, startDashboardId: 'dash' }).loc.kind).toBe('meine');
  });
});

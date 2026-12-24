import { describe, expect, it } from 'vitest';
import { configFromParams, configToParams, sameConfig } from './filter';
import { buildLanes, laneChange, laneKeyOf, NO_LANE } from './lanes';

const members = [
  { id: 'u2', name: 'Zoe', role: 'editor' as const },
  { id: 'u1', name: 'Anna', role: 'owner' as const },
  { id: 'u3', name: 'Viktor', role: 'viewer' as const },
];
const labels = [
  { id: 'l1', name: 'Kunde', color: 'blue' as const },
  { id: 'l2', name: 'Intern', color: 'green' as const },
];
const cards = [
  { ownerId: 'u2', priority: 3, labelIds: ['l2', 'l1'] },
  { ownerId: null, priority: 0, labelIds: [] },
];

describe('Zeilen', () => {
  it('Zeile je Karte', () => {
    expect(laneKeyOf(cards[0]!, 'owner', ['l1', 'l2'])).toBe('u2');
    expect(laneKeyOf(cards[1]!, 'owner', [])).toBe(NO_LANE);
    expect(laneKeyOf(cards[0]!, 'priority', [])).toBe('3');
    // erstes Label in Board-Reihenfolge, nicht in Karten-Reihenfolge
    expect(laneKeyOf(cards[0]!, 'label', ['l1', 'l2'])).toBe('l1');
  });
  it('nur belegte Zeilen, „ohne“ zuletzt', () => {
    expect(buildLanes('owner', { cards, members, labels }).map((l) => l.title)).toEqual(['Zoe', 'Ohne Hauptverantwortung']);
    expect(buildLanes('priority', { cards, members, labels }).map((l) => l.key)).toEqual(['3', '0']);
  });
  it('leere Zeilen auf Wunsch (ohne reine Betrachter)', () => {
    expect(buildLanes('owner', { cards, members, labels, emptyLanes: true }).map((l) => l.title)).toEqual(['Anna', 'Zoe', 'Ohne Hauptverantwortung']);
    expect(buildLanes('label', { cards, members, labels, emptyLanes: true }).map((l) => l.title)).toEqual(['Kunde', 'Intern', 'Ohne Label']);
  });
  it('Ziehen ändert die Eigenschaft', () => {
    expect(laneChange(cards[0]!, 'owner', 'u2', NO_LANE)).toEqual({ type: 'owner', ownerId: null });
    expect(laneChange(cards[0]!, 'priority', '3', '4')).toEqual({ type: 'priority', priority: 4 });
    expect(laneChange(cards[0]!, 'label', 'l1', 'l3')).toEqual({ type: 'labels', labelIds: ['l3', 'l2'] });
    expect(laneChange(cards[0]!, 'label', 'l1', NO_LANE)).toEqual({ type: 'labels', labelIds: [] });
    expect(laneChange(cards[0]!, 'owner', 'u2', 'u2')).toBeNull();
  });
  it('URL: aus = kein Parameter', () => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(configToParams({ filter: {}, sort: 'manual', density: 'standard', lanes: 'owner', emptyLanes: true }))) if (v) p.set(k, v);
    expect(p.toString()).toBe('lanes=owner&elanes=1');
    expect(configFromParams(p)).toMatchObject({ lanes: 'owner', emptyLanes: true });
    expect(configFromParams(new URLSearchParams('lanes=quatsch&elanes=1')).lanes).toBeUndefined();
    expect(sameConfig(configFromParams(new URLSearchParams('')), { filter: {}, sort: 'manual', density: 'standard' })).toBe(true);
  });
});

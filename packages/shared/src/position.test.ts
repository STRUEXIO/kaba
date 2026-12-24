import { describe, expect, it } from 'vitest';
import { byPosition, keyBetween, keysBetween, PositionCollisionError } from './position.js';
import { dueState } from './dates.js';

describe('position keys', () => {
  it('erzeugt sortierbare Schlüssel zwischen Nachbarn', () => {
    const a = keyBetween(null, null);
    const b = keyBetween(a, null);
    const mid = keyBetween(a, b);
    expect(a < mid && mid < b).toBe(true);
  });

  it('bleibt nach vielen Einfügungen am Anfang sortiert', () => {
    let first = keyBetween(null, null);
    const keys = [first];
    for (let i = 0; i < 200; i++) {
      first = keyBetween(null, first);
      keys.unshift(first);
    }
    const sorted = [...keys].sort();
    expect(sorted).toEqual(keys);
  });

  it('meldet Kollisionen statt falsch zu sortieren', () => {
    expect(() => keyBetween('a1', 'a1')).toThrow(PositionCollisionError);
  });

  it('verteilt n Schlüssel gleichmäßig', () => {
    const keys = keysBetween(null, null, 5);
    expect([...keys].sort()).toEqual(keys);
    expect(new Set(keys).size).toBe(5);
  });

  it('sortiert stabil bei gleicher Position', () => {
    const items = [
      { id: 'b', position: 'a0' },
      { id: 'a', position: 'a0' },
    ];
    expect(items.sort(byPosition).map((i) => i.id)).toEqual(['a', 'b']);
  });
});

describe('dueState', () => {
  const now = new Date('2026-10-20T12:00:00');
  it('Datum ohne Uhrzeit ist bis Tagesende nicht überfällig', () => {
    expect(dueState('2026-10-20T00:00:00.000Z', false, null, now)).toBe('soon');
  });
  it('erkennt überfällig', () => {
    expect(dueState('2026-10-19T00:00:00.000Z', false, null, now)).toBe('overdue');
  });
  it('erledigt hat Vorrang', () => {
    expect(dueState('2026-10-01T00:00:00Z', false, '2026-10-02T00:00:00Z', now)).toBe('done');
  });
});

import { normalizeFieldValue, FieldValueError } from './fields.js';
import type { CustomField } from './types.js';

describe('Feldwerte', () => {
  const f = (type: CustomField['type'], options: CustomField['options'] = []): CustomField => ({
    id: 'f', boardId: 'b', name: 'X', type, options, position: 'a0', showOnCard: false, pinned: false,
  });
  it('Zahl mit deutschem Komma', () => {
    expect(normalizeFieldValue(f('currency'), '1.234,567')).toBe(1234.57);
  });
  it('Link ohne Schema bekommt https', () => {
    expect(normalizeFieldValue(f('url'), 'example.org')).toBe('https://example.org/');
  });
  it('javascript:-Links werden abgelehnt', () => {
    expect(() => normalizeFieldValue(f('url'), 'javascript:alert(1)')).toThrow(FieldValueError);
  });
  it('Auswahl nur aus Optionen', () => {
    const o = [{ id: 'a', label: 'A', color: 'red' as const }];
    expect(normalizeFieldValue(f('select', o), 'a')).toBe('a');
    expect(() => normalizeFieldValue(f('select', o), 'z')).toThrow(FieldValueError);
  });
  it('leer löscht', () => {
    expect(normalizeFieldValue(f('text'), '')).toBeNull();
  });
});

import { nextOccurrence } from './types.js';

describe('Wiederholung', () => {
  it('monatlich am 31. landet auf Monatsende', () => {
    const d = nextOccurrence(new Date(2027, 0, 31, 9, 0), { freq: 'monthly', interval: 1, basis: 'due' });
    expect([d.getFullYear(), d.getMonth(), d.getDate(), d.getHours()]).toEqual([2027, 1, 28, 9]);
  });
  it('alle 2 Wochen', () => {
    const d = nextOccurrence(new Date(2026, 9, 20), { freq: 'weekly', interval: 2, basis: 'due' });
    expect(d.getDate()).toBe(3);
    expect(d.getMonth()).toBe(10);
  });
  it('R01: Ankertag bleibt nach gekürztem Monat erhalten', () => {
    const r = { freq: 'monthly' as const, interval: 1, basis: 'due' as const, anchorDay: 31 };
    const feb = nextOccurrence(new Date(2027, 0, 31), r);
    const mar = nextOccurrence(feb, r);
    const apr = nextOccurrence(mar, r);
    expect([feb, mar, apr].map((d) => `${d.getMonth() + 1}-${d.getDate()}`)).toEqual(['2-28', '3-31', '4-30']);
  });
  it('R01: 29.02. bleibt im nächsten Schaltjahr', () => {
    const r = { freq: 'yearly' as const, interval: 1, basis: 'due' as const, anchorDay: 29 };
    let d = new Date(2028, 1, 29);
    const seen: string[] = [];
    for (let i = 0; i < 4; i++) seen.push(`${(d = nextOccurrence(d, r)).getFullYear()}-${d.getDate()}`);
    expect(seen).toEqual(['2029-28', '2030-28', '2031-28', '2032-29']);
  });
  it('jährlich über Schaltjahr', () => {
    const d = nextOccurrence(new Date(2028, 1, 29), { freq: 'yearly', interval: 1, basis: 'due' });
    expect([d.getMonth(), d.getDate()]).toEqual([1, 28]);
  });
});

import { describe, expect, it } from 'vitest';
import { editableNumber, normalizeFieldValue, parseDecimal } from './fields';
import type { CustomField } from './types';

describe('parseDecimal (R05)', () => {
  it.each([
    ['12,50', 12.5],
    ['12.50', 12.5],
    ['12.5', 12.5],
    ['12.6', 12.6],
    ['0.5', 0.5],
    [',5', 0.5],
    ['1.234', 1234],
    ['1.234,56', 1234.56],
    ['1,234.56', 1234.56],
    ['1.234.567', 1234567],
    ['1,234,567', 1234567],
    ['-3,25', -3.25],
    ['12 345,6', 12345.6],
    ['99 €', 99],
    ['1234', 1234],
    ['0.123', 0.123],
  ])('%s → %s', (input, expected) => expect(parseDecimal(input)).toBe(expected));

  it.each(['', 'abc', '1.2.3', '1,2,3', '12,3.4', '1.23,4.5', '1,23.4,5', '--1', '1-2', '.', ','])('%s → ungültig', (input) =>
    expect(parseDecimal(input)).toBeNull(),
  );

  it('Darstellung im Editor lässt sich verlustfrei zurücklesen', () => {
    for (const n of [12.5, 12.6, 0.1, 1234.56, -7.25, 1000000, 3]) {
      expect(parseDecimal(editableNumber(n))).toBe(n);
      expect(parseDecimal(editableNumber(n, true))).toBe(Math.round(n * 100) / 100);
    }
  });

  it('Betragsfeld speichert 12,50 und 12.6 korrekt', () => {
    const f = { id: 'f', type: 'currency', options: [] } as unknown as CustomField;
    expect(normalizeFieldValue(f, '12,50')).toBe(12.5);
    expect(normalizeFieldValue(f, '12.6')).toBe(12.6);
    expect(() => normalizeFieldValue(f, '1.2.3')).toThrow();
  });
});

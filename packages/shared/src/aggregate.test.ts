import { describe, expect, it } from 'vitest';
import { aggregate, computeFormulas, formatAggregate, formatFieldFormula, formulaCycle, parseFieldFormula, sameMeasure } from './aggregate.js';
import { formatFieldValue } from './fields.js';
import { decimalCalc, roundDecimal as rd } from './forms.js';
import type { CustomField } from './types.js';

const fld = (id: string, type: CustomField['type'], config: CustomField['config'] = null, name = id): CustomField =>
  ({ id, boardId: 'b', name, type, options: [], position: 'a', showOnCard: false, pinned: false, config }) as CustomField;

describe('Summen, Einheiten, Formeln (0.82)', () => {
  it('Summe exakt dezimal, Durchschnitt, Anzahl; leer → nichts', () => {
    const plan = fld('p', 'currency', { aggregate: 'sum' });
    const r = aggregate(plan, [0.1, 0.2, null, '', 1000]);
    expect(r).toEqual({ kind: 'sum', value: 1000.3, n: 3 });
    expect(formatAggregate(plan, r)?.replace(/\s/g, ' ')).toBe('Σ 1.000,30 €');
    expect(formatAggregate(plan, aggregate(plan, [null, undefined]))).toBeNull();
    const std = fld('s', 'number', { aggregate: 'avg', unit: 'Std.', decimals: 1 });
    expect(formatAggregate(std, aggregate(std, [1, 2, 2]))).toBe('Ø 1,7 Std.');
    const ok = fld('c', 'checkbox', { aggregate: 'count' });
    expect(formatAggregate(ok, aggregate(ok, [true, null, true]))).toBe('2 angehakt');
    expect(aggregate(fld('t', 'text', { aggregate: 'sum' }), ['a'])).toBeNull();
  });
  it('Währung und Einheit in der Anzeige; nie gemischt', () => {
    const chf = fld('c', 'currency', { currency: 'CHF' });
    expect(formatFieldValue(chf, 12.5)?.replace(/\s/g, ' ')).toBe('12,50 CHF');
    expect(sameMeasure(chf, fld('e', 'currency'))).toBe(false);
    expect(sameMeasure(fld('a', 'number', { unit: 'km' }), fld('b', 'number', { unit: 'km' }))).toBe(true);
    expect(sameMeasure(fld('a', 'number', { unit: 'km' }), fld('b', 'number', { unit: 'Std.' }))).toBe(false);
  });
  it('Formeln: Namen ↔ IDs, Reihenfolge, fehlende Werte, Kreise', () => {
    const fields = [fld('n', 'currency', null, 'Netto'), fld('m', 'number', null, 'MwSt'), fld('b', 'formula', null, 'Brutto'), fld('x', 'text', null, 'Notiz')];
    const expr = parseFieldFormula('[Netto] * (1 + [MwSt] / 100)', fields, 'b');
    expect(formatFieldFormula(expr, fields)).toBe('[Netto] * (1 + [MwSt] / 100)');
    expect(() => parseFieldFormula('[Notiz] + 1', fields, 'b')).toThrow(/keine Zahl|kein Zahlenfeld/);
    fields[2] = fld('b', 'formula', { formula: { expr, result: 'currency' } }, 'Brutto');
    const d = fld('d', 'formula', { formula: { expr: parseFieldFormula('[Brutto] - [Netto]', fields, 'd'), result: 'currency' } }, 'Steuer');
    // Steuer hängt von Brutto ab – Reihenfolge egal
    expect(computeFormulas([d, ...fields], { n: 100, m: 19 })).toEqual({ d: 19, b: 119 });
    expect(computeFormulas([d, ...fields], { n: 100 })).toEqual({ d: null, b: null });
    expect(formulaCycle([...fields, d], 'b', parseFieldFormula('[Steuer] + 1', [...fields, d], 'b'))).toBe(true);
  });
});

/* ---------- 0.85: Prüfbericht 0.84.1 (N02, N04) ---------- */
describe('Rechnen und Runden (0.85)', () => {
  it('N02: exakt dezimal, kaufmännisch gerundet', () => {
    expect(rd(decimalCalc(2.01, '*', 0.5)!, 2)).toBe(1.01);
    expect(rd(decimalCalc(-2.01, '*', 0.5)!, 2)).toBe(-1.01);
    expect(decimalCalc(0.1, '+', 0.2)).toBe(0.3);
    expect(decimalCalc(1, '/', 0)).toBeNull();
    expect(rd(decimalCalc(123456789.12, '*', 3)!, 2)).toBe(370370367.36);
  });
  it('N04: Nachkommastellen nur Anzeige, Runden nur mit `round`', () => {
    const third = { id: 'b', name: 'Drittel', type: 'formula' as const, options: [], config: { decimals: 0, formula: { expr: { k: 'op' as const, op: '/' as const, a: { k: 'ref' as const, q: 'a' }, b: { k: 'num' as const, v: 3 } }, result: 'number' as const } } };
    const times = { id: 'c', name: 'Mal drei', type: 'formula' as const, options: [], config: { formula: { expr: { k: 'op' as const, op: '*' as const, a: { k: 'ref' as const, q: 'b' }, b: { k: 'num' as const, v: 3 } }, result: 'number' as const } } };
    const a = { id: 'a', name: 'Teile', type: 'number' as const, options: [], config: null };
    expect(computeFormulas([a, third, times], { a: 1 })).toEqual({ b: 0.3333333333, c: 0.9999999999 });
    const rounded = { ...third, config: { ...third.config, formula: { ...third.config.formula, round: 0 } } };
    expect(computeFormulas([a, rounded, times], { a: 1 })).toEqual({ b: 0, c: 0 });
  });
});

describe('Warum ist eine Formel leer? (0.86)', () => {
  const plan = { id: 'p', name: 'Plan', type: 'currency' as const, options: [], config: null };
  const ist = { id: 'i', name: 'Ist', type: 'currency' as const, options: [], config: null };
  const quote = { id: 'q', name: 'Quote', type: 'formula' as const, options: [], config: { formula: { expr: { k: 'op' as const, op: '/' as const, a: { k: 'ref' as const, q: 'i' }, b: { k: 'ref' as const, q: 'p' } }, result: 'number' as const } } };
  it('fehlender Wert, Division durch 0, kein Befund bei Ergebnis', async () => {
    const { formulaGap, formulaGapText } = await import('./aggregate.js');
    expect(formulaGapText(formulaGap([plan, ist, quote], { p: 100 }, 'q'))).toBe('Noch leer – es fehlt „Ist“');
    expect(formulaGapText(formulaGap([plan, ist, quote], { p: 0, i: 5 }, 'q'))).toBe('Rechenfehler: Division durch 0');
    expect(formulaGap([plan, ist, quote], { p: 2, i: 5 }, 'q')).toBeNull();
  });
});

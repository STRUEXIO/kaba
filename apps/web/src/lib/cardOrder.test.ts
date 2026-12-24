import { describe, expect, it } from 'vitest';
import type { CardSummary, Column } from '@kaba/shared';
import { boardOrder, stepsIn } from './cardOrder';

const col = (id: string) => ({ id }) as Column;
const card = (id: string, columnId: string, position: string, priority = 0) => ({ id, columnId, position, priority, title: id }) as CardSummary;
const cards = [card('c', 'B', 'a0'), card('b', 'A', 'a1', 4), card('a', 'A', 'a0'), card('d', 'B', 'a1', 4)];

describe('Blättern durch Karten (0.107)', () => {
  it('Spalte für Spalte in der angezeigten Reihenfolge', () => {
    expect(boardOrder([col('A'), col('B')], cards, 'manual')).toEqual(['a', 'b', 'c', 'd']);
    expect(boardOrder([col('B'), col('A')], cards, undefined)).toEqual(['c', 'd', 'a', 'b']);
  });
  it('mit Zeilen: erst die ganze Zeile', () => {
    const lanes = { list: [{ key: '4' }, { key: '0' }], keyOf: (c: CardSummary) => String(c.priority) };
    expect(boardOrder([col('A'), col('B')], cards, 'manual', lanes)).toEqual(['b', 'd', 'a', 'c']);
  });
  it('Nachbarn, Ränder und verschwundene Karten', () => {
    const all = () => true;
    expect(stepsIn(['a', 'b', 'c'], 'a', all)).toEqual({ position: 1, total: 3, prev: null, next: 'b' });
    expect(stepsIn(['a', 'b', 'c'], 'c', all)).toEqual({ position: 3, total: 3, prev: 'b', next: null });
    // b wurde archiviert: a → c; die offene Karte selbst bleibt in der Liste, auch wenn sie gerade verschwindet
    expect(stepsIn(['a', 'b', 'c'], 'a', (id) => id !== 'b')).toEqual({ position: 1, total: 2, prev: null, next: 'c' });
    expect(stepsIn(['a', 'b', 'c'], 'b', (id) => id !== 'b')).toEqual({ position: 2, total: 3, prev: 'a', next: 'c' });
    expect(stepsIn(['a'], 'a', all)).toBeNull();
    expect(stepsIn(['a', 'b'], 'x', all)).toBeNull();
  });
});

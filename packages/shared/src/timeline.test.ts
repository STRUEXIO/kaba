import { describe, expect, it } from 'vitest';
import { addDays, cardBar, daysBetween, dependencyConflicts, openBlockers } from './timeline';
import type { CardSummary } from './types';

const card = (p: Partial<CardSummary>): CardSummary => ({ id: 'x', startAt: null, dueAt: null, dueHasTime: false, completedAt: null, dependsOn: [], ...p }) as CardSummary;

describe('Zeitleiste', () => {
  it('Tage rechnen über Monats- und Sommerzeitgrenzen', () => {
    expect(addDays('2026-03-28', 2)).toBe('2026-03-30');
    expect(addDays('2026-10-31', 1)).toBe('2026-11-01');
    expect(daysBetween('2026-10-20', '2026-11-03')).toBe(14);
  });
  it('Balken aus Start und Frist', () => {
    expect(cardBar(card({}))).toBeNull();
    expect(cardBar(card({ dueAt: '2026-10-24T00:00:00.000Z' }))).toEqual({ start: '2026-10-24', end: '2026-10-24' });
    expect(cardBar(card({ startAt: '2026-10-20T00:00:00.000Z', dueAt: '2026-10-24T00:00:00.000Z' }))).toEqual({ start: '2026-10-20', end: '2026-10-24' });
    // vertauscht → trotzdem sinnvoll
    expect(cardBar(card({ startAt: '2026-10-28T00:00:00.000Z', dueAt: '2026-10-24T00:00:00.000Z' }))).toEqual({ start: '2026-10-24', end: '2026-10-28' });
  });
  it('Konflikte nur mit offenen Vorgängern', () => {
    const a = card({ id: 'a', startAt: '2026-10-20T00:00:00.000Z', dueAt: '2026-10-24T00:00:00.000Z' });
    const b = card({ id: 'b', startAt: '2026-10-23T00:00:00.000Z', dueAt: '2026-10-30T00:00:00.000Z', dependsOn: ['a'] });
    const c = card({ id: 'c', startAt: '2026-10-25T00:00:00.000Z', dependsOn: ['a'] });
    expect(dependencyConflicts([a, b, c])).toEqual([{ cardId: 'b', blockerId: 'a', blockerEnd: '2026-10-24', start: '2026-10-23' }]);
    expect(dependencyConflicts([{ ...a, completedAt: '2026-10-21T00:00:00Z' }, b])).toEqual([]);
    expect(openBlockers(b, new Map([[a.id, a]])).map((x) => x.id)).toEqual(['a']);
  });
});

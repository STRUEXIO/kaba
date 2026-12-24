import { describe, expect, it } from 'vitest';
import { applyIdChange, hasPendingIds, queueIdChange, withPendingIds } from './cardIdOps';

describe('L01: geordnete Label-Änderungen je Karte', () => {
  it('sendet nacheinander, ältere Antwort setzt neueren Klick nicht zurück', async () => {
    const order: string[] = [];
    let release!: () => void;
    const first = queueIdChange('k', 'labels', { add: ['a'], remove: [] }, () => new Promise<void>((r) => (release = () => (order.push('a'), r()))));
    const second = queueIdChange('k', 'labels', { add: [], remove: ['a'] }, async () => void order.push('-a'));
    // Server meldet nach der ersten Antwort „a gesetzt“ – die offene Entfernung bleibt sichtbar
    expect(withPendingIds('k', { labelIds: ['a'], assigneeIds: [] }).labelIds).toEqual([]);
    await new Promise((r) => setTimeout(r, 0));
    expect(order).toEqual([]);
    release();
    await first;
    await second;
    expect(order).toEqual(['a', '-a']);
    expect(hasPendingIds('k')).toBe(false);
  });
  it('ein Fehler betrifft nur die eigene Änderung', async () => {
    const bad = queueIdChange('x', 'assignees', { add: ['p'], remove: [] }, async () => {
      throw new Error('kaputt');
    });
    const good = queueIdChange('x', 'assignees', { add: ['q'], remove: [] }, async () => 'ok');
    await expect(bad).rejects.toThrow('kaputt');
    await expect(good).resolves.toBe('ok');
    expect(applyIdChange(['a', 'b'], { add: ['c'], remove: ['a'] })).toEqual(['b', 'c']);
  });
});

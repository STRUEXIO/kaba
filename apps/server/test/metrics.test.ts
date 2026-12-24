import { describe, expect, it } from 'vitest';
import { computeMetrics, type MetricsInput } from '../src/metrics';

const D = (iso: string) => new Date(iso);
const cols = [
  { id: 'todo', title: 'Offen', wipLimit: null },
  { id: 'doing', title: 'In Arbeit', wipLimit: 2 },
  { id: 'review', title: 'Prüfung', wipLimit: null },
  { id: 'done', title: 'Erledigt', wipLimit: null },
];
const card = (id: string, p: Partial<MetricsInput['cards'][number]> = {}) => ({
  id,
  title: id,
  columnId: 'todo',
  createdAt: D('2026-10-01T08:00:00Z'),
  completedAt: null,
  archivedAt: null,
  blocked: false,
  blockedAt: null,
  blockedReason: null,
  ...p,
});

const base: MetricsInput = {
  now: D('2026-10-20T12:00:00Z'),
  days: 30,
  timeZone: 'Europe/Berlin',
  boardCreatedAt: D('2026-10-01T07:00:00Z'),
  columns: cols,
  cards: [
    // A: Start 5.10., Ankunft in „Erledigt“ 8.10., Haken am 8.10. → Durchlauf 3 Tage
    card('A', { columnId: 'done', completedAt: D('2026-10-08T08:00:00Z') }),
    // B: per Haken am 15.10., Start 11.10. → 4 Tage; Gesamtzeit 14 Tage
    card('B', { columnId: 'review', completedAt: D('2026-10-15T08:00:00Z') }),
    // C: offen in Arbeit seit 10.10., blockiert seit 18.10.
    card('C', { columnId: 'doing', blocked: true, blockedAt: D('2026-10-18T12:00:00Z'), blockedReason: 'Warten auf Kunde' }),
    // D: noch nicht begonnen
    card('D'),
    // E: archiviert, offen → zählt nicht
    card('E', { columnId: 'doing', archivedAt: D('2026-10-12T00:00:00Z') }),
    // F: in der letzten Spalte, aber ohne Haken → offen (M01)
    card('F', { columnId: 'done' }),
    // G: am 12.10. erledigt, am 14.10. wieder geöffnet → separat (M02)
    card('G', { columnId: 'doing' }),
  ],
  history: [
    { cardId: 'A', toColumnId: 'todo', at: D('2026-10-01T08:00:00Z') },
    { cardId: 'A', toColumnId: 'doing', at: D('2026-10-05T08:00:00Z') },
    { cardId: 'A', toColumnId: 'review', at: D('2026-10-07T08:00:00Z') },
    { cardId: 'A', toColumnId: 'done', at: D('2026-10-08T08:00:00Z') },
    { cardId: 'B', toColumnId: 'todo', at: D('2026-10-01T08:00:00Z') },
    { cardId: 'B', toColumnId: 'doing', at: D('2026-10-11T08:00:00Z') },
    { cardId: 'B', toColumnId: 'review', at: D('2026-10-14T08:00:00Z') },
    { cardId: 'C', toColumnId: 'todo', at: D('2026-10-01T08:00:00Z') },
    { cardId: 'C', toColumnId: 'doing', at: D('2026-10-10T12:00:00Z') },
    { cardId: 'D', toColumnId: 'todo', at: D('2026-10-01T08:00:00Z') },
    { cardId: 'F', toColumnId: 'todo', at: D('2026-10-01T08:00:00Z') },
    { cardId: 'F', toColumnId: 'done', at: D('2026-10-09T08:00:00Z') },
    { cardId: 'G', toColumnId: 'doing', at: D('2026-10-02T08:00:00Z') },
  ],
  blockEvents: [
    { cardId: 'B', type: 'blocked', at: D('2026-10-12T08:00:00Z') },
    { cardId: 'B', type: 'unblocked', at: D('2026-10-13T08:00:00Z') },
    { cardId: 'C', type: 'blocked', at: D('2026-10-18T12:00:00Z') },
  ],
  completionEvents: [
    { cardId: 'A', type: 'completed', at: D('2026-10-08T08:00:00Z') },
    { cardId: 'B', type: 'completed', at: D('2026-10-15T08:00:00Z') },
    { cardId: 'G', type: 'completed', at: D('2026-10-12T08:00:00Z') },
    { cardId: 'G', type: 'reopened', at: D('2026-10-14T08:00:00Z') },
  ],
};

describe('Flow-Kennzahlen (M01/M02)', () => {
  const m = computeMetrics(base);

  it('Erledigt nur mit Haken; letzte Spalte allein zählt als offen', () => {
    expect(m.completed).toBe(2);
    expect(m.openInLastColumn).toBe(1);
    expect(m.wip.find((w) => w.columnId === 'done')!.count).toBe(1);
  });
  it('Durchlaufzeit und Gesamtzeit aus Einzelwerten', () => {
    expect(m.cycleTime).toEqual({ count: 2, median: 3.5, p85: 3.9, unknown: 0 });
    expect(m.leadTime.median).toBe(10.5); // 7 und 14 Tage
  });
  it('Wieder geöffnet zählt separat, nicht im Durchsatz', () => {
    expect(m.reopened).toBe(1);
    expect(m.throughput.reduce((a, w) => a + (w.count ?? 0), 0)).toBe(2);
  });
  it('Durchsatz über den ganzen Zeitraum; Wochen vor dem Board unbekannt', () => {
    // 30 Tage ab 20.9. → Wochen ab 14.9. bis 19.10.
    expect(m.throughput[0]!.weekStart).toBe('2026-09-14');
    expect(m.throughput.at(-1)!.weekStart).toBe('2026-10-19');
    const byWeek = Object.fromEntries(m.throughput.map((w) => [w.weekStart, w.count]));
    expect(byWeek['2026-09-14']).toBeNull();
    expect(byWeek['2026-09-21']).toBeNull();
    expect(byWeek['2026-09-28']).toBe(0);
    expect(byWeek['2026-10-05']).toBe(1);
    expect(byWeek['2026-10-12']).toBe(1);
    expect(m.throughput[0]!.partial).toBe(true);
  });
  it('180 Tage: vollständige Reihe statt 13 Wochen (A05)', () => {
    const r = computeMetrics({ ...base, days: 180, boardCreatedAt: D('2026-01-01T00:00:00Z') });
    expect(r.throughput.length).toBeGreaterThanOrEqual(26);
    expect(r.throughput.every((w) => w.count !== null)).toBe(true);
  });
  it('Alter offener Karten und Auswertungsstufen', () => {
    // F zählt ab Eintritt in „Erledigt“ (9.10.), weil die Spalte als „in Arbeit“ gilt und kein Haken gesetzt ist
    expect(m.oldestOpen.map((c) => [c.cardId, c.ageDays])).toEqual([
      ['G', 18.2],
      ['F', 11.2],
      ['C', 10],
    ]);
    expect(m.openNotStarted).toBe(1);
    expect(m.stages).toEqual({ todo: 'backlog', doing: 'active', review: 'active', done: 'active' });
  });
  it('Eigene Zuordnung: Prüfung als „noch nicht begonnen“ verschiebt den Arbeitsbeginn', () => {
    const r = computeMetrics({ ...base, columns: cols.map((c) => (c.id === 'doing' ? { ...c, flowStage: 'backlog' as const } : c)) });
    // A beginnt jetzt mit „Prüfung“ (7.10.) → 1 Tag; B mit 14.10. → 1 Tag
    expect(r.cycleTime.median).toBe(1);
  });
  it('Fehlende Historie: Durchlaufzeit nicht berechenbar statt 0', () => {
    const r = computeMetrics({ ...base, history: base.history.filter((h) => h.cardId !== 'B') });
    expect(r.cycleTime.count).toBe(1);
    expect(r.cycleTime.unknown).toBe(1);
  });
  it('Verweildauer je Spalte bis zur Erledigung', () => {
    const t = Object.fromEntries(m.timeInColumn.map((x) => [x.columnId, x.avgDays]));
    expect(t.doing).toBe(2.5); // A 2 Tage, B 3 Tage
    expect(t.review).toBe(1); // A 1 Tag, B 1 Tag
  });
  it('Blockadezeit', () => {
    expect(m.blocked.totalDays).toBe(3); // B 1 Tag + C 2 Tage
    expect(m.blocked.cards).toBe(2);
    expect(m.blocked.current).toEqual([{ cardId: 'C', title: 'C', sinceDays: 2, reason: 'Warten auf Kunde' }]);
  });
  it('Kalenderwoche über die Sommerzeitumstellung (Ortszeit Montag)', () => {
    const r = computeMetrics({
      ...base,
      now: D('2026-10-28T12:00:00Z'),
      days: 14,
      cards: [card('X', { completedAt: D('2026-10-25T23:30:00Z') })], // Mo 26.10. 00:30 Ortszeit (nach Umstellung)
      history: [],
      completionEvents: [],
      blockEvents: [],
    });
    const byWeek = Object.fromEntries(r.throughput.map((w) => [w.weekStart, w.count]));
    expect(byWeek['2026-10-26']).toBe(1);
    expect(byWeek['2026-10-19']).toBe(0);
  });
});

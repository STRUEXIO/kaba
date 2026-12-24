import { describe, expect, it } from 'vitest';
import { computeSetDate, computeShiftDate, dateOffsetText, dateReachedAt, nextRepeatAt, nextTimeBoundary, timePredicateMatches } from './automationTime.js';
import { describeAutomation, evaluateGroup, ruleProblems, type AutomationCardState, type DescribeContext } from './automation.js';

const tz = 'Europe/Berlin';
const base: AutomationCardState = { columnId: 'c', done: false, priority: 0, labelIds: [], assigneeIds: [], blocked: false, custom: {}, files: [] };
const now = new Date('2026-10-20T10:00:00Z');
const ctx: DescribeContext = { column: () => 'Spalte', label: () => 'Label', person: () => 'Person', field: () => ({ id: 'f', name: 'Abgabe', type: 'date', options: [] }) };

describe('0.61: Termine relativ setzen (T08)', () => {
  // 24.10.2026 10:00 Sommerzeit = 08:00Z; am 25.10. endet die Sommerzeit
  const s = { ...base, dueAt: '2026-10-24T08:00:00.000Z', dueHasTime: true, startAt: '2026-10-24T00:00:00.000Z', startHasTime: false };

  it('Kalendertage behalten die Ortszeit, eine Dauer ist genau diese Zeitspanne', () => {
    const cal = computeSetDate({ type: 'setDate', which: 'start', base: 'due', amount: 1, unit: 'days', time: 'base', onlyIfEmpty: false }, s, { now, tz });
    expect(cal).toEqual({ ok: true, changed: true, value: { iso: '2026-10-25T09:00:00.000Z', hasTime: true } }); // 10:00 Winterzeit
    const dur = computeSetDate({ type: 'setDate', which: 'start', base: 'due', amount: 24, unit: 'hours', time: 'base', onlyIfEmpty: false }, s, { now, tz });
    expect(dur).toEqual({ ok: true, changed: true, value: { iso: '2026-10-25T08:00:00.000Z', hasTime: true } }); // 09:00 Winterzeit
  });

  it('ganztägig bleibt Kalenderdatum; feste Uhrzeit ausdrücklich', () => {
    const allDay = computeSetDate({ type: 'setDate', which: 'due', base: 'start', amount: 3, unit: 'days', time: 'base', onlyIfEmpty: false }, s, { now, tz });
    expect(allDay).toMatchObject({ ok: true, value: { iso: '2026-10-27T00:00:00.000Z', hasTime: false } });
    const at17 = computeSetDate({ type: 'setDate', which: 'due', base: 'start', amount: 3, unit: 'days', time: '17:00', onlyIfEmpty: false }, s, { now, tz });
    expect(at17).toMatchObject({ ok: true, value: { iso: '2026-10-27T16:00:00.000Z', hasTime: true } });
    const week = computeSetDate({ type: 'setDate', which: 'due', base: 'now', amount: 1, unit: 'weeks', time: 'allDay', onlyIfEmpty: false }, s, { now, tz });
    expect(week).toMatchObject({ ok: true, value: { iso: '2026-10-27T00:00:00.000Z', hasTime: false } });
  });

  it('fehlender Bezug: „Wartet auf Datum“, nie still heute; „nur wenn leer“', () => {
    const r = computeSetDate({ type: 'setDate', which: 'due', base: 'start', amount: 3, unit: 'days', time: 'allDay', onlyIfEmpty: false }, base, { now, tz });
    expect(r).toEqual({ ok: false, waiting: 'Wartet auf Datum: Der Start fehlt.' });
    const f = computeSetDate({ type: 'setDate', which: 'due', base: 'field', baseFieldId: 'f', amount: 0, unit: 'days', time: 'allDay', onlyIfEmpty: false }, base, { now, tz });
    expect(f.ok).toBe(false);
    const keep = computeSetDate({ type: 'setDate', which: 'due', base: 'now', amount: 0, unit: 'days', time: 'allDay', onlyIfEmpty: true }, s, { now, tz });
    expect(keep).toMatchObject({ ok: true, changed: false });
    // Auslöser-Zeitpunkt (Zeitjob) statt Ausführungszeit
    const ev = computeSetDate({ type: 'setDate', which: 'due', base: 'event', amount: 2, unit: 'hours', time: 'base', onlyIfEmpty: false }, s, { now, eventAt: new Date('2026-10-20T07:00:00Z'), tz });
    expect(ev).toMatchObject({ value: { iso: '2026-10-20T09:00:00.000Z' } });
  });

  it('verschieben: über den Sommerzeitwechsel, ganztägig nur um Tage', () => {
    expect(computeShiftDate({ type: 'shiftDate', which: 'due', amount: 2, unit: 'days' }, s, { now, tz })).toMatchObject({ value: { iso: '2026-10-26T09:00:00.000Z', hasTime: true } });
    expect(computeShiftDate({ type: 'shiftDate', which: 'start', amount: -1, unit: 'weeks' }, s, { now, tz })).toMatchObject({ value: { iso: '2026-10-17T00:00:00.000Z', hasTime: false } });
    expect(computeShiftDate({ type: 'shiftDate', which: 'start', amount: 3, unit: 'hours' }, s, { now, tz })).toMatchObject({ ok: false, error: true });
    expect(computeShiftDate({ type: 'shiftDate', which: 'due', amount: 1, unit: 'days' }, base, { now, tz })).toMatchObject({ ok: false });
  });

  it('Zeitpunkt „Frist erreicht“ mit Abstand und Wiederholung', () => {
    const due = { iso: '2026-11-05T00:00:00.000Z', hasTime: false };
    // ganztägige Frist gilt bis Tagesende (06.11. 00:00 MEZ = 05.11. 23:00Z)
    expect(dateReachedAt('due', { mode: 'at' }, due, tz)?.toISOString()).toBe('2026-11-05T23:00:00.000Z');
    expect(dateReachedAt('due', { mode: 'duration', minutes: -2880 }, due, tz)?.toISOString()).toBe('2026-11-03T23:00:00.000Z');
    expect(dateReachedAt('due', { mode: 'calendar', days: -1, time: '09:00' }, due, tz)?.toISOString()).toBe('2026-11-04T08:00:00.000Z');
    // ganztägiger Start = 09:00
    expect(dateReachedAt('start', { mode: 'at' }, { iso: '2026-10-24T00:00:00.000Z', hasTime: false }, tz)?.toISOString()).toBe('2026-10-24T07:00:00.000Z');
    expect(dateReachedAt('due', { mode: 'at' }, null, tz)).toBeNull();
    // 0.75: Arbeitstage – Frist Mo 28.12.2026: 2 Arbeitstage davor = Mi 23.12. (BW), ohne Feiertage Do 24.12.
    const xmas = { iso: '2026-12-28T00:00:00.000Z', hasTime: false };
    expect(dateReachedAt('due', { mode: 'workdays', days: -2, time: '09:00', holidays: 'DE-BW' }, xmas, tz)?.toISOString()).toBe('2026-12-23T08:00:00.000Z');
    expect(dateReachedAt('due', { mode: 'workdays', days: -2, time: '09:00' }, xmas, tz)?.toISOString()).toBe('2026-12-24T08:00:00.000Z');
    expect(dateOffsetText('due', { mode: 'workdays', days: -2, time: '09:00', holidays: 'DE-BW' })).toBe(
      'es 2 Arbeitstage vor der Frist um 09:00 Uhr ist (ohne Wochenenden und Feiertage in Baden-Württemberg)',
    );
    expect(nextRepeatAt(new Date('2026-10-24T07:00:00Z'), { every: 1, unit: 'days' }, tz).toISOString()).toBe('2026-10-25T08:00:00.000Z');
    expect(nextRepeatAt(new Date('2026-10-24T07:00:00Z'), { every: 24, unit: 'hours' }, tz).toISOString()).toBe('2026-10-25T07:00:00.000Z');
  });
});

describe('0.61: Aufwand und zeitabhängige Bedingungen (T09)', () => {
  const t0 = new Date('2026-10-20T10:00:00Z').getTime();
  const eighty = { op: 'all' as const, items: [{ type: 'effort' as const, measure: 'percent' as const, op: 'gte' as const, value: 80, includeRunning: true }] };

  it('Schwelle mit laufendem Timer; Schätzung 0 ist nicht auswertbar', () => {
    const s = { ...base, estimateMinutes: 60, spentMinutes: 40, running: [new Date(t0 - 5 * 60_000).toISOString()], now: t0 };
    expect(evaluateGroup(eighty, s, new Map())).toBe(false); // 45 von 60
    expect(nextTimeBoundary(eighty, s)).toBe(t0 + 3 * 60_000 + 1000); // 48 Minuten erreicht
    expect(evaluateGroup(eighty, { ...s, now: t0 + 3 * 60_000 + 1000 }, new Map())).toBe(true);
    for (const est of [0, null]) {
      const z = { ...s, estimateMinutes: est };
      expect(timePredicateMatches(eighty.items[0]!, z)).toBe(false);
      expect(timePredicateMatches({ ...eighty.items[0]!, op: 'lt' }, z)).toBe(false);
      expect(nextTimeBoundary(eighty, z)).toBeNull();
    }
    // ohne laufende Timer: nur gebuchte Zeit, keine Neuprüfung nötig
    expect(nextTimeBoundary(eighty, { ...s, running: [] })).toBeNull();
    expect(timePredicateMatches({ type: 'effort', measure: 'minutes', op: 'gte', value: 40, includeRunning: false }, s)).toBe(true);
  });

  it('Frist erreicht / in den nächsten Stunden / seit mindestens …', () => {
    const s = { ...base, dueAt: new Date(t0 + 3600_000).toISOString(), dueHasTime: true, now: t0, timeZone: tz };
    const within = { op: 'all' as const, items: [{ type: 'dateWindow' as const, which: 'due' as const, op: 'within' as const, minutes: 120 }] };
    expect(evaluateGroup(within, s, new Map())).toBe(true);
    expect(nextTimeBoundary(within, s)).toBe(t0 + 3600_000);
    const reached = { op: 'all' as const, items: [{ type: 'dateWindow' as const, which: 'due' as const, op: 'reached' as const }] };
    expect(evaluateGroup(reached, s, new Map())).toBe(false);
    expect(evaluateGroup(reached, { ...s, now: t0 + 3600_000 }, new Map())).toBe(true);
    const over = { op: 'all' as const, items: [{ type: 'dateWindow' as const, which: 'due' as const, op: 'overBy' as const, minutes: 1440 }] };
    expect(nextTimeBoundary(over, s)).toBe(t0 + 3600_000);
    expect(evaluateGroup(over, { ...s, now: t0 + 3600_000 + 1440 * 60_000 }, new Map())).toBe(true);
    expect(evaluateGroup(reached, { ...s, dueAt: null }, new Map())).toBe(false);
  });

  it('Sätze und Prüfungen', () => {
    expect(
      describeAutomation(
        {
          trigger: { type: 'dateReached', which: 'due', offset: { mode: 'calendar', days: -1, time: '09:00' }, repeat: { every: 1, unit: 'days', max: 3 } },
          when: { op: 'all', items: [{ type: 'done', value: false }] },
          actions: [{ type: 'notify', text: 'Morgen fällig' }],
        },
        ctx,
      ),
    ).toBe('Wenn es am Kalendertag vor der Frist um 09:00 Uhr ist (danach täglich, höchstens 3-mal) und sie offen ist: Zuständige benachrichtigen: „Morgen fällig“.');
    expect(
      describeAutomation(
        {
          trigger: { type: 'dateChanged', which: 'start', change: 'set' },
          when: { op: 'all', items: [{ type: 'dates', which: 'due', op: 'missing' }] },
          actions: [{ type: 'setDate', which: 'due', base: 'start', amount: 3, unit: 'days', time: '17:00', onlyIfEmpty: true }],
        },
        ctx,
      ),
    ).toBe('Wenn der Start gesetzt wird und die Frist fehlt: Frist auf 3 Kalendertage nach dem Start setzen, 17:00 Uhr (nur wenn leer).');
    expect(
      describeAutomation({ trigger: { type: 'stateMet' }, when: { op: 'all', items: [{ type: 'effort', measure: 'percent', op: 'gte', value: 80, includeRunning: true }] }, actions: [{ type: 'setEstimate', minutes: 90 }] }, ctx),
    ).toBe('Sobald die gebuchte Zeit (mit laufenden Timern) mindestens 80 % der Schätzung erreicht: Schätzung auf 1 Std. 30 Min. setzen.');
    const refs = { columns: new Set<string>(), labels: new Set<string>(), members: new Set<string>(), fields: new Map() };
    expect(ruleProblems({ trigger: { type: 'created', columnId: null }, when: { op: 'all', items: [] }, actions: [{ type: 'setDate', which: 'due', base: 'field', baseFieldId: 'x', amount: 1, unit: 'days', time: 'allDay', onlyIfEmpty: false }] }, refs)).toEqual([
      'Aktion: Das eigene Feld gibt es nicht mehr.',
    ]);
    expect(ruleProblems({ trigger: { type: 'created', columnId: null }, when: { op: 'all', items: [] }, actions: [{ type: 'shiftDate', which: 'due', amount: 2000, unit: 'weeks' }] }, refs)).toHaveLength(1);
  });
});

describe('0.62: Vorgänger, Startbereitschaft, Verweildauer, Inaktivität', () => {
  const t0 = new Date('2026-10-20T10:00:00Z').getTime();
  it('Vorgänger ohne leere Mengenprüfung; Verweildauer und Inaktivität mit nächster Grenze', () => {
    const m = new Map();
    const all = { op: 'all' as const, items: [{ type: 'predecessors' as const, op: 'allDone' as const }] };
    expect(evaluateGroup(all, { ...base, predecessorsTotal: 0, predecessorsDone: 0 }, m)).toBe(false);
    expect(evaluateGroup(all, { ...base, predecessorsTotal: 2, predecessorsDone: 2 }, m)).toBe(true);
    expect(evaluateGroup({ op: 'all', items: [{ type: 'predecessors', op: 'open' }] }, { ...base, predecessorsTotal: 2, predecessorsDone: 1 }, m)).toBe(true);
    const dwell = { op: 'all' as const, items: [{ type: 'dwell' as const, op: 'atLeast' as const, minutes: 3 * 1440 }] };
    const s = { ...base, now: t0, columnEnteredAt: new Date(t0 - 2 * 86_400_000).toISOString(), lastActivityAt: new Date(t0 - 86_400_000).toISOString() };
    expect(evaluateGroup(dwell, s, m)).toBe(false);
    expect(nextTimeBoundary(dwell, s)).toBe(t0 + 86_400_000);
    const quiet = { op: 'all' as const, items: [{ type: 'inactive' as const, op: 'lessThan' as const, minutes: 7 * 1440 }] };
    expect(evaluateGroup(quiet, s, m)).toBe(true);
    expect(nextTimeBoundary(quiet, s)).toBe(t0 + 6 * 86_400_000);
  });
  it('Sätze', () => {
    expect(
      describeAutomation(
        { trigger: { type: 'stateMet' }, when: { op: 'all', items: [{ type: 'column', mode: 'in', columnIds: ['p'] }, { type: 'dwell', op: 'atLeast', minutes: 4320 }] }, actions: [{ type: 'archive' }] },
        ctx,
      ),
    ).toBe('Sobald eine Karte in „Spalte“ liegt und sie seit mindestens 3 Tagen in ihrer Spalte liegt: archivieren.');
    expect(describeAutomation({ trigger: { type: 'ready' }, when: { op: 'all', items: [{ type: 'inactive', op: 'atLeast', minutes: 1440 }] }, actions: [{ type: 'complete' }] }, ctx)).toBe(
      'Wenn eine Karte startbereit wird und seit mindestens einem Tag niemand an ihr gearbeitet hat: als erledigt markieren.',
    );
    expect(describeAutomation({ trigger: { type: 'predecessorsDone' }, when: { op: 'all', items: [{ type: 'inactive', op: 'lessThan', minutes: 2880 }] }, actions: [{ type: 'complete' }] }, ctx)).toBe(
      'Wenn alle erforderlichen Vorgänger erledigt sind und ihre letzte Bearbeitung weniger als 2 Tage zurückliegt: als erledigt markieren.',
    );
  });
});

describe('0.69: Arbeitstage in Terminaktionen', () => {
  // Do 24.12.2026 15:00 (ganztägig bzw. mit Uhrzeit)
  const s = { ...base, dueAt: '2026-12-24T14:00:00.000Z', dueHasTime: true, startAt: '2026-12-22T00:00:00.000Z', startHasTime: false };
  it('Frist um 2 Arbeitstage: Feiertage und Wochenende zählen nicht, Uhrzeit bleibt', () => {
    const r = computeShiftDate({ type: 'shiftDate', which: 'due', amount: 2, unit: 'workdays', holidays: 'DE-BW' }, s, { now, tz });
    expect(r).toEqual({ ok: true, changed: true, value: { iso: '2026-12-29T14:00:00.000Z', hasTime: true } });
    const noHol = computeShiftDate({ type: 'shiftDate', which: 'due', amount: 2, unit: 'workdays' }, s, { now, tz });
    expect(noHol.ok && noHol.value?.iso).toBe('2026-12-28T14:00:00.000Z');
    const start = computeShiftDate({ type: 'shiftDate', which: 'start', amount: -1, unit: 'workdays', holidays: 'DE' }, s, { now, tz });
    expect(start.ok ? start.value : null).toEqual({ iso: '2026-12-21T00:00:00.000Z', hasTime: false });
  });
  it('Frist 3 Arbeitstage nach dem Start; Beschreibung nennt die Feiertage', () => {
    const a = { type: 'setDate' as const, which: 'due' as const, base: 'start' as const, amount: 3, unit: 'workdays' as const, holidays: 'DE-BW' as const, time: 'allDay', onlyIfEmpty: false };
    expect(computeSetDate(a, s, { now, tz })).toEqual({ ok: true, changed: true, value: { iso: '2026-12-28T00:00:00.000Z', hasTime: false } }); // Di 22.12. + 23., 24., 28.
    expect(describeAutomation({ name: 'x', trigger: { type: 'completed' }, when: { op: 'all', items: [] }, actions: [a] } as never, ctx)).toContain('3 Arbeitstage nach dem Start');
    expect(describeAutomation({ name: 'x', trigger: { type: 'completed' }, when: { op: 'all', items: [] }, actions: [a] } as never, ctx)).toContain('ohne Wochenenden und Feiertage in Baden-Württemberg');
  });
});

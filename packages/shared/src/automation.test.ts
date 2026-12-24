import { describe, expect, it } from 'vitest';
import {
  describeAutomation,
  evaluateGroup,
  fieldTestMatches,
  mapRuleRefs,
  ruleProblems,
  triggerMatches,
  type AutomationCardState,
  type ConditionGroup,
  type PredicateResult,
} from './automation.js';
import type { CustomField } from './types.js';

const f = (type: CustomField['type'], options: CustomField['options'] = []) => ({ id: 'f', name: 'Feld', type, options });
const opts = [
  { id: 'a', label: 'A', color: 'gray' as const },
  { id: 'b', label: 'B', color: 'gray' as const },
];
const state: AutomationCardState = {
  columnId: 'c1',
  done: false,
  priority: 2,
  labelIds: ['l1'],
  assigneeIds: [],
  blocked: false,
  custom: { n: 0, t: 'Hallo Welt' },
  files: [
    { kind: 'pdf', comment: true },
    { kind: 'image', comment: false },
  ],
};

describe('Automationen 2: Feldvergleiche', () => {
  it('fehlend ist nicht 0, 0 ist ein Wert, Text ohne Groß/Klein', () => {
    expect(fieldTestMatches(f('number'), undefined, { op: 'lte', value: 0 })).toBe(false);
    expect(fieldTestMatches(f('number'), 0, { op: 'lte', value: 0 })).toBe(true);
    expect(fieldTestMatches(f('number'), 0, { op: 'filled' })).toBe(true);
    expect(fieldTestMatches(f('number'), 5, { op: 'between', value: 10, value2: 1 })).toBe(true);
    expect(fieldTestMatches(f('text'), 'Hallo Welt', { op: 'contains', value: 'WELT' })).toBe(true);
    expect(fieldTestMatches(f('text'), 'Hallo', { op: 'startsWith', value: '' })).toBe(false);
    expect(fieldTestMatches(f('checkbox'), null, { op: 'unchecked' })).toBe(true);
    expect(fieldTestMatches(f('checkbox'), false, { op: 'empty' })).toBe(true);
    expect(fieldTestMatches(f('date'), '2026-10-22', { op: 'before', value: '2026-11-01' })).toBe(true);
    expect(fieldTestMatches(f('multiselect', opts), ['a'], { op: 'allOf', optionIds: ['a', 'b'] })).toBe(false);
    expect(fieldTestMatches(f('multiselect', opts), ['a', 'b'], { op: 'allOf', optionIds: ['a', 'b'] })).toBe(true);
    expect(fieldTestMatches(f('select', opts), 'b', { op: 'noneOf', optionIds: ['a'] })).toBe(true);
    expect(fieldTestMatches(f('select', opts), null, { op: 'anyOf', optionIds: ['a'] })).toBe(false);
  });

  it('Gruppen: alle/mindestens eine, Untergruppe, Ergebnis je Bedingung', () => {
    const g: ConditionGroup = {
      op: 'all',
      items: [
        { type: 'column', mode: 'in', columnIds: ['c1'] },
        { op: 'any', items: [{ type: 'files', kind: 'pdf', includeComments: false, min: 1 }, { type: 'labels', mode: 'any', labelIds: ['l1'] }] },
      ],
    };
    const out: PredicateResult[] = [];
    expect(evaluateGroup(g, state, new Map(), out)).toBe(true);
    expect(out.map((x) => [x.ok, x.depth])).toEqual([
      [true, 0],
      [false, 1],
      [true, 1],
    ]);
    // PDF nur aus Kommentar: mit Option zählt sie
    expect(evaluateGroup({ op: 'all', items: [{ type: 'files', kind: 'pdf', includeComments: true, min: 1 }] }, state, new Map())).toBe(true);
    expect(evaluateGroup({ op: 'all', items: [] }, state, new Map())).toBe(true);
  });

  it('Auslöser: Label beliebig/bestimmt, Feld von A nach B, Datei mit Kommentaroption', () => {
    const fields = new Map([['s', { ...f('select', opts), id: 's' }]]);
    expect(triggerMatches({ type: 'labelAdded', labelIds: [] }, { type: 'labelAdded', labelIds: ['x'] }, fields)).toBe(true);
    expect(triggerMatches({ type: 'labelAdded', labelIds: ['y'] }, { type: 'labelAdded', labelIds: ['x'] }, fields)).toBe(false);
    const t = { type: 'fieldChanged' as const, fieldId: 's', from: { op: 'anyOf' as const, optionIds: ['a'] }, to: { op: 'anyOf' as const, optionIds: ['b'] } };
    expect(triggerMatches(t, { type: 'fieldChanged', fieldId: 's', from: 'a', to: 'b' }, fields)).toBe(true);
    expect(triggerMatches(t, { type: 'fieldChanged', fieldId: 's', from: null, to: 'b' }, fields)).toBe(false);
    expect(triggerMatches({ type: 'fileAdded', kind: 'pdf', includeComments: false }, { type: 'fileAdded', files: [{ kind: 'pdf', comment: true }] }, fields)).toBe(false);
  });

  it('Verweise: Prüfung über IDs, Abbildung für Vorlagen, Beschreibung als Satz', () => {
    const rule = {
      trigger: { type: 'left' as const, columnId: 'c9' },
      when: { op: 'all' as const, items: [{ type: 'field' as const, fieldId: 'gone', test: { op: 'filled' as const } }] },
      actions: [{ type: 'labels' as const, add: ['l1'], remove: [] }],
    };
    const refs = { columns: new Set(['c1']), labels: new Set(['l1']), members: new Set<string>(), fields: new Map() };
    expect(ruleProblems(rule, refs)).toHaveLength(2);
    const mapped = mapRuleRefs(rule, { column: (x) => `C-${x}`, label: (x) => `L-${x}`, field: (x) => `F-${x}` });
    expect(mapped.trigger).toEqual({ type: 'left', columnId: 'C-c9' });
    expect(JSON.stringify(mapped.when)).toContain('F-gone');
    expect(mapped.actions[0]).toEqual({ type: 'labels', add: ['L-l1'], remove: [] });
    const text = describeAutomation(
      {
        trigger: { type: 'fileAdded', kind: 'pdf', includeComments: false },
        when: { op: 'all', items: [{ type: 'done', value: false }, { type: 'column', mode: 'in', columnIds: ['c1'] }] },
        actions: [{ type: 'labels', add: ['l1'], remove: [] }],
      },
      { column: () => 'Prüfung', label: () => 'Prüfbereit', person: () => undefined },
    );
    expect(text).toBe('Wenn eine PDF-Datei an der Karte verfügbar wird und sie offen ist und sie in „Prüfung“ liegt: Label „Prüfbereit“ hinzufügen.');
  });
});

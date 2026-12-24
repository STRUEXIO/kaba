import { describe, expect, it } from 'vitest';
import { RULE_TEMPLATES } from './automationTemplates.js';
import { ruleProblems, type RuleRefs } from './automation.js';
import { automationInputSchema } from './schemas.js';

const board = {
  columns: [
    { id: 'c1', title: 'Eingang' },
    { id: 'c2', title: 'In Arbeit' },
    { id: 'c3', title: 'Prüfung' },
    { id: 'c4', title: 'Freigegeben' },
  ],
  labels: [
    { id: 'l1', name: 'Prüfbereit' },
    { id: 'l2', name: 'Dringend' },
    { id: 'l3', name: 'Budget prüfen' },
  ],
  fields: [{ id: 'f1', name: 'Freigabe', type: 'select', options: [{ id: 'o1', label: 'Offen' }, { id: 'o2', label: 'Genehmigt' }] }],
};
const refs: RuleRefs = {
  columns: new Set(board.columns.map((c) => c.id)),
  labels: new Set(board.labels.map((l) => l.id)),
  members: new Set<string>(),
  fields: new Map(board.fields.map((f) => [f.id, { ...f, type: 'select' as const, options: f.options.map((o) => ({ ...o, color: null })) }])) as unknown as RuleRefs['fields'],
};

describe('0.63: Regelvorlagen sind normale, gültige Regeln', () => {
  it.each(RULE_TEMPLATES.map((t) => [t.id, t] as const))('%s', (_id, t) => {
    const { draft, missing } = t.build(board);
    expect(missing).toEqual([]);
    expect(ruleProblems({ trigger: draft.trigger, when: draft.when, actions: draft.actions }, refs)).toEqual([]);
    const parsed = automationInputSchema.safeParse({ ...draft, schemaVersion: 2 });
    expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
  });
  it('fehlende Verweise werden genannt, nicht erraten', () => {
    const { missing } = RULE_TEMPLATES.find((t) => t.id === 'pruefbereit')!.build({ columns: [{ id: 'x', title: 'Backlog' }], labels: [], fields: [] });
    expect(missing).toEqual(['Spalte für die Prüfung', 'Label „Prüfbereit“ (vorher unter Labels anlegen)']);
  });
});

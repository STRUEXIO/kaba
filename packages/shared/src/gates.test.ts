import { describe, expect, it } from 'vitest';
import { checkGate, describeCondition, gateMessage, usesActor, type AutomationCardState, type AutomationPeople, type DescribeContext } from './automation.js';

const ctx: DescribeContext = { column: (id) => ({ c1: 'Eingang', c2: 'Zur Zahlung' })[id], label: () => undefined, person: (id) => ({ u1: 'Anna' })[id], field: (id) => (id === 'f1' ? { id, name: 'Geprüft', type: 'checkbox', options: [] } : undefined), group: () => 'Kasse' };
const fields = new Map([['f1', { id: 'f1', name: 'Geprüft', type: 'checkbox' as const, options: [] }]]);
const people = (p: Partial<AutomationPeople>): AutomationPeople => ({ actor: 'u1', creator: 'u2', owner: null, boardOwners: [], movedBy: {}, fieldSetBy: {}, actorGroups: [], ...p });
const state = (p?: Partial<AutomationPeople>, extra: Partial<AutomationCardState> = {}): AutomationCardState => ({
  columnId: 'c2', done: false, priority: 0, labelIds: [], assigneeIds: [], blocked: false, custom: { f1: true }, files: [], people: p ? people(p) : undefined, ...extra,
});

describe('Personenbedingungen und verbindliche Spaltenregeln (0.79)', () => {
  const gate = {
    when: {
      op: 'all' as const,
      items: [
        { type: 'field' as const, fieldId: 'f1', test: { op: 'checked' as const } },
        { type: 'actor' as const, mode: 'isNot' as const, who: { kind: 'fieldSetBy' as const, fieldId: 'f1' } },
      ],
    },
  };
  it('Vier Augen: wer das Feld gesetzt hat, darf nicht; andere schon', () => {
    expect(checkGate(gate, state({ fieldSetBy: { f1: 'u1' } }), fields, ctx)).toEqual({ ok: false, unmet: ['die auslösende Person „Geprüft“ nicht selbst gesetzt hat'] });
    expect(checkGate(gate, state({ fieldSetBy: { f1: 'u9' } }), fields, ctx).ok).toBe(true);
  });
  it('Ohne bekannte Person ist eine Personenbedingung nie erfüllt – auch „ist nicht“', () => {
    expect(checkGate(gate, state({ actor: null }), fields, ctx).ok).toBe(false);
    expect(checkGate(gate, state(undefined), fields, ctx).ok).toBe(false);
  });
  it('Zuständig, Gruppe, Besitz, Spalte', () => {
    const one = (who: object, mode: 'is' | 'isNot', s: AutomationCardState) => checkGate({ when: { op: 'all', items: [{ type: 'actor', mode, who } as never] } }, s, fields, ctx).ok;
    expect(one({ kind: 'assignee' }, 'is', state({}, { assigneeIds: ['u1'] }))).toBe(true);
    expect(one({ kind: 'assignee' }, 'isNot', state({}, { assigneeIds: ['u1'] }))).toBe(false);
    expect(one({ kind: 'group', groupId: 'g' }, 'is', state({ actorGroups: ['g'] }))).toBe(true);
    expect(one({ kind: 'boardOwner' }, 'is', state({ boardOwners: ['u1'] }))).toBe(true);
    expect(one({ kind: 'movedTo', columnId: 'c1' }, 'isNot', state({ movedBy: { c1: 'u1' } }))).toBe(false);
    expect(one({ kind: 'movedTo', columnId: 'c1' }, 'isNot', state({ movedBy: {} }))).toBe(true);
    expect(one({ kind: 'creator' }, 'isNot', state({ creator: 'u2' }))).toBe(true);
  });
  it('Sätze und Meldungen', () => {
    expect(describeCondition({ type: 'actor', mode: 'is', who: { kind: 'user', userId: 'u1' } }, ctx)).toBe('die auslösende Person Anna ist');
    expect(describeCondition({ type: 'actor', mode: 'isNot', who: { kind: 'movedTo', columnId: 'c1' } }, ctx)).toBe('die auslösende Person die Karte nicht selbst nach „Eingang“ gebracht hat');
    expect(gateMessage({ message: null }, 'entry', 'Zur Zahlung', ['a', 'b'])).toBe('„Zur Zahlung“ nimmt die Karte noch nicht an – erst, wenn a und b.');
    expect(gateMessage({ message: 'Zweite Person nötig.' }, 'exit', 'Prüfung', [])).toBe('Die Karte darf „Prüfung“ noch nicht verlassen: Zweite Person nötig.');
    expect(usesActor(gate.when)).toBe(true);
    expect(usesActor({ op: 'all', items: [{ type: 'done', value: true }] })).toBe(false);
  });
});

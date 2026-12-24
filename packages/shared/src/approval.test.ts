import { describe, expect, it } from 'vitest';
import { approvalNeed, approvalProblem, approvalText, decideApproval, DEFAULT_APPROVAL, type ApprovalConfig } from './approval.js';
import { fieldTestMatches } from './automation.js';

const cfg: ApprovalConfig = { ...DEFAULT_APPROVAL, second: { fieldId: 'betrag', above: 1000 } };
const card = (amount: number | null, createdBy = 'max') => ({ createdBy, assigneeIds: ['zoe'], custom: amount === null ? {} : { betrag: amount } });
const actor = (userId: string, extra: Partial<{ canEdit: boolean; isBoardOwner: boolean; groups: string[] }> = {}) => ({ userId, canEdit: true, isBoardOwner: false, groups: [], ...extra });
const field = { id: 'f', name: 'Freigabe', type: 'approval' as const, options: [] };

describe('Freigabe (0.80)', () => {
  it('Zweitfreigabe erst über der Grenze', () => {
    expect(approvalNeed(cfg, card(1000).custom)).toBe(1);
    expect(approvalNeed(cfg, card(1000.01).custom)).toBe(2);
    expect(approvalNeed(cfg, card(null).custom)).toBe(1);
  });
  it('Ablauf: 1 von 2, dann freigegeben; Ablehnung beginnt neu', () => {
    const c = card(2500);
    let v = decideApproval(cfg, null, 'approve', 'anna', '2026-10-25T10:00:00Z', c);
    expect(v).toMatchObject({ status: 'partial', need: 2 });
    expect(approvalProblem(cfg, v, 'approve', actor('anna'), c)).toMatch(/schon freigegeben/);
    v = decideApproval(cfg, v, 'approve', 'bernd', '2026-10-25T11:00:00Z', c);
    expect(v!.status).toBe('approved');
    expect(fieldTestMatches(field, v, { op: 'approved' })).toBe(true);
    expect(approvalText(v, new Map([['anna', { name: 'Anna' }], ['bernd', { name: 'Bernd' }]]), { long: true })).toBe('Freigegeben von Anna am 25.10.2026 und Bernd am 25.10.2026');
    v = decideApproval(cfg, v, 'reject', 'olga', '2026-10-25T12:00:00Z', c, 'Falscher Betrag');
    expect(fieldTestMatches(field, v, { op: 'rejected' })).toBe(true);
    expect(fieldTestMatches(field, v, { op: 'notApproved' })).toBe(true);
    v = decideApproval(cfg, v, 'approve', 'anna', '2026-10-25T13:00:00Z', c);
    expect(v).toMatchObject({ status: 'partial', rejected: null });
    expect(v!.by).toHaveLength(1);
  });
  it('Wer darf', () => {
    const c = card(10);
    expect(approvalProblem(cfg, null, 'approve', actor('max'), c)).toMatch(/angelegt/);
    expect(approvalProblem({ ...cfg, notAssignee: true }, null, 'approve', actor('zoe'), c)).toMatch(/zuständig/);
    expect(approvalProblem({ ...cfg, approvers: { users: [], groups: ['kasse'] } }, null, 'approve', actor('anna'), c)).toMatch(/gehörst nicht/);
    expect(approvalProblem({ ...cfg, approvers: { users: [], groups: ['kasse'] } }, null, 'approve', actor('anna', { groups: ['kasse'] }), c)).toBeNull();
    expect(approvalProblem(cfg, null, 'approve', actor('anna', { canEdit: false }), c)).toMatch(/Bearbeitungsrecht/);
    expect(approvalProblem(cfg, { status: 'approved', need: 1, by: [{ userId: 'x', at: '' }] }, 'reset', actor('anna'), c)).toMatch(/Besitzer/);
    expect(fieldTestMatches(field, null, { op: 'empty' })).toBe(true);
  });
});

import { formatSequence } from './fields.js';
import { dateReachedAt, triggerCardDate } from './automationTime.js';
import { describeAutomation } from './automation.js';

describe('Bausteine 0.81', () => {
  it('Laufende Nummer formatieren', () => {
    expect(formatSequence({ prefix: 'R-{JJJJ}-', digits: 4 }, 42, 2026)).toBe('R-2026-0042');
    expect(formatSequence({ prefix: 'B{JJ}/', digits: 3 }, 7, 2026)).toBe('B26/007');
  });
  it('Zeitpunkt aus Datumsfeld: drei Tage vorher, 9 Uhr', () => {
    const s = { startAt: null, startHasTime: false, dueAt: null, dueHasTime: false, custom: { skonto: '2026-11-10' } };
    const td = triggerCardDate(s, { which: 'due', fieldId: 'skonto' });
    expect(dateReachedAt(td.which, { mode: 'calendar', days: -3, time: '09:00' }, td.date, 'Europe/Berlin')!.toISOString()).toBe('2026-11-07T08:00:00.000Z');
    expect(triggerCardDate({ ...s, custom: {} }, { which: 'due', fieldId: 'skonto' }).date).toBeNull();
  });
  it('Sätze für Zahl rechnen und Folgekarte', () => {
    const ctx = { column: () => 'Offen', label: () => undefined, person: () => undefined, field: (id: string) => ({ id, name: id === 'm' ? 'Mahnstufe' : 'Gebühr', type: 'number' as const, options: [] }) };
    expect(
      describeAutomation(
        {
          trigger: { type: 'dateReached', which: 'start', fieldId: 'm', offset: { mode: 'calendar', days: -3, time: '09:00' } },
          when: { op: 'all', items: [] },
          actions: [
            { type: 'calcField', fieldId: 'm', op: 'add', value: 1 },
            { type: 'calcField', fieldId: 'm', op: 'add', value: null, fromFieldId: 'g' },
            { type: 'createCard', boardId: null, columnId: 'c', title: 'Zahlung: {titel}', copy: { fields: true, labels: false, description: false, assignees: false } },
          ],
        } as never,
        ctx,
      ),
    ).toBe('Wenn es 3 Kalendertage vor „Mahnstufe“ um 09:00 Uhr ist: 1 zu „Mahnstufe“ addieren, „Gebühr“ zu „Mahnstufe“ addieren, Folgekarte „Zahlung: {titel}“ in „Offen“ anlegen.');
  });
});

import { describe, expect, it } from 'vitest';
import { allDayIso } from './dates';
import { cardComparator, configFromParams, configToParams, dueBucket, matchesFilter, sameConfig, type ViewConfig } from './filter';
import type { CardSummary } from './types';

const now = new Date(2026, 9, 20, 12, 0);
let n = 0;
function card(p: Partial<CardSummary>): CardSummary {
  n++;
  return {
    id: `c${n}`,
    boardId: 'b',
    columnId: 'col',
    position: `a${n}`,
    title: `Karte ${n}`,
    labelIds: [],
    assigneeIds: [],
    priority: 0,
    blocked: false,
    completedAt: null,
    dueAt: null,
    dueHasTime: false,
    updatedAt: '2026-10-01T00:00:00.000Z',
    archivedAt: null,
    ...p,
  } as CardSummary;
}

describe('dueBucket', () => {
  it.each([
    [allDayIso('2026-10-19'), 'overdue'],
    [allDayIso('2026-10-20'), 'today'],
    [allDayIso('2026-10-27'), 'week'],
    [allDayIso('2026-10-28'), 'later'],
    [null, 'none'],
  ])('%s → %s', (dueAt, b) => expect(dueBucket({ dueAt, dueHasTime: false }, now)).toBe(b));
  it('heute 9 Uhr ist mittags schon überfällig', () => {
    expect(dueBucket({ dueAt: new Date(2026, 9, 20, 9).toISOString(), dueHasTime: true }, now)).toBe('overdue');
  });
});

describe('matchesFilter', () => {
  const ctx = { meId: 'u1', labelNames: new Map([['l1', 'Kunde Müller']]), now };
  const a = card({ title: 'Angebot schreiben', assigneeIds: ['u1'], labelIds: ['l1'], priority: 3, dueAt: allDayIso('2026-10-19') });
  const b = card({ title: 'Rechnung', assigneeIds: [], priority: 0, completedAt: '2026-10-18T00:00:00Z', dueAt: allDayIso('2026-10-18') });
  const c = card({ title: 'Blockiert', assigneeIds: ['u2'], blocked: true, labelIds: ['l2'] });

  const ids = (f: Parameters<typeof matchesFilter>[1]) => [a, b, c].filter((x) => matchesFilter(x, f, ctx)).map((x) => x.title);

  it('ohne Filter alles', () => expect(ids({})).toEqual(['Angebot schreiben', 'Rechnung', 'Blockiert']));
  it('ich / niemand', () => expect(ids({ assignees: ['me', 'none'] })).toEqual(['Angebot schreiben', 'Rechnung']));
  it('Label oder ohne Label', () => expect(ids({ labels: ['l2', 'none'] })).toEqual(['Rechnung', 'Blockiert']));
  it('Suche auch im Labelnamen, alle Wörter', () => {
    expect(ids({ q: 'müller angebot' })).toEqual(['Angebot schreiben']);
    expect(ids({ q: 'müller rechnung' })).toEqual([]);
  });
  it('erledigt ist nie überfällig', () => expect(ids({ due: ['overdue'] })).toEqual(['Angebot schreiben']));
  it('Gruppen werden mit UND verknüpft', () => expect(ids({ assignees: ['me'], priority: [0] })).toEqual([]));
  it('erledigte ausblenden / nur erledigte', () => {
    expect(ids({ completed: 'hide' })).toEqual(['Angebot schreiben', 'Blockiert']);
    expect(ids({ completed: 'only' })).toEqual(['Rechnung']);
  });
  it('nur blockierte', () => expect(ids({ blocked: true })).toEqual(['Blockiert']));
});

describe('Sortierung', () => {
  const x = card({ title: 'b', priority: 1, dueAt: allDayIso('2026-10-25'), position: 'a1', updatedAt: '2026-10-02T00:00:00Z' });
  const y = card({ title: 'A', priority: 4, dueAt: null, position: 'a2', updatedAt: '2026-10-03T00:00:00Z' });
  const z = card({ title: 'c', priority: 4, dueAt: allDayIso('2026-10-21'), position: 'a3', updatedAt: '2026-10-01T00:00:00Z' });
  const t = (s: Parameters<typeof cardComparator>[0]) => [z, y, x].sort(cardComparator(s)).map((c) => c.title);
  it('manuell', () => expect(t('manual')).toEqual(['b', 'A', 'c']));
  it('Frist, ohne Frist zuletzt', () => expect(t('due')).toEqual(['c', 'b', 'A']));
  it('Priorität, bei Gleichstand manuell', () => expect(t('priority')).toEqual(['A', 'c', 'b']));
  it('zuletzt geändert', () => expect(t('updated')).toEqual(['A', 'b', 'c']));
  it('Titel', () => expect(t('title')).toEqual(['A', 'b', 'c']));
});

describe('URL', () => {
  it('Rundlauf', () => {
    const c: ViewConfig = {
      filter: { q: 'angebot', assignees: ['me', 'u2'], labels: ['l1'], due: ['overdue', 'today'], priority: [3, 4], blocked: true, completed: 'hide' },
      sort: 'due',
      density: 'compact',
    };
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(configToParams(c))) if (v) p.set(k, v);
    expect(sameConfig(configFromParams(p), c)).toBe(true);
  });
  it('ungültige Werte werden ignoriert', () => {
    const c = configFromParams(new URLSearchParams('due=gestern,today&prio=9,2&sort=chaos&dens=riesig&done=vielleicht'));
    expect(c).toEqual({ filter: { due: ['today'], priority: [2] }, sort: 'manual', density: 'standard' });
  });
});

import { describeAutomation } from './automation';
describe('Automationen beschreiben', () => {
  const ctx = { column: (id: string) => ({ c1: 'Erledigt' })[id], label: () => 'Dringend', person: () => 'Alex' };
  it('als Satz', () => {
    expect(describeAutomation({ trigger: { type: 'moved', columnId: 'c1' }, conditions: [{ type: 'priorityAtLeast', value: 3 }], actions: [{ type: 'complete' }, { type: 'setDue', days: 1 }] }, ctx)).toBe(
      'Wenn eine Karte in „Erledigt“ kommt und die Priorität mindestens „hoch“ ist: als erledigt markieren, Frist auf morgen setzen.',
    );
  });
  it('kein doppelter Punkt nach Zitat', () => {
    expect(describeAutomation({ trigger: { type: 'overdue' }, conditions: [], actions: [{ type: 'notify', text: 'Bitte prüfen.' }] }, ctx)).toBe(
      'Wenn die Frist überschritten ist: Zuständige benachrichtigen: „Bitte prüfen.“',
    );
  });
});

import { filterChips } from './filter';
describe('Filter-Chips', () => {
  const names = { member: (id: string) => (id === 'u1' ? 'Anna' : undefined), label: (id: string) => (id === 'l1' ? 'Bug' : undefined) };
  const base: ViewConfig = { filter: {}, sort: 'manual', density: 'standard' };
  it('ohne Filter keine Chips', () => {
    expect(filterChips(base, names)).toEqual([]);
    expect(filterChips({ ...base, density: 'compact' }, names)).toEqual([]);
  });
  it('jeder Wert ein Chip, Entfernen lässt den Rest stehen', () => {
    const c: ViewConfig = { ...base, filter: { q: ' Test ', assignees: ['me', 'u1'], labels: ['l1', 'none'], due: ['overdue'], priority: [4], blocked: true, completed: 'hide' }, sort: 'due', lanes: 'owner', emptyLanes: true };
    const chips = filterChips(c, names);
    expect(chips.map((x) => x.label)).toEqual([
      'Suche: „Test“',
      'Zuständig: Ich',
      'Zuständig: Anna',
      'Label: Bug',
      'Ohne Label',
      'Frist: Überfällig',
      'Priorität: Dringend',
      'Nur blockierte',
      'Erledigte ausgeblendet',
      'Sortiert: Frist',
      'Zeilen: Hauptverantwortlich',
    ]);
    const noAnna = chips.find((x) => x.key === 'a:u1')!.without;
    expect(noAnna.filter.assignees).toEqual(['me']);
    expect(noAnna.filter.labels).toEqual(['l1', 'none']);
    const noDue = chips.find((x) => x.key === 'd:overdue')!.without;
    expect('due' in noDue.filter).toBe(false);
    const noLanes = chips.find((x) => x.key === 'lanes')!.without;
    expect(noLanes.lanes).toBeUndefined();
    expect(noLanes.emptyLanes).toBeUndefined();
    expect(noLanes.sort).toBe('due');
  });
});


it('erhält getrennte Status- und Farboptionen in URLs und ignoriert ungültige Werte',()=>{
 const config:ViewConfig={filter:{},sort:'manual',density:'standard',boardStatus:'both',listStatus:'icon',columnColorMode:'icon'};
 const params=new URLSearchParams(Object.entries(configToParams(config)).filter((entry):entry is [string,string]=>entry[1]!==null));
 expect(configFromParams(params)).toEqual(config);
 expect(configFromParams(new URLSearchParams('bstatus=unknown&lstatus=unknown&colcolor=unknown'))).toEqual({filter:{},sort:'manual',density:'standard'});
 expect(sameConfig({...config,boardStatus:undefined}, {...config,boardStatus:'title'})).toBe(true);
});

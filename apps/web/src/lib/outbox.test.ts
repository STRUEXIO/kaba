import { describe, expect, it } from 'vitest';
import type { CardSummary } from '@kaba/shared';
import { Outbox, type OutboxOp, type SendResult } from './outbox';

/** Server mit Versionsprüfung wie PATCH /cards/:id */
function fake() {
  const cards = new Map<string, { version: number; title: string }>([['k1', { version: 3, title: 'Alt' }]]);
  let online = true;
  const seen = new Set<string>();
  const calls: string[] = [];
  const send = async (op: OutboxOp, expected: number | undefined): Promise<SendResult> => {
    if (!online) return { ok: false, reason: 'offline' };
    calls.push(`${op.kind}:${op.cardId}:${expected ?? '-'}`);
    const card = (id: string) => ({ id, version: cards.get(id)!.version }) as CardSummary;
    if (seen.has(op.id)) return { ok: true, card: card(op.cardId) };
    if (op.kind === 'create') cards.set(op.cardId, { version: 1, title: op.title });
    else if (op.kind === 'move') {
      /* Verschieben ändert die Version nicht */
    } else if (op.kind === 'update') {
      const c = cards.get(op.cardId)!;
      const versioned = 'title' in op.patch;
      if (versioned && c.version !== expected) return { ok: false, reason: 'conflict', message: 'Konflikt', card: card(op.cardId) };
      if (versioned) c.version++;
      if (op.patch.title) c.title = op.patch.title;
    }
    seen.add(op.id);
    return { ok: true, card: card(op.cardId) };
  };
  return { cards, send, calls, setOnline: (v: boolean) => (online = v) };
}
const base = { boardId: 'b', label: 'x' };

describe('Outbox (0.44)', () => {
  it('überträgt der Reihe nach und verkettet Versionen – auch nach Unterbrechung', async () => {
    const f = fake();
    const done: string[][] = [];
    const ob = new Outbox(f.send, null, (b) => done.push(b));
    ob.account = 'a';
    await ob.add({ ...base, id: 'op1', kind: 'move', cardId: 'k1', columnId: 'c2', beforeId: null, afterId: null });
    await ob.add({ ...base, id: 'op2', kind: 'update', cardId: 'k1', patch: { title: 'Neu' }, baseVersion: 3, chained: true });
    await ob.add({ ...base, id: 'op3', kind: 'create', cardId: 'n1', columnId: 'c1', title: 'Offline angelegt', placement: 'bottom' });
    await ob.add({ ...base, id: 'op4', kind: 'update', cardId: 'n1', patch: { title: 'Umbenannt' }, baseVersion: 1, chained: true });
    f.setOnline(false);
    await ob.flush();
    expect(ob.pendingCount()).toBe(4);
    f.setOnline(true);
    await ob.flush();
    expect(ob.getSnapshot()).toEqual([]);
    expect(f.cards.get('k1')).toEqual({ version: 4, title: 'Neu' });
    expect(f.cards.get('n1')!.title).toBe('Umbenannt');
    expect(f.calls).toEqual(['move:k1:-', 'update:k1:3', 'create:n1:-', 'update:n1:1']);
    expect(done).toEqual([['b']]);
  });

  it('Konflikt bleibt stehen und hält spätere Änderungen derselben Karte zurück; „Trotzdem übernehmen“ überträgt bewusst', async () => {
    const f = fake();
    const ob = new Outbox(f.send, null);
    ob.account = 'a';
    f.cards.get('k1')!.version = 9; // inzwischen anderswo geändert
    await ob.add({ ...base, id: 'u1', kind: 'update', cardId: 'k1', patch: { title: 'Meins' }, baseVersion: 3, chained: false });
    await ob.add({ ...base, id: 'u2', kind: 'update', cardId: 'k1', patch: { priority: 2 }, baseVersion: 3, chained: true });
    await ob.flush();
    const s = ob.getSnapshot();
    expect(s.map((o) => o.status)).toEqual(['conflict', 'conflict']);
    expect(s[1]?.blockedByPrevious).toBe(true);
    // Retrying must still release dependent edits if the UI language has changed.
    s[1]!.message = 'An earlier change to this card was not applied.';
    expect(f.cards.get('k1')!.title).toBe('Alt');
    await ob.retry('u1', 9);
    expect(ob.getSnapshot()).toEqual([]);
    expect(f.cards.get('k1')).toEqual({ version: 10, title: 'Meins' });
  });

  it('zwei eigene Änderungen nacheinander: zweite baut auf der ersten auf; fremde Änderung dazwischen wird Konflikt', async () => {
    const f = fake();
    const ob = new Outbox(f.send, null);
    ob.account = 'a';
    await ob.add({ ...base, id: 'a1', kind: 'update', cardId: 'k1', patch: { title: 'Eins' }, baseVersion: 3, chained: false });
    await ob.add({ ...base, id: 'a2', kind: 'move', cardId: 'k1', columnId: 'c2', beforeId: null, afterId: null });
    await ob.add({ ...base, id: 'a3', kind: 'update', cardId: 'k1', patch: { title: 'Zwei' }, baseVersion: 3, chained: true });
    await ob.flush();
    expect(ob.getSnapshot()).toEqual([]);
    expect(f.cards.get('k1')).toEqual({ version: 5, title: 'Zwei' });
    // Fremde Änderung zwischen Ablage und Übertragung
    await ob.add({ ...base, id: 'b1', kind: 'move', cardId: 'k1', columnId: 'c1', beforeId: null, afterId: null });
    await ob.add({ ...base, id: 'b2', kind: 'update', cardId: 'k1', patch: { title: 'Drei' }, baseVersion: 5, chained: true });
    f.cards.get('k1')!.version = 6;
    await ob.flush();
    expect(ob.getSnapshot().map((o) => [o.id, o.status])).toEqual([['b2', 'conflict']]);
  });

  it('Wiederholung nach verlorener Antwort ergibt keinen Doppeleintrag', async () => {
    const f = fake();
    const ob = new Outbox(f.send, null);
    ob.account = 'a';
    await ob.add({ ...base, id: 'c1', kind: 'create', cardId: 'n2', columnId: 'c1', title: 'Eins', placement: 'bottom' });
    await f.send(ob.getSnapshot()[0]!, undefined); // erste Übertragung kam an, Antwort verloren
    await ob.flush();
    expect([...f.cards.keys()].filter((k) => k === 'n2')).toHaveLength(1);
    expect(f.cards.get('n2')!.version).toBe(1);
  });

  it('0.48: Stand der Beschreibung wird um den eigenen Schritt weitergezählt, fremde Schritte bleiben Konflikt', async () => {
    let rev = 5;
    const send = async (op: OutboxOp): Promise<SendResult> => {
      if (op.kind !== 'update') return { ok: true };
      if (op.patch.expectedDescriptionRev !== undefined && op.patch.expectedDescriptionRev !== rev) return { ok: false, reason: 'conflict', message: 'Konflikt' };
      rev++;
      return { ok: true, card: { id: op.cardId, version: 3, descriptionRev: rev } as CardSummary };
    };
    const ob = new Outbox(send, null);
    ob.account = 'a';
    await ob.add({ ...base, id: 'd1', kind: 'update', cardId: 'k1', patch: { description: '<p>1</p>', expectedDescriptionRev: 5 }, baseVersion: 3, chained: false });
    await ob.add({ ...base, id: 'd2', kind: 'update', cardId: 'k1', patch: { description: '<p>2</p>', expectedDescriptionRev: 5 }, baseVersion: 3, chained: true });
    await ob.flush();
    expect(ob.getSnapshot()).toEqual([]);
    expect(rev).toBe(7);
    // Jemand schreibt gemeinsam weiter → nächste Offline-Fassung ist ein Konflikt; „trotzdem“ ohne Prüfung
    rev = 9;
    await ob.add({ ...base, id: 'd3', kind: 'update', cardId: 'k1', patch: { description: '<p>3</p>', expectedDescriptionRev: 7 }, baseVersion: 3, chained: false });
    await ob.flush();
    expect(ob.getSnapshot()[0]).toMatchObject({ status: 'conflict' });
    await ob.retry('d3', 3);
    expect(ob.getSnapshot()).toEqual([]);
    expect(rev).toBe(10);
  });
});

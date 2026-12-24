import { describe, expect, it } from 'vitest';
import { SerialSaver, type SerialState } from './serialSave';

/** Server wie saveSessionAnswers: Revision muss passen, sonst 409 */
function fakeServer(delayMs: number) {
  const s = { revision: 0, value: '' as string, calls: 0, maxParallel: 0, active: 0 };
  const send = async (v: string, rev: number) => {
    s.calls++;
    s.active++;
    s.maxParallel = Math.max(s.maxParallel, s.active);
    await new Promise((r) => setTimeout(r, delayMs));
    s.active--;
    if (rev !== s.revision) throw Object.assign(new Error('conflict'), { status: 409, current: s.revision });
    s.revision++;
    s.value = v;
    return { revision: s.revision };
  };
  return { s, send };
}
const classify = (e: unknown) => ((e as { status?: number }).status === 409 ? ('conflict' as const) : ('offline' as const));

describe('SerialSaver (F01)', () => {
  it('speichert bei langsamer Antwort nacheinander und am Ende den neuesten Stand', async () => {
    const { s, send } = fakeServer(60);
    const states: SerialState<{ revision: number }>[] = [];
    const saver = new SerialSaver<string, { revision: number }>({ send, classify, onState: (x) => states.push(x), delayMs: 5 });
    saver.change('A');
    await new Promise((r) => setTimeout(r, 15));
    saver.change('B');
    await new Promise((r) => setTimeout(r, 15));
    saver.change('C');
    void saver.flush();
    await saver.flush();
    await new Promise((r) => setTimeout(r, 10));
    await saver.flush();
    expect(s.value).toBe('C');
    expect(s.maxParallel).toBe(1);
    expect(states.some((x) => x.kind === 'failed')).toBe(false);
    expect(saver.dirty).toBe(false);
    // „Gespeichert“ erst ganz am Ende
    expect(states.at(-1)?.kind).toBe('saved');
    expect(states.filter((x) => x.kind === 'saved').length).toBe(1);
    expect(saver.revision).toBe(s.revision);
  });

  it('echter Konflikt behält die Eingaben und speichert erst nach Entscheidung', async () => {
    const { s, send } = fakeServer(1);
    const states: SerialState<{ revision: number }>[] = [];
    const saver = new SerialSaver<string, { revision: number }>({ send, classify, onState: (x) => states.push(x), delayMs: 1 });
    s.revision = 3; // anderes Fenster hat inzwischen gespeichert
    saver.change('mein Text');
    await saver.flush();
    expect(states.at(-1)).toMatchObject({ kind: 'failed', reason: 'conflict' });
    expect(saver.dirty).toBe(true);
    saver.change('mein Text 2');
    await new Promise((r) => setTimeout(r, 10));
    expect(s.calls).toBe(1); // blockiert, kein stilles Überschreiben
    await saver.overwrite(3);
    expect(s.value).toBe('mein Text 2');
    expect(saver.dirty).toBe(false);
  });

  it('ohne Verbindung bleibt der Stand offen und wird später gespeichert', async () => {
    let fail = true;
    const { s, send } = fakeServer(1);
    const saver = new SerialSaver<string, { revision: number }>({ send: (v, r) => (fail ? Promise.reject(new Error('offline')) : send(v, r)), classify, onState: () => undefined, delayMs: 1 });
    saver.change('X');
    await saver.flush();
    expect(saver.dirty).toBe(true);
    fail = false;
    await saver.flush();
    expect(s.value).toBe('X');
  });
});

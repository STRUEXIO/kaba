import { beforeAll, expect, it } from 'vitest';
import type { Automation } from '@kaba/shared';
import { and, eq, like } from 'drizzle-orm';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';
import { db, schema } from '../src/db/index.js';

type App = Awaited<ReturnType<typeof makeApp>>;
type Snap = {
  columns: { id: string; title: string }[];
  labels: { id: string; name: string }[];
  cards: { id: string; columnId: string; labelIds: string[]; priority: number; custom: Record<string, unknown>; version: number }[];
};

/** Paket B Teil 1 (0.60): Zustandsregeln „Sobald erfüllt“ – Abnahmefälle T01, T02, T04, T05 (Teil) */
dbDescribe('Automationen 0.60: Zustandsregeln', () => {
  let app: App;
  let o: ReturnType<typeof client>;
  let cookie: string;
  let boardId: string;
  let snap: Snap;
  const col = (t: string) => snap.columns.find((c) => c.title === t)!.id;
  const lab = (n: string) => snap.labels.find((l) => l.name === n)!.id;
  const refresh = async () => (snap = (await o.get<Snap>(`/api/boards/${boardId}`)).data);
  const card = async (id: string) => (await refresh(), snap.cards.find((c) => c.id === id)!);
  const newCard = async (title: string, column: string) => (await o.post<{ id: string }>(`/api/boards/${boardId}/cards`, { columnId: col(column), title })).data.id;
  const move = (id: string, column: string) => o.post(`/api/cards/${id}/move`, { columnId: col(column), beforeId: null, afterId: null });
  const upload = async (cardId: string, name: string) => {
    const fd = new FormData();
    fd.set('file', new File([new Uint8Array(Buffer.from('%PDF-1.4\n%%EOF'))], name, { type: 'application/pdf' }));
    const r = await app.request(`/api/cards/${cardId}/attachments`, { method: 'POST', body: fd, headers: { cookie, origin: 'http://localhost:3999' } });
    return (await r.json()) as { id: string };
  };
  const runs = async (automationId: string, cardId: string) =>
    (await db.select().from(schema.automationRun).where(and(eq(schema.automationRun.automationId, automationId), eq(schema.automationRun.cardId, cardId)))).filter((r) => r.ok);
  const rule = async (body: Record<string, unknown>) => {
    const r = await o.post<Automation & { matching: number }>(`/api/boards/${boardId}/automations`, { schemaVersion: 2, trigger: { type: 'stateMet' }, ...body });
    expect(r.status, JSON.stringify(r.data)).toBe(201);
    return r.data;
  };
  let pruef: Automation;

  beforeAll(async () => {
    await resetDatabase();
    app = await makeApp();
    const owner = await createUser('owner@example.com', { first: true, name: 'Olga' });
    cookie = owner.cookie;
    o = client(app, owner.cookie);
    boardId = (await o.post<{ id: string }>('/api/boards', { title: 'Zustand', templateId: 'builtin:empty' })).data.id;
    await refresh();
    const names = ['Eingang', 'Prüfung', 'Erledigt'];
    for (const [i, c] of snap.columns.entries()) if (names[i]) await o.patch(`/api/columns/${c.id}`, { title: names[i] });
    for (const n of ['Prüfbereit', 'Alt']) await o.post(`/api/boards/${boardId}/labels`, { name: n, color: 'green' });
    await refresh();
  });

  it('Bestand: Anlegen führt nichts rückwirkend aus; Trefferliste und ausdrückliches Anwenden', async () => {
    const vorher = await newCard('Schon in Prüfung', 'Prüfung');
    await upload(vorher, 'alt.pdf');
    pruef = await rule({
      name: 'Prüfbereit',
      when: { op: 'all', items: [{ type: 'column', mode: 'in', columnIds: [col('Prüfung')] }, { type: 'files', kind: 'pdf', includeComments: false, min: 1 }, { type: 'done', value: false }] },
      actions: [{ type: 'labels', add: [lab('Prüfbereit')], remove: [] }],
    });
    expect(pruef).toMatchObject({ mode: 'state', matching: 1 });
    expect((await card(vorher)).labelIds).not.toContain(lab('Prüfbereit'));
    // Weitere Änderung bei weiterhin erfülltem Zustand: nichts
    await o.patch(`/api/cards/${vorher}/labels`, { add: [lab('Alt')], remove: [] });
    expect((await card(vorher)).labelIds).not.toContain(lab('Prüfbereit'));
    const m = (await o.get<{ cards: { id: string }[] }>(`/api/automations/${pruef.id}/matches`)).data.cards;
    expect(m.map((x) => x.id)).toEqual([vorher]);
    expect((await o.post(`/api/automations/${pruef.id}/apply`, { cardIds: [vorher], expectedRevision: 99 })).status).toBe(409);
    const ap = await o.post<{ done: number }>(`/api/automations/${pruef.id}/apply`, { cardIds: [vorher], expectedRevision: pruef.revision });
    expect(ap.data).toEqual({ done: 1, skipped: 0, failed: 0 });
    expect((await card(vorher)).labelIds).toContain(lab('Prüfbereit'));
    // Zweites Anwenden in derselben Phase: übersprungen
    expect((await o.post<{ skipped: number }>(`/api/automations/${pruef.id}/apply`, { cardIds: [vorher], expectedRevision: pruef.revision })).data.skipped).toBe(1);
  });

  it('T01: Datei zuerst, dann Prüfung – und umgekehrt: genau eine Ausführung', async () => {
    const a = await newCard('A: Datei zuerst', 'Eingang');
    await upload(a, 'a.pdf');
    expect(await runs(pruef.id, a)).toHaveLength(0);
    await move(a, 'Prüfung');
    expect((await card(a)).labelIds).toContain(lab('Prüfbereit'));
    const b = await newCard('B: Prüfung zuerst', 'Prüfung');
    expect(await runs(pruef.id, b)).toHaveLength(0);
    await upload(b, 'b.pdf');
    expect((await card(b)).labelIds).toContain(lab('Prüfbereit'));
    expect(await runs(pruef.id, a)).toHaveLength(1);
    expect(await runs(pruef.id, b)).toHaveLength(1);
  });

  it('T02: weitere Änderungen ohne Wiederholung; letzte Datei weg und neu → neue Phase', async () => {
    const c = await newCard('Phasen', 'Prüfung');
    const f = await upload(c, 'erste.pdf');
    await upload(c, 'zweite.pdf');
    await o.post(`/api/cards/${c}/comments`, { body: 'Kommentar' });
    expect(await runs(pruef.id, c)).toHaveLength(1);
    const all = (await o.get<{ attachments: { id: string }[] }>(`/api/cards/${c}`)).data.attachments;
    for (const x of all) await o.del(`/api/attachments/${x.id}`);
    expect(await runs(pruef.id, c)).toHaveLength(1);
    await upload(c, 'neu.pdf');
    const r = await runs(pruef.id, c);
    expect(r.map((x) => x.key)).toEqual(['state:1', 'state:2']);
    expect(f.id).toBeTruthy();
  });

  it('Neue Karte, die beim Anlegen schon passt, löst aus; Erledigt beendet den Zustand', async () => {
    const r = await rule({
      name: 'Ohne Checkliste in Prüfung',
      when: { op: 'all', items: [{ type: 'column', mode: 'in', columnIds: [col('Prüfung')] }, { type: 'checklist', op: 'none' }, { type: 'dates', which: 'due', op: 'missing' }] },
      actions: [{ type: 'setPriority', value: 3 }],
    });
    const c = await newCard('Neu in Prüfung', 'Prüfung');
    expect((await card(c)).priority).toBe(3);
    expect(await runs(r.id, c)).toHaveLength(1);
    await o.patch(`/api/automations/${r.id}`, { enabled: false });
  });

  it('Nur einmal je Karte: neue Phasen laufen nicht erneut; Zurücksetzen ist ausdrücklich', async () => {
    const r = await rule({
      name: 'Einmal',
      once: true,
      when: { op: 'all', items: [{ type: 'labels', mode: 'any', labelIds: [lab('Alt')] }] },
      actions: [{ type: 'setPriority', value: 4 }],
    });
    const c = await newCard('Einmalig', 'Eingang');
    const lbl = (add: string[], remove: string[]) => o.patch(`/api/cards/${c}/labels`, { add, remove });
    await lbl([lab('Alt')], []);
    await lbl([], [lab('Alt')]);
    await lbl([lab('Alt')], []);
    expect(await runs(r.id, c)).toHaveLength(1);
    expect((await o.post<{ reset: number }>(`/api/automations/${r.id}/reset-once`, {})).data.reset).toBeGreaterThan(0);
    await lbl([], [lab('Alt')]);
    await lbl([lab('Alt')], []);
    expect(await runs(r.id, c)).toHaveLength(2);
    await o.patch(`/api/automations/${r.id}`, { enabled: false });
  });

  it('Fehlschlag: Phase bleibt offen, Wiederholung mit demselben Schlüssel, danach keine zweite Ausführung', async () => {
    const helper = await createUser('helfer@example.com', { name: 'Hilde' });
    await o.post(`/api/boards/${boardId}/members`, { email: 'helfer@example.com', role: 'editor' });
    const pf = (await o.post<{ id: string }>(`/api/boards/${boardId}/fields`, { name: 'Prüfer', type: 'person' })).data.id;
    const r = await rule({
      name: 'Prüfer setzen',
      when: { op: 'all', items: [{ type: 'labels', mode: 'all', labelIds: [lab('Prüfbereit'), lab('Alt')] }] },
      actions: [{ type: 'setField', fieldId: pf, value: helper.id }],
    });
    await o.del(`/api/boards/${boardId}/members/${helper.id}?quelle=direkt`);
    const c = await newCard('Mit Prüfer', 'Eingang');
    await o.patch(`/api/cards/${c}/labels`, { add: [lab('Prüfbereit'), lab('Alt')], remove: [] });
    const failed = await db.select().from(schema.automationRun).where(and(eq(schema.automationRun.automationId, r.id), eq(schema.automationRun.cardId, c)));
    expect(failed.map((x) => x.ok)).toEqual([false]);
    const [st] = await db.select().from(schema.automationState).where(and(eq(schema.automationState.automationId, r.id), eq(schema.automationState.cardId, c)));
    expect(st).toMatchObject({ satisfied: true, phase: 1, failedPhase: 1, ranPhase: 0 });
    // Person wieder da; eine beliebige Änderung wiederholt den Lauf genau einmal
    await o.post(`/api/boards/${boardId}/members`, { email: 'helfer@example.com', role: 'editor' });
    await o.patch(`/api/cards/${c}`, { priority: 1, expectedVersion: (await card(c)).version });
    expect((await card(c)).custom[pf]).toBe(helper.id);
    await o.patch(`/api/cards/${c}`, { priority: 2, expectedVersion: (await card(c)).version });
    const ok = await db
      .select()
      .from(schema.automationRun)
      .where(and(eq(schema.automationRun.automationId, r.id), eq(schema.automationRun.cardId, c), like(schema.automationRun.key, 'state:%')));
    expect(ok.map((x) => x.key)).toEqual(['state:1']);
    await o.patch(`/api/automations/${r.id}`, { enabled: false });
  });

  it('Zustand durch andere Regel erreicht; Vorschau erklärt; Ändern der Regel setzt neue Ausgangsbasis', async () => {
    const ev = await o.post<Automation>(`/api/boards/${boardId}/automations`, {
      schemaVersion: 2,
      name: 'Erledigt-Spalte',
      trigger: { type: 'moved', columnId: col('Erledigt') },
      when: { op: 'all', items: [] },
      actions: [{ type: 'labels', add: [lab('Alt')], remove: [] }],
    });
    const st = await rule({ name: 'Alt hoch', when: { op: 'all', items: [{ type: 'labels', mode: 'any', labelIds: [lab('Alt')] }, { type: 'column', mode: 'in', columnIds: [col('Erledigt')] }] }, actions: [{ type: 'setPriority', value: 4 }] });
    const c = await newCard('Kette', 'Eingang');
    await move(c, 'Erledigt');
    expect((await card(c)).priority).toBe(4);
    const p = await o.post<{ stateNote: string; conditionsMet: boolean }>(`/api/boards/${boardId}/automations/preview`, {
      cardId: c,
      rule: { name: 'x', schemaVersion: 2, trigger: { type: 'stateMet' }, when: st.when, actions: st.actions },
    });
    expect(p.data.conditionsMet).toBe(true);
    expect(p.data.stateNote).toContain('nächsten Eintritt');
    // Regel ändern: passende Karten werden nicht rückwirkend ausgeführt
    const n = await runs(st.id, c);
    await o.patch(`/api/automations/${st.id}`, { schemaVersion: 2, actions: [{ type: 'setPriority', value: 1 }], expectedRevision: st.revision });
    expect(await runs(st.id, c)).toHaveLength(n.length);
    expect((await card(c)).priority).toBe(4);
    // Ohne Bedingung geht „Sobald erfüllt“ nicht
    expect((await o.post(`/api/boards/${boardId}/automations`, { schemaVersion: 2, name: 'leer', trigger: { type: 'stateMet' }, when: { op: 'all', items: [] }, actions: [{ type: 'reopen' }] })).status).toBe(400);
    await o.patch(`/api/automations/${ev.data.id}`, { enabled: false });
  });

  it('T04/T05: Aktivieren bei parallelen Änderungen – kein Bestandslauf, kein verlorener Übergang; paralleles Anwenden genau einmal', async () => {
    const cards: string[] = [];
    for (let i = 0; i < 8; i++) cards.push(await newCard(`P${i}`, 'Eingang'));
    const created = o.post<Automation>(`/api/boards/${boardId}/automations`, {
      schemaVersion: 2,
      name: 'Parallel',
      trigger: { type: 'stateMet' },
      when: { op: 'all', items: [{ type: 'column', mode: 'in', columnIds: [col('Erledigt')] }] },
      actions: [{ type: 'setPriority', value: 2 }],
    });
    const moves = cards.map((c) => move(c, 'Erledigt'));
    const [r] = await Promise.all([created, ...moves]);
    const id = r.data.id;
    // Danach noch eine Karte neu hinein: muss laufen
    const late = await newCard('Spät', 'Eingang');
    await move(late, 'Erledigt');
    for (const c of [...cards, late]) {
      const [st] = await db.select().from(schema.automationState).where(and(eq(schema.automationState.automationId, id), eq(schema.automationState.cardId, c)));
      expect(st, c).toMatchObject({ satisfied: true });
      expect(st!.ranPhase).toBe(st!.phase); // entweder ausgeführt oder als Bestand übernommen – nie offen
      expect((await runs(id, c)).length).toBeLessThanOrEqual(1);
    }
    expect(await runs(id, late)).toHaveLength(1);
    // Zwei gleichzeitige Anwendungen auf dieselbe Bestandskarte → genau ein Lauf
    const bestand = cards[0]!;
    const rev = (await o.get<{ automations: Automation[] }>(`/api/boards/${boardId}/automations`)).data.automations.find((a) => a.id === id)!.revision;
    const before = (await runs(id, bestand)).length;
    const res = await Promise.all([1, 2].map(() => o.post<{ done: number; skipped: number }>(`/api/automations/${id}/apply`, { cardIds: [bestand], expectedRevision: rev })));
    const done = res.reduce((n, x) => n + x.data.done, 0);
    expect(done).toBeLessThanOrEqual(1);
    expect((await runs(id, bestand)).length - before).toBe(done);
  });
});

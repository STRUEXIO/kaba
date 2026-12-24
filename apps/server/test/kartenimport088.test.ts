import { beforeAll, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { parseCsvImport, parseTextImport, pastedTasks, type ImportPlan } from '@kaba/shared';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';
import { db, schema } from '../src/db/index.js';

type Snap = {
  columns: { id: string; title: string }[];
  labels: { id: string; name: string }[];
  cards: { id: string; title: string; columnId: string; labelIds: string[]; assigneeIds: string[]; dueAt: string | null; completedAt: string | null; checklistTotal: number; priority: number; position: string }[];
};
type Result = { cards: number; cardIds: string[]; columns: number; labels: number };

/** 0.88: Mehrere Karten auf einmal – Einfügen ins Kartenfeld und Dialog „Karten importieren …“ */
dbDescribe('Karten in ein bestehendes Board importieren (0.88)', () => {
  let o: ReturnType<typeof client>;
  let k: ReturnType<typeof client>;
  let v: ReturnType<typeof client>;
  let ids: { o: string; k: string; fremd: string };
  let board: string;
  const snap = async () => (await o.get<Snap>(`/api/boards/${board}`)).data;
  const colId = async (title: string) => (await snap()).columns.find((c) => c.title === title)!.id;
  const inCol = async (columnId: string) =>
    (await snap()).cards
      .filter((c) => c.columnId === columnId)
      .sort((a, b) => (a.position < b.position ? -1 : 1))
      .map((c) => c.title);
  const imp = (c: ReturnType<typeof client>, plan: ImportPlan, extra: Record<string, unknown>) =>
    c.post<Result & { error?: string; details?: { importGates: { title: string }[]; total: number } }>(`/api/boards/${board}/import`, { plan, source: 'paste', ...extra });

  beforeAll(async () => {
    await resetDatabase();
    const app = await makeApp();
    const owner = await createUser('owner@example.com', { first: true, name: 'Olga' });
    const kollege = await createUser('kollege@example.com', { name: 'Karl' });
    const leser = await createUser('leser@example.com', { name: 'Lena' });
    const fremd = await createUser('fremd@example.com', { name: 'Fritz' });
    ids = { o: owner.id, k: kollege.id, fremd: fremd.id };
    o = client(app, owner.cookie);
    k = client(app, kollege.cookie);
    v = client(app, leser.cookie);
    board = (await o.post<{ id: string }>('/api/boards', { title: 'Sommerfest' })).data.id;
    await o.post(`/api/boards/${board}/members`, { email: 'kollege@example.com', role: 'editor' });
    await o.post(`/api/boards/${board}/members`, { email: 'leser@example.com', role: 'viewer' });
  });

  it('Eingefügte Liste: Erkennung ab zwei Zeilen, Bullets und Nummern weg', () => {
    expect(pastedTasks('Nur eine Aufgabe')).toBeNull();
    expect(pastedTasks('Eine\n\n')).toBeNull();
    const p = pastedTasks('- Getränke #Einkauf @15.6.2027\n2. Plakat\n  [ ] A3\n• Helfer')!;
    expect(p.plan.cards.map((c) => c.title)).toEqual(['Getränke', 'Plakat', 'Helfer']);
    expect(p.plan.cards[1]!.checklist).toEqual([{ text: 'A3', done: false }]);
  });

  it('Liste in eine Spalte: Reihenfolge, Labels per Name, neue Labels, Termine, Checkliste, Verlauf', async () => {
    const target = (await snap()).columns[0]!.id;
    await o.post(`/api/boards/${board}/cards`, { columnId: target, title: 'Schon da' });
    const labelsBefore = (await snap()).labels;
    const existing = labelsBefore.find((l) => l.name)!; // Einfaches Kanban bringt benannte Labels mit
    const text = `- Getränke bestellen #${existing.name.toUpperCase().replace(/\s+/g, '_')} @15.6.2027\n- Plakat #Werbung\n  [ ] Format A3\n  [x] Logo\n- Helferliste`;
    const plan = pastedTasks(text)!.plan;
    const r = await imp(o, plan, { columnId: target });
    expect(r.status).toBe(201);
    expect(r.data).toMatchObject({ cards: 3, columns: 0, labels: 1 });
    expect(await inCol(target)).toEqual(['Schon da', 'Getränke bestellen', 'Plakat', 'Helferliste']);
    const s = await snap();
    const getr = s.cards.find((c) => c.title === 'Getränke bestellen')!;
    expect(getr.labelIds).toEqual([existing.id]);
    expect(getr.dueAt?.slice(0, 10)).toBe('2027-06-15');
    const werbung = s.labels.find((l) => l.name === 'Werbung')!;
    expect(s.cards.find((c) => c.title === 'Plakat')!).toMatchObject({ labelIds: [werbung.id], checklistTotal: 2 });
    const [act] = await db.select().from(schema.cardActivity).where(and(eq(schema.cardActivity.cardId, getr.id), eq(schema.cardActivity.type, 'created')));
    expect(act!.data).toMatchObject({ source: 'eingefügtem Text' });
    // Anlegende Person beobachtet die Karten
    const w = await db.select().from(schema.cardWatcher).where(eq(schema.cardWatcher.cardId, getr.id));
    expect(w.map((x) => x.userId)).toEqual([ids.o]);
  });

  it('„Oben einfügen“ behält die Reihenfolge der Liste', async () => {
    const target = await colId('Erledigt').catch(() => '');
    const col = target || (await snap()).columns.at(-1)!.id;
    const r = await imp(o, pastedTasks('Eins\nZwei\nDrei')!.plan, { columnId: col, placement: 'top' });
    expect(r.status).toBe(201);
    expect((await inCol(col)).slice(0, 3)).toEqual(['Eins', 'Zwei', 'Drei']);
  });

  it('Spalten aus der Quelle: passende per Name (Groß/klein egal), fehlende hinten neu', async () => {
    const s0 = await snap();
    const first = s0.columns[0]!;
    const text = `## ${first.title.toUpperCase()}\n- Alpha\n## Abnahme\n- Beta\n- Gamma`;
    const r = await imp(o, parseTextImport(text).plan, { columnId: s0.columns[1]!.id, useSourceColumns: true, source: 'text' });
    expect(r.status).toBe(201);
    expect(r.data.columns).toBe(1);
    const s = await snap();
    expect(s.columns.at(-1)!.title).toBe('Abnahme');
    expect(s.cards.find((c) => c.title === 'Alpha')!.columnId).toBe(first.id);
    expect(await inCol(s.columns.at(-1)!.id)).toEqual(['Beta', 'Gamma']);
    // Ohne „Spalten übernehmen“ landet alles in der Zielspalte, nichts Neues entsteht
    const r2 = await imp(o, parseTextImport('## Irgendwo\n- Delta').plan, { columnId: first.id, source: 'text' });
    expect(r2.data.columns).toBe(0);
    expect((await snap()).cards.find((c) => c.title === 'Delta')!.columnId).toBe(first.id);
  });

  it('Personen: nur wer Zugang zum Board hat; Rest als Name in der Beschreibung; Meldung an Zuständige', async () => {
    const csv = 'Titel;Zuständig;Priorität\nZelt aufbauen;Karl;hoch\nKasse;Fritz;\n';
    const parsed = parseCsvImport(csv);
    const keyOf = (n: string) => parsed.plan.members.find((m) => m.name === n)!.key;
    const target = (await snap()).columns[0]!.id;
    const r = await imp(o, parsed.plan, { columnId: target, source: 'csv', memberMap: { [keyOf('Karl')]: ids.k, [keyOf('Fritz')]: ids.fremd } });
    expect(r.status).toBe(201);
    const s = await snap();
    const zelt = s.cards.find((c) => c.title === 'Zelt aufbauen')!;
    const kasse = s.cards.find((c) => c.title === 'Kasse')!;
    expect(zelt.assigneeIds).toEqual([ids.k]);
    expect(zelt.priority).toBeGreaterThan(0);
    expect(kasse.assigneeIds).toEqual([]);
    const [row] = await db.select({ d: schema.card.description }).from(schema.card).where(eq(schema.card.id, kasse.id));
    expect(row!.d).toContain('Fritz');
    const notes = await db.select().from(schema.notification).where(and(eq(schema.notification.cardId, zelt.id), eq(schema.notification.userId, ids.k)));
    expect(notes.map((n) => n.type)).toContain('assigned');
  });

  it('Automationen laufen wie beim Anlegen von Hand', async () => {
    const s = await snap();
    const lab = s.labels.find((l) => l.name === 'Werbung')!.id;
    const rule = await o.post(`/api/boards/${board}/automations`, {
      schemaVersion: 2,
      name: 'Neu markieren',
      trigger: { type: 'created', columnId: null },
      when: { op: 'all', items: [] },
      actions: [{ type: 'labels', add: [lab], remove: [] }],
    });
    expect(rule.status).toBe(201);
    const r = await imp(o, pastedTasks('Auto eins\nAuto zwei')!.plan, { columnId: s.columns[0]!.id });
    expect(r.status).toBe(201);
    const after = await snap();
    for (const t of ['Auto eins', 'Auto zwei']) expect(after.cards.find((c) => c.title === t)!.labelIds).toContain(lab);
    await o.patch(`/api/automations/${(rule.data as { id: string }).id}`, { enabled: false });
  });

  it('Verbindliche Spaltenregel: alles oder nichts, mit Liste der Karten', async () => {
    const s = await snap();
    const col = s.columns[1]!;
    const lab = s.labels.find((l) => l.name === 'Werbung')!;
    expect((await o.patch(`/api/columns/${col.id}`, { entryGate: { when: { op: 'all', items: [{ type: 'labels', mode: 'any', labelIds: [lab.id] }] }, ownerOverride: true } })).status).toBe(200);
    const before = (await snap()).cards.length;
    const bad = await imp(k, pastedTasks('Ohne Label\nMit #Werbung\nAuch ohne')!.plan, { columnId: col.id });
    expect(bad.status).toBe(422);
    expect(bad.data.details!.total).toBe(2);
    expect(bad.data.details!.importGates.map((g) => g.title)).toEqual(['Ohne Label', 'Auch ohne']);
    expect((await snap()).cards.length).toBe(before);
    const ok = await imp(k, pastedTasks('Eins #Werbung\nZwei #werbung')!.plan, { columnId: col.id });
    expect(ok.status).toBe(201);
    await o.patch(`/api/columns/${col.id}`, { entryGate: null });
  });

  it('Rückgängig archiviert nur die eigenen Karten des Imports', async () => {
    const target = (await snap()).columns[0]!.id;
    const r = await imp(o, pastedTasks('Weg eins\nWeg zwei')!.plan, { columnId: target });
    const handmade = (await k.post<{ id: string }>(`/api/boards/${board}/cards`, { columnId: target, title: 'Von Karl' })).data.id;
    const u = await o.post<{ archived: number }>(`/api/boards/${board}/import/undo`, { cardIds: [...r.data.cardIds, handmade] });
    expect(u.data.archived).toBe(2);
    const titles = (await snap()).cards.map((c) => c.title);
    expect(titles).not.toContain('Weg eins');
    expect(titles).toContain('Von Karl');
  });

  it('Rechte und Grenzen: Betrachter nicht, fremde Spalte nicht, höchstens 500 Karten, opId einmalig', async () => {
    const target = (await snap()).columns[0]!.id;
    const plan = pastedTasks('A\nB')!.plan;
    expect((await imp(v, plan, { columnId: target })).status).toBe(403);
    const other = (await o.post<{ id: string }>('/api/boards', { title: 'Anderes' })).data.id;
    const otherCol = (await o.get<Snap>(`/api/boards/${other}`)).data.columns[0]!.id;
    expect((await imp(o, plan, { columnId: otherCol })).status).toBe(400);
    const big = pastedTasks(Array.from({ length: 501 }, (_, i) => `Aufgabe ${i + 1}`).join('\n'))!.plan;
    expect((await imp(o, big, { columnId: target })).status).toBe(400);
    const opId = crypto.randomUUID();
    expect((await imp(o, plan, { columnId: target, opId })).status).toBe(201);
    const again = await imp(o, plan, { columnId: target, opId });
    expect(again.status).toBe(200);
    expect(again.data).toMatchObject({ duplicate: true });
  });
});

import { beforeAll, expect, it } from 'vitest';
import type { CardHint, BoardContext, CardDetail, CardRelation, LibraryFile } from '@kaba/shared';
import { client, cookieFrom, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

type App = Awaited<ReturnType<typeof makeApp>>;
type Snap = { columns: { id: string; title: string }[]; relations?: CardRelation[]; relationCards?: { id: string; title: string }[]; cards: { id: string }[] };
type CardRes = { id: string; version: number };

dbDescribe('0.89 Kontext (K1), Beziehungen (K2), Handlungshinweise (K4)', () => {
  let app: App;
  let owner: Awaited<ReturnType<typeof createUser>>;
  let editor: Awaited<ReturnType<typeof createUser>>;
  let boardId: string;
  let other: string;
  let cols: Snap['columns'];
  const ids: Record<string, string> = {};
  const O = () => client(app, owner.cookie);
  const E = () => client(app, editor.cookie);
  const upload = async (path: string, name: string) => {
    const fd = new FormData();
    fd.set('file', new File([new Uint8Array(Buffer.from('%PDF-1.4 Briefing'))], name, { type: 'application/pdf' }));
    return app.request(path, { method: 'POST', body: fd, headers: { cookie: owner.cookie, origin: 'http://localhost:3999' } });
  };
  const ctx = async (who = O()) => (await who.get<BoardContext>(`/api/boards/${boardId}/context`)).data;

  beforeAll(async () => {
    await resetDatabase();
    app = await makeApp();
    owner = await createUser('owner@example.com', { first: true, name: 'Olga' });
    editor = await createUser('edit@example.com', { name: 'Emil' });
    boardId = (await O().post<{ id: string }>('/api/boards', { title: 'Tag der offenen Werkstatt' })).data.id;
    other = (await O().post<{ id: string }>('/api/boards', { title: 'Anderes Board' })).data.id;
    await O().post(`/api/boards/${boardId}/members`, { email: 'edit@example.com', role: 'editor' });
    cols = (await O().get<Snap>(`/api/boards/${boardId}`)).data.columns;
    for (const [k, t] of [
      ['briefing', 'Briefing und Ablauf'],
      ['einladung', 'Einladung'],
      ['programm', 'Programm'],
      ['druck', 'Druckauftrag'],
    ] as const)
      ids[k] = (await O().post<CardRes>(`/api/boards/${boardId}/cards`, { columnId: cols[0]!.id, title: t })).data.id;
    ids.fremd = (await O().post<CardRes>(`/api/boards/${other}/cards`, { columnId: (await O().get<Snap>(`/api/boards/${other}`)).data.columns[0]!.id, title: 'Fremd' })).data.id;
  });

  it('K-A01: schlichtes Board ohne Kontext – leer, keine Hinweise, erste Karte ohne Zusatzschritt', async () => {
    const c = await ctx();
    expect(c).toMatchObject({ description: null, outcome: null, refs: [], version: 0, canEdit: true });
    const detail = (await O().get<CardDetail>(`/api/cards/${ids.briefing}`)).data;
    expect(detail.hints).toBeUndefined();
    const snap = (await O().get<Snap>(`/api/boards/${boardId}`)).data;
    expect(snap.relations).toEqual([]);
  });

  it('K-A02: Kontext mit Bezügen, Titel aus dem Original, Versionsprüfung, Rechte, Entfernen löscht nichts', async () => {
    const lib = (await (await upload(`/api/boards/${boardId}/library/files`, 'Lageplan.pdf')).json()) as LibraryFile;
    const body = {
      description: 'Tag der offenen Werkstatt für etwa 80 Gäste.',
      outcome: 'Programm steht, Einladung ist raus',
      refs: [
        { kind: 'card', cardId: ids.briefing, purpose: 'Maßgebliches Briefing' },
        { kind: 'file', libraryFileId: lib.id, purpose: null },
        { kind: 'link', url: 'https://example.org/anmeldung', title: 'Anmeldeseite', purpose: '' },
      ],
      expectedVersion: 0,
    };
    // Nur Besitzer*innen (wie die Boardbeschreibung)
    expect((await E().put(`/api/boards/${boardId}/context`, body)).status).toBe(403);
    const saved = await O().put<BoardContext>(`/api/boards/${boardId}/context`, body);
    expect(saved.status, JSON.stringify(saved.data)).toBe(200);
    expect(saved.data.version).toBe(1);
    expect(saved.data.refs.map((r) => r.kind)).toEqual(['card', 'file', 'link']);
    expect(saved.data.refs[2]).toMatchObject({ purpose: null });
    // Alter Stand → 409 mit aktuellem Stand
    const stale = await O().put<{ details: { current: BoardContext } }>(`/api/boards/${boardId}/context`, { ...body, outcome: 'anders' });
    expect(stale.status).toBe(409);
    expect(stale.data.details.current.outcome).toBe('Programm steht, Einladung ist raus');
    // Ungültige Ziele: fremde Karte, unsichere Adresse, mehr als fünf
    expect((await O().put(`/api/boards/${boardId}/context`, { ...body, expectedVersion: 1, refs: [{ kind: 'card', cardId: ids.fremd, purpose: null }] })).status).toBe(400);
    expect((await O().put(`/api/boards/${boardId}/context`, { ...body, expectedVersion: 1, refs: [{ kind: 'link', url: 'javascript:alert(1)', title: 'x', purpose: null }] })).status).toBe(400);
    const six = Array.from({ length: 6 }, (_, i) => ({ kind: 'link', url: `https://example.org/${i}`, title: `L${i}`, purpose: null }));
    expect((await O().put(`/api/boards/${boardId}/context`, { ...body, expectedVersion: 1, refs: six })).status).toBe(400);
    // Beschreibung bleibt die Boardbeschreibung (ein Text, ein Ort)
    expect((await O().get<{ board: { description: string } }>(`/api/boards/${boardId}`)).data.board.description).toBe('Tag der offenen Werkstatt für etwa 80 Gäste.');
    // Titeländerung erscheint ohne zweite Pflege
    const v = (await O().get<CardRes>(`/api/cards/${ids.briefing}`)).data.version;
    await O().patch(`/api/cards/${ids.briefing}`, { title: 'Briefing (Fassung 2)', expectedVersion: v });
    const c = await ctx(E());
    expect(c.canEdit).toBe(false);
    expect(c.refs[0]).toMatchObject({ kind: 'card', title: 'Briefing (Fassung 2)', archived: false });
    // Archivierte Karte bleibt erkennbar
    await O().del(`/api/cards/${ids.briefing}`);
    expect((await ctx()).refs[0]).toMatchObject({ kind: 'card', archived: true });
    // Datei im Papierkorb: Lesende sehen nichts, Bearbeitende nur „nicht verfügbar“ ohne Namen
    await O().post(`/api/library/files/${lib.id}/trash`);
    const lesend = await ctx(E());
    expect(lesend.refs.map((r) => r.kind)).toEqual(['card', 'link']);
    const besitz = await ctx();
    expect(besitz.refs[1]).toEqual({ id: besitz.refs[1]!.id, kind: 'unavailable', purpose: null });
    expect(JSON.stringify(besitz.refs[1])).not.toContain('Lageplan');
    // Bezug entfernen löscht keine Inhalte; nicht verfügbare können ausdrücklich bleiben
    const rem = await O().put<BoardContext>(`/api/boards/${boardId}/context`, { description: c.description, outcome: c.outcome, refs: [], keepUnavailable: [besitz.refs[1]!.id], expectedVersion: besitz.version });
    expect(rem.data.refs.map((r) => r.kind)).toEqual(['unavailable']);
    await O().post(`/api/library/files/${lib.id}/restore`);
    expect((await ctx()).refs[0]).toMatchObject({ kind: 'file', file: { name: 'Lageplan.pdf' } });
    expect((await O().get(`/api/cards/${ids.briefing}`)).status).toBe(200);
  });

  it('Gastlink: Kontext lesbar, Bibliotheksdateien nicht', async () => {
    const link = (await O().post<{ url: string }>(`/api/boards/${boardId}/share-links`, { name: 'Gäste', role: 'viewer', expiresInDays: null })).data;
    const token = new URL(link.url).pathname.split('/').pop()!;
    const res = await client(app).raw('POST', `/api/share/${token}/join`, { name: 'Gerda Gast' });
    expect(res.status, await res.clone().text()).toBe(200);
    const g = client(app, cookieFrom(res));
    const got = await g.get<BoardContext>(`/api/boards/${boardId}/context`);
    expect(got.status, JSON.stringify(got.data)).toBe(200);
    const c = got.data;
    expect(c.canEdit).toBe(false);
    expect(c.refs.some((r) => r.kind === 'file' || r.kind === 'unavailable')).toBe(false);
    expect((await g.put(`/api/boards/${boardId}/context`, { description: null, outcome: null, refs: [], expectedVersion: c.version })).status).toBe(403);
  });

  it('K-A03: Beziehung an beiden Enden gleich, keine Duplikate/Gegenpaare, keine Abhängigkeit, Lösen lässt Karten bestehen', async () => {
    const r = await E().post<CardRelation>(`/api/boards/${boardId}/relations`, { kind: 'basis', fromId: ids.programm, toId: ids.einladung });
    expect(r.status, JSON.stringify(r.data)).toBe(201);
    // Gegenpaar und zweite Art für dasselbe Paar: abgelehnt
    expect((await E().post(`/api/boards/${boardId}/relations`, { kind: 'basis', fromId: ids.einladung, toId: ids.programm })).status).toBe(409);
    expect((await E().post(`/api/boards/${boardId}/relations`, { kind: 'related', fromId: ids.einladung, toId: ids.programm })).status).toBe(409);
    // Selbstbezug, fremdes Board
    expect((await E().post(`/api/boards/${boardId}/relations`, { kind: 'related', fromId: ids.programm, toId: ids.programm })).status).toBe(400);
    expect((await O().post(`/api/boards/${boardId}/relations`, { kind: 'related', fromId: ids.programm, toId: ids.fremd })).status).toBe(400);
    // „related“ wird normalisiert gespeichert
    const rel = (await E().post<CardRelation>(`/api/boards/${boardId}/relations`, { kind: 'related', fromId: ids.druck, toId: ids.programm })).data;
    expect(rel.fromId < rel.toId).toBe(true);
    const snap = (await O().get<Snap & { cards: { id: string; dependsOn: string[] }[] }>(`/api/boards/${boardId}`)).data;
    expect(snap.relations).toHaveLength(2);
    // Keine unbeabsichtigte Abhängigkeit
    expect(snap.cards.find((c) => c.id === ids.einladung)!.dependsOn).toEqual([]);
    // Verlauf an beiden Enden
    const hist = (await O().get<{ type: string; data: { added?: string } }[]>(`/api/cards/${ids.einladung}/activity`)).data;
    expect(hist.some((a) => a.type === 'relation' && a.data.added === 'Baut auf „Programm“')).toBe(true);
    // Lösen
    expect((await E().del(`/api/relations/${r.data.id}`)).status).toBe(204);
    expect((await E().del(`/api/relations/${r.data.id}`)).status).toBe(404);
    expect((await O().get(`/api/cards/${ids.einladung}`)).status).toBe(200);
    // Archivierte Enden: Titel im Stand
    await O().del(`/api/cards/${ids.druck}`);
    const s2 = (await O().get<Snap>(`/api/boards/${boardId}`)).data;
    expect(s2.relationCards).toEqual([{ id: ids.druck, title: 'Druckauftrag' }]);
    // Export als Vorlage nimmt Beziehungen zwischen mitgenommenen Karten mit
    await O().post(`/api/boards/${boardId}/relations`, { kind: 'delivers', fromId: ids.programm, toId: ids.einladung });
    const file = (await O().get<{ template: { cards: { title: string; relations?: { kind: string; to: number }[] }[]; context?: { refs: unknown[] } } }>(`/api/boards/${boardId}/export`)).data;
    const prog = file.template.cards.find((c) => c.title === 'Programm')!;
    expect(prog.relations).toEqual([{ kind: 'delivers', to: file.template.cards.findIndex((c) => c.title === 'Einladung') }]);
    // Import der Datei legt neue Beziehungen mit neuen IDs an
    const imp = await O().post<{ id: string }>('/api/import/kaba', { file: { format: 'kaba-board', version: 1, title: 'Kopie', template: file.template }, title: 'Kopie', withCards: true });
    expect(imp.status, JSON.stringify(imp.data)).toBe(201);
    const copy = (await O().get<Snap>(`/api/boards/${imp.data.id}`)).data;
    expect(copy.relations).toHaveLength(1);
    expect(copy.cards.map((c) => c.id)).toContain(copy.relations![0]!.fromId);
  });

  it('K-A04: Relevanz gehört zur Zuordnung; „Ergebnis“ ist keine Freigabe', async () => {
    const att = (await (await upload(`/api/cards/${ids.programm}/attachments`, 'Programm.pdf')).json()) as { id: string };
    expect((await client(app).patch(`/api/attachments/${att.id}/relevance`, { relevance: 'result' })).status).toBe(401);
    const r = await E().patch(`/api/attachments/${att.id}/relevance`, { relevance: 'result' });
    expect(r.status).toBe(200);
    const d = (await O().get<CardDetail>(`/api/cards/${ids.programm}`)).data;
    expect(d.attachments.find((a) => a.id === att.id)!.relevance).toBe('result');
    expect((await E().patch(`/api/attachments/${att.id}/relevance`, { relevance: 'freigegeben' })).status).toBe(400);
    expect((await E().patch(`/api/attachments/${att.id}/relevance`, { relevance: null })).status).toBe(200);
    expect((await O().get<CardDetail>(`/api/cards/${ids.programm}`)).data.attachments.find((a) => a.id === att.id)!.relevance).toBeUndefined();
  });

  it('K-A06: Hinweis und tatsächlicher Wechsel stimmen überein; Ausnahme bleibt erhalten', async () => {
    const gate = { when: { op: 'all', items: [{ type: 'dates', which: 'due', op: 'set' }] }, message: null, ownerOverride: true };
    expect((await O().patch(`/api/columns/${cols[1]!.id}`, { entryGate: gate })).status).toBe(200);
    // K-R02: ohne gewähltes Ziel wird die Nachbarspalte nicht geraten
    expect((await E().get<CardDetail>(`/api/cards/${ids.einladung}`)).data.hints).toBeUndefined();
    const hintsTo = async (who: typeof E, cardId: string, to: string) => (await who().get<{ hints: CardHint[] }>(`/api/cards/${cardId}/hints?to=${to}`)).data.hints;
    const h = await hintsTo(E, ids.einladung, cols[1]!.id);
    expect(h).toHaveLength(1);
    expect(h[0]).toMatchObject({ kind: 'entryGate', columnTitle: cols[1]!.title, canOverride: false });
    expect(h[0]!.items).toEqual([{ text: expect.stringContaining('Frist'), target: { kind: 'due' } }]);
    // Besitzerin darf übergehen
    expect((await hintsTo(O, ids.einladung, cols[1]!.id))[0]!.canOverride).toBe(true);
    // Der tatsächliche Wechsel scheitert mit demselben Grund
    const mv = await E().post<{ details: { gate: { unmet: string[] } } }>(`/api/cards/${ids.einladung}/move`, { columnId: cols[1]!.id, beforeId: null, afterId: null });
    expect(mv.status).toBe(422);
    expect(mv.data.details.gate.unmet).toEqual([h[0]!.items[0]!.text]);
    // Frist setzen → Hinweis verschwindet, Wechsel geht
    const v = (await E().get<CardRes>(`/api/cards/${ids.einladung}`)).data.version;
    await E().patch(`/api/cards/${ids.einladung}`, { dueAt: '2026-11-20T00:00:00.000Z', dueHasTime: false, expectedVersion: v });
    expect(await hintsTo(E, ids.einladung, cols[1]!.id)).toEqual([]);
    expect((await E().post(`/api/cards/${ids.einladung}/move`, { columnId: cols[1]!.id, beforeId: null, afterId: null })).status).toBe(200);
    // Erledigte Arbeit wirkt nie blockiert
    const p = (await E().get<CardRes>(`/api/cards/${ids.programm}`)).data;
    await E().patch(`/api/cards/${ids.programm}`, { completed: true, expectedVersion: p.version });
    expect(await hintsTo(E, ids.programm, cols[1]!.id)).toEqual([]);
  });

  it('K-R02: nächster Schritt nur ausdrücklich – Weitergaberegel allgemein, Zielregel nur mit Ziel, Umordnen ändert nichts', async () => {
    const due = { when: { op: 'all', items: [{ type: 'dates', which: 'due', op: 'set' }] }, message: null, ownerOverride: false };
    const card = (await O().post<CardRes>(`/api/boards/${boardId}/cards`, { columnId: cols[0]!.id, title: 'Verzweigung' })).data.id;
    const last = cols[cols.length - 1]!;
    // Zielregel auf der LETZTEN Spalte (keine Nachbarin) – nur mit gewähltem Ziel sichtbar
    expect((await O().patch(`/api/columns/${last.id}`, { entryGate: due })).status).toBe(200);
    expect((await O().get<CardDetail>(`/api/cards/${card}`)).data.hints).toBeUndefined();
    const to = async (col: string) => (await O().get<{ hints: CardHint[] }>(`/api/cards/${card}/hints?to=${col}`)).data.hints;
    expect((await to(last.id))[0]).toMatchObject({ kind: 'entryGate', columnTitle: last.title });
    // Ziel ohne Regel: nichts; eigene Spalte als Ziel: nichts
    expect(await to(cols[2]!.id)).toEqual([]);
    expect(await to(cols[0]!.id)).toEqual([]);
    // Weitergaberegel der eigenen Spalte gilt für jeden nächsten Schritt – auch ohne Ziel und in der letzten Spalte
    expect((await O().patch(`/api/columns/${cols[0]!.id}`, { exitGate: due })).status).toBe(200);
    const general = (await O().get<CardDetail>(`/api/cards/${card}`)).data.hints!;
    expect(general.map((x) => x.kind)).toEqual(['exitGate']);
    // Spalten umordnen ändert den Hinweis nicht
    const snap = (await O().get<Snap>(`/api/boards/${boardId}`)).data;
    const moved = snap.columns[snap.columns.length - 1]!;
    expect((await O().post(`/api/columns/${moved.id}/move`, { beforeId: null, afterId: snap.columns[0]!.id })).status).toBeLessThan(300);
    expect((await O().get<CardDetail>(`/api/cards/${card}`)).data.hints!.map((x) => x.kind)).toEqual(['exitGate']);
    expect((await O().patch(`/api/columns/${cols[0]!.id}`, { exitGate: null })).status).toBe(200);
    expect((await O().patch(`/api/columns/${last.id}`, { entryGate: null })).status).toBe(200);
  });
});

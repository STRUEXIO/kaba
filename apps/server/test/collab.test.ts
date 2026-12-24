import { beforeAll, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { eq } from 'drizzle-orm';
import { prosemirrorJSONToYDoc } from '@tiptap/y-tiptap';
import type { ServerMessage } from '@kaba/shared';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';
import { db, schema } from '../src/db/index.js';
import * as rooms from '../src/collab/rooms.js';
import { docToHtml, FRAGMENT, richTextSchema } from '../src/collab/richtext.js';

type App = Awaited<ReturnType<typeof makeApp>>;
type Msg<T extends ServerMessage['type']> = Extract<ServerMessage, { type: T }>;

const b64 = (u: Uint8Array) => Buffer.from(u).toString('base64');
const unb64 = (s: string) => new Uint8Array(Buffer.from(s, 'base64'));
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

/** Browser-Ersatz: eigenes Y.Doc, gesendete Nachrichten zum Nachsehen */
function peer(userId: string) {
  const inbox: ServerMessage[] = [];
  const doc = new Y.Doc();
  const p = {
    userId,
    inbox,
    doc,
    send: (m: ServerMessage) => {
      inbox.push(m);
      if ((m.type === 'y-joined' && m.update) || m.type === 'y-update') Y.applyUpdate(doc, unb64(m.update!), 'remote');
    },
    last: <T extends ServerMessage['type']>(t: T) => [...inbox].reverse().find((m) => m.type === t) as Msg<T> | undefined,
    html: () => docToHtml(doc),
  };
  return p;
}

/** Text an das Ende des letzten Absatzes hängen (wie Tippen) */
function type(doc: Y.Doc, text: string): Uint8Array {
  const sv = Y.encodeStateVector(doc);
  const frag = doc.getXmlFragment(FRAGMENT);
  const para = frag.get(frag.length - 1) as Y.XmlElement;
  const t = para.get(para.length - 1) as Y.XmlText;
  t.insert(t.length, text);
  return Y.encodeStateAsUpdate(doc, sv);
}

dbDescribe('Beschreibung gemeinsam bearbeiten (0.48)', () => {
  let app: App;
  let a: Awaited<ReturnType<typeof createUser>>;
  let b: Awaited<ReturnType<typeof createUser>>;
  let v: Awaited<ReturnType<typeof createUser>>;
  let boardId: string;
  let cardId: string;

  beforeAll(async () => {
    await resetDatabase();
    app = await makeApp();
    a = await createUser('anna@example.com', { first: true, name: 'Anna' });
    b = await createUser('ben@example.com', { name: 'Ben' });
    v = await createUser('vera@example.com', { name: 'Vera' });
    const A = client(app, a.cookie);
    boardId = (await A.post<{ id: string }>('/api/boards', { title: 'Gemeinsam' })).data.id;
    await A.post(`/api/boards/${boardId}/members`, { email: 'ben@example.com', role: 'editor' });
    await A.post(`/api/boards/${boardId}/members`, { email: 'vera@example.com', role: 'viewer' });
    const snap = (await A.get<{ columns: { id: string }[] }>(`/api/boards/${boardId}`)).data;
    cardId = (await A.post<{ id: string }>(`/api/boards/${boardId}/cards`, { columnId: snap.columns[0]!.id, title: 'Plan' })).data.id;
    const card = (await A.get<{ version: number }>(`/api/cards/${cardId}`)).data;
    await A.patch(`/api/cards/${cardId}`, { description: '<p>Hallo</p>', expectedVersion: card.version });
  });

  it('erster Browser legt den Anfang an, der zweite wartet; Tippen erreicht den anderen; Speichern ohne neue Version', async () => {
    const pa = peer(a.id);
    const pb = peer(b.id);
    expect(await rooms.join(pa, cardId, null, null)).toBe(boardId);
    const ja = pa.last('y-joined')!;
    expect(ja).toMatchObject({ seed: true, html: '<p>Hallo</p>' });
    await rooms.join(pb, cardId, null, null);
    expect(pb.last('y-joined')).toBeUndefined(); // wartet auf den Anfang

    // Anfang aus dem HTML (im Browser über den Editor; hier als ProseMirror-JSON)
    const seedDoc = prosemirrorJSONToYDoc(richTextSchema, { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Hallo' }] }] }, FRAGMENT);
    const seed = Y.encodeStateAsUpdate(seedDoc);
    Y.applyUpdate(pa.doc, seed);
    await rooms.update(pa, cardId, b64(seed), 0, true);
    const jb = pb.last('y-joined')!;
    expect(jb).toMatchObject({ seed: false, docId: ja.docId });
    expect(pb.html()).toBe('<p>Hallo</p>');

    const before = (await client(app, a.cookie).get<{ version: number; descriptionRev: number }>(`/api/cards/${cardId}`)).data;
    await rooms.update(pa, cardId, b64(type(pa.doc, ' Welt')), 1, false);
    await rooms.update(pb, cardId, b64(type(pb.doc, '!')), 1, false);
    expect(pa.html()).toBe('<p>Hallo Welt!</p>');
    expect(pb.html()).toBe('<p>Hallo Welt!</p>');
    await rooms.flush(pa, cardId);
    expect(pa.last('y-saved')).toMatchObject({ seq: 1 });
    expect(pb.last('y-saved')).toMatchObject({ seq: 1 });
    const after = (await client(app, a.cookie).get<{ description: string; version: number; descriptionRev: number }>(`/api/cards/${cardId}`)).data;
    expect(after.description).toBe('<p>Hallo Welt!</p>');
    expect(after.version).toBe(before.version); // andere Felder bleiben ohne Konflikt änderbar
    expect(after.descriptionRev).toBe(before.descriptionRev + 1);

    // Titel mit der alten Version ändern: kein Konflikt
    expect((await client(app, b.cookie).patch(`/api/cards/${cardId}`, { title: 'Plan 2', expectedVersion: before.version })).status).toBe(200);

    rooms.leave(pa, cardId);
    rooms.leave(pb, cardId);
    await tick(100);
    expect(rooms.roomInfo(cardId)).toBeNull();
  });

  it('nach dem Verlassen: Stand aus der Datenbank, mit eigenem Stand nur die Differenz', async () => {
    const [row] = await db.select().from(schema.cardYdoc).where(eq(schema.cardYdoc.cardId, cardId));
    expect(row).toBeDefined();
    const pa = peer(a.id);
    Y.applyUpdate(pa.doc, row!.state);
    await rooms.join(pa, cardId, row!.docId, b64(Y.encodeStateVector(pa.doc)));
    const j = pa.last('y-joined')!;
    expect(j).toMatchObject({ seed: false, fresh: false, docId: row!.docId });
    expect(unb64(j.update!).length).toBeLessThan(10);
    // Fremde Dokument-ID → neu beginnen
    const pc = peer(a.id);
    await rooms.join(pc, cardId, '00000000-0000-4000-8000-000000000000', null);
    expect(pc.last('y-joined')).toMatchObject({ fresh: true });
    expect(pc.html()).toBe('<p>Hallo Welt!</p>');
    rooms.leave(pc, cardId);
    rooms.leave(pa, cardId);
    await tick(100);
  });

  it('Lesende dürfen nicht hinein', async () => {
    const pv = peer(v.id);
    expect(await rooms.join(pv, cardId, null, null)).toBeNull();
    expect(pv.last('y-error')).toMatchObject({ fatal: true });
  });

  it('ganze Beschreibung per PATCH: veralteter Stand → 409, sonst Raum zurückgesetzt', async () => {
    const pa = peer(a.id);
    await rooms.join(pa, cardId, null, null);
    const card = (await client(app, a.cookie).get<{ version: number; descriptionRev: number }>(`/api/cards/${cardId}`)).data;
    const B = client(app, b.cookie);
    const stale = await B.patch(`/api/cards/${cardId}`, { description: '<p>Offline</p>', expectedVersion: card.version, expectedDescriptionRev: card.descriptionRev - 1 });
    expect(stale.status).toBe(409);
    const ok = await B.patch(`/api/cards/${cardId}`, { description: '<p>Offline</p>', expectedVersion: card.version, expectedDescriptionRev: card.descriptionRev });
    expect(ok.status).toBe(200);
    expect(pa.last('y-reset')).toBeDefined();
    expect(rooms.roomInfo(cardId)).toBeNull();
    expect(await db.select().from(schema.cardYdoc).where(eq(schema.cardYdoc.cardId, cardId))).toHaveLength(0);
    // Neu betreten: Anfang aus der neuen Fassung
    const pa2 = peer(a.id);
    await rooms.join(pa2, cardId, null, null);
    expect(pa2.last('y-joined')).toMatchObject({ seed: true, html: '<p>Offline</p>' });
    rooms.leave(pa2, cardId);
    await tick(50);
  });

  it('Anlegender verlässt den Raum vor dem Anfang: der Nächste legt an', async () => {
    const pa = peer(a.id);
    const pb = peer(b.id);
    await rooms.join(pa, cardId, null, null);
    await rooms.join(pb, cardId, null, null);
    rooms.leave(pa, cardId);
    expect(pb.last('y-joined')).toMatchObject({ seed: true });
    rooms.leave(pb, cardId);
    await tick(50);
  });

  it('Cursor anderer: Zustand wird weitergegeben und beim Verlassen entfernt', async () => {
    const pa = peer(a.id);
    const pb = peer(b.id);
    await rooms.join(pa, cardId, null, null);
    await rooms.update(pa, cardId, b64(Y.encodeStateAsUpdate(prosemirrorJSONToYDoc(richTextSchema, { type: 'doc', content: [{ type: 'paragraph' }] }, FRAGMENT))), 0, true);
    await rooms.join(pb, cardId, null, null);
    const { Awareness, encodeAwarenessUpdate, applyAwarenessUpdate } = await import('y-protocols/awareness');
    const aw = new Awareness(new Y.Doc());
    aw.setLocalState({ user: { name: 'Anna', color: '#06c' } });
    rooms.awareness(pa, cardId, b64(encodeAwarenessUpdate(aw, [aw.clientID])));
    const got = pb.last('y-awareness')!;
    const bAw = new Awareness(new Y.Doc());
    applyAwarenessUpdate(bAw, unb64(got.update), 'remote');
    expect(bAw.getStates().get(aw.clientID)).toMatchObject({ user: { name: 'Anna' } });
    rooms.leave(pa, cardId);
    applyAwarenessUpdate(bAw, unb64(pb.last('y-awareness')!.update), 'remote');
    expect(bAw.getStates().has(aw.clientID)).toBe(false);
    rooms.leave(pb, cardId);
    aw.destroy();
    bAw.destroy();
    await tick(50);
  });

  /* ---------- F06 (Prüfbericht 0.51): nie „gespeichert“ ohne erfolgreiches Speichern ---------- */

  /** Raum mit Anfangsinhalt „x“ und zwei Teilnehmenden */
  async function freshRoom() {
    const A = client(app, a.cookie);
    const c = (await A.get<{ version: number; descriptionRev: number }>(`/api/cards/${cardId}`)).data;
    await A.patch(`/api/cards/${cardId}`, { description: '<p>x</p>', expectedVersion: c.version, expectedDescriptionRev: c.descriptionRev });
    const pa = peer(a.id);
    await rooms.join(pa, cardId, null, null);
    // Gleiche Beschreibung wie zuvor: gespeicherter Stand gilt weiter (kein neuer Anfang nötig)
    if (!pa.last('y-joined')!.seed) return pa;
    const seed = Y.encodeStateAsUpdate(prosemirrorJSONToYDoc(richTextSchema, { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x' }] }] }, FRAGMENT));
    Y.applyUpdate(pa.doc, seed);
    await rooms.update(pa, cardId, b64(seed), 0, true);
    await tick(50);
    return pa;
  }
  const stored = async () => (await db.select({ d: schema.card.description }).from(schema.card).where(eq(schema.card.id, cardId)))[0]!.d;

  it('F06: Datenbankfehler → keine Bestätigung, Fehler gemeldet; erneutes Speichern sichert', async () => {
    const pa = await freshRoom();
    await rooms.update(pa, cardId, b64(type(pa.doc, ' eins')), 7, false);
    const spy = vi.spyOn(db, 'transaction').mockRejectedValueOnce(new Error('DB weg'));
    pa.inbox.length = 0;
    await rooms.flush(pa, cardId);
    spy.mockRestore();
    expect(pa.inbox.some((m) => m.type === 'y-saved')).toBe(false);
    expect(pa.last('y-error')).toMatchObject({ fatal: false });
    expect(rooms.roomInfo(cardId)).toMatchObject({ dirty: true });
    expect(await stored()).toBe('<p>x</p>');
    // erneut: jetzt gespeichert und bestätigt
    await rooms.flush(pa, cardId);
    expect(pa.last('y-saved')).toMatchObject({ seq: 7 });
    expect(await stored()).toBe('<p>x eins</p>');
    rooms.leave(pa, cardId);
    await tick(100);
  });

  it('F06: zu lang → keine Bestätigung; nach Kürzen wieder speicherbar', async () => {
    const pa = await freshRoom();
    const long = 'L'.repeat(100_100);
    await rooms.update(pa, cardId, b64(type(pa.doc, long)), 3, false);
    pa.inbox.length = 0;
    await rooms.flush(pa, cardId);
    expect(pa.inbox.some((m) => m.type === 'y-saved')).toBe(false);
    expect(pa.last('y-error')!.message).toMatch(/zu lang/);
    // kürzen
    const sv = Y.encodeStateVector(pa.doc);
    const frag = pa.doc.getXmlFragment(FRAGMENT);
    const t = (frag.get(0) as Y.XmlElement).get(0) as Y.XmlText;
    t.delete(1, long.length);
    await rooms.update(pa, cardId, b64(Y.encodeStateAsUpdate(pa.doc, sv)), 4, false);
    await rooms.flush(pa, cardId);
    expect(pa.last('y-saved')).toMatchObject({ seq: 4 });
    expect(await stored()).toBe('<p>x</p>');
    rooms.leave(pa, cardId);
    await tick(100);
  });

  it('F06: Änderung während des Schreibens wird nicht mitbestätigt, sondern danach gespeichert', async () => {
    const pa = await freshRoom();
    await rooms.update(pa, cardId, b64(type(pa.doc, ' a')), 1, false);
    const real = db.transaction.bind(db);
    let during: Promise<void> | null = null;
    const spy = vi.spyOn(db, 'transaction').mockImplementationOnce(((fn: Parameters<typeof db.transaction>[0]) => {
      during = rooms.update(pa, cardId, b64(type(pa.doc, ' b')), 2, false);
      return real(fn);
    }) as typeof db.transaction);
    pa.inbox.length = 0;
    await rooms.flush(pa, cardId);
    spy.mockRestore();
    await during;
    const saved = pa.inbox.filter((m) => m.type === 'y-saved') as Msg<'y-saved'>[];
    expect(saved[0]!.seq).toBe(1); // nur, was im Commit war
    expect(rooms.roomInfo(cardId)).toMatchObject({ dirty: true });
    await rooms.flush(pa, cardId);
    expect(pa.last('y-saved')).toMatchObject({ seq: 2 });
    expect(await stored()).toBe('<p>x a b</p>');
    rooms.leave(pa, cardId);
    await tick(100);
  });

  it('F06: zwei wartende „Jetzt speichern“ bestätigen nur Gespeichertes', async () => {
    const pa = await freshRoom();
    await rooms.update(pa, cardId, b64(type(pa.doc, ' q')), 5, false);
    const spy = vi.spyOn(db, 'transaction').mockRejectedValueOnce(new Error('weg')).mockRejectedValueOnce(new Error('weg'));
    pa.inbox.length = 0;
    await Promise.all([rooms.flush(pa, cardId), rooms.flush(pa, cardId)]);
    spy.mockRestore();
    expect(pa.inbox.some((m) => m.type === 'y-saved')).toBe(false);
    rooms.leave(pa, cardId);
    await tick(100);
  });

  it('F06: Letzte Person geht, Speichern scheitert → Raum bleibt und speichert beim nächsten Versuch', async () => {
    rooms.setRetryMs(150);
    const pa = await freshRoom();
    await rooms.update(pa, cardId, b64(type(pa.doc, ' zuletzt')), 9, false);
    const spy = vi.spyOn(db, 'transaction').mockRejectedValueOnce(new Error('weg'));
    rooms.leave(pa, cardId);
    await tick(60);
    spy.mockRestore();
    expect(rooms.roomInfo(cardId)).toMatchObject({ members: 0, dirty: true });
    await tick(600);
    expect(rooms.roomInfo(cardId)).toBeNull();
    expect(await stored()).toBe('<p>x zuletzt</p>');
    rooms.setRetryMs(5000);
  });
});

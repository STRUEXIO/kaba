import { trK } from '../locale.js';
/*
 * Beschreibung gemeinsam bearbeiten (0.48). Je Karte ein Raum mit einem Y.Doc im Speicher dieses
 * Servers (eine Instanz – siehe CLAUDE.md). Änderungen gehen sofort an alle anderen im Raum; gespeichert
 * wird gebündelt (2 s nach der letzten Änderung, spätestens alle 10 s, beim Verlassen und auf Wunsch).
 *
 * Der Anfangsinhalt kommt vom ersten Browser im Raum (er wandelt das gespeicherte HTML mit demselben
 * Schema um); alle anderen warten, bis er da ist. Wird die Beschreibung anders ersetzt (PATCH, z. B. offline
 * gespeichert), ist der Raum ungültig: `resetRoom` schickt alle hinaus, sie betreten ihn neu.
 */
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import * as Y from 'yjs';
import * as awarenessProtocol from 'y-protocols/awareness';
import type { ServerMessage } from '@kaba/shared';
import { assertCard } from '../access.js';
import { db, schema } from '../db/index.js';
import { emitCard } from '../routes/cards.js';
import { docToHtml } from './richtext.js';

export interface Peer {
  userId: string;
  send: (msg: ServerMessage) => void;
}

interface Member {
  seq: number;
  /** höchste eigene Änderung, die nachweislich gespeichert ist (F06) */
  savedSeq: number;
  clientIds: Set<number>;
  checkedAt: number;
}

interface Room {
  cardId: string;
  boardId: string;
  doc: Y.Doc;
  awareness: awarenessProtocol.Awareness;
  docId: string;
  /** description_rev, zu dem dieses Dokument passt */
  rev: number;
  html: string | null;
  members: Map<Peer, Member>;
  seeded: boolean;
  seeder: Peer | null;
  waiting: Peer[];
  /** zählt jede angewandte Änderung; gespeichert ist bis `savedVersion` (F06: nie vor dem Commit hochsetzen) */
  version: number;
  savedVersion: number;
  dirtySince: number;
  /** letzter Speicherfehler (für Wiederholung) */
  failures: number;
  lastActor: string | null;
  timer?: ReturnType<typeof setTimeout>;
  saving: Promise<void>;
  closed: boolean;
}

const IDLE_MS = 2000;
const MAX_MS = 10_000;
const RECHECK_MS = 30_000;
const MAX_MEMBERS = 50;
const MAX_UPDATE = 1024 * 1024;
const MAX_HTML = 100_000;

let RETRY_MS = 5000;
/** Für Tests: Wartezeit vor dem erneuten Speichern */
export function setRetryMs(ms: number) {
  RETRY_MS = ms;
}
const isDirty = (r: Room) => r.version > r.savedVersion;

const rooms = new Map<string, Room>();
const loading = new Map<string, Promise<Room>>();

const b64 = (u: Uint8Array) => Buffer.from(u).toString('base64');
const unb64 = (s: unknown): Uint8Array | null => {
  if (typeof s !== 'string' || s.length > (MAX_UPDATE * 4) / 3 + 8) return null;
  return new Uint8Array(Buffer.from(s, 'base64'));
};

async function load(cardId: string, boardId: string): Promise<Room> {
  const [card] = await db
    .select({ description: schema.card.description, rev: schema.card.descriptionRev })
    .from(schema.card)
    .where(eq(schema.card.id, cardId));
  const [stored] = await db.select().from(schema.cardYdoc).where(eq(schema.cardYdoc.cardId, cardId));
  const doc = new Y.Doc();
  const room: Room = {
    cardId,
    boardId,
    doc,
    awareness: new awarenessProtocol.Awareness(doc),
    docId: randomUUID(),
    rev: card?.rev ?? 0,
    html: card?.description ?? null,
    members: new Map(),
    seeded: false,
    seeder: null,
    waiting: [],
    version: 0,
    savedVersion: 0,
    dirtySince: 0,
    failures: 0,
    lastActor: null,
    saving: Promise.resolve(),
    closed: false,
  };
  // Der Server hat keinen eigenen Zustand in der Awareness
  room.awareness.setLocalState(null);
  if (stored && stored.rev === room.rev) {
    try {
      Y.applyUpdate(doc, stored.state);
      room.docId = stored.docId;
      room.seeded = true;
    } catch {
      /* unbrauchbar: neu anlegen lassen */
    }
  }
  room.awareness.on('update', ({ added, removed }: { added: number[]; removed: number[] }, origin: unknown) => {
    const m = room.members.get(origin as Peer);
    if (!m) return;
    added.forEach((id) => m.clientIds.add(id));
    removed.forEach((id) => m.clientIds.delete(id));
  });
  return room;
}

async function roomFor(cardId: string, boardId: string): Promise<Room> {
  const r = rooms.get(cardId);
  if (r && !r.closed) return r;
  let p = loading.get(cardId);
  if (!p) {
    p = load(cardId, boardId).then((room) => {
      rooms.set(cardId, room);
      loading.delete(cardId);
      return room;
    });
    p.catch(() => loading.delete(cardId));
    loading.set(cardId, p);
  }
  return p;
}

function others(room: Room, except: Peer | null, msg: ServerMessage) {
  for (const p of room.members.keys()) if (p !== except && !room.waiting.includes(p) && p !== room.seeder) p.send(msg);
}

function awarenessAll(room: Room): string | null {
  const ids = [...room.awareness.getStates().keys()];
  return ids.length ? b64(awarenessProtocol.encodeAwarenessUpdate(room.awareness, ids)) : null;
}

function welcome(room: Room, peer: Peer, docId: string | null, sv: Uint8Array | null) {
  const fresh = docId !== room.docId;
  const update = Y.encodeStateAsUpdate(room.doc, !fresh && sv ? sv : undefined);
  peer.send({ type: 'y-joined', cardId: room.cardId, docId: room.docId, seed: false, html: null, update: b64(update), fresh, awareness: awarenessAll(room) });
}

function askSeed(room: Room, peer: Peer) {
  room.seeder = peer;
  peer.send({ type: 'y-joined', cardId: room.cardId, docId: room.docId, seed: true, html: room.html, update: null, fresh: true, awareness: null });
}

/** Raum betreten. Liefert die Board-ID (für die Präsenz) oder null ohne Recht */
export async function join(peer: Peer, cardId: string, docId: string | null, sv: string | null): Promise<string | null> {
  let boardId: string;
  try {
    boardId = (await assertCard(cardId, peer.userId, 'editor')).boardId;
  } catch {
    peer.send({ type: 'y-error', cardId, message: trK("Du kannst diese Beschreibung nicht bearbeiten."), fatal: true });
    return null;
  }
  const room = await roomFor(cardId, boardId);
  if (room.members.has(peer)) leaveRoom(room, peer, false);
  if (room.members.size >= MAX_MEMBERS) {
    peer.send({ type: 'y-error', cardId, message: trK("Zu viele Personen bearbeiten diese Beschreibung gerade."), fatal: true });
    return null;
  }
  room.members.set(peer, { seq: 0, savedSeq: 0, clientIds: new Set(), checkedAt: Date.now() });
  if (room.seeded) welcome(room, peer, docId, sv ? unb64(sv) : null);
  else if (!room.seeder) askSeed(room, peer);
  else room.waiting.push(peer);
  return boardId;
}

async function stillAllowed(room: Room, peer: Peer, m: Member): Promise<boolean> {
  if (Date.now() - m.checkedAt < RECHECK_MS) return true;
  try {
    await assertCard(room.cardId, peer.userId, 'editor');
    m.checkedAt = Date.now();
    return true;
  } catch {
    peer.send({ type: 'y-error', cardId: room.cardId, message: trK("Du kannst diese Beschreibung nicht mehr bearbeiten."), fatal: true });
    leaveRoom(room, peer, true);
    return false;
  }
}

export async function update(peer: Peer, cardId: string, data: string, seq: number, seed: boolean) {
  const room = rooms.get(cardId);
  const m = room?.members.get(peer);
  if (!room || !m || room.waiting.includes(peer)) return;
  if (!(await stillAllowed(room, peer, m))) return;
  const u = unb64(data);
  if (!u) return peer.send({ type: 'y-error', cardId, message: trK("Die Änderung ist zu groß."), fatal: false });
  try {
    Y.applyUpdate(room.doc, u, peer);
  } catch {
    return peer.send({ type: 'y-error', cardId, message: trK("Die Änderung war ungültig."), fatal: true });
  }
  if (Number.isFinite(seq)) m.seq = Math.max(m.seq, seq);
  if (!room.seeded) {
    if (!seed || room.seeder !== peer) return;
    // Anfangsinhalt ist da: Wartende hereinlassen, Stand ablegen (die Beschreibung selbst ist unverändert)
    room.seeded = true;
    room.seeder = null;
    for (const p of room.waiting.splice(0)) welcome(room, p, null, null);
    room.saving = room.saving.then(() => persist(room, false)).then(() => undefined).catch((err) => console.error(trK("Beschreibung ablegen"), err));
    return;
  }
  others(room, peer, { type: 'y-update', cardId, update: data });
  room.lastActor = peer.userId;
  if (!isDirty(room)) room.dirtySince = Date.now();
  room.version++;
  schedule(room);
}

export function awareness(peer: Peer, cardId: string, data: string) {
  const room = rooms.get(cardId);
  if (!room?.members.has(peer) || room.waiting.includes(peer)) return;
  const u = unb64(data);
  if (!u || u.length > 64 * 1024) return;
  try {
    awarenessProtocol.applyAwarenessUpdate(room.awareness, u, peer);
  } catch {
    return;
  }
  others(room, peer, { type: 'y-awareness', cardId, update: data });
}

function schedule(room: Room) {
  clearTimeout(room.timer);
  const wait = Math.max(0, Math.min(IDLE_MS, room.dirtySince + MAX_MS - Date.now()));
  room.timer = setTimeout(() => void save(room), wait);
}

/** Speichern (nacheinander je Raum). Danach erfahren alle, bis zu welcher ihrer Änderungen gespeichert ist. */
export function save(room: Room): Promise<void> {
  clearTimeout(room.timer);
  room.saving = room.saving
    .then(() => persist(room, true))
    .then(() => undefined)
    .catch((err) => console.error(trK("Beschreibung speichern"), err));
  return room.saving;
}

function failed(room: Room, message: string, retry: boolean) {
  room.failures++;
  for (const p of room.members.keys()) p.send({ type: 'y-error', cardId: room.cardId, message, fatal: false });
  // Datenbankfehler: später erneut versuchen (auch wenn niemand mehr im Raum ist – der Stand liegt nur hier)
  if (retry && !room.closed) {
    clearTimeout(room.timer);
    room.timer = setTimeout(() => void save(room), Math.min(60_000, RETRY_MS * room.failures));
  }
}

/**
 * Stand ablegen. Bestätigt wird nur, was in der erfolgreichen Transaktion steckte (Momentaufnahme von
 * `version` und den Nummern je Person vor dem Schreiben); scheitert etwas, bleibt der Raum ungespeichert (F06).
 */
async function persist(room: Room, withDescription: boolean): Promise<boolean> {
  if (room.closed || (withDescription && !isDirty(room))) return true;
  const version = room.version;
  const seqs = new Map([...room.members].map(([p, m]) => [p, m.seq]));
  let html: string | null;
  try {
    html = docToHtml(room.doc);
  } catch (err) {
    console.error(trK("Beschreibung umwandeln"), err);
    failed(room, trK("Die Beschreibung konnte nicht gespeichert werden. Deine Änderungen sind noch nicht gesichert."), false);
    return false;
  }
  if (html && html.length > MAX_HTML) {
    failed(room, trK("Die Beschreibung ist zu lang (höchstens 100 000 Zeichen) – die letzten Änderungen sind nicht gespeichert. Kürze den Text, dann wird wieder gespeichert."), false);
    return false;
  }
  const state = Y.encodeStateAsUpdate(room.doc);
  let stale: boolean;
  try {
    stale = await db.transaction(async (tx) => {
      const [cur] = await tx
        .select({ rev: schema.card.descriptionRev, description: schema.card.description })
        .from(schema.card)
        .where(eq(schema.card.id, room.cardId))
        .for('update');
      if (!cur || cur.rev !== room.rev) return true;
      const changed = withDescription && (cur.description ?? null) !== html;
      const rev = changed ? cur.rev + 1 : cur.rev;
      if (changed) await tx.update(schema.card).set({ description: html, descriptionRev: rev, updatedAt: new Date() }).where(eq(schema.card.id, room.cardId));
      const row = { docId: room.docId, rev, state, updatedAt: new Date() };
      await tx
        .insert(schema.cardYdoc)
        .values({ cardId: room.cardId, ...row })
        .onConflictDoUpdate({ target: schema.cardYdoc.cardId, set: row });
      if (changed) await emitCard(tx, room.cardId, room.lastActor);
      room.rev = rev;
      room.html = changed ? html : room.html;
      return false;
    });
  } catch (err) {
    console.error(trK("Beschreibung speichern"), err);
    failed(room, trK("Speichern ist gerade fehlgeschlagen – KaBa versucht es erneut. Deine Änderungen sind noch nicht gesichert."), true);
    return false;
  }
  if (stale) {
    if (rooms.get(room.cardId) === room) resetRoom(room.cardId);
    return false;
  }
  if (!withDescription) return true;
  room.failures = 0;
  room.savedVersion = Math.max(room.savedVersion, version);
  for (const [p, seq] of seqs) {
    const m = room.members.get(p);
    if (!m) continue;
    m.savedSeq = Math.max(m.savedSeq, seq);
    p.send({ type: 'y-saved', cardId: room.cardId, seq: m.savedSeq });
  }
  // Während des Schreibens Neues dazugekommen? Dann gleich wieder einplanen
  if (isDirty(room)) schedule(room);
  else maybeUnload(room);
  return true;
}

/** Raum ohne Mitglieder erst abbauen, wenn alles gespeichert ist (sonst ginge der Stand verloren) */
function maybeUnload(room: Room) {
  if (room.members.size || room.closed || isDirty(room)) return;
  room.closed = true;
  clearTimeout(room.timer);
  if (rooms.get(room.cardId) === room) rooms.delete(room.cardId);
  room.awareness.destroy();
  room.doc.destroy();
}

function leaveRoom(room: Room, peer: Peer, flush: boolean) {
  const m = room.members.get(peer);
  if (!m) return;
  room.members.delete(peer);
  room.waiting = room.waiting.filter((p) => p !== peer);
  if (m.clientIds.size) {
    const ids = [...m.clientIds];
    awarenessProtocol.removeAwarenessStates(room.awareness, ids, null);
    // Abmeldung des Cursors an die anderen (Zustand „entfernt“ für diese IDs)
    const enc = awarenessProtocol.encodeAwarenessUpdate(room.awareness, ids);
    others(room, null, { type: 'y-awareness', cardId: room.cardId, update: b64(enc) });
  }
  if (room.seeder === peer) {
    room.seeder = null;
    const next = room.waiting.shift();
    if (next) askSeed(room, next);
  }
  if (flush && isDirty(room)) void save(room);
  if (!room.members.size) void room.saving.then(() => maybeUnload(room));
}

export function leave(peer: Peer, cardId: string) {
  const room = rooms.get(cardId);
  if (room) leaveRoom(room, peer, true);
}

/**
 * „Jetzt speichern“: bestätigt nur Gespeichertes. Scheitert das Speichern, kam schon `y-error` –
 * dann gibt es hier keine Bestätigung (F06).
 */
export async function flush(peer: Peer, cardId: string) {
  const room = rooms.get(cardId);
  if (!room?.members.has(peer)) return;
  if (isDirty(room)) await save(room);
  else await room.saving;
  const m = room.members.get(peer);
  if (m && !isDirty(room) && !room.closed) peer.send({ type: 'y-saved', cardId, seq: m.savedSeq });
}

/** Die Beschreibung wurde anders geändert: alle hinaus, beim Neubetreten gilt die neue Fassung */
export function resetRoom(cardId: string) {
  const room = rooms.get(cardId);
  if (!room) return;
  room.closed = true;
  clearTimeout(room.timer);
  rooms.delete(cardId);
  for (const p of room.members.keys()) p.send({ type: 'y-reset', cardId });
  room.members.clear();
  room.awareness.destroy();
  room.doc.destroy();
}

/** Verbindung zu: alle Räume dieser Verbindung verlassen (und speichern) */
export function leaveAll(peer: Peer, cardIds: Iterable<string>) {
  for (const id of cardIds) leave(peer, id);
}

/** Beim Herunterfahren: Ungespeichertes sichern */
export async function saveAllRooms() {
  await Promise.all([...rooms.values()].filter(isDirty).map((r) => save(r)));
}

/** Für Tests */
export function roomInfo(cardId: string) {
  const r = rooms.get(cardId);
  return r ? { members: r.members.size, seeded: r.seeded, rev: r.rev, docId: r.docId, dirty: isDirty(r), failures: r.failures } : null;
}

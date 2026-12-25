import { trK } from './locale.js';
import type { WSContext } from 'hono/ws';
import { trustedRequestOrigin } from './request-origin.js';
import type { ClientMessage, PresenceEntry, ServerMessage } from '@kaba/shared';
import { boardRole } from './access.js';
import { auth } from './auth.js';
import { and, eq, gt, inArray } from 'drizzle-orm';
import { db, schema } from './db/index.js';
import { eventsAfter, onBoardChanged, onNotification, onStructureChanged } from './events.js';
import * as collab from './collab/rooms.js';

interface Feed {
  /** zuletzt an diese Verbindung gesendete seq */
  cursor: number;
  /** Kette: Nachladen läuft pro Verbindung und Board streng nacheinander */
  chain: Promise<void>;
  queued: boolean;
}

interface Conn {
  ws: WSContext;
  userId: string;
  sessionId: string;
  boards: Map<string, Feed>;
  /** Präsenz: offene Karte je Board */
  viewing: Map<string, string | null>;
  /** Übersicht offen: gebündelt über Kartenänderungen informieren */
  watchCards?: boolean;
  cardsTimer?: ReturnType<typeof setTimeout>;
  /** 0.48: Beschreibung gemeinsam bearbeiten – Karte → Board */
  editing: Map<string, string>;
  peer: collab.Peer;
}

const conns = new Set<Conn>();

async function sessionActive(conn: Conn): Promise<boolean> {
  const active = await db.select({ id: schema.session.id }).from(schema.session)
    .where(and(eq(schema.session.id, conn.sessionId), gt(schema.session.expiresAt, new Date())))
    .then(rows => rows.length > 0).catch(() => false);
  if (!active) {
    conns.delete(conn);
    collab.leaveAll(conn.peer, conn.editing.keys());
    conn.editing.clear();
    conn.ws.close(4401, 'session-ended');
  }
  return active;
}
// Bound idle sockets after logout/expiry too; no timer keeps an otherwise idle process alive.
setInterval(() => { for (const conn of conns) void sessionActive(conn); }, 30_000).unref();

function send(ws: WSContext, msg: ServerMessage) {
  try {
    ws.send(JSON.stringify(msg));
  } catch {
    /* Verbindung bereits zu */
  }
}

/**
 * Liefert alle Ereignisse nach dem Cursor, in seq-Reihenfolge (= Commit-Reihenfolge pro Board).
 * Live und Nachlieferung laufen über denselben Weg – so kann nichts überholen oder verloren gehen.
 */
function pump(conn: Conn, boardId: string) {
  const feed = conn.boards.get(boardId);
  if (!feed || feed.queued) return;
  feed.queued = true;
  feed.chain = feed.chain.then(async () => {
    feed.queued = false;
    if (conn.boards.get(boardId) !== feed || !(await sessionActive(conn))) return;
    for (;;) {
      const batch = await eventsAfter(boardId, feed.cursor, 501);
      if (batch.length > 500) {
        // Zu weit zurück: Client lädt den Stand neu und abonniert dann erneut
        conn.boards.delete(boardId);
        send(conn.ws, { type: 'resync', boardId });
        broadcastPresence(boardId);
        return;
      }
      for (const event of batch) {
        if (event.type === 'members.changed') {
          // Rechte könnten entzogen worden sein
          const role = await boardRole(boardId, conn.userId);
          if (!role) {
            conn.boards.delete(boardId);
            conn.viewing.delete(boardId);
            send(conn.ws, { type: 'resync', boardId });
            broadcastPresence(boardId);
            return;
          }
        }
        send(conn.ws, { type: 'event', event });
        feed.cursor = event.id;
      }
      if (batch.length < 500) return;
    }
  }).catch((err) => console.error(trK("Ereignisse konnten nicht zugestellt werden"), err));
}

/** Wer ist gerade im Board, und welche Karten sind offen? (pro Person zusammengefasst, mehrere Tabs) */
function presenceOf(boardId: string): PresenceEntry[] {
  const users = new Map<string, { cards: Set<string>; editing: Set<string> }>();
  for (const c of conns) {
    if (!c.boards.has(boardId)) continue;
    const e = users.get(c.userId) ?? { cards: new Set<string>(), editing: new Set<string>() };
    const card = c.viewing.get(boardId);
    if (card) e.cards.add(card);
    for (const [cardId, b] of c.editing) if (b === boardId) e.editing.add(cardId);
    users.set(c.userId, e);
  }
  return [...users].map(([userId, e]) => ({ userId, cardIds: [...e.cards], ...(e.editing.size ? { editing: [...e.editing] } : {}) }));
}

const presenceTimers = new Map<string, ReturnType<typeof setTimeout>>();
/** Kurz gebündelt senden (z. B. mehrere Tabs gleichzeitig) */
function broadcastPresence(boardId: string) {
  if (presenceTimers.has(boardId)) return;
  presenceTimers.set(
    boardId,
    setTimeout(() => {
      presenceTimers.delete(boardId);
      const users = presenceOf(boardId);
      for (const c of conns) if (c.boards.has(boardId)) send(c.ws, { type: 'presence', boardId, users });
    }, 150),
  );
}

onBoardChanged((boardId) => {
  for (const conn of conns) if (conn.boards.has(boardId)) pump(conn, boardId);
});

/* Übersichten: nur „etwas hat sich geändert“ senden, an Personen mit Zugriff aufs Board, höchstens alle 2 s */
const changedBoards = new Set<string>();
let changedTimer: ReturnType<typeof setTimeout> | undefined;
onBoardChanged((boardId) => {
  if (![...conns].some((c) => c.watchCards)) return;
  changedBoards.add(boardId);
  changedTimer ??= setTimeout(async () => {
    changedTimer = undefined;
    const ids = [...changedBoards];
    changedBoards.clear();
    try {
      const rows = await db.select({ userId: schema.boardAccess.userId }).from(schema.boardAccess).where(inArray(schema.boardAccess.boardId, ids));
      const users = new Set(rows.map((r) => r.userId));
      for (const c of conns) {
        if (!c.watchCards || !users.has(c.userId) || c.cardsTimer) continue;
        c.cardsTimer = setTimeout(() => {
          c.cardsTimer = undefined;
          send(c.ws, { type: 'cards-changed' });
        }, 300);
      }
    } catch (e) {
      console.error(trK("Übersicht benachrichtigen"), e);
    }
  }, 1500);
});

onStructureChanged((userId) => {
  for (const conn of conns) if (conn.userId === userId) send(conn.ws, { type: 'structure' });
});

onNotification((userId, notification) => {
  for (const conn of conns) if (conn.userId === userId) send(conn.ws, { type: 'notification', notification });
});

const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function onCollab(conn: Conn, msg: ClientMessage) {
  if (!('cardId' in msg) || typeof msg.cardId !== 'string' || !uuidRe.test(msg.cardId)) return;
  const cardId = msg.cardId;
  switch (msg.type) {
    case 'y-join': {
      if (!conn.editing.has(cardId) && conn.editing.size >= 10) return;
      const boardId = await collab.join(conn.peer, cardId, typeof msg.docId === 'string' ? msg.docId : null, typeof msg.sv === 'string' ? msg.sv : null);
      if (!conns.has(conn)) return collab.leave(conn.peer, cardId);
      if (!boardId) return;
      conn.editing.set(cardId, boardId);
      broadcastPresence(boardId);
      return;
    }
    case 'y-leave': {
      const boardId = conn.editing.get(cardId);
      conn.editing.delete(cardId);
      collab.leave(conn.peer, cardId);
      if (boardId) broadcastPresence(boardId);
      return;
    }
    case 'y-update':
      return collab.update(conn.peer, cardId, msg.update, Number(msg.seq), msg.seed === true);
    case 'y-awareness':
      return collab.awareness(conn.peer, cardId, msg.update);
    case 'y-flush':
      return collab.flush(conn.peer, cardId);
  }
}

export function wsHandlers(headers: Headers) {
  let conn: Conn | null = null;
  const originAllowed = trustedRequestOrigin(headers);
  const ready = originAllowed ? auth.api.getSession({ headers }) : Promise.resolve(null);

  return {
    async onOpen(_evt: Event, ws: WSContext) {
      if (!originAllowed) { ws.close(4403, 'origin-not-allowed'); return; }
      const session = await ready;
      if (!session) {
        send(ws, { type: 'error', message: trK("Nicht angemeldet") });
        ws.close(4401, 'unauthorized');
        return;
      }
      const userId = session.user.id;
      conn = { ws, userId, sessionId: session.session.id, boards: new Map(), viewing: new Map(), editing: new Map(), peer: { userId, send: (m) => send(ws, m) } };
      if (!(await sessionActive(conn))) return;
      conns.add(conn);
    },
    async onMessage(evt: MessageEvent, ws: WSContext) {
      await ready;
      if (!conn || !(await sessionActive(conn))) return;
      let msg: ClientMessage;
      try {
        msg = JSON.parse(String(evt.data));
      } catch {
        return;
      }
      if (msg.type === 'ping') return send(ws, { type: 'pong' });
      if (msg.type.startsWith('y-')) return onCollab(conn, msg);
      if (msg.type === 'watch-cards') {
        conn.watchCards = msg.on === true;
        return;
      }
      if (msg.type === 'unsubscribe') {
        conn.boards.delete(msg.boardId);
        conn.viewing.delete(msg.boardId);
        broadcastPresence(msg.boardId);
        return;
      }
      if (msg.type === 'presence') {
        if (!conn.boards.has(msg.boardId)) return;
        const cardId = typeof msg.cardId === 'string' && /^[0-9a-f-]{36}$/.test(msg.cardId) ? msg.cardId : null;
        conn.viewing.set(msg.boardId, cardId);
        broadcastPresence(msg.boardId);
        return;
      }
      if (msg.type === 'subscribe') {
        const role = await boardRole(msg.boardId, conn.userId);
        if (!role) return send(ws, { type: 'error', message: trK("Kein Zugriff auf dieses Board") });
        // Neuer Cursor (auch bei erneutem Abonnieren nach dem Neuladen des Stands)
        const feed: Feed = { cursor: Math.max(0, Number(msg.after) || 0), chain: Promise.resolve(), queued: false };
        conn.boards.set(msg.boardId, feed);
        pump(conn, msg.boardId); // Verpasstes nachliefern
        await feed.chain;
        send(ws, { type: 'subscribed', boardId: msg.boardId, lastEventId: feed.cursor });
        broadcastPresence(msg.boardId);
      }
    },
    onClose() {
      if (!conn) return;
      conns.delete(conn);
      collab.leaveAll(conn.peer, conn.editing.keys());
      conn.editing.clear();
      for (const boardId of conn.boards.keys()) broadcastPresence(boardId);
    },
  };
}

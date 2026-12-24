import { useEffect, useState, useSyncExternalStore } from 'react';
import * as Y from 'yjs';
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate, removeAwarenessStates } from 'y-protocols/awareness';
import type { ServerMessage } from '@kaba/shared';
import { realtime } from './realtime';

/**
 * Beschreibung gemeinsam bearbeiten (0.48). Eine Sitzung hält das Y.Doc einer Karte und spricht über die
 * bestehende WebSocket-Verbindung mit dem Raum auf dem Server (apps/server/src/collab/rooms.ts).
 *
 * - Der erste im Raum legt den Anfangsinhalt aus dem gespeicherten HTML an (`seed`), alle anderen bekommen ihn.
 * - Bricht die Verbindung ab, wird lokal weitergeschrieben; beim Wiederverbinden führt Yjs beides zusammen.
 * - Wurde die Beschreibung inzwischen anders ersetzt (z. B. offline gespeicherte Fassung), beginnt ein neues
 *   Dokument. Nicht Übertragenes geht dabei nicht still verloren: Es steht als `lost` zur Wahl.
 */
export type CollabState = 'connecting' | 'live' | 'offline' | 'error';

export interface CollabSnapshot {
  state: CollabState;
  /** wechselt, wenn das Dokument ersetzt wurde (Editor neu aufbauen) */
  generation: number;
  /** Dokument hat seinen Inhalt (Editor zeigen); bleibt bei kurzem Verbindungsabbruch bestehen */
  ready: boolean;
  /** alles Eigene gespeichert? */
  saved: boolean;
  error: string | null;
  /** Eigener Text, der wegen eines ersetzten Dokuments nicht übernommen wurde */
  lost: string | null;
}

type Msg = Extract<ServerMessage, { cardId: string }>;

const toB64 = (u: Uint8Array) => {
  let s = '';
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s);
};
const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

const REMOTE = 'remote';

export class CollabSession {
  doc = new Y.Doc();
  awareness = new Awareness(this.doc);
  private docId: string | null = null;
  private joined = false;
  private seq = 0;
  private savedSeq = 0;
  private snap: CollabSnapshot = { state: 'connecting', generation: 0, ready: false, saved: true, error: null, lost: null };
  private listeners = new Set<() => void>();
  private detach: () => void;
  private flushWaiters: (() => void)[] = [];
  private closed = false;

  constructor(
    readonly cardId: string,
    private user: { name: string; color: string },
    private html: {
      seed: (doc: Y.Doc, html: string | null) => void;
      read: (doc: Y.Doc) => string;
    },
  ) {
    this.wire();
    this.detach = realtime.attachCollab(cardId, {
      message: (m) => this.onMessage(m),
      open: () => this.join(),
      close: () => this.set({ state: this.snap.state === 'error' ? 'error' : 'offline' }),
    });
    if (!realtime.isOpen() || !navigator.onLine) this.set({ state: 'offline' });
    window.addEventListener('offline', this.onOffline);
    window.addEventListener('online', this.onOnline);
  }

  // Der Browser meldet „offline“ oft vor dem Abbruch der WebSocket-Verbindung
  private onOffline = () => {
    if (this.snap.state !== 'error') this.set({ state: 'offline' });
  };
  private onOnline = () => {
    if (realtime.isOpen() && this.snap.state === 'offline') this.join();
  };

  subscribe = (cb: () => void) => {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  };
  getSnapshot = () => this.snap;

  private set(p: Partial<CollabSnapshot>) {
    this.snap = { ...this.snap, ...p };
    this.listeners.forEach((l) => l());
  }

  private wire() {
    this.doc.on('update', (u: Uint8Array, origin: unknown) => {
      if (origin === REMOTE || this.closed) return;
      this.seq++;
      this.set({ saved: false });
      if (this.snap.state !== 'live') return; // wird beim Wiederverbinden als Ganzes übertragen
      realtime.sendCollab({ type: 'y-update', cardId: this.cardId, update: toB64(u), seq: this.seq });
    });
    this.awareness.on('update', ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) => {
      if (origin !== 'local' || this.snap.state !== 'live') return;
      const ids = [...added, ...updated, ...removed];
      realtime.sendCollab({ type: 'y-awareness', cardId: this.cardId, update: toB64(encodeAwarenessUpdate(this.awareness, ids)) });
    });
  }

  private join() {
    if (this.closed || this.snap.state === 'error' || !navigator.onLine) return;
    this.set({ state: 'connecting' });
    const sv = this.joined ? toB64(Y.encodeStateVector(this.doc)) : null;
    realtime.sendCollab({ type: 'y-join', cardId: this.cardId, docId: this.joined ? this.docId : null, sv });
  }

  /** Neues, leeres Dokument (Editor baut sich über `generation` neu auf) */
  private replaceDoc() {
    const unsaved = this.joined && this.seq > this.savedSeq ? this.html.read(this.doc) : '';
    if (unsaved) this.set({ lost: unsaved });
    this.awareness.destroy();
    this.doc.destroy();
    this.doc = new Y.Doc();
    this.awareness = new Awareness(this.doc);
    this.wire();
    this.seq = 0;
    this.savedSeq = 0;
    this.set({ ready: false, saved: true, generation: this.snap.generation + 1 });
  }

  private onMessage(m: Msg) {
    if (this.closed) return;
    switch (m.type) {
      case 'y-joined': {
        const fresh = m.seed || m.fresh || m.docId !== this.docId;
        if (fresh && this.joined) this.replaceDoc();
        this.docId = m.docId;
        if (m.seed) {
          // Anfangsinhalt aus dem gespeicherten HTML; erst danach dürfen die anderen hinein
          Y.transact(this.doc, () => this.html.seed(this.doc, m.html), REMOTE);
          realtime.sendCollab({ type: 'y-update', cardId: this.cardId, update: toB64(Y.encodeStateAsUpdate(this.doc)), seq: this.seq, seed: true });
        } else if (m.update) Y.applyUpdate(this.doc, fromB64(m.update), REMOTE);
        if (m.awareness) applyAwarenessUpdate(this.awareness, fromB64(m.awareness), REMOTE);
        const hadOffline = !fresh && this.seq > this.savedSeq;
        this.joined = true;
        this.set({ state: 'live', ready: true, error: null, saved: this.seq === this.savedSeq, generation: Math.max(1, this.snap.generation) });
        // Offline Geschriebenes nachreichen (Yjs übernimmt nur, was fehlt)
        if (hadOffline) realtime.sendCollab({ type: 'y-update', cardId: this.cardId, update: toB64(Y.encodeStateAsUpdate(this.doc)), seq: this.seq });
        // Eigenen Cursor/Namen bekannt machen
        if (!this.awareness.getLocalState()?.user) this.awareness.setLocalStateField('user', this.user);
        else realtime.sendCollab({ type: 'y-awareness', cardId: this.cardId, update: toB64(encodeAwarenessUpdate(this.awareness, [this.doc.clientID])) });
        return;
      }
      case 'y-update':
        Y.applyUpdate(this.doc, fromB64(m.update), REMOTE);
        return;
      case 'y-awareness':
        applyAwarenessUpdate(this.awareness, fromB64(m.update), REMOTE);
        return;
      case 'y-saved':
        this.savedSeq = Math.max(this.savedSeq, Math.min(m.seq, this.seq));
        // Gespeichert heißt auch: ein früherer Speicherfehler ist erledigt
        this.set({ saved: this.savedSeq >= this.seq, ...(this.savedSeq >= this.seq ? { error: null } : {}) });
        if (this.savedSeq >= this.seq) this.flushWaiters.splice(0).forEach((w) => w());
        return;
      case 'y-reset':
        this.replaceDoc();
        this.joined = false;
        this.docId = null;
        this.join();
        return;
      case 'y-error':
        if (m.fatal) {
          this.set({ state: 'error', error: m.message });
          this.flushWaiters.splice(0).forEach((w) => w());
        } else {
          this.set({ error: m.message });
          // „Jetzt speichern“ wartet nicht weiter – es hat nicht geklappt (F06)
          this.flushWaiters.splice(0).forEach((w) => w());
        }
        return;
    }
  }

  /** Jetzt speichern lassen; erfüllt sich, wenn alles Eigene gespeichert ist (oder nach 5 s) */
  flush(): Promise<boolean> {
    if (this.snap.saved) return Promise.resolve(true);
    if (this.snap.state !== 'live') return Promise.resolve(false);
    realtime.sendCollab({ type: 'y-flush', cardId: this.cardId });
    return new Promise((resolve) => {
      const t = setTimeout(() => resolve(this.snap.saved), 5000);
      this.flushWaiters.push(() => {
        clearTimeout(t);
        resolve(this.snap.saved);
      });
    });
  }

  dismissLost() {
    this.set({ lost: null });
  }

  /** Raum verlassen (der Server speichert dabei) */
  /**
   * Beim Schließen der Karte: Ungespeichertes noch sichern lassen. Klappt das nicht (offline, Fehler,
   * keine Antwort), bekommt `onUnsaved` den Text – er wird zum Entwurf, nichts geht verloren (F06).
   */
  closeGracefully(onUnsaved: (html: string) => void) {
    if (this.closed) return;
    if (this.snap.saved) return this.close();
    void this.flush().then((ok) => {
      if (!ok && !this.snap.saved) {
        const html = this.html.read(this.doc);
        if (html) onUnsaved(html);
      }
      this.close();
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    window.removeEventListener('offline', this.onOffline);
    window.removeEventListener('online', this.onOnline);
    removeAwarenessStates(this.awareness, [this.doc.clientID], 'close');
    // Hat eine neue Sitzung dieser Karte den Platz im Raum schon übernommen, ihn nicht wegnehmen
    if (realtime.collabCount(this.cardId) <= 1) realtime.sendCollab({ type: 'y-leave', cardId: this.cardId });
    this.detach();
    this.awareness.destroy();
    this.doc.destroy();
  }
}

export function useCollab(s: CollabSession | null): CollabSnapshot | null {
  return useSyncExternalStore(
    (cb) => (s ? s.subscribe(cb) : () => undefined),
    () => s?.getSnapshot() ?? null,
  );
}

/** Andere Personen in der Awareness (für „bearbeitet mit“) */
export function useCoEditors(s: CollabSession | null, generation: number): { name: string; color: string }[] {
  const [list, setList] = useState<{ name: string; color: string }[]>([]);
  useEffect(() => {
    if (!s) return;
    const aw = s.awareness;
    const read = () => {
      const seen = new Map<string, string>();
      aw.getStates().forEach((st, id) => {
        const u = (st as { user?: { name?: string; color?: string } }).user;
        if (id !== s.doc.clientID && u?.name) seen.set(u.name, u.color ?? '#888');
      });
      setList([...seen].map(([name, color]) => ({ name, color })));
    };
    read();
    aw.on('change', read);
    return () => aw.off('change', read);
  }, [s, generation]);
  return list;
}

/** Feste, gut lesbare Farbe je Person (Cursor und Name) */
// Weiße Schrift auf allen Farben mit mindestens 4,5 : 1
const COLORS = ['#1d4ed8', '#be185d', '#047857', '#b45309', '#6d28d9', '#b91c1c', '#0e7490', '#4d7c0f'];
export function personColor(id: string): string {
  let h = 0;
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return COLORS[h % COLORS.length]!;
}

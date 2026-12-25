import { trK } from './locale.js';
import { and, asc, eq, gt, sql as dsql } from 'drizzle-orm';
import type { BoardEvent, BoardEventType, Notification } from '@kaba/shared';
import { db, schema, sql, type Tx } from './db/index.js';

export interface EmitInput {
  boardId: string;
  type: BoardEventType;
  actorId?: string | null;
  opId?: string | null;
  entityId?: string | null;
  payload?: unknown;
}

/**
 * Schreibt ein Ereignis in derselben Transaktion. Beim Commit vergibt ein Trigger die
 * Reihenfolge `seq` (pro Board in Commit-Reihenfolge) und verschickt NOTIFY.
 */
export async function emitEvent(tx: Tx, e: EmitInput): Promise<number> {
  // Archivierte Karten gehören nicht aufs Board: Änderungen daran (Timer, Kommentar …) entfernen sie
  // beim Client, statt sie wieder einzublenden (R12)
  if (e.type === 'card.upserted' && (e.payload as { archivedAt?: string | null } | null)?.archivedAt) {
    e = { ...e, type: 'card.deleted', payload: null };
  }
  const [row] = await tx
    .insert(schema.boardEvent)
    .values({
      boardId: e.boardId,
      type: e.type,
      actorId: e.actorId ?? null,
      opId: e.opId ?? null,
      entityId: e.entityId ?? null,
      payload: (e.payload ?? null) as never,
    })
    .returning({ id: schema.boardEvent.id });
  return row!.id;
}

/** Nach außen ist die Ereignis-ID die Commit-Reihenfolge `seq` (nicht die Zeilen-ID) */
export function toBoardEvent(row: typeof schema.boardEvent.$inferSelect): BoardEvent {
  return {
    id: row.seq ?? 0,
    boardId: row.boardId,
    type: row.type as BoardEventType,
    actorId: row.actorId,
    opId: row.opId,
    entityId: row.entityId,
    payload: row.payload,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function eventsAfter(boardId: string, after: number, limit = 500): Promise<BoardEvent[]> {
  const rows = await db
    .select()
    .from(schema.boardEvent)
    .where(and(eq(schema.boardEvent.boardId, boardId), gt(schema.boardEvent.seq, after)))
    .orderBy(asc(schema.boardEvent.seq))
    .limit(limit);
  return rows.map(toBoardEvent);
}

export async function lastEventId(boardId: string): Promise<number> {
  const [row] = await db
    .select({ id: dsql<number>`coalesce(max(${schema.boardEvent.seq}), 0)::bigint` })
    .from(schema.boardEvent)
    .where(eq(schema.boardEvent.boardId, boardId));
  return Number(row?.id ?? 0);
}

/** Prüft, ob eine Operation (opId) bereits verarbeitet wurde – Schutz vor doppelter Übertragung */
export async function opAlreadyApplied(opId: string | undefined | null): Promise<boolean> {
  if (!opId) return false;
  const rows = await db
    .select({ id: schema.boardEvent.id })
    .from(schema.boardEvent)
    .where(eq(schema.boardEvent.opId, opId))
    .limit(1);
  return rows.length > 0;
}

/** Objekt, das eine bereits verarbeitete Operation betraf (z. B. die angelegte Karte) */
export async function opEntity(opId: string | undefined | null): Promise<string | null> {
  if (!opId) return null;
  const [row] = await db.select({ entityId: schema.boardEvent.entityId }).from(schema.boardEvent).where(eq(schema.boardEvent.opId, opId)).limit(1);
  return row?.entityId ?? null;
}

type Listener = (boardId: string) => void;
const listeners = new Set<Listener>();

/** Meldet „Board hat neue Ereignisse“. Die Ereignisse selbst holt jede Verbindung über ihren Cursor. */
export function onBoardChanged(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Lauscht auf NOTIFY (Payload = Board-ID, gesendet beim Commit) */
export async function startEventListener(): Promise<void> {
  await sql.listen('kaba_events', (payload) => {
    if (!/^[0-9a-f-]{36}$/.test(payload)) return;
    for (const fn of listeners) {
      try {
        fn(payload);
      } catch (err) {
        console.error(trK("Fehler beim Verteilen eines Ereignisses"), err);
      }
    }
  });
}

type NotifyListener = (userId: string, n: Notification) => void;
const notifyListeners = new Set<NotifyListener>();
export function onNotification(fn: NotifyListener): () => void {
  notifyListeners.add(fn);
  return () => notifyListeners.delete(fn);
}

export async function startNotificationListener(): Promise<void> {
  const { notificationDtos } = await import('./collab.js');
  await sql.listen('kaba_notify', async (payload) => {
    const id = Number(payload);
    if (!Number.isFinite(id)) return;
    // Push unabhängig davon, ob die Person gerade verbunden ist
    void import('./deliver.js').then((m) => m.pushNotification(id)).catch((e) => console.error('Push', e));
    const [n] = (await notificationDtos([id])) as (Notification & { userId: string })[];
    if (!n) return;
    const { userId, ...rest } = n;
    for (const fn of notifyListeners) fn(userId, rest);
  });
}

/* ---------- Strukturänderungen (Bereiche/Ordner): je Person, nicht global ---------- */

type StructListener = (userId: string) => void;
const structListeners = new Set<StructListener>();
export function onStructureChanged(fn: StructListener): () => void {
  structListeners.add(fn);
  return () => structListeners.delete(fn);
}

export async function startStructureListener(): Promise<void> {
  await sql.listen('kaba_struct', (payload) => {
    if (!payload || payload.length > 100) return;
    for (const fn of structListeners) fn(payload);
  });
}

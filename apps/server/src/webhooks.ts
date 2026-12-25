import { trK } from './locale.js';
/*
 * Webhooks: Board-Ereignisse per HTTP POST an fremde Dienste (n8n, Zapier, eigene Skripte).
 *
 * - Zustellung pro Webhook strikt in Ereignis-Reihenfolge (Cursor = letzte gelieferte seq).
 * - Signatur: X-KaBa-Signature: sha256=<HMAC-SHA256(secret, `${timestamp}.${body}`)>
 *   plus X-KaBa-Timestamp, damit Empfänger alte Wiederholungen verwerfen können.
 * - Fehlschlag → Wiederholung mit wachsendem Abstand (30 s … 6 h); nach 15 Fehlschlägen pausiert.
 * - SSRF-Schutz: Ziele im internen Netz sind gesperrt, außer die Instanz erlaubt sie ausdrücklich.
 *   Geprüft wird die tatsächlich verbundene IP-Adresse (nach DNS-Auflösung, auch gegen Rebinding).
 */
import { createHmac, randomUUID } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import { and, asc, eq, gt, isNotNull, isNull, lte, lt, or, sql as dsql } from 'drizzle-orm';
import { config } from './config.js';
import { db, schema } from './db/index.js';
import { onBoardChanged } from './events.js';
import { decryptSecret, getGeneral } from './settings.js';

export const MAX_FAILS = 15;
const TIMEOUT_MS = 10_000;
const BATCH = 50;
const KEEP_LOG = 50;

/* ---------- Ereignisse → Gruppen ---------- */

/** Welche Ereignistypen nach außen gehen und zu welcher Gruppe sie gehören */
export function eventGroup(type: string): string | null {
  const [head] = type.split('.');
  switch (head) {
    case 'card':
    case 'column':
    case 'members':
      return head;
    case 'comment':
      return 'comment';
    case 'board':
    case 'label':
    case 'field':
      return 'board';
    default:
      // Ansichten (teils privat), Vorlagen, Automationen: interne Verwaltung, nicht nach außen
      return null;
  }
}

export function wantsEvent(groups: string[], type: string): boolean {
  const g = eventGroup(type);
  return g !== null && (groups.length === 0 || groups.includes(g));
}

/* ---------- SSRF-Schutz ---------- */

const blocked = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const)
  blocked.addSubnet(net, prefix, 'ipv4');
for (const [net, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
  ['64:ff9b::', 96],
] as const)
  blocked.addSubnet(net, prefix, 'ipv6');

export function isPrivateAddress(ip: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return blocked.check(mapped[1]!, 'ipv4');
  const v = isIP(ip);
  if (v === 4) return blocked.check(ip, 'ipv4');
  if (v === 6) return blocked.check(ip, 'ipv6');
  return true;
}

export class WebhookTargetError extends Error {}

/** DNS-Auflösung, die interne Adressen ablehnt – wird direkt beim Verbindungsaufbau benutzt */
function guardedLookup(allowPrivate: boolean): LookupFunction {
  return (hostname, options, callback) => {
    dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return callback(err, '', 4);
      const list = addresses as unknown as { address: string; family: number }[];
      if (!allowPrivate) {
        const bad = list.find((a) => isPrivateAddress(a.address));
        if (bad) return callback(new WebhookTargetError(trK("Ziel {0} liegt im internen Netz ({1}).", hostname, bad.address)), '', 4);
      }
      if ((options as { all?: boolean }).all) return (callback as unknown as (e: null, a: typeof list) => void)(null, list);
      const first = list[0];
      if (!first) return callback(new Error(trK("{0} nicht gefunden", hostname)), '', 4);
      callback(null, first.address, first.family);
    });
  };
}

/** Beim Anlegen: Adresse vorab prüfen (dieselbe Regel wie beim Senden) */
export async function checkWebhookTarget(url: string): Promise<string | null> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return trK("Ungültige Adresse");
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return trK("Nur http(s)-Adressen");
  if (u.username || u.password) return trK("Bitte keine Zugangsdaten in der Adresse – dafür gibt es die Signatur.");
  const { webhooksAllowPrivate } = await getGeneral();
  if (webhooksAllowPrivate) return null;
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host)) return isPrivateAddress(host) ? trK("Adressen im internen Netz sind auf dieser Instanz nicht erlaubt.") : null;
  if (host === 'localhost' || host.endsWith('.localhost')) return trK("Adressen im internen Netz sind auf dieser Instanz nicht erlaubt.");
  return await new Promise((resolve) => {
    guardedLookup(false)(host, { all: true }, (err) => {
      if (err instanceof WebhookTargetError) resolve(trK("Adressen im internen Netz sind auf dieser Instanz nicht erlaubt."));
      else if (err) resolve(trK("Adresse nicht auflösbar ({0}).", host));
      else resolve(null);
    });
  });
}

/* ---------- Senden ---------- */

export interface SendResult {
  status: number | null;
  error: string | null;
  durationMs: number;
}

export function signature(secret: string, timestamp: string, body: string): string {
  return 'sha256=' + createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
}

/** Für Tests austauschbar */
let sender: (url: string, headers: Record<string, string>, body: string, allowPrivate: boolean) => Promise<{ status: number }> = httpPost;
export function setWebhookSender(fn: typeof sender | null): void {
  sender = fn ?? httpPost;
}

function httpPost(url: string, headers: Record<string, string>, body: string, allowPrivate: boolean): Promise<{ status: number }> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === 'https:' ? https : http;
    const host = u.hostname.replace(/^\[|\]$/g, '');
    if (isIP(host) && !allowPrivate && isPrivateAddress(host)) {
      reject(new WebhookTargetError(trK("Ziel {0} liegt im internen Netz.", host)));
      return;
    }
    const req = mod.request(
      u,
      {
        method: 'POST',
        headers: { ...headers, 'content-length': Buffer.byteLength(body) },
        lookup: guardedLookup(allowPrivate),
        timeout: TIMEOUT_MS,
      },
      (res) => {
        // Antwort verwerfen, nur Status zählt (Weiterleitungen werden nicht verfolgt)
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode ?? 0 }));
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new Error(trK("Keine Antwort nach {0} s", TIMEOUT_MS / 1000))));
    req.on('error', reject);
    req.end(body);
  });
}

export async function sendWebhook(url: string, secret: string, event: string, body: string, allowPrivate: boolean): Promise<SendResult> {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const headers = {
    'content-type': 'application/json',
    'user-agent': `KaBa-Webhook/${config.version}`,
    'x-kaba-event': event,
    'x-kaba-delivery': randomUUID(),
    'x-kaba-timestamp': timestamp,
    'x-kaba-signature': signature(secret, timestamp, body),
  };
  const started = Date.now();
  try {
    const { status } = await sender(url, headers, body, allowPrivate);
    const ok = status >= 200 && status < 300;
    return { status, error: ok ? null : trK("Antwort {0}{1}", status, status >= 300 && status < 400 ? (" " + trK("(Weiterleitungen werden nicht verfolgt)")) : ''), durationMs: Date.now() - started };
  } catch (err) {
    return { status: null, error: (err as Error).message.slice(0, 300), durationMs: Date.now() - started };
  }
}

/** 30 s, 1 min, 2 min … höchstens 6 h */
export function backoffMs(failCount: number): number {
  return Math.min(30_000 * 2 ** Math.max(0, failCount - 1), 6 * 3600_000);
}

/* ---------- Nutzdaten ---------- */

type EventRow = typeof schema.boardEvent.$inferSelect;

export function webhookBody(e: EventRow, board: { id: string; title: string }, actor: { id: string; name: string } | null): string {
  return JSON.stringify({
    id: `${e.boardId}:${e.seq}`,
    event: e.type,
    seq: e.seq,
    occurredAt: e.createdAt.toISOString(),
    board: { id: board.id, title: board.title, url: `${config.publicUrl}/b/${board.id}` },
    actor,
    entityId: e.entityId,
    data: e.payload ?? null,
  });
}

async function logDelivery(webhookId: string, e: { seq: number | null; type: string }, r: SendResult) {
  await db.insert(schema.webhookDelivery).values({
    webhookId,
    eventSeq: e.seq,
    eventType: e.type,
    status: r.status,
    error: r.error,
    durationMs: r.durationMs,
  });
  // Protokoll kurz halten
  await db.execute(dsql`
    delete from webhook_delivery where webhook_id = ${webhookId} and id < (
      select min(id) from (select id from webhook_delivery where webhook_id = ${webhookId} order by id desc limit ${KEEP_LOG}) k
    )`);
}

/* ---------- Worker ---------- */

let running = false;
let again = false;

/** Liefert alle fälligen Ereignisse aus. Mehrfachaufrufe werden zusammengefasst. */
export async function runWebhooks(): Promise<void> {
  if (running) {
    again = true;
    return;
  }
  running = true;
  try {
    do {
      again = false;
      await deliverDue();
    } while (again);
  } finally {
    running = false;
  }
}

async function deliverDue(): Promise<void> {
  const now = new Date();
  const hooks = await db
    .select()
    .from(schema.webhook)
    .where(and(eq(schema.webhook.enabled, true), or(isNull(schema.webhook.nextAttemptAt), lte(schema.webhook.nextAttemptAt, now))));
  if (!hooks.length) return;
  const { webhooksAllowPrivate } = await getGeneral();
  for (const h of hooks) {
    try {
      await deliverHook(h, webhooksAllowPrivate);
    } catch (err) {
      console.error('Webhook', h.id, err);
    }
  }
}

async function deliverHook(h: typeof schema.webhook.$inferSelect, allowPrivate: boolean): Promise<void> {
  const secret = decryptSecret(h.secretEnc);
  if (!secret) {
    await db
      .update(schema.webhook)
      .set({ enabled: false, lastError: trK("Schlüssel nicht lesbar (KABA_SECRET geändert?) – bitte neuen Schlüssel erzeugen.") })
      .where(eq(schema.webhook.id, h.id));
    return;
  }
  const [board] = await db.select({ id: schema.board.id, title: schema.board.title }).from(schema.board).where(eq(schema.board.id, h.boardId));
  if (!board) return;
  let cursor = h.cursor;
  for (;;) {
    const events = await db
      .select({ e: schema.boardEvent, actorName: schema.user.name })
      .from(schema.boardEvent)
      .leftJoin(schema.user, eq(schema.user.id, schema.boardEvent.actorId))
      .where(and(eq(schema.boardEvent.boardId, h.boardId), isNotNull(schema.boardEvent.seq), gt(schema.boardEvent.seq, cursor)))
      .orderBy(asc(schema.boardEvent.seq))
      .limit(BATCH);
    if (!events.length) break;
    for (const { e, actorName } of events) {
      if (!wantsEvent(h.events, e.type)) {
        cursor = e.seq!;
        continue;
      }
      const body = webhookBody(e, board, e.actorId ? { id: e.actorId, name: actorName ?? '' } : null);
      const r = await sendWebhook(h.url, secret, e.type, body, allowPrivate);
      await logDelivery(h.id, e, r);
      if (r.error) {
        const failCount = h.failCount + 1;
        await db
          .update(schema.webhook)
          .set({
            cursor,
            failCount,
            lastStatus: r.status,
            lastError: failCount >= MAX_FAILS ? trK("{0} – nach {1} Fehlschlägen pausiert", r.error, MAX_FAILS) : r.error,
            lastDeliveryAt: new Date(),
            nextAttemptAt: new Date(Date.now() + backoffMs(failCount)),
            enabled: failCount < MAX_FAILS,
          })
          .where(eq(schema.webhook.id, h.id));
        return;
      }
      cursor = e.seq!;
      h.failCount = 0;
      await db
        .update(schema.webhook)
        .set({ cursor, failCount: 0, lastStatus: r.status, lastError: null, lastDeliveryAt: new Date(), nextAttemptAt: null })
        .where(eq(schema.webhook.id, h.id));
    }
    if (events.length < BATCH) break;
  }
  if (cursor !== h.cursor) await db.update(schema.webhook).set({ cursor }).where(and(eq(schema.webhook.id, h.id), lt(schema.webhook.cursor, cursor)));
}

/** Testlieferung („ping“), unabhängig vom Cursor */
export async function pingWebhook(h: typeof schema.webhook.$inferSelect, userName: string, userId: string): Promise<SendResult> {
  const secret = decryptSecret(h.secretEnc);
  if (!secret) return { status: null, error: trK("Schlüssel nicht lesbar – bitte neuen Schlüssel erzeugen."), durationMs: 0 };
  const [board] = await db.select({ id: schema.board.id, title: schema.board.title }).from(schema.board).where(eq(schema.board.id, h.boardId));
  const { webhooksAllowPrivate } = await getGeneral();
  const body = JSON.stringify({
    id: `${h.boardId}:ping:${Date.now()}`,
    event: 'ping',
    seq: null,
    occurredAt: new Date().toISOString(),
    board: board ? { id: board.id, title: board.title, url: `${config.publicUrl}/b/${board.id}` } : null,
    actor: { id: userId, name: userName },
    entityId: null,
    data: { message: trK("Testlieferung von KaBa") },
  });
  const r = await sendWebhook(h.url, secret, 'ping', body, webhooksAllowPrivate);
  await logDelivery(h.id, { seq: null, type: 'ping' }, r);
  return r;
}

// Nur reagieren, wenn das Board überhaupt Webhooks hat (Liste kurz zwischengespeichert)
let hookBoards: Set<string> | null = null;
let hookBoardsAt = 0;

let started = false;
export function startWebhookWorker(): void {
  if (started) return;
  started = true;
  const boards = new Set<string>();
  let timer: NodeJS.Timeout | null = null;
  const refreshHookBoards = async () => {
    if (hookBoards && Date.now() - hookBoardsAt < 30_000) return hookBoards;
    const rows = await db.selectDistinct({ boardId: schema.webhook.boardId }).from(schema.webhook).where(eq(schema.webhook.enabled, true));
    hookBoards = new Set(rows.map((r) => r.boardId));
    hookBoardsAt = Date.now();
    return hookBoards;
  };
  onBoardChanged((boardId) => {
    boards.add(boardId);
    if (timer) return;
    timer = setTimeout(async () => {
      timer = null;
      const changed = [...boards];
      boards.clear();
      try {
        const set = await refreshHookBoards();
        if (changed.some((b) => set.has(b))) await runWebhooks();
      } catch (err) {
        console.error('Webhooks', err);
      }
    }, 300);
  });
  // Wiederholungen und Verpasstes
  setInterval(() => void runWebhooks().catch((e) => console.error('Webhooks', e)), 30_000);
}

/** Nach Änderungen an Webhooks die Zwischenspeicherung verwerfen */
export function webhooksChanged(): void {
  hookBoards = null;
}

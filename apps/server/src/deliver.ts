import { uiRegion } from '@kaba/shared';
import { requestLanguage } from './language.js';
import { trK } from './locale.js';
import webpush from 'web-push';
import { and, eq, gt, inArray, isNull, sql as dsql } from 'drizzle-orm';
import { cardPath, inQuietHours, localClock, notifyPrefsOf, EMAIL_DELAY_MIN, type NotificationType, type NotifyPrefs } from '@kaba/shared';
import { config } from './config.js';
import { db, schema } from './db/index.js';
import { enqueueMail, processOutbox, renderMail, withLock, type MailContent } from './mail.js';
import { decryptSecret, encryptSecret, getSetting, setSetting } from './settings.js';

/*
 * Zustellung von Benachrichtigungen außerhalb der App:
 * - Push sofort nach dem Commit, außer in den Ruhezeiten der Person (dann entfällt er).
 * - E-Mail nur, wenn die Benachrichtigung in der App ungelesen bleibt: einzeln nach 2 Minuten,
 *   gebündelt nach 15 Minuten oder einmal täglich ab 8 Uhr – jeweils nicht in den Ruhezeiten.
 */

const SUBJECT: Record<NotificationType, (actor: string, card: string) => string> = {
  assigned: (a, c) => trK("{0} hat dir „{1}“ zugewiesen", a, c),
  mentioned: (a, c) => trK("{0} hat dich bei „{1}“ erwähnt", a, c),
  comment: (a, c) => trK("{0} hat „{1}“ kommentiert", a, c),
  invited: (a, c) => trK("{0} hat dich zum Board „{1}“ hinzugefügt", a, c),
  automation: (_a, c) => trK("Hinweis zu „{0}“", c),
  due: (_a, c) => trK("Frist läuft ab: „{0}“", c),
  reminder: (_a, c) => trK("Erinnerung: „{0}“", c),
  handover: (_a, c) => trK("Kann beginnen: „{0}“", c),
  form: (_a, c) => trK("Neue Einsendung: „{0}“", c),
};

interface Row {
  id: number;
  userId: string;
  type: NotificationType;
  boardId: string | null;
  cardId: string | null;
  commentId: string | null;
  text: string | null;
  createdAt: Date;
  actorName: string | null;
  boardTitle: string | null;
  cardTitle: string | null;
  dueAt: Date | null;
  dueHasTime: boolean | null;
  cardDone?: boolean | null;
  readAt?: Date | null;
  /** Person hat (noch) Zugriff auf das Board der Meldung (Meldungen ohne Board: immer) */
  hasAccess?: boolean;
  /** Meldung aus einer Erinnerungsregel, die inzwischen pausiert oder entfernt ist */
  ruleGone?: boolean;
}

function rows(where: ReturnType<typeof and>) {
  const n = schema.notification;
  const actor = schema.user;
  return db
    .select({
      id: n.id,
      userId: n.userId,
      type: n.type,
      boardId: n.boardId,
      cardId: n.cardId,
      commentId: n.commentId,
      text: n.text,
      createdAt: n.createdAt,
      actorName: actor.name,
      boardTitle: schema.board.title,
      cardTitle: schema.card.title,
      dueAt: schema.card.dueAt,
      dueHasTime: schema.card.dueHasTime,
      cardDone: dsql<boolean>`(${schema.card.completedAt} is not null or ${schema.card.archivedAt} is not null)`,
      readAt: n.readAt,
      hasAccess: dsql<boolean>`(${n.boardId} is null or exists (select 1 from board_access a where a.board_id = ${n.boardId} and a.user_id = ${n.userId}))`,
      ruleGone: dsql<boolean>`(${n.runId} is not null and not exists (select 1 from reminder_run r join reminder_rule rr on rr.id = r.rule_id where r.id = ${n.runId} and rr.enabled))`,
    })
    .from(n)
    .leftJoin(actor, eq(actor.id, n.actorId))
    .leftJoin(schema.board, eq(schema.board.id, n.boardId))
    .leftJoin(schema.card, eq(schema.card.id, n.cardId))
    .where(where) as unknown as Promise<Row[]>;
}

/**
 * Darf diese Meldung über einen externen Kanal noch raus? (F01) Geprüft unmittelbar vor jedem Versand:
 * Boardzugriff, persönliche Kanalwahl, gelesen, Regel noch aktiv, Aufgabe noch offen.
 */
export function deliverable(r: Row, prefs: NotifyPrefs, channel: 'email' | 'push'): boolean {
  if (r.hasAccess === false || r.ruleGone) return false;
  if (r.readAt) return false;
  if (!prefs[channel][r.type]) return false;
  if ((r.type === 'reminder' || r.type === 'handover') && r.cardDone) return false;
  return true;
}

const linkOf = (r: Pick<Row, 'boardId' | 'cardId' | 'commentId'>) =>
  r.boardId ? `${config.publicUrl}${cardPath(r.boardId, r.cardId, r.commentId)}` : config.publicUrl;

function headline(r: Row) {
  const target = r.type === 'invited' ? (r.boardTitle ?? '') : (r.cardTitle ?? r.boardTitle ?? '');
  return SUBJECT[r.type](r.actorName ?? trK("Jemand"), target);
}

function dueText(r: Row): string | null {
  if (r.type !== 'due' || !r.dueAt) return null;
  return r.dueHasTime
    ? r.dueAt.toLocaleString(uiRegion(), { timeZone: config.timeZone, dateStyle: 'medium', timeStyle: 'short' })
    : r.dueAt.toLocaleDateString(uiRegion(), { timeZone: 'UTC', dateStyle: 'medium' });
}

/* ---------- Push ---------- */

let vapidCache: { publicKey: string; privateKey: string } | null = null;

/** VAPID-Schlüssel: beim ersten Bedarf erzeugt und (privat verschlüsselt) in den Einstellungen abgelegt */
export async function vapidKeys(): Promise<{ publicKey: string; privateKey: string }> {
  if (vapidCache) return vapidCache;
  const stored = await getSetting<{ publicKey: string; privateKeyEnc: string }>('push.vapid');
  const priv = stored ? decryptSecret(stored.privateKeyEnc) : null;
  if (stored && priv) {
    vapidCache = { publicKey: stored.publicKey, privateKey: priv };
  } else {
    // Neu (oder KABA_SECRET wurde geändert): neue Schlüssel – alte Abos werden ungültig
    const k = webpush.generateVAPIDKeys();
    await setSetting('push.vapid', { publicKey: k.publicKey, privateKeyEnc: encryptSecret(k.privateKey) }, null);
    if (stored) await db.delete(schema.pushSubscription);
    vapidCache = k;
  }
  return vapidCache;
}

type Sender = (sub: webpush.PushSubscription, payload: string, options: webpush.RequestOptions) => Promise<unknown>;
let sender: Sender = (sub, payload, options) => webpush.sendNotification(sub, payload, options);
/** Nur für Tests: Versandweg ersetzen (Verschlüsselung/VAPID bleiben echt über generateRequestDetails) */
export function setPushSender(s: Sender) {
  sender = s;
}

export interface PushPayload {
  title: string;
  body: string;
  url: string;
  tag: string;
}

/** An alle Geräte einer Person; abgelaufene Abos werden entfernt. Gibt die Zahl der Zustellungen zurück. */
export async function pushToUser(userId: string, payload: PushPayload): Promise<number> {
  const subs = await db.select().from(schema.pushSubscription).where(eq(schema.pushSubscription.userId, userId));
  if (!subs.length) return 0;
  const keys = await vapidKeys();
  let delivered = 0;
  for (const s of subs) {
    try {
      await sender({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, JSON.stringify(payload), {
        vapidDetails: { subject: config.publicUrl.startsWith('https://') ? config.publicUrl : 'mailto:kaba@localhost', ...keys },
        TTL: 60 * 60 * 24,
        urgency: 'normal',
        topic: payload.tag.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) || undefined,
      });
      delivered++;
      await db.update(schema.pushSubscription).set({ lastUsedAt: new Date() }).where(eq(schema.pushSubscription.id, s.id));
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode;
      if (status === 404 || status === 410) await db.delete(schema.pushSubscription).where(eq(schema.pushSubscription.id, s.id));
      else console.warn(trK("Push fehlgeschlagen"), status ?? (err as Error).message);
    }
  }
  return delivered;
}

/** Nach dem Commit einer Benachrichtigung (NOTIFY): Push, falls gewünscht und nicht Ruhezeit */
export async function pushNotification(id: number): Promise<void> {
  // Atomar beanspruchen, damit mehrere Instanzen nicht doppelt senden
  const claimed = await db
    .update(schema.notification)
    .set({ pushedAt: new Date() })
    .where(and(eq(schema.notification.id, id), isNull(schema.notification.pushedAt)))
    .returning({ id: schema.notification.id });
  if (!claimed.length) return;
  const [r] = await rows(and(eq(schema.notification.id, id)));
  if (!r) return;
  const [u] = await db.select({ prefs: schema.user.prefs }).from(schema.user).where(eq(schema.user.id, r.userId));
  const prefs = notifyPrefsOf(u?.prefs);
  if (!deliverable(r, prefs, 'push')) return;
  if (inQuietHours(prefs, new Date(), config.timeZone)) {
    // Erinnerungen warten bis zum Ende der Ruhezeit (danach erneut auf Relevanz geprüft); andere entfallen
    if (r.type === 'reminder' || r.type === 'handover') {
      const { quietEnd } = await import('./reminders.js');
      await db.update(schema.notification).set({ pushedAt: null, pushAfter: quietEnd(prefs, new Date()) }).where(eq(schema.notification.id, id));
    }
    return;
  }
  await requestLanguage.run(prefs.language ?? 'de', () => sendPush(r));
}

/** Push einer aufgeschobenen Meldung (schon beansprucht, Ruhezeit vorbei) */
export async function pushNow(id: number): Promise<void> {
  const [r] = await rows(and(eq(schema.notification.id, id)));
  if (r) await sendDeferredBundle(r.userId, [r]);
}

/**
 * Aufgeschobene Pushes (nach der Ruhezeit): nur Meldungen, die jetzt noch zugestellt werden dürfen.
 * Gibt sie je Person zurück; die Sammel-Push wird ausschließlich aus diesen gebaut (F01).
 */
export async function deferredPushRows(ids: number[], now = new Date()): Promise<Map<string, Row[]>> {
  const out = new Map<string, Row[]>();
  if (!ids.length) return out;
  const list = await rows(and(inArray(schema.notification.id, ids)));
  const users = await db
    .select({ id: schema.user.id, prefs: schema.user.prefs })
    .from(schema.user)
    .where(inArray(schema.user.id, [...new Set(list.map((r) => r.userId))]));
  const prefsOf = new Map(users.map((u) => [u.id, notifyPrefsOf(u.prefs)]));
  for (const r of list) {
    const prefs = prefsOf.get(r.userId);
    if (!prefs || !deliverable(r, prefs, 'push')) continue;
    // Ist inzwischen wieder Ruhezeit (z. B. geänderte Einstellung), nicht zustellen
    if (inQuietHours(prefs, now, config.timeZone)) continue;
    out.set(r.userId, [...(out.get(r.userId) ?? []), r]);
  }
  return out;
}

export async function sendDeferredBundle(userId: string, list: Row[]): Promise<void> {
  const [user] = await db.select({ prefs: schema.user.prefs }).from(schema.user).where(eq(schema.user.id, userId));
  if (!user) return;
  return requestLanguage.run(notifyPrefsOf(user.prefs).language ?? 'de', () => sendBundle(userId, list));
}

async function sendBundle(userId: string, list: Row[]) {
  if (list.length === 1) return sendPush(list[0]!);
  await pushToUser(userId, {
    title: trK("{0} Erinnerungen aus der Ruhezeit", list.length),
    body: list
      .map((n) => n.cardTitle)
      .filter(Boolean)
      .slice(0, 4)
      .join(' · '),
    url: config.publicUrl,
    tag: 'kaba-reminders',
  });
}

async function sendPush(r: Row): Promise<void> {
  const due = dueText(r);
  await pushToUser(r.userId, {
    title: headline(r),
    body: [r.text ? `„${r.text.slice(0, 140)}“` : null, due ? trK("Fällig: {0}", due) : null, r.boardTitle].filter(Boolean).join(' · '),
    url: linkOf(r),
    tag: r.cardId ? `card-${r.cardId}` : `n-${r.id}`,
  });
}

/* ---------- E-Mail: verzögert, gebündelt, täglich ---------- */

/** Ist für diese Person jetzt Mail-Zeit, und welche Benachrichtigungen gehen raus? (rein, testbar) */
export function selectForEmail(items: Row[], prefs: NotifyPrefs, now: Date, tz: string): Row[] {
  if (!items.length || inQuietHours(prefs, now, tz)) return [];
  const ageMin = (r: Row) => (now.getTime() - r.createdAt.getTime()) / 60_000;
  switch (prefs.emailMode) {
    case 'instant':
      return items.filter((r) => ageMin(r) >= EMAIL_DELAY_MIN.instant);
    case 'bundle': {
      const oldest = Math.max(...items.map(ageMin));
      return oldest >= EMAIL_DELAY_MIN.bundle ? items.filter((r) => ageMin(r) >= EMAIL_DELAY_MIN.instant) : [];
    }
    case 'daily': {
      // Ab 8 Uhr (Ortszeit der Person) alles, was vor heute 8 Uhr entstanden ist
      const zone = prefs.timeZone ?? tz;
      const today = localClock(now, zone);
      if (today.minutes < 8 * 60) return [];
      return items.filter((r) => {
        const c = localClock(r.createdAt, zone);
        return c.date < today.date || c.minutes < 8 * 60;
      });
    }
  }
}

export async function dispatchEmails(now = new Date()): Promise<number> {
  let sent = 0;
  await withLock(424245, async () => {
    const n = schema.notification;
    const pending = await rows(and(isNull(n.emailedAt), isNull(n.readAt), gt(n.createdAt, dsql`now() - interval '3 days'`)));
    if (!pending.length) return;
    const byUser = new Map<string, Row[]>();
    for (const r of pending) byUser.set(r.userId, [...(byUser.get(r.userId) ?? []), r]);
    const users = await db
      .select({ id: schema.user.id, email: schema.user.email, name: schema.user.name, prefs: schema.user.prefs })
      .from(schema.user)
      .where(inArray(schema.user.id, [...byUser.keys()]));
    for (const u of users) {
      const prefs = notifyPrefsOf(u.prefs);
      const all = byUser.get(u.id) ?? [];
      // Abgewählte Arten: erledigt, ohne Mail
      // Erinnerungen zu inzwischen erledigten oder archivierten Aufgaben entfallen (K02)
      const unwanted = all.filter((r) => !deliverable(r, prefs, 'email')).map((r) => r.id);
      if (unwanted.length) await db.update(n).set({ emailedAt: now }).where(inArray(n.id, unwanted));
      const wanted = all.filter((r) => !unwanted.includes(r.id)).sort((a, b) => a.id - b.id);
      const batch = selectForEmail(wanted, prefs, now, config.timeZone);
      if (!batch.length) continue;
      const groups = prefs.emailMode === 'instant' || batch.length === 1 ? batch.map((r) => [r]) : [batch];
      for (const g of groups) await enqueueMail(db, await requestLanguage.run(prefs.language ?? 'de', () => mailFor(u.email, g)), { userId: u.id, notificationIds: g.map((r) => r.id) });
      const mails = groups;
      await db.update(n).set({ emailedAt: now }).where(inArray(n.id, batch.map((r) => r.id)));
      sent += mails.length;
    }
  });
  if (sent) void processOutbox();
  return sent;
}

const mailFor = (to: string, items: Row[]) => (items.length === 1 ? singleMail(to, items[0]!) : digestMail(to, items));

/**
 * Unmittelbar vor dem (erneuten) Versand einer Benachrichtigungsmail: Welche Meldungen dürfen noch
 * raus? Keine mehr → verwerfen; Ruhezeit → später; sonst Mail aus den gültigen Meldungen neu bauen,
 * damit keine Titel oder Texte entzogener Boards in einer Sammelmail landen (F01).
 */
export async function revalidateNotificationMail(
  userId: string,
  ids: number[],
  now = new Date(),
): Promise<{ action: 'drop'; reason: string } | { action: 'later'; at: Date } | { action: 'send'; mail: MailContent; ids: number[]; changed: boolean }> {
  const [u] = await db.select({ email: schema.user.email, prefs: schema.user.prefs }).from(schema.user).where(eq(schema.user.id, userId));
  if (!u) return { action: 'drop', reason: trK("Verworfen: Konto gibt es nicht mehr") };
  const prefs = notifyPrefsOf(u.prefs);
  const list = (await rows(and(inArray(schema.notification.id, ids)))).filter((r) => r.userId === userId);
  // Inzwischen in der App gelesene Meldungen braucht es per Mail nicht mehr
  const valid = list.filter((r) => deliverable(r, prefs, 'email')).sort((a, b) => a.id - b.id);
  if (!valid.length) return { action: 'drop', reason: trK("Verworfen: Empfänger hat keinen Zugriff mehr oder die Meldung ist überholt") };
  if (inQuietHours(prefs, now, config.timeZone)) {
    const { quietEnd } = await import('./reminders.js');
    return { action: 'later', at: quietEnd(prefs, now) };
  }
  const changed = valid.length !== ids.length;
  return { action: 'send', mail: await requestLanguage.run(prefs.language ?? 'de', () => mailFor(u.email, valid)), ids: valid.map((r) => r.id), changed };
}

function singleMail(to: string, r: Row) {
  const lines: string[] = [];
  if (r.boardTitle && r.type !== 'invited') lines.push(`Board: ${r.boardTitle}`);
  if (r.text) lines.push(`„${r.text}“`);
  const due = dueText(r);
  if (due) lines.push(trK("Fällig: {0}", due));
  return renderMail({
    to,
    subject: headline(r),
    heading: headline(r),
    lines,
    button: { label: r.cardId ? trK("Karte öffnen") : trK("Board öffnen"), url: linkOf(r) },
  });
}

function digestMail(to: string, items: Row[]) {
  const lines = items.map((r) => {
    const extra = [r.text ? `„${r.text.slice(0, 120)}“` : null, dueText(r) ? trK("fällig {0}", dueText(r)) : null, r.type !== 'invited' ? r.boardTitle : null]
      .filter(Boolean)
      .join(' · ');
    return `• ${headline(r)}${extra ? ` – ${extra}` : ''}`;
  });
  return renderMail({
    to,
    subject: trK("{0} neue Benachrichtigungen", items.length),
    heading: trK("{0} neue Benachrichtigungen", items.length),
    lines,
    button: { label: trK("In KaBa öffnen"), url: config.publicUrl },
  });
}

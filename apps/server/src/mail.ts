import { currentLanguage } from '@kaba/shared';
import { trK } from './locale.js';
import nodemailer from 'nodemailer';
import { and, asc, eq, inArray, isNotNull, isNull, lte, sql as dsql } from 'drizzle-orm';
import { config } from './config.js';
import { db, schema, sql, type DB, type Tx } from './db/index.js';
import { getGeneral, getSmtpConfig, type SmtpConfig } from './settings.js';

type Q = DB | Tx;

export interface MailContent {
  to: string;
  subject: string;
  html: string;
  text: string;
}

/* ---------- Vorlagen ---------- */

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Schlichte, in allen Mailprogrammen lesbare Vorlage */
export async function renderMail(opts: {
  to: string;
  subject: string;
  heading: string;
  lines: string[];
  button?: { label: string; url: string };
  footer?: string;
}): Promise<MailContent> {
  const { instanceName } = await getGeneral();
  const body = opts.lines.map((l) => `<p style="margin:0 0 12px">${esc(l)}</p>`).join('');
  const button = opts.button
    ? `<p style="margin:20px 0"><a href="${esc(opts.button.url)}" style="display:inline-block;background:#3b5bdb;color:#fff;text-decoration:none;padding:11px 18px;border-radius:8px;font-weight:600">${esc(opts.button.label)}</a></p>
       <p style="margin:0 0 12px;font-size:12px;color:#6b7280">${trK("Falls der Knopf nicht funktioniert:")} ${esc(opts.button.url)}</p>`
    : '';
  const html = `<!doctype html><html lang="${currentLanguage()}"><body style="margin:0;background:#f6f7f9;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#1d2128">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" style="max-width:520px;background:#fff;border-radius:14px;border:1px solid #e3e6ea" cellpadding="0" cellspacing="0"><tr><td style="padding:24px 24px 8px">
<p style="margin:0 0 16px;font-size:13px;font-weight:700;color:#3b5bdb">${esc(instanceName)}</p>
<h1 style="margin:0 0 14px;font-size:19px">${esc(opts.heading)}</h1>
${body}${button}
</td></tr></table>
<p style="margin:14px 0 0;font-size:12px;color:#6b7280">${esc(opts.footer ?? trK("Benachrichtigungen kannst du in KaBa unter Profil → E-Mail-Benachrichtigungen einstellen."))}</p>
</td></tr></table></body></html>`;
  const text = [opts.heading, '', ...opts.lines, ...(opts.button ? ['', `${opts.button.label}: ${opts.button.url}`] : []), '', `— ${instanceName}`].join('\n');
  return { to: opts.to, subject: opts.subject, html, text };
}

/**
 * Mail in die Warteschlange. Benachrichtigungsmails tragen Empfänger und Meldungs-IDs, damit
 * processOutbox vor jedem Versuch Zugriff, Einstellungen und Relevanz neu prüfen kann (F01).
 */
export async function enqueueMail(q: Q, mail: MailContent, meta?: { userId: string; notificationIds: number[] }): Promise<void> {
  // Platzhalter-Adressen (Gäste) bekommen nie Post
  if (/\.invalid$/i.test(mail.to.trim())) return;
  await q.insert(schema.mailOutbox).values({ ...mail, userId: meta?.userId ?? null, notificationIds: meta?.notificationIds ?? null });
}

/* ---------- Versand ---------- */

export function createTransport(c: Pick<SmtpConfig, 'host' | 'port' | 'security' | 'username' | 'password' | 'allowSelfSigned'>) {
  return nodemailer.createTransport({
    host: c.host,
    port: c.port,
    secure: c.security === 'tls',
    requireTLS: c.security === 'starttls',
    ignoreTLS: c.security === 'none',
    auth: c.username ? { user: c.username, pass: c.password ?? '' } : undefined,
    tls: c.allowSelfSigned ? { rejectUnauthorized: false } : undefined,
    connectionTimeout: 15_000,
    greetingTimeout: 10_000,
    socketTimeout: 30_000,
  });
}

export function fromHeader(c: Pick<SmtpConfig, 'fromEmail' | 'fromName' | 'username'>, instanceName: string) {
  const address = c.fromEmail || c.username;
  return { name: c.fromName || instanceName, address };
}

/** Verständliche deutsche Fehlermeldungen für typische SMTP-Probleme */
export function explainSmtpError(err: unknown): string {
  const e = err as { code?: string; responseCode?: number; message?: string };
  const msg = e?.message ?? String(err);
  if (e.code === 'EAUTH' || e.responseCode === 535) return trK("Anmeldung abgelehnt – Benutzername oder Passwort prüfen. ({0})", msg);
  if (e.code === 'ECONNREFUSED' || /ECONNREFUSED/.test(msg)) return trK("Verbindung abgelehnt – Server und Port prüfen. ({0})", msg);
  if (e.code === 'ETIMEDOUT' || /timeout|ETIMEDOUT/i.test(msg)) return trK("Zeitüberschreitung – Server, Port oder Firewall prüfen. ({0})", msg);
  if (e.code === 'EDNS' || /ENOTFOUND|EAI_AGAIN/.test(msg)) return trK("Server nicht gefunden – Hostname prüfen. ({0})", msg);
  if (/self.signed|certificate/i.test(msg)) return trK("Zertifikat wird nicht akzeptiert – ggf. „Selbstsignierte Zertifikate erlauben“ aktivieren. ({0})", msg);
  if (/wrong version number|ssl3_get_record/i.test(msg)) return trK("Verschlüsselung passt nicht zum Port – z. B. Port 465 = SSL/TLS, Port 587 = STARTTLS. ({0})", msg);
  return msg;
}

let running = false;

/**
 * Führt fn nur aus, wenn diese Instanz den Advisory Lock bekommt.
 * Lock und Unlock laufen über dieselbe reservierte Verbindung.
 */
export async function withLock(id: number, fn: () => Promise<void>): Promise<void> {
  const conn = await sql.reserve();
  try {
    const [lock] = await conn`select pg_try_advisory_lock(${id}) as ok`;
    if (!lock?.ok) return;
    try {
      await fn();
    } finally {
      await conn`select pg_advisory_unlock(${id})`;
    }
  } finally {
    conn.release();
  }
}

type Transport = ReturnType<typeof createTransport>;
type SendFn = (t: Transport, mail: Parameters<Transport['sendMail']>[0]) => Promise<unknown>;
let sendTransport: SendFn = (t, mail) => t.sendMail(mail);
/** Nur für Tests: SMTP-Versand ersetzen (z. B. erst fehlschlagen, dann zustellen) */
export function setMailSender(fn: SendFn | null) {
  sendTransport = fn ?? ((t, mail) => t.sendMail(mail));
}

/** Arbeitet die Warteschlange ab. Nur eine Instanz gleichzeitig (Advisory Lock). */
export async function processOutbox(): Promise<void> {
  if (running) return;
  running = true;
  try {
    await withLock(424242, async () => {
      const smtp = await getSmtpConfig();
      if (!smtp) return; // ohne SMTP bleiben Mails liegen und gehen raus, sobald es eingerichtet ist
      const due = await db
        .select()
        .from(schema.mailOutbox)
        .where(and(eq(schema.mailOutbox.status, 'pending'), lte(schema.mailOutbox.nextAttemptAt, new Date())))
        .orderBy(asc(schema.mailOutbox.id))
        .limit(20);
      if (!due.length) return;
      const { instanceName } = await getGeneral();
      const transport = createTransport(smtp);
      for (const m of due) {
        let content: MailContent = m;
        if (m.notificationIds?.length && m.userId) {
          // Benachrichtigungsmail: erst jetzt endgültig entscheiden (Zugriff, Kanalwahl, Ruhezeit, Relevanz)
          const { revalidateNotificationMail } = await import('./deliver.js');
          const v = await revalidateNotificationMail(m.userId, m.notificationIds);
          if (v.action === 'drop') {
            await db.update(schema.mailOutbox).set({ status: 'cancelled', lastError: v.reason }).where(eq(schema.mailOutbox.id, m.id));
            continue;
          }
          if (v.action === 'later') {
            await db.update(schema.mailOutbox).set({ nextAttemptAt: v.at }).where(eq(schema.mailOutbox.id, m.id));
            continue;
          }
          content = v.mail;
          if (v.changed) {
            await db
              .update(schema.mailOutbox)
              .set({ to: content.to, subject: content.subject, html: content.html, text: content.text, notificationIds: v.ids })
              .where(eq(schema.mailOutbox.id, m.id));
          }
        }
        try {
          await sendTransport(transport, {
            from: fromHeader(smtp, instanceName),
            replyTo: smtp.replyTo || undefined,
            to: content.to,
            subject: content.subject,
            html: content.html,
            text: content.text,
          });
          await db.update(schema.mailOutbox).set({ status: 'sent', sentAt: new Date(), attempts: m.attempts + 1, lastError: null }).where(eq(schema.mailOutbox.id, m.id));
        } catch (err) {
          const attempts = m.attempts + 1;
          const failed = attempts >= 6;
          // 1, 4, 9, 16, 25 Minuten
          await db
            .update(schema.mailOutbox)
            .set({
              attempts,
              lastError: explainSmtpError(err).slice(0, 500),
              status: failed ? 'failed' : 'pending',
              nextAttemptAt: new Date(Date.now() + attempts * attempts * 60_000),
            })
            .where(eq(schema.mailOutbox.id, m.id));
        }
      }
      transport.close();
    });
  } catch (err) {
    console.error(trK("Mailversand fehlgeschlagen"), err);
  } finally {
    running = false;
  }
}

/* E-Mails zu Benachrichtigungen: siehe deliver.ts (verzögert, gebündelt, mit Ruhezeiten) */

/* Fristerinnerungen: seit 0.26 als Regeln (Boardstandard „24 Stunden vor Fälligkeit“), siehe reminders.ts */

/** Hintergrundaufgaben im Serverprozess (kein eigener Container nötig) */
export function startBackgroundJobs(): void {
  // 0.66: bisherige Wiederholungen offener Karten als Serien übernehmen (einmalig je Karte)
  void import('./series.js').then((m) => m.migrateLegacyRecurrence(5000)).catch((e) => console.error(trK("Serien übernehmen"), e));
  setInterval(() => void processOutbox(), 10_000);
  setInterval(() => void import('./reminders.js').then((m) => m.reminderTick()).catch((e) => console.error(trK("Erinnerungen"), e)), 30_000);
  setInterval(() => void import('./automation.js').then((m) => m.scanOverdueAutomations()).catch((e) => console.error(trK("Automation überfällig"), e)), 60_000);
  setInterval(() => void import('./deliver.js').then((m) => m.dispatchEmails()).catch((e) => console.error(trK("Benachrichtigungs-Mails"), e)), 60_000);
  setInterval(() => void import('./routes/share.js').then((m) => m.expireShareLinks()).catch((e) => console.error(trK("Gastlinks"), e)), 60_000);
  setInterval(() => void import('./automation.js').then((m) => m.cleanupAutomationStates()).catch((e) => console.error(trK("Automationszustände"), e)), 3_600_000);
  setInterval(() => void import('./automation.js').then((m) => m.cleanupAutomationJobs()).catch((e) => console.error(trK("Automations-Zeitjobs"), e)), 3_600_000);
  setInterval(() => void import('./routes/library.js').then((m) => m.purgeLibraryTrash()).catch((e) => console.error(trK("Bibliothek-Papierkorb"), e)), 3_600_000);
  setInterval(() => void import('./routes/cards.js').then((m) => m.cleanupDraftAttachments()).catch((e) => console.error(trK("Kommentar-Entwürfe"), e)), 3_600_000);
  setInterval(() => void import('./forms.js').then((m) => m.cleanupFormSessions()).catch((e) => console.error(trK("Formularsitzungen"), e)), 3_600_000);
  setInterval(() => void import('./ratelimit.js').then((m) => m.cleanupRateCounters()).catch((e) => console.error(trK("Ratenzähler"), e)), 3_600_000);
  setInterval(() => void import('./mobile.js').then((m) => m.cleanupHandoffs()).catch((e) => console.error(trK("App-Anmeldecodes"), e)), 3_600_000);
  setInterval(() => void import('./branding.js').then((m) => m.cleanupBrandAssets()).catch((e) => console.error(trK("Markenbilder"), e)), 6 * 3_600_000);
  // Ältere Bilder: Großvariante für die Vorschau nachziehen
  setInterval(() => void import('./routes/cards.js').then((m) => m.backfillLargeVariants()).catch((e) => console.error(trK("Bildvarianten"), e)), 600_000);
  setTimeout(() => void import('./routes/cards.js').then((m) => m.backfillLargeVariants()).catch(() => undefined), 30_000);
  // 0.92: ältere HEIC/HEIF-Fotos bekommen Vorschaubilder
  setInterval(() => void import('./storage.js').then((m) => m.backfillHeif()).catch((e) => console.error(trK("HEIC-Vorschau"), e)), 600_000);
  setTimeout(() => void import('./storage.js').then((m) => m.backfillHeif()).catch(() => undefined), 45_000);
  setTimeout(() => void processOutbox(), 3_000);
  // Formulare: Auswahlzuordnungen auf Options-IDs umstellen (einmalig, idempotent)
  setTimeout(() => void import('./forms.js').then((m) => m.backfillOptionMaps()).catch((e) => console.error(trK("Formularzuordnung"), e)), 4_000);
  // PDF-Berichte: nach Neustart aufräumen und wartende Aufträge abarbeiten; abgelaufene Dateien löschen
  setTimeout(
    () =>
      void import('./reports/jobs.js')
        .then(async (m) => {
          await m.cleanupExports(true);
          await m.pump();
        })
        .catch((e) => console.error(trK("Exporte"), e)),
    5_000,
  );
  setInterval(() => void import('./reports/jobs.js').then((m) => m.cleanupExports()).catch((e) => console.error(trK("Exporte"), e)), 600_000);
}

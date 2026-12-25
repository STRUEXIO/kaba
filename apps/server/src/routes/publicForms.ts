import { trK } from '../locale.js';
/*
 * Öffentlicher Formulareingang (0.31): ohne Konto, nur über einen ausdrücklich veröffentlichten Link.
 * Der Link erlaubt Einsenden, nie Boardlesen. Sitzung über ein HttpOnly-Cookie (7 Tage), Schreibzugriffe
 * mit Origin-Prüfung, Ratenlimits, Fangfeld und bei Auffälligkeit eine zugängliche Rechenfrage (D02).
 */
import { Hono, type Context } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { HTTPException } from 'hono/http-exception';
import { getCookie, setCookie } from 'hono/cookie';
import { randomBytes, randomInt } from 'node:crypto';
import { and, desc, eq, gt, isNull, sql as dsql } from 'drizzle-orm';
import { z } from 'zod';
import { formSessionSaveSchema, publicDefinition, submissionNumber, type FormPublicFillState } from '@kaba/shared';
import { db, schema } from '../db/index.js';
import { config } from '../config.js';
import { sha256 } from '../tokens.js';
import { enqueueMail, renderMail } from '../mail.js';
import { smtpView } from '../settings.js';
import { CLOSED_TEXT, goesToWaitlist, publisherLost, runtimeBlock, sessionUploads, submitSession, uploadInfo, type FormRow, type SessionRow } from '../forms.js';
import { entryBrand } from '../branding.js';
import { acceptUpload, discardSession, removeUpload, saveSessionAnswers, sendUpload } from '../formSessions.js';
import { hit, RATE, RateLimited } from '../ratelimit.js';

export const PUBLIC_SESSION_DAYS = 7;
const COOKIE_PATH = '/api/public/forms';
/**
 * 0.108: Eingebettet auf einer fremden Seite gibt es kein Cookie (Browser blockieren Drittanbieter-Cookies). Dann hält die
 * Seite den Sitzungsschlüssel selbst und schickt ihn in dieser Kopfzeile. Fremde Seiten können sie nicht setzen: Eigene
 * Kopfzeilen brauchen eine CORS-Freigabe, die es hier nicht gibt.
 */
const SESSION_HEADER = 'x-kaba-formular';
const cookieName = (formId: string) => `kaba_f_${formId.slice(0, 8)}`;
const secure = config.publicUrl.startsWith('https://');

function clientIp(c: Context): string {
  const incoming = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming;
  return c.req.header('x-real-ip') ?? c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ?? incoming?.socket?.remoteAddress ?? trK("unbekannt");
}
/** IP nur gehasht als Zählschlüssel – nie im Klartext gespeichert */
const ipKey = (c: Context) => sha256(`ip:${clientIp(c)}:${config.secret}`).slice(0, 24);

/** Schreibzugriffe aus Cookie-Sitzungen: nur von der eigenen Seite (T05) */
function checkOrigin(c: Context) {
  const origin = c.req.header('origin');
  if (!origin) return;
  const allowed = new Set([new URL(config.publicUrl).origin, ...config.trustedOrigins.map((o) => o.replace(/\/+$/, ''))]);
  if (!allowed.has(origin)) throw new HTTPException(403, { message: trK("Ungültige Herkunft.") });
}

async function limited<T>(c: Context, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof RateLimited) {
      c.header('Retry-After', String(e.retryAfter));
      throw new HTTPException(429, { message: trK("Zu viele Anfragen. Bitte versuche es in {0} Minute{1} noch einmal.", Math.ceil(e.retryAfter / 60), e.retryAfter > 60 ? 'n' : '') });
    }
    throw e;
  }
}

async function formByToken(token: string): Promise<FormRow> {
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) throw new HTTPException(404, { message: trK("Dieses Formular gibt es nicht (mehr).") });
  const [f] = await db.select().from(schema.boardForm).where(eq(schema.boardForm.linkTokenHash, sha256(token)));
  if (!f || !f.publicEnabled) throw new HTTPException(404, { message: trK("Dieses Formular gibt es nicht (mehr).") });
  return f;
}

/** Aktuelle Laufzeitregeln (auch für alte Sitzungen): Text oder null */
async function closedText(f: FormRow, versionWithdrawn = false): Promise<string | null> {
  const [board] = await db.select({ archivedAt: schema.board.archivedAt }).from(schema.board).where(eq(schema.board.id, f.boardId));
  if (!board) return CLOSED_TEXT.board;
  if (await publisherLost(db, f)) return CLOSED_TEXT.paused;
  const block = runtimeBlock(f, board, versionWithdrawn ? ({ withdrawnAt: new Date() } as never) : null);
  if (!block) return null;
  return block === 'closed' && f.closedMessage ? f.closedMessage : CLOSED_TEXT[block];
}

/** Sitzung zum Cookie: nur dieses Formular, aktuelle Linkgeneration, nicht abgelaufen */
async function cookieSession(c: Context, f: FormRow, opts: { allowSubmitted?: boolean } = {}): Promise<SessionRow | null> {
  const v = c.req.header(SESSION_HEADER) || getCookie(c, cookieName(f.id));
  if (!v || v.length < 20) return null;
  const [s] = await db
    .select()
    .from(schema.formSession)
    .where(and(eq(schema.formSession.publicHash, sha256(v)), eq(schema.formSession.formId, f.id)));
  if (!s || s.linkGen !== f.linkGen || s.expiresAt < new Date()) return null;
  if (s.submittedAt && !opts.allowSubmitted) return null;
  return s;
}

/** Neue Sitzung: als Cookie – oder eingebettet (`?einbetten=1`) nur in der Antwort */
const embedded = (c: Context) => c.req.query('einbetten') === '1';
function startCookie(c: Context, f: FormRow): string {
  const value = randomBytes(32).toString('base64url');
  if (embedded(c)) return value;
  setCookie(c, cookieName(f.id), value, { path: COOKIE_PATH, httpOnly: true, secure, sameSite: 'Lax', maxAge: PUBLIC_SESSION_DAYS * 86_400 });
  return value;
}

async function requireSession(c: Context, token: string, allowSubmitted = false) {
  checkOrigin(c);
  const f = await formByToken(token);
  const session = await cookieSession(c, f, { allowSubmitted });
  if (!session) throw new HTTPException(410, { message: trK("Deine Sitzung ist abgelaufen oder der Link wurde ersetzt. Bitte lade das Formular neu.") });
  const [v] = await db.select().from(schema.formVersion).where(eq(schema.formVersion.id, session.versionId));
  if (!v) throw new HTTPException(404);
  return { f, session, def: v.definition, version: v };
}

async function mailEnabled() {
  const s = await smtpView();
  return s.enabled && !!s.host;
}

export const publicForms = new Hono()
  /** Formular laden; Sitzung fortsetzen oder beginnen. ?fortsetzen=… übernimmt einen Entwurf von einem anderen Gerät (E01) */
  .get('/public/forms/:token', async (c) => {
    const token = c.req.param('token');
    const f = await formByToken(token);
    const base: FormPublicFillState = {
      title: f.title,
      closed: null,
      definition: null,
      session: null,
      mailEnabled: await mailEnabled(),
      resumed: false,
      // Logo und Farbe des Boards (A04); Bilder nur über diesen Link abrufbar
      brand: await entryBrand(f.boardId, { kind: 'pf', token }),
    };
    let session = await cookieSession(c, f);
    const resume = c.req.query('fortsetzen');
    let resumed = false;
    let key: string | undefined;
    if (resume && /^[A-Za-z0-9_-]{20,64}$/.test(resume)) {
      const [s] = await db
        .select()
        .from(schema.formSession)
        .where(and(eq(schema.formSession.formId, f.id), eq(schema.formSession.resumeHash, sha256(resume)), gt(schema.formSession.resumeExpiresAt, new Date()), isNull(schema.formSession.submittedAt)));
      if (s && s.linkGen === f.linkGen) {
        // Einmal-Verknüpfung: neues Cookie, alte Verknüpfung verfällt
        const value = startCookie(c, f);
        key = value;
        await db.update(schema.formSession).set({ publicHash: sha256(value), resumeHash: null, resumeExpiresAt: null }).where(eq(schema.formSession.id, s.id));
        session = { ...s, publicHash: sha256(value) };
        resumed = true;
      }
    }
    const version = session ? (await db.select().from(schema.formVersion).where(eq(schema.formVersion.id, session.versionId)))[0] : undefined;
    const closed = await closedText(f, !!version?.withdrawnAt);
    if (closed && !version?.withdrawnAt) return c.json({ ...base, closed });
    if (!session || version?.withdrawnAt) {
      if (closed && closed !== CLOSED_TEXT.withdrawn) return c.json({ ...base, closed });
      if (!f.activeVersionId) return c.json({ ...base, closed: CLOSED_TEXT.draft });
      await limited(c, () => hit(`fsess:${ipKey(c)}`, 600, RATE.sessions()));
      const value = startCookie(c, f);
      key = value;
      const [created] = await db
        .insert(schema.formSession)
        .values({ formId: f.id, versionId: f.activeVersionId, publicHash: sha256(value), linkGen: f.linkGen, expiresAt: new Date(Date.now() + PUBLIC_SESSION_DAYS * 86_400_000) })
        .returning();
      session = created!;
    }
    const v = version && !version.withdrawnAt ? version : (await db.select().from(schema.formVersion).where(eq(schema.formVersion.id, session!.versionId)))[0]!;
    const uploads = (await sessionUploads(db, session!.id)).filter((u) => !u.attachmentId).map(uploadInfo);
    c.header('Cache-Control', 'no-store');
    c.header('Referrer-Policy', 'no-referrer');
    return c.json({
      ...base,
      resumed,
      waitlist: await goesToWaitlist(db, f),
      ...(embedded(c) && key ? { sessionKey: key } : {}),
      definition: publicDefinition(v.definition),
      session: { revision: session!.revision, answers: session!.answers, expiresAt: session!.expiresAt.toISOString(), uploads },
    } satisfies FormPublicFillState);
  })

  .put('/public/forms/:token/session', zValidator('json', formSessionSaveSchema), async (c) => {
    const { session, def } = await requireSession(c, c.req.param('token'));
    const { answers, revision } = c.req.valid('json');
    return c.json(await saveSessionAnswers(session, def, answers, revision));
  })

  .delete('/public/forms/:token/session', async (c) => {
    const { f, session } = await requireSession(c, c.req.param('token'));
    await discardSession(session, f.boardId);
    return c.body(null, 204);
  })

  .post('/public/forms/:token/uploads', async (c) => {
    const { f, session, def } = await requireSession(c, c.req.param('token'));
    await limited(c, () => hit(`fup:${ipKey(c)}`, 600, RATE.uploads()));
    return c.json(await acceptUpload(c, session, def, f.boardId, true), 201);
  })

  .get('/public/forms/:token/uploads/:uid', async (c) => {
    const { session } = await requireSession(c, c.req.param('token'));
    const uid = c.req.param('uid');
    if (!/^[0-9a-f-]{36}$/.test(uid)) throw new HTTPException(404);
    return sendUpload(c, session, uid);
  })

  .delete('/public/forms/:token/uploads/:uid', async (c) => {
    const { f, session } = await requireSession(c, c.req.param('token'));
    const uid = c.req.param('uid');
    if (!/^[0-9a-f-]{36}$/.test(uid)) throw new HTTPException(404);
    await removeUpload(session, f.boardId, uid);
    return c.body(null, 204);
  })

  .post(
    '/public/forms/:token/submit',
    zValidator(
      'json',
      z.object({
        answers: z.record(z.string(), z.unknown()),
        attempt: z.string().min(8).max(64),
        /** Fangfeld: Menschen sehen es nicht und lassen es leer */
        website: z.string().max(500).optional(),
        challenge: z.string().max(20).optional(),
      }),
    ),
    async (c) => {
      const { f, session } = await requireSession(c, c.req.param('token'), true);
      const body = c.req.valid('json');
      // Wiederholung nach Erfolg: kein erneutes Zählen, dieselbe Bestätigung (T02, D03)
      if (!session.submittedAt) {
        // Auffällig (Fangfeld gefüllt oder in unter drei Sekunden abgeschickt): zusätzliche Prüfung (D02)
        const suspicious = !!body.website?.trim() || Date.now() - session.createdAt.getTime() < 3000;
        if (suspicious || session.challengeHash) {
          const ok = !!session.challengeHash && !!body.challenge && sha256(`${session.id}:${body.challenge.trim()}`) === session.challengeHash;
          if (!ok) {
            const a = randomInt(2, 10);
            const b = randomInt(2, 10);
            await db.update(schema.formSession).set({ challenge: trK("Wie viel ist {0} plus {1}?", a, b), challengeHash: sha256(`${session.id}:${a + b}`) }).where(eq(schema.formSession.id, session.id));
            return c.json({ error: trK("Bitte beantworte zur Sicherheit noch eine kurze Frage."), challenge: trK("Wie viel ist {0} plus {1}? (Bitte als Zahl eingeben)", a, b) }, 428);
          }
        }
        await limited(c, async () => {
          await hit(`fsub:${f.id}:${session.id}`, 600, RATE.submits());
          await hit(`fsubip:${f.id}:${ipKey(c)}`, 600, RATE.submits());
          await hit(`fday:${f.id}`, 86_400, f.dailyLimit ?? RATE.dailyDefault());
        });
      }
      const r = await submitSession({ sessionId: session.id, userId: null, rawAnswers: body.answers, attempt: body.attempt });
      // Rückgabe an Externe: nur Nummer und Texte, keine internen IDs (T05)
      return c.json({ number: r.number, confirmation: r.confirmation, expectation: r.expectation, waitlist: r.waitlist, cardId: '', boardId: '', canOpenCard: false }, 201);
    },
  )

  /** Fortsetzen auf einem anderen Gerät: ausdrücklich angefordert, kurzlebig, nur der eigene Entwurf (E01) */
  .post('/public/forms/:token/resume', zValidator('json', z.object({ email: z.string().trim().email().max(200) })), async (c) => {
    const { f, session } = await requireSession(c, c.req.param('token'));
    if (!(await mailEnabled())) throw new HTTPException(400, { message: trK("E-Mail-Versand ist hier nicht eingerichtet.") });
    await limited(c, () => hit(`fresume:${session.id}`, 3600, 3));
    const resume = randomBytes(24).toString('base64url');
    await db.update(schema.formSession).set({ resumeHash: sha256(resume), resumeExpiresAt: new Date(Date.now() + 24 * 3600_000) }).where(eq(schema.formSession.id, session.id));
    const token = c.req.param('token');
    const mail = await renderMail({
      to: c.req.valid('json').email,
      subject: trK("Formular „{0}“ fortsetzen", f.title),
      heading: trK("Formular auf einem anderen Gerät fortsetzen"),
      lines: [trK("Mit diesem Link öffnest du deinen gespeicherten Entwurf. Er ist 24 Stunden gültig und funktioniert einmal."), trK("Deine Antworten stehen nicht in dieser E-Mail.")],
      button: { label: trK("Entwurf öffnen"), url: `${config.publicUrl}/formular/${token}?fortsetzen=${resume}` },
      footer: trK("Wenn du das nicht angefordert hast, kannst du diese E-Mail ignorieren."),
    });
    await enqueueMail(db, mail);
    return c.json({ ok: true });
  })

  /** Bestätigungsmail anfordern: zuerst nur eine neutrale Prüfnachricht an die Adresse (E02) */
  .post('/public/forms/:token/confirmation', zValidator('json', z.object({ email: z.string().trim().email().max(200) })), async (c) => {
    const { f, session } = await requireSession(c, c.req.param('token'), true);
    if (!session.submittedAt) throw new HTTPException(409, { message: trK("Erst nach dem Absenden.") });
    if (!(await mailEnabled())) throw new HTTPException(400, { message: trK("E-Mail-Versand ist hier nicht eingerichtet.") });
    const [sub] = await db.select().from(schema.formSubmission).where(eq(schema.formSubmission.sessionId, session.id));
    if (!sub) throw new HTTPException(404);
    const [{ n }] = (await db.select({ n: dsql<number>`count(*)::int` }).from(schema.formConfirmation).where(eq(schema.formConfirmation.submissionId, sub.id))) as [{ n: number }];
    if (n >= 3) throw new HTTPException(429, { message: trK("Für diese Einsendung wurden schon mehrere Bestätigungen angefordert.") });
    const t = randomBytes(24).toString('base64url');
    const email = c.req.valid('json').email;
    await db.insert(schema.formConfirmation).values({ submissionId: sub.id, email, tokenHash: sha256(t) });
    const mail = await renderMail({
      to: email,
      subject: trK("Bitte bestätige deine E-Mail-Adresse"),
      heading: trK("E-Mail-Adresse bestätigen"),
      lines: [trK("Für eine Einsendung über das Formular „{0}“ wurde eine Bestätigung an diese Adresse angefordert.", f.title), trK("Erst nach deiner Bestätigung schicken wir die Eingangsbestätigung.")],
      button: { label: trK("Adresse bestätigen"), url: `${config.publicUrl}/api/public/form-confirm/${t}` },
      footer: trK("Wenn du das nicht angefordert hast, kannst du diese E-Mail ignorieren."),
    });
    await enqueueMail(db, mail);
    return c.json({ ok: true });
  })

  .get('/public/form-confirm/:t', async (c) => {
    const t = c.req.param('t');
    if (!/^[A-Za-z0-9_-]{20,64}$/.test(t)) return c.redirect('/formular-bestaetigt?ok=0');
    const [row] = await db
      .select({ conf: schema.formConfirmation, seq: schema.formSubmission.seq, waitlisted: schema.formSubmission.waitlisted, title: schema.boardForm.title, def: schema.formVersion.definition })
      .from(schema.formConfirmation)
      .innerJoin(schema.formSubmission, eq(schema.formSubmission.id, schema.formConfirmation.submissionId))
      .innerJoin(schema.boardForm, eq(schema.boardForm.id, schema.formSubmission.formId))
      .innerJoin(schema.formVersion, eq(schema.formVersion.id, schema.formSubmission.versionId))
      .where(eq(schema.formConfirmation.tokenHash, sha256(t)))
      .orderBy(desc(schema.formConfirmation.createdAt));
    if (!row || Date.now() - row.conf.createdAt.getTime() > 7 * 86_400_000) return c.redirect('/formular-bestaetigt?ok=0');
    if (!row.conf.verifiedAt) {
      await db.update(schema.formConfirmation).set({ verifiedAt: new Date() }).where(eq(schema.formConfirmation.id, row.conf.id));
      // Standardbestätigung: Eingangsnummer und Formularname, keine Inhalte oder Anhänge
      const mail = await renderMail({
        to: row.conf.email,
        subject: trK("Eingangsbestätigung {0}", submissionNumber(row.seq)),
        heading: trK("Deine Einsendung ist eingegangen"),
        lines: [trK("Formular: {0}", row.title), trK("Eingangsnummer: {0}", submissionNumber(row.seq)), ...(row.waitlisted ? [trK("Alle Plätze sind vergeben – du stehst auf der Warteliste.")] : []), ...(row.def.confirmation.expectation ? [row.def.confirmation.expectation] : [])],
        footer: trK("Diese Bestätigung enthält keine Inhalte deiner Einsendung."),
      });
      await enqueueMail(db, mail);
    }
    return c.redirect('/formular-bestaetigt?ok=1');
  });

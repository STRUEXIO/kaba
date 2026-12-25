import { trK } from '../locale.js';
import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { HTTPException } from 'hono/http-exception';
import { createMiddleware } from 'hono/factory';
import { and, asc, count, desc, eq, inArray, isNull, sql as dsql } from 'drizzle-orm';
import { z } from 'zod';
import {
  appearanceSchema,
  navigationPrefsOf,
  navigationPrefsPatchSchema,
  DEFAULT_APPEARANCE,
  EMPTY_PROFILE,
  adoptBoardsSchema,
  emailPrefsSchema,
  notifyPrefsOf,
  notifyPrefsSchema,
  validTimeZone,
  generalSettingsSchema,
  smtpSettingsSchema,
  smtpTestSchema,
  identityProviderSchema,
  type LoginOptions,
  type AdminSettings,
  type AdminUser,
  type MailLogEntry,
  type Me,
  type SmtpSettingsInput,
} from '@kaba/shared';
import { requireUser, requireSession, type AppEnv } from '../access.js';
import { config } from '../config.js';
import { readBackupStatus } from '../backup.js';
import { scannerStatus } from '../scan.js';
import { officeStatus } from '../office.js';
import { db, schema } from '../db/index.js';
import { createTransport, explainSmtpError, fromHeader, processOutbox, renderMail } from '../mail.js';
import { decryptSecret, encryptSecret, getGeneral, getStoredSmtp, oidcView, setSetting, smtpView, type StoredSmtp } from '../settings.js';
import { passkeysAvailable, reloadAuth } from '../auth.js';
import { checkDiscovery, identityProviders, providerView, publicProviders, saveProvider } from '../identity.js';
import { audit } from '../grants.js';

export const requireAdmin = createMiddleware<AppEnv>(async (c, next) => {
  // Instanz-Verwaltung nie per API-Token
  if (c.get('viaToken')) throw new HTTPException(403, { message: trK("Nur mit Anmeldung im Browser möglich, nicht per API-Token.") });
  const user = c.get('user');
  const [row] = await db.select({ isAdmin: schema.user.isAdmin }).from(schema.user).where(eq(schema.user.id, user.id));
  if (!row?.isAdmin) throw new HTTPException(403, { message: trK("Nur für Administratoren") });
  await next();
});

/** Formularwerte + gespeichertes Passwort zusammenführen (leeres Passwortfeld = unverändert) */
async function mergeSmtp(input: SmtpSettingsInput): Promise<{ stored: StoredSmtp; password: string | null }> {
  const current = await getStoredSmtp();
  let passwordEnc = current?.passwordEnc ?? null;
  if (input.password === null || input.password === '') {
    // Explizites Löschen nur mit null; leerer String aus dem Formular heißt „unverändert“
    if (input.password === null) passwordEnc = null;
  } else if (input.password !== undefined) {
    passwordEnc = encryptSecret(input.password);
  }
  const stored: StoredSmtp = {
    enabled: input.enabled,
    host: input.host,
    port: input.port,
    security: input.security,
    username: input.username,
    passwordEnc,
    fromEmail: input.fromEmail,
    fromName: input.fromName,
    replyTo: input.replyTo,
    allowSelfSigned: input.allowSelfSigned,
  };
  return { stored, password: passwordEnc ? decryptSecret(passwordEnc) : null };
}

async function settingsView(): Promise<AdminSettings> {
  return {
    general: await getGeneral(),
    smtp: await smtpView(),
    publicUrl: config.publicUrl,
    version: config.version,
    backup: await readBackupStatus(),
    oidc: { ...await oidcView(), autoCreate: false },
    identityProviders: (await identityProviders()).map(providerView),
    scanner: await scannerStatus(),
    office: officeStatus(),
  };
}

export const checkOidcDiscovery = checkDiscovery;

export async function loginOptions(): Promise<LoginOptions> {
  const providers = await publicProviders();
  const stored = await identityProviders();
  return {
    providers,
    oidc: providers.length ? { label: providers[0]!.label } : null,
    passwordLogin: !stored.some((p) => p.hidePassword && providers.some((v) => v.id === p.id)),
    passkeys: passkeysAvailable,
  };
}

export const admin = new Hono<AppEnv>()
  .use(requireUser)

  /* ---------- Eigenes Profil (alle angemeldeten Personen) ---------- */

  .get('/me', async (c) => {
    const user = c.get('user');
    const [row] = await db
      .select({ isAdmin: schema.user.isAdmin, prefs: schema.user.prefs, image: schema.user.image, appearance: schema.user.appearance, navigationPrefs: schema.user.navigationPrefs, profile: schema.user.profile })
      .from(schema.user)
      .where(eq(schema.user.id, user.id));
    const notifyPrefs = notifyPrefsOf(row?.prefs);
    const me: Me = { ...user, navigationPrefs: navigationPrefsOf(row?.navigationPrefs), email: user.isGuest ? '' : user.email, isGuest: !!user.isGuest, image: row?.image ?? null, isAdmin: !!row?.isAdmin, emailPrefs: notifyPrefs.email, notifyPrefs, appearance: { ...DEFAULT_APPEARANCE, ...(row?.appearance ?? {}) }, profile: { ...EMPTY_PROFILE, ...(row?.profile ?? {}) } };
    return c.json(me);
  })

  /** Ältere Clients */
  .put('/me/email-prefs', zValidator('json', emailPrefsSchema), async (c) => {
    const user = c.get('user');
    const [row] = await db.select({ prefs: schema.user.prefs }).from(schema.user).where(eq(schema.user.id, user.id));
    await db
      .update(schema.user)
      .set({ prefs: { ...(row?.prefs ?? {}), email: c.req.valid('json') } })
      .where(eq(schema.user.id, user.id));
    return c.json({ ok: true });
  })

  /** Persönliche Darstellung: ändert nur die eigene Ansicht */
  .put('/me/appearance', zValidator('json', appearanceSchema), async (c) => {
    const user = c.get('user');
    const body = c.req.valid('json');
    await db.update(schema.user).set({ appearance: body }).where(eq(schema.user.id, user.id));
    return c.json(body);
  })

  .put('/me/navigation-prefs', requireSession, zValidator('json', navigationPrefsPatchSchema), async (c) => {
    const userId = c.get('user').id;
    const body = c.req.valid('json');
    const prefs = await db.transaction(async (tx) => {
      const [row] = await tx.update(schema.user)
        .set({ navigationPrefs: dsql`${schema.user.navigationPrefs} || ${JSON.stringify(body)}::jsonb` })
        .where(eq(schema.user.id, userId)).returning({ prefs: schema.user.navigationPrefs });
      await tx.execute(dsql`select pg_notify('kaba_struct', ${userId})`);
      return navigationPrefsOf(row?.prefs);
    });
    return c.json(prefs);
  })

  .put('/me/notify-prefs', zValidator('json', notifyPrefsSchema), async (c) => {
    const user = c.get('user');
    const body = c.req.valid('json');
    if (body.timeZone && !validTimeZone(body.timeZone)) body.timeZone = null;
    await db.update(schema.user).set({ prefs: body }).where(eq(schema.user.id, user.id));
    return c.json(notifyPrefsOf(body));
  })

  .get('/instance', async (c) => {
    const g = await getGeneral();
    const smtp = await smtpView();
    return c.json({ instanceName: g.instanceName, mailEnabled: smtp.enabled && !!smtp.host });
  })

  /* ---------- Administration ---------- */

  .get('/admin/settings', requireAdmin, async (c) => c.json(await settingsView()))
  /** 0.78: Virenprüfung erneut prüfen („Erneut prüfen“ in der Administration) */
  .get('/admin/scanner', requireAdmin, async (c) => c.json(await scannerStatus()))

  .put('/admin/settings/general', requireAdmin, zValidator('json', generalSettingsSchema), async (c) => {
    await setSetting('general', c.req.valid('json'), c.get('user').id);
    return c.json(await settingsView());
  })

  .get('/me/identity-providers', requireSession, async (c) => c.json(await publicProviders(c.get('user').id)))
  .get('/admin/identity-providers', requireAdmin, async (c) => c.json({
    items: (await identityProviders()).map(providerView),
    teams: await db.select({ id: schema.team.id, name: schema.team.name }).from(schema.team).orderBy(asc(schema.team.name)),
  }))
  .put('/admin/identity-providers', requireAdmin, zValidator('json', identityProviderSchema), async (c) => {
    const result = await saveProvider(c.req.valid('json'), c.get('user').id);
    await reloadAuth();
    return c.json(result);
  })
  // Ältere, bereits geöffnete Oberflächen dürfen die neue versionierte Konfiguration nicht überschreiben.
  .put('/admin/settings/oidc', requireAdmin, (c) => c.json({ error: trK("Bitte lade die Seite neu und verwende die Anbieter-Verwaltung.") }, 409))
  .post('/admin/settings/oidc/test', requireAdmin, zValidator('json', z.object({ issuer: z.string().max(500) })), async (c) =>
    c.json(await checkDiscovery(c.req.valid('json').issuer)),
  )

  .put('/admin/settings/smtp', requireAdmin, zValidator('json', smtpSettingsSchema), async (c) => {
    const input = c.req.valid('json');
    if (input.enabled && (!input.host || !(input.fromEmail || input.username))) {
      throw new HTTPException(400, { message: trK("Für den Versand werden mindestens Server und Absender-Adresse benötigt.") });
    }
    const { stored } = await mergeSmtp(input);
    await setSetting('smtp', stored, c.get('user').id);
    void processOutbox();
    return c.json(await settingsView());
  })

  /** Test mit den Werten aus dem Formular – ohne zu speichern */
  .post('/admin/settings/smtp/test', requireAdmin, zValidator('json', smtpTestSchema), async (c) => {
    const { to, ...input } = c.req.valid('json');
    if (!input.host) throw new HTTPException(400, { message: trK("Bitte zuerst einen SMTP-Server eintragen.") });
    const { stored, password } = await mergeSmtp(input);
    const { instanceName } = await getGeneral();
    const transport = createTransport({ ...stored, password });
    try {
      await transport.verify();
      const mail = await renderMail({
        to,
        subject: trK("Test-E-Mail von {0}", instanceName),
        heading: trK("Der E-Mail-Versand funktioniert."),
        lines: [trK("Diese Nachricht wurde aus dem Admin-Bereich von {0} verschickt.", instanceName), trK("Server: {0}:{1}", stored.host, stored.port)],
        footer: trK("Du kannst diese E-Mail löschen."),
      });
      await transport.sendMail({ from: fromHeader(stored, instanceName), replyTo: stored.replyTo || undefined, ...mail });
      return c.json({ ok: true, message: trK("Test-E-Mail an {0} wurde verschickt.", to) });
    } catch (err) {
      return c.json({ ok: false, message: explainSmtpError(err) }, 200);
    } finally {
      transport.close();
    }
  })

  .get('/admin/mail-log', requireAdmin, async (c) => {
    const rows = await db.select().from(schema.mailOutbox).orderBy(desc(schema.mailOutbox.id)).limit(30);
    const list: MailLogEntry[] = rows.map((r) => ({
      id: r.id,
      to: r.to,
      subject: r.subject,
      status: r.status,
      attempts: r.attempts,
      lastError: r.lastError,
      createdAt: r.createdAt.toISOString(),
      sentAt: r.sentAt?.toISOString() ?? null,
    }));
    return c.json(list);
  })

  .post('/admin/mail-log/:id/retry', requireAdmin, async (c) => {
    const id = Number(c.req.param('id'));
    // Verworfene Benachrichtigungsmails bleiben verworfen (Empfänger hatte keinen Zugriff mehr, F01)
    await db
      .update(schema.mailOutbox)
      .set({ status: 'pending', nextAttemptAt: new Date(), attempts: 0 })
      .where(and(eq(schema.mailOutbox.id, id), dsql`${schema.mailOutbox.status} <> 'cancelled'`));
    void processOutbox();
    return c.json({ ok: true });
  })

  .get('/admin/users', requireAdmin, async (c) => {
    const rows = await db
      .select({
        id: schema.user.id,
        name: schema.user.name,
        email: schema.user.email,
        isAdmin: schema.user.isAdmin,
        createdAt: schema.user.createdAt,
        boardCount: count(schema.boardAccess.boardId),
      })
      .from(schema.user)
      .leftJoin(schema.boardAccess, eq(schema.boardAccess.userId, schema.user.id))
      // Gäste (Gastlinks) sind keine Konten der Instanz
      .where(eq(schema.user.isAnonymous, false))
      .groupBy(schema.user.id)
      .orderBy(asc(schema.user.createdAt));
    const list: AdminUser[] = rows.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() }));
    return c.json(list);
  })

  .patch('/admin/users/:id', requireAdmin, zValidator('json', z.object({ isAdmin: z.boolean() })), async (c) => {
    const id = c.req.param('id');
    const { isAdmin } = c.req.valid('json');
    if (!isAdmin) {
      const [n] = await db.select({ n: count() }).from(schema.user).where(eq(schema.user.isAdmin, true));
      const [target] = await db.select({ isAdmin: schema.user.isAdmin }).from(schema.user).where(eq(schema.user.id, id));
      if (target?.isAdmin && (n?.n ?? 0) <= 1) throw new HTTPException(409, { message: trK("Es muss mindestens eine Person Admin bleiben.") });
    }
    await db.update(schema.user).set({ isAdmin }).where(eq(schema.user.id, id));
    return c.json({ ok: true });
  })

  /**
   * Migrationsplan (G01–G03): Boards ohne Team mit ihren Besitzern, dazu alle Teams. Bestehende
   * Boards werden nie automatisch einem Team zugeordnet – die Verwaltung bestätigt die Übernahme.
   */
  .get('/admin/teams/plan', requireAdmin, async (c) => {
    const teamsRows = (await db.execute(dsql`
      select t.id, t.name, (select count(*)::int from team_member m where m.team_id = t.id) as member_count
      from team t order by t.name`)) as unknown as { id: string; name: string; member_count: number }[];
    const boardRows = (await db.execute(dsql`
      select b.id, b.title,
        (select count(*)::int from board_access a where a.board_id = b.id) as member_count,
        coalesce((select json_agg(json_build_object('id', u.id, 'name', u.name, 'email', u.email) order by u.name)
          from board_grant g join "user" u on u.id = g.user_id
          where g.board_id = b.id and g.source = 'user' and g.role = 'owner'), '[]'::json) as owners
      from board b where b.team_id is null and b.archived_at is null
      order by b.title`)) as unknown as { id: string; title: string; member_count: number; owners: { id: string; name: string; email: string }[] }[];
    return c.json({
      teams: teamsRows.map((t) => ({ id: t.id, name: t.name, memberCount: t.member_count })),
      boards: boardRows.map((b) => ({ id: b.id, title: b.title, memberCount: b.member_count, owners: b.owners })),
    });
  })

  /**
   * Bestand ausdrücklich in ein Team übernehmen (Ein-Team-Installation): Besitzer der Boards werden
   * Teammitglieder (keine stille Herabstufung), alle anderen bleiben externe Boardgäste. Vor dem
   * Abschluss werden alte und neue effektive Rechte verglichen; jede Abweichung bricht ab.
   */
  .post('/admin/teams/:id/adopt', requireAdmin, zValidator('json', adoptBoardsSchema), async (c) => {
    const user = c.get('user');
    const teamId = c.req.param('id');
    const [t] = await db.select().from(schema.team).where(eq(schema.team.id, teamId));
    if (!t) throw new HTTPException(404, { message: trK("Team nicht gefunden") });
    const { boardIds } = c.req.valid('json');
    const result = await db.transaction(async (tx) => {
      const before = await tx.select().from(schema.boardAccess).where(inArray(schema.boardAccess.boardId, boardIds));
      const owners = await tx
        .selectDistinct({ id: schema.boardGrant.userId })
        .from(schema.boardGrant)
        .innerJoin(schema.board, eq(schema.board.id, schema.boardGrant.boardId))
        .where(and(inArray(schema.boardGrant.boardId, boardIds), eq(schema.boardGrant.source, 'user'), eq(schema.boardGrant.role, 'owner'), isNull(schema.board.teamId)));
      let added = 0;
      for (const o of owners) {
        const rows = await tx.insert(schema.teamMember).values({ teamId, userId: o.id!, role: 'member', invitedBy: user.id }).onConflictDoNothing().returning();
        if (rows.length) {
          added++;
          await tx.delete(schema.teamAccessBlock).where(and(eq(schema.teamAccessBlock.teamId, teamId), eq(schema.teamAccessBlock.userId, o.id!)));
          await audit(tx, { teamId, actorId: user.id, action: 'member.add', targetType: 'user', targetId: o.id, after: { role: 'member', via: 'migration' } });
        }
      }
      const moved = await tx
        .update(schema.board)
        .set({ teamId })
        .where(and(inArray(schema.board.id, boardIds), isNull(schema.board.teamId)))
        .returning({ id: schema.board.id, title: schema.board.title });
      for (const b of moved) await audit(tx, { teamId, boardId: b.id, actorId: user.id, action: 'board.adopt', targetType: 'board', targetId: b.id, after: { title: b.title, via: 'migration' } });
      const after = await tx.select().from(schema.boardAccess).where(inArray(schema.boardAccess.boardId, boardIds));
      const key = (r: { boardId: string; userId: string; role: string }) => `${r.boardId}:${r.userId}:${r.role}`;
      if (before.map(key).sort().join() !== after.map(key).sort().join()) {
        throw new HTTPException(409, { message: trK("Die Übernahme würde effektive Rechte verändern und wurde abgebrochen. Nichts wurde geändert.") });
      }
      return { boards: moved.length, membersAdded: added };
    });
    return c.json(result);
  });

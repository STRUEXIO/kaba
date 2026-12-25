import { trK } from './locale.js';
import { AVATAR_URL } from '@kaba/shared';
import { betterAuth } from 'better-auth';
import { APIError } from 'better-auth/api';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { anonymous, genericOAuth } from 'better-auth/plugins';
import { passkey } from '@better-auth/passkey';
import { and, eq, gt } from 'drizzle-orm';
import { config } from './config.js';
import { db, schema } from './db/index.js';
import { emitEvent } from './events.js';
import { directRole, grantLink, grantUser } from './grants.js';
import { enqueueMail, processOutbox, renderMail } from './mail.js';
import { getGeneral, discoveryUrlOf } from './settings.js';
import { identityProvider, providerAllows, providerSecret, type StoredProvider } from './identity.js';
import { needsSetup, signupContext } from './setup.js';

/** Offene, nicht abgelaufene Einladungen dieser Adresse in Board-Mitgliedschaften umwandeln */
export async function acceptInvitationsFor(userId: string, email: string): Promise<void> {
  const invites = await db
    .select()
    .from(schema.invitation)
    .where(and(eq(schema.invitation.email, email.toLowerCase()), gt(schema.invitation.expiresAt, new Date())));
  for (const inv of invites) {
    await db.transaction(async (tx) => {
      // Bestehende direkte Freigabe nie herabstufen
      if (!(await directRole(tx, inv.boardId, userId))) await grantUser(tx, inv.boardId, userId, inv.role, inv.invitedBy);
      await tx.delete(schema.invitation).where(eq(schema.invitation.id, inv.id));
      await emitEvent(tx, { boardId: inv.boardId, type: 'members.changed', actorId: userId });
    });
  }
  // Teameinladungen nie nebenbei annehmen – nur ausdrücklich je Einladung (F03)
}

export const GUEST_EMAIL_DOMAIN = 'gast.kaba.invalid';

/** Gast meldet sich im selben Browser mit einem Konto an: Gastlink-Mitgliedschaften wandern mit */
async function moveGuestMemberships(guestId: string, userId: string): Promise<void> {
  if (guestId === userId) return;
  const rows = await db
    .select()
    .from(schema.boardGrant)
    .where(and(eq(schema.boardGrant.userId, guestId), eq(schema.boardGrant.source, 'link')));
  for (const g of rows) {
    await db.transaction(async (tx) => {
      await grantLink(tx, g.boardId, userId, g.linkId!, g.role);
      await emitEvent(tx, { boardId: g.boardId, type: 'members.changed', actorId: userId });
    });
  }
}

export const OIDC_PROVIDER_ID = 'oidc';

/** Passkeys brauchen https (Ausnahme: localhost) */
export const passkeysAvailable = (() => {
  const u = new URL(config.publicUrl);
  return u.protocol === 'https:' || u.hostname === 'localhost';
})();

/**
 * Gemeinsamer Auth-Kern, optional mit genau einem administrierten Anbieter.
 * Die lokale Anmeldung verwendet immer die Grundinstanz; Anbieter werden nach Version zwischengespeichert.
 */
function buildAuth(oidc: StoredProvider | null) {
  return betterAuth({
  appName: 'KaBa',
  baseURL: config.publicUrl,
  basePath: '/api/auth',
  secret: config.secret,
  trustedOrigins: [config.publicUrl, ...config.trustedOrigins],
  database: drizzleAdapter(db, {
    provider: 'pg',
    schema: {
      user: schema.user,
      session: schema.session,
      account: schema.account,
      verification: schema.verification,
      passkey: schema.passkey,
    },
  }),
  emailAndPassword: {
    enabled: true,
    minPasswordLength: 8,
    autoSignIn: true,
    resetPasswordTokenExpiresIn: 60 * 60,
    // 0.105: „Passwort vergessen“ beendet alle Zugänge – Sitzungen (auch der KaBa-App) und persönliche API-Tokens.
    // Sonst bliebe drin, wer das Konto übernommen hat. Offene Live-Verbindungen schließt ws.ts (`sessionActive`).
    revokeSessionsOnPasswordReset: true,
    onPasswordReset: async ({ user }) => {
      await db.delete(schema.apiToken).where(eq(schema.apiToken.userId, user.id));
    },
    sendResetPassword: async ({ user, url }) => {
      const mail = await renderMail({
        to: user.email,
        subject: trK("Passwort zurücksetzen"),
        heading: trK("Neues Passwort festlegen"),
        lines: [
          trK("Hallo {0},", user.name),
          trK("jemand (hoffentlich du) möchte das Passwort für dein Konto zurücksetzen. Der Link ist eine Stunde gültig."),
          trK("Mit dem neuen Passwort wirst du auf allen Geräten abgemeldet. Persönliche API-Tokens werden gelöscht – eigene Skripte brauchen danach einen neuen."),
          trK("Wenn du das nicht warst, kannst du diese E-Mail ignorieren – dein Passwort bleibt unverändert."),
        ],
        button: { label: trK("Passwort zurücksetzen"), url },
        footer: trK("Diese E-Mail wurde automatisch verschickt."),
      });
      await enqueueMail(db, mail);
      void processOutbox();
    },
  },
  account: {
    // Nur aus einer frischen lokalen Sitzung ausdrücklich verknüpfen, nicht anhand der E-Mail.
    accountLinking: { enabled: true, disableImplicitLinking: true, trustedProviders: oidc ? [oidc.id] : [] },
    encryptOAuthTokens: true,
  },
  plugins: [
    ...(oidc
      ? [
          genericOAuth({
            config: [
              {
                providerId: oidc.id,
                discoveryUrl: discoveryUrlOf(oidc.issuer),
                clientId: oidc.clientId,
                clientSecret: providerSecret(oidc)!,
                scopes: oidc.scopes.split(/[\s,]+/).filter(Boolean),
                pkce: true, requireIdTokenVerification: true,
                disableSignUp: true, disableImplicitSignUp: true, disableProviderLogout: true,
              },
            ],
          }),
        ]
      : []),
    passkey({
      rpID: new URL(config.publicUrl).hostname,
      rpName: 'KaBa',
      origin: config.publicUrl.replace(/\/$/, ''),
    }),
    anonymous({
      // Gäste über Gastlinks: Adresse ist ein Platzhalter (.invalid – dahin geht nie eine E-Mail)
      emailDomainName: GUEST_EMAIL_DOMAIN,
      generateName: () => {
        const ctx = signupContext.getStore();
        return ctx?.kind === 'guest' ? ctx.name : trK("Gast");
      },
      // Beiträge behalten ihren Namen, auch wenn sich der Gast später mit einem Konto anmeldet
      disableDeleteAnonymousUser: true,
      onLinkAccount: async ({ anonymousUser, newUser }) => {
        await moveGuestMemberships(anonymousUser.user.id, newUser.user.id);
      },
    }),
  ],
  session: {
    expiresIn: 60 * 60 * 24 * 30,
    updateAge: 60 * 60 * 24,
  },
  advanced: {
    database: { generateId: () => crypto.randomUUID() },
    // Reverse-Proxy-Header zuerst; ohne Proxy setzt app.ts die Socket-Adresse
    ipAddress: { ipAddressHeaders: ['cf-connecting-ip', 'x-real-ip', 'x-forwarded-for', 'x-kaba-client-ip'] },
  },
  databaseHooks: {
    account: { create: { before: async (a) => { if (oidc && a.providerId === oidc.id) await authorizeProvider(oidc, a.userId); } } },
    session: { create: { before: async (s) => { if (oidc) await authorizeProvider(oidc, s.userId); } } },
    user: {
      // Profilbilder nur über /api/me/avatar – keine fremden Bild-URLs (z. B. vom Anmeldedienst oder update-user)
      update: {
        before: async (u) => {
          if ('image' in u && u.image !== null && !(typeof u.image === 'string' && AVATAR_URL.test(u.image))) {
            // Better Auth führt das Ergebnis mit den Eingaben zusammen – Feld ausdrücklich leeren
            return { data: { ...u, image: undefined } };
          }
          return { data: u };
        },
      },
      create: {
        before: async (raw) => {
          const u = { ...raw, image: null };
          const email = u.email.toLowerCase();
          const ctx = signupContext.getStore();
          if (oidc) throw new APIError('FORBIDDEN', { message: 'oidc_no_account' });
          if ((u as { isAnonymous?: boolean }).isAnonymous) {
            // Gäste entstehen nur über einen gültigen Gastlink (routes/share.ts)
            if (ctx?.kind !== 'guest') throw new APIError('FORBIDDEN', { message: trK("Gastzugang nur über einen Gastlink.") });
            return { data: { ...u, emailVerified: false } };
          }
          if (ctx?.kind === 'guest') throw new APIError('FORBIDDEN', { message: trK("Ungültiger Weg.") });
          // Das erste Konto entsteht nur über die Einrichtung (Schlüssel), nie über die normale Registrierung
          if (ctx?.kind !== 'setup' && (await needsSetup())) {
            throw new APIError('FORBIDDEN', { message: trK("KaBa ist noch nicht eingerichtet.") });
          }
          if (ctx) {
            // Geprüfter Weg: Adresse muss genau die geprüfte sein; Postfach gilt damit als bestätigt
            if (ctx.email !== email) throw new APIError('FORBIDDEN', { message: trK("Die E-Mail-Adresse passt nicht zur Einladung.") });
            return { data: { ...u, email, emailVerified: true } };
          }
          if ((await getGeneral()).signup !== 'open') {
            throw new APIError('FORBIDDEN', {
              message: trK("Registrierung nur mit Einladungslink. Bitte lass dich zu einem Board einladen."),
            });
          }
          return { data: { ...u, email, emailVerified: false } };
        },
        after: async (u) => {
          const ctx = signupContext.getStore();
          // Das Konto aus der Einrichtung wird Admin
          if (ctx?.kind === 'setup') await db.update(schema.user).set({ isAdmin: true }).where(eq(schema.user.id, u.id));
          // Einladungen nur, wenn das Postfach nachgewiesen ist (Token) – nie allein über die Adresse
          if (ctx?.kind === 'invite') await acceptInvitationsFor(u.id, u.email);
        },
      },
    },
  },
  });
}

export const auth = buildAuth(null);
const instances = new Map<string, Promise<ReturnType<typeof buildAuth>>>();
export async function reloadAuth(): Promise<void> { instances.clear(); }
async function authorizeProvider(p: StoredProvider, userId: string) {
  const current = await identityProvider(p.id);
  if (!current || current.version !== p.version || !await providerAllows(current, userId))
    throw new APIError('FORBIDDEN', { message: trK("Dieser Anmeldeanbieter ist für dein Konto nicht verfügbar.") });
}

/** Die aktuelle Konfiguration bei jedem Einstieg und Callback lesen; Sperren wirken auf laufende Anmeldungen. */
export async function identityAuthHandler(request: Request): Promise<Response> {
  const path = new URL(request.url).pathname;
  let id = path.match(/\/callback\/(oidc(?:-[0-9a-f-]{36})?)$/)?.[1];
  if (['/api/auth/sign-in/social', '/api/auth/link-social'].includes(path)) {
    const body = await request.clone().json().catch(() => null) as { provider?: string } | null;
    id = body?.provider;
  }
  if (!id || !/^oidc(?:-[0-9a-f-]{36})?$/.test(id)) return auth.handler(request);
  const row = await identityProvider(id);
  if (!row?.enabled || !providerSecret(row)) return Response.json({ message: trK("Dieser Anmeldeanbieter ist nicht verfügbar.") }, { status: 400 });
  const key = row.id + ':' + row.version;
  let instance = instances.get(key);
  if (!instance) {
    instance = (async () => {
      const configured = buildAuth(row);
      const ctx = await configured.$context;
      const loaded = ctx.socialProviders.find((p) => p.id === row.id);
      if (!loaded || (!row.issuer.endsWith('/.well-known/openid-configuration') && loaded.issuer !== row.issuer)) throw new Error(trK("Ungültiger Issuer"));
      return configured;
    })();
    if (instances.size >= 30) instances.clear();
    instances.set(key, instance);
  }
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const configured = await Promise.race([instance, new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error(trK("Zeitüberschreitung"))), 12000); })]);
    return await configured.handler(request);
  } catch {
    instances.delete(key);
    return Response.json({ message: trK("Der Anmeldeanbieter ist nicht erreichbar oder nicht korrekt eingerichtet.") }, { status: 503 });
  } finally { clearTimeout(timeout); }
}

export type SessionUser = { id: string; name: string; email: string; image?: string | null; /** Gast über Gastlink */ isGuest?: boolean };

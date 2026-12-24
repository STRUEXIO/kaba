import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { GeneralSettings, OidcSettingsView, SmtpSecurity, SmtpSettingsView } from '@kaba/shared';
import { config } from './config.js';
import { db, schema } from './db/index.js';

/* ---------- Verschlüsselung für Geheimnisse (SMTP-Passwort) ---------- */

const key = createHash('sha256').update(`kaba-settings:${config.secret}`).digest();

/** AES-256-GCM; Schlüssel aus KABA_SECRET abgeleitet */
export function encryptSecret(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${data.toString('base64')}`;
}

export function decryptSecret(enc: string): string | null {
  try {
    const [v, iv, tag, data] = enc.split(':');
    if (v !== 'v1' || !iv || !tag || !data) return null;
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
    decipher.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

/* ---------- Einstellungen mit kurzem Cache ---------- */

const cache = new Map<string, { value: unknown; at: number }>();
const TTL = 15_000;

export async function getSetting<T>(k: string): Promise<T | null> {
  const hit = cache.get(k);
  if (hit && Date.now() - hit.at < TTL) return hit.value as T | null;
  const [row] = await db.select().from(schema.instanceSetting).where(eq(schema.instanceSetting.key, k));
  const value = (row?.value ?? null) as T | null;
  cache.set(k, { value, at: Date.now() });
  return value;
}

export async function setSetting(k: string, value: unknown, userId: string | null): Promise<void> {
  await db
    .insert(schema.instanceSetting)
    .values({ key: k, value: value as never, updatedBy: userId })
    .onConflictDoUpdate({ target: schema.instanceSetting.key, set: { value: value as never, updatedAt: new Date(), updatedBy: userId } });
  cache.delete(k);
}

/* ---------- Allgemein ---------- */

export async function getGeneral(): Promise<GeneralSettings> {
  const stored = await getSetting<Partial<GeneralSettings>>('general');
  return {
    instanceName: stored?.instanceName || process.env.KABA_INSTANCE_NAME || 'KaBa',
    signup: stored?.signup ?? config.signup,
    webhooksAllowPrivate: stored?.webhooksAllowPrivate ?? process.env.KABA_WEBHOOKS_ALLOW_PRIVATE === 'true',
  };
}

/* ---------- SMTP ---------- */

export interface StoredSmtp {
  enabled: boolean;
  host: string;
  port: number;
  security: SmtpSecurity;
  username: string;
  passwordEnc: string | null;
  fromEmail: string;
  fromName: string;
  replyTo: string;
  allowSelfSigned: boolean;
}

/** Aktive SMTP-Konfiguration inkl. Klartext-Passwort (nur serverintern verwenden) */
export interface SmtpConfig extends Omit<StoredSmtp, 'passwordEnc'> {
  password: string | null;
  source: 'db' | 'env';
}

function envSmtp(): SmtpConfig | null {
  const host = process.env.SMTP_HOST;
  if (!host) return null;
  const security = (process.env.SMTP_SECURITY as SmtpSecurity) || (process.env.SMTP_PORT === '465' ? 'tls' : 'starttls');
  return {
    enabled: true,
    host,
    port: Number(process.env.SMTP_PORT || (security === 'tls' ? 465 : 587)),
    security,
    username: process.env.SMTP_USER ?? '',
    password: process.env.SMTP_PASSWORD ?? null,
    fromEmail: process.env.SMTP_FROM ?? '',
    fromName: process.env.SMTP_FROM_NAME ?? '',
    replyTo: process.env.SMTP_REPLY_TO ?? '',
    allowSelfSigned: process.env.SMTP_ALLOW_SELF_SIGNED === 'true',
    source: 'env',
  };
}

export async function getStoredSmtp(): Promise<StoredSmtp | null> {
  return getSetting<StoredSmtp>('smtp');
}

/** Einstellungen aus dem Admin-Bereich haben Vorrang; ENV ist nur Fallback */
export async function getSmtpConfig(): Promise<SmtpConfig | null> {
  const stored = await getStoredSmtp();
  if (stored) {
    if (!stored.enabled || !stored.host) return null;
    const { passwordEnc, ...rest } = stored;
    return { ...rest, password: passwordEnc ? decryptSecret(passwordEnc) : null, source: 'db' };
  }
  return envSmtp();
}

export async function smtpView(): Promise<SmtpSettingsView> {
  const stored = await getStoredSmtp();
  if (stored) {
    const { passwordEnc, ...rest } = stored;
    return {
      ...rest,
      hasPassword: !!passwordEnc,
      passwordUnreadable: !!passwordEnc && decryptSecret(passwordEnc) === null,
      source: 'db',
    };
  }
  const env = envSmtp();
  if (env) {
    const { password, source: _s, ...rest } = env;
    return { ...rest, hasPassword: !!password, passwordUnreadable: false, source: 'env' };
  }
  return {
    enabled: false,
    host: '',
    port: 587,
    security: 'starttls',
    username: '',
    hasPassword: false,
    passwordUnreadable: false,
    fromEmail: '',
    fromName: '',
    replyTo: '',
    allowSelfSigned: false,
    source: 'none',
  };
}

/* ---------- Anmeldung über OIDC ---------- */

export interface StoredOidc {
  enabled: boolean;
  label: string;
  issuer: string;
  clientId: string;
  clientSecretEnc: string | null;
  scopes: string;
  autoCreate: boolean;
  allowedDomains: string;
  hidePassword: boolean;
}

/** Was Better Auth zum Aufbau braucht (Geheimnis im Klartext, nur serverintern) */
export interface OidcRuntime {
  discoveryUrl: string;
  clientId: string;
  clientSecret: string;
  scopes: string[];
  autoCreate: boolean;
  allowedDomains: string[];
}

export function discoveryUrlOf(issuer: string): string {
  const base = issuer.trim();
  if (/\/\.well-known\/openid-configuration$/.test(base)) return base;
  return base.replace(/\/+$/, '') + '/.well-known/openid-configuration';
}

export const oidcCallbackUrl = () => `${config.publicUrl.replace(/\/$/, '')}/api/auth/callback/oidc`;

export async function getStoredOidc(): Promise<StoredOidc | null> {
  return getSetting<StoredOidc>('oidc');
}

export function splitDomains(s: string): string[] {
  return s
    .split(/[\s,;]+/)
    .map((d) => d.trim().toLowerCase().replace(/^@/, ''))
    .filter(Boolean);
}

export async function getOidcRuntime(): Promise<OidcRuntime | null> {
  const o = await getStoredOidc();
  if (!o?.enabled || !o.issuer || !o.clientId || !o.clientSecretEnc) return null;
  const clientSecret = decryptSecret(o.clientSecretEnc);
  if (!clientSecret) return null;
  return {
    discoveryUrl: discoveryUrlOf(o.issuer),
    clientId: o.clientId,
    clientSecret,
    scopes: o.scopes.split(/[\s,]+/).filter(Boolean),
    autoCreate: o.autoCreate,
    allowedDomains: splitDomains(o.allowedDomains),
  };
}

export async function oidcView(): Promise<OidcSettingsView> {
  const o = await getStoredOidc();
  return {
    enabled: !!o?.enabled,
    label: o?.label ?? '',
    issuer: o?.issuer ?? '',
    clientId: o?.clientId ?? '',
    hasSecret: !!o?.clientSecretEnc,
    secretUnreadable: !!o?.clientSecretEnc && decryptSecret(o.clientSecretEnc) === null,
    scopes: o?.scopes || 'openid profile email',
    autoCreate: o?.autoCreate ?? true,
    allowedDomains: o?.allowedDomains ?? '',
    hidePassword: !!o?.hidePassword,
    callbackUrl: oidcCallbackUrl(),
  };
}

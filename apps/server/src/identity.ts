import { trK } from './locale.js';
import { and, eq, like, sql } from 'drizzle-orm';
import { HTTPException } from 'hono/http-exception';
import type { IdentityProviderInput, IdentityProviderView, LoginProvider } from '@kaba/shared';
import { config } from './config.js';
import { db, schema, type DB, type Tx } from './db/index.js';
import { audit, isBlocked } from './grants.js';
import { decryptSecret, discoveryUrlOf, encryptSecret, type StoredOidc } from './settings.js';

type Q = DB | Tx;
export interface StoredProvider {
  id: string; version: number; label: string; issuer: string; clientId: string;
  secret: string | null; scopes: string; teamId: string | null; enabled: boolean; hidePassword: boolean;
}
const prefix = 'oidc-provider:';

/** Alte Kennung und Callback bleiben unverändert; beim ersten Speichern wird die alte Konfiguration übernommen. */
export async function identityProviders(q: Q = db): Promise<StoredProvider[]> {
  const rows = await q.select().from(schema.instanceSetting).where(like(schema.instanceSetting.key, `${prefix}%`));
  const providers = rows.map((r) => r.value as unknown as StoredProvider);
  if (!providers.some((p) => p.id === 'oidc')) {
    const [row] = await q.select().from(schema.instanceSetting).where(eq(schema.instanceSetting.key, 'oidc'));
    const old = row?.value as unknown as StoredOidc | undefined;
    if (old?.issuer && old.clientId) providers.unshift({ id: 'oidc', version: 0, label: old.label || trK("Mit Single Sign-on anmelden"),
      issuer: old.issuer, clientId: old.clientId, secret: old.clientSecretEnc, scopes: old.scopes || 'openid profile email',
      teamId: null, enabled: old.enabled, hidePassword: old.hidePassword });
  }
  return providers.sort((a, b) => a.id === 'oidc' ? -1 : b.id === 'oidc' ? 1 : a.label.localeCompare(b.label, 'de'));
}
export async function identityProvider(id: string) { return (await identityProviders()).find((p) => p.id === id); }
export function providerSecret(p: StoredProvider): string | null {
  if (!p.secret) return null;
  const plain = decryptSecret(p.secret);
  if (p.version === 0) return plain; // ursprüngliches Secret-Format
  try { const value = JSON.parse(plain ?? '') as { owner: string; value: string }; return value.owner === p.id ? value.value : null; }
  catch { return null; }
}
export function providerView(p: StoredProvider): IdentityProviderView {
  const { secret, ...rest } = p;
  return { ...rest, hasSecret: !!secret, secretUnreadable: !!secret && !providerSecret(p),
    callbackUrl: `${config.publicUrl.replace(/\/$/, '')}/api/auth/callback/${p.id}` };
}
export async function providerAllows(p: StoredProvider, userId: string) {
  if (!p.enabled || !providerSecret(p)) return false;
  const [u] = await db.select({ guest: schema.user.isAnonymous }).from(schema.user).where(eq(schema.user.id, userId));
  if (!u || u.guest) return false;
  if (!p.teamId) return true;
  const [member] = await db.select({ id: schema.teamMember.userId }).from(schema.teamMember)
    .where(and(eq(schema.teamMember.teamId, p.teamId), eq(schema.teamMember.userId, userId)));
  return !!member && !await isBlocked(db, p.teamId, userId);
}
export async function publicProviders(userId?: string): Promise<LoginProvider[]> {
  const result: LoginProvider[] = [];
  for (const p of await identityProviders()) if (p.enabled && providerSecret(p) && (!userId || await providerAllows(p, userId)))
    result.push({ id: p.id, label: p.label });
  return result;
}

/** Administrierte Server-Verbindung; keine Selbstregistrierung von Anbietern durch Teams. */
export async function checkDiscovery(issuer: string): Promise<{ ok: boolean; message: string }> {
  try {
    const u = new URL(issuer);
    if ((u.protocol !== 'https:' && !(u.protocol === 'http:' && u.hostname === 'localhost')) || u.username || u.password || u.search || u.hash)
      return { ok: false, message: trK("Bitte eine HTTPS-Adresse ohne Zugangsdaten, Abfrage oder Fragment eingeben.") };
    const res = await fetch(discoveryUrlOf(issuer), { signal: AbortSignal.timeout(8000), headers: { accept: 'application/json' } });
    if (!res.ok) return { ok: false, message: trK("Der Anmeldedienst antwortet mit {0}.", res.status) };
    const d = await res.json() as Record<string, unknown>;
    if (![d.issuer, d.authorization_endpoint, d.token_endpoint, d.jwks_uri].every((v) => typeof v === 'string' && v.length > 0))
      return { ok: false, message: trK("OIDC-Aussteller, Anmelde-Endpunkte oder Signaturschlüssel fehlen.") };
    if (!issuer.endsWith('/.well-known/openid-configuration') && d.issuer !== issuer)
      return { ok: false, message: trK("Der Issuer stimmt nicht exakt mit dem Aussteller im Discovery-Dokument überein.") };
    return { ok: true, message: trK("Gefunden: {0}", d.issuer) };
  } catch { return { ok: false, message: trK("Der Anmeldedienst ist nicht erreichbar oder liefert kein gültiges Discovery-Dokument.") }; }
}

export async function saveProvider(input: IdentityProviderInput, actorId: string) {
  if (input.enabled) {
    const check = await checkDiscovery(input.issuer);
    if (!check.ok) throw new HTTPException(400, { message: check.message });
  }
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('kaba.identity'))`);
    const all = await identityProviders(tx), old = all.find((p) => p.id === input.id);
    if ((old?.version ?? 0) !== input.expectedVersion) throw new HTTPException(409, { message: trK("Der Anbieter wurde inzwischen geändert. Bitte lade die Einstellungen neu.") });
    if (!old && (input.id === 'oidc' || all.length >= 30)) throw new HTTPException(400, { message: trK("Neue Anbieter benötigen eine neue Kennung; höchstens 30 Anbieter sind möglich.") });
    if (old && (old.issuer !== input.issuer || old.clientId !== input.clientId || old.teamId !== input.teamId))
      throw new HTTPException(400, { message: trK("Issuer, Client-ID und Team bleiben fest. Lege für einen Wechsel einen neuen Anbieter an.") });
    if (input.enabled && input.teamId && !(await tx.select({ id: schema.team.id }).from(schema.team).where(eq(schema.team.id, input.teamId))).length)
      throw new HTTPException(400, { message: trK("Dieses Team gibt es nicht mehr.") });
    const plain = input.clientSecret || (old ? providerSecret(old) : null);
    if ((input.enabled || !old) && !plain) throw new HTTPException(400, { message: trK("Bitte ein Client-Secret eingeben.") });
    const row: StoredProvider = { id: input.id, version: (old?.version ?? 0) + 1, label: input.label,
      issuer: input.issuer, clientId: input.clientId, teamId: input.teamId, enabled: input.enabled,
      scopes: input.scopes, hidePassword: input.hidePassword,
      secret: plain ? encryptSecret(JSON.stringify({ owner: input.id, value: plain })) : old?.secret ?? null };
    await tx.insert(schema.instanceSetting).values({ key: prefix + row.id, value: row as never, updatedBy: actorId })
      .onConflictDoUpdate({ target: schema.instanceSetting.key, set: { value: row as never, updatedAt: new Date(), updatedBy: actorId } });
    await audit(tx, { actorId, action: 'identity.updated', targetType: 'identity-provider', targetId: row.id,
      before: old ? providerView(old) : null, after: providerView(row) });
    await tx.execute(sql`select pg_notify('kaba_struct', ${actorId})`);
    return providerView(row);
  });
}

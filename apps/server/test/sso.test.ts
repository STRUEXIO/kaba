import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import type { IdentityProviderInput, IdentityProviderView, LoginOptions } from '@kaba/shared';
import { client, cookieFrom, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';
import { startOidcMock } from './oidc-mock';
import { db, schema } from '../src/db/index';
import { encryptSecret, setSetting } from '../src/settings';

const ORIGIN = 'http://localhost:3999';
dbDescribe('Mehrere OIDC-Anbieter, sichere Kontoverknüpfung und Passkeys', () => {
  let app: Awaited<ReturnType<typeof makeApp>>, mock: Awaited<ReturnType<typeof startOidcMock>>;
  let admin: Awaited<ReturnType<typeof createUser>>, member: Awaited<ReturnType<typeof createUser>>;
  let a: ReturnType<typeof client>, legacy: IdentityProviderView, second: IdentityProviderView, teamId: string;
  const input = (p: IdentityProviderView, more: Partial<IdentityProviderInput> = {}): IdentityProviderInput => ({ ...p, expectedVersion: p.version, ...more });
  async function start(provider = 'oidc', link = false, cookie = member.cookie) {
    const r = await client(app, link ? cookie : undefined).raw('POST', link ? '/api/auth/link-social' : '/api/auth/sign-in/social',
      { provider, callbackURL: '/', errorCallbackURL: '/?login_error=oidc_failed' });
    expect(r.status, await r.clone().text()).toBe(200);
    const { url } = await r.json() as { url: string };
    const u = new URL(url);
    expect(u.searchParams.get('nonce')).toBeTruthy();
    expect(u.searchParams.get('code_challenge_method')).toBe('S256');
    const response = await fetch(url, { redirect: 'manual' });
    const callback = new URL(response.headers.get('location')!);
    return { path: callback.pathname + callback.search, cookie: [link ? cookie : '', cookieFrom(r)].filter(Boolean).join('; ') };
  }
  const finish = (flow: { path: string; cookie: string }) => app.request(flow.path, { headers: { cookie: flow.cookie, origin: ORIGIN } });
  beforeAll(async () => {
    await resetDatabase(); mock = await startOidcMock(); app = await makeApp();
    admin = await createUser('admin@example.com', { first: true }); a = client(app, admin.cookie);
    member = await createUser('sso@example.com');
  });
  afterAll(async () => { await mock?.close(); });

  it('ohne Einrichtung nur Passwort und Passkey; alte Konfiguration ohne neue Kennung übernommen', async () => {
    expect((await client(app).get<{ login: LoginOptions }>('/api/config')).data.login).toEqual({ providers: [], oidc: null, passwordLogin: true, passkeys: true });
    await setSetting('oidc', { enabled: true, label: 'Firmenkonto', issuer: mock.issuer, clientId: 'kaba', clientSecretEnc: encryptSecret('geheim'), scopes: 'openid profile email', autoCreate: true, allowedDomains: '', hidePassword: false }, admin.id);
    const list = await a.get<{ items: IdentityProviderView[] }>('/api/admin/identity-providers');
    legacy = list.data.items[0]!;
    expect(legacy).toMatchObject({ id: 'oidc', version: 0, hasSecret: true, callbackUrl: `${ORIGIN}/api/auth/callback/oidc` });
    expect(JSON.stringify(list.data)).not.toContain('geheim');
    expect((await client(app).get<{ login: LoginOptions }>('/api/config')).data.login.providers).toEqual([{ id: 'oidc', label: 'Firmenkonto' }]);
  });
  it('gleiche E-Mail reicht nicht; ausdrückliche Verbindung funktioniert auch ohne bestätigten Anbieter-Claim', async () => {
    expect((await finish(await start())).headers.get('location')).toContain('error=');
    expect(await db.select().from(schema.account).where(eq(schema.account.providerId, 'oidc'))).toHaveLength(0);
    mock.setUser({ sub: 'u-1', email: member.email, name: 'Firmenperson', email_verified: false });
    expect((await finish(await start('oidc', true))).headers.get('location')).toBe('/');
    const login = await finish(await start());
    expect((await client(app, cookieFrom(login)).get<{ id: string }>('/api/me')).data.id).toBe(member.id);
  });
  it('Übernahme behält Verknüpfungen; keine Secrets in Antworten oder Audit; Konflikte werden abgewiesen', async () => {
    expect((await client(app, member.cookie).put('/api/admin/identity-providers', input(legacy))).status).toBe(403);
    const saved = await a.put<IdentityProviderView>('/api/admin/identity-providers', input(legacy, { label: 'Mit Keycloak anmelden' }));
    expect(saved.status).toBe(200); expect(saved.data.version).toBe(1); legacy = saved.data;
    expect((await a.put('/api/admin/identity-providers', input(legacy, { expectedVersion: 0 }))).status).toBe(409);
    expect((await a.put('/api/admin/identity-providers', input(legacy, { clientId: 'anderer-client' }))).status).toBe(400);
    expect((await a.put('/api/admin/settings/oidc', {})).status).toBe(409);
    expect((await finish(await start())).headers.get('location')).toBe('/');
    expect(JSON.stringify(await db.select().from(schema.auditEvent))).not.toContain('geheim');
    const [account] = await db.select().from(schema.account).where(eq(schema.account.providerId, 'oidc'));
    expect(account!.accessToken).not.toBe('at-u-1');
  });
  it('keine automatische Registrierung, auch wenn die frühere Einstellung das erlaubt hat', async () => {
    mock.setUser({ sub: 'unknown', email: 'unknown@example.com', name: 'Unbekannt' });
    expect((await finish(await start())).headers.get('location')).toContain('error=');
    expect(await db.select().from(schema.user).where(eq(schema.user.email, 'unknown@example.com'))).toHaveLength(0);
    mock.setUser({ sub: 'u-1', email: member.email, name: 'Firmenperson' });
  });
  it('falsche Nonce, Audience, Issuer, fehlender State und wiederholter Callback werden abgewiesen', async () => {
    for (const fault of ['nonce', 'audience', 'issuer'] as const) {
      mock.setFault(fault);
      const r = await finish(await start()); expect(r.headers.get('location')).toContain('error'); expect(cookieFrom(r)).not.toContain('session_token');
    }
    mock.setFault(null);
    expect((await app.request((await start()).path)).headers.get('location')).toContain('error');
    const flow = await start(); expect((await finish(flow)).headers.get('location')).toBe('/');
    expect((await finish(flow)).headers.get('location')).toContain('error');
  });
  it('mehrere Anbieter bleiben unabhängig; Team-Anbieter nur für vorhandene, nicht gesperrte Mitglieder', async () => {
    teamId = (await a.post<{ id: string }>('/api/teams', { name: 'Partnerfirma' })).data.id;
    const r = await a.put<IdentityProviderView>('/api/admin/identity-providers', { id: 'oidc-' + randomUUID(), expectedVersion: 0, label: 'Partnerfirma', issuer: mock.issuer,
      clientId: 'partner', clientSecret: 'partner-secret', scopes: 'openid profile email', teamId, enabled: true, hidePassword: false });
    expect(r.status).toBe(200); second = r.data;
    expect((await client(app).get<{ login: LoginOptions }>('/api/config')).data.login.providers).toHaveLength(2);
    expect((await client(app, member.cookie).get<unknown[]>('/api/me/identity-providers')).data).toHaveLength(1);
    expect((await finish(await start(second.id, true))).headers.get('location')).toContain('error');
    await a.post(`/api/teams/${teamId}/invitations`, { email: member.email, direct: true });
    expect((await finish(await start(second.id, true))).headers.get('location')).toBe('/');
    const accounts = await db.select().from(schema.account).where(eq(schema.account.userId, member.id));
    expect(accounts.filter((p) => p.providerId.startsWith('oidc'))).toHaveLength(2);
    await db.insert(schema.teamAccessBlock).values({ teamId, userId: member.id, blockedBy: admin.id });
    const denied = await finish(await start(second.id)); expect(cookieFrom(denied)).not.toContain('session_token');
    await db.delete(schema.teamAccessBlock).where(and(eq(schema.teamAccessBlock.teamId, teamId), eq(schema.teamAccessBlock.userId, member.id)));
    await db.delete(schema.teamMember).where(and(eq(schema.teamMember.teamId, teamId), eq(schema.teamMember.userId, member.id)));
    expect(cookieFrom(await finish(await start(second.id)))).not.toContain('session_token');
  });
  it('anderes Postfach kann nicht verknüpft werden; Trennen berührt den zweiten Anbieter nicht', async () => {
    const foreign = await createUser('foreign@example.com');
    mock.setUser({ sub: 'foreign', email: 'other@example.com', name: 'Andere Person' });
    expect((await finish(await start('oidc', true, foreign.cookie))).headers.get('location')).toContain('error');
    mock.setUser({ sub: 'u-1', email: member.email, name: 'Firmenperson' });
    const [account] = await db.select().from(schema.account).where(and(eq(schema.account.userId, member.id), eq(schema.account.providerId, second.id)));
    expect((await client(app, foreign.cookie).post('/api/auth/unlink-account', { accountId: account!.id })).status).toBe(400);
    expect((await client(app, member.cookie).post('/api/auth/unlink-account', { accountId: account!.id })).status).toBe(200);
    expect((await finish(await start())).headers.get('location')).toBe('/');
  });
  it('Deaktivierung greift bei laufender Anmeldung; ohne aktiven Anbieter ist das Passwort wieder sichtbar', async () => {
    legacy = (await a.put<IdentityProviderView>('/api/admin/identity-providers', input(legacy, { hidePassword: true }))).data;
    expect((await client(app).get<{ login: LoginOptions }>('/api/config')).data.login.passwordLogin).toBe(false);
    const flow = await start();
    legacy = (await a.put<IdentityProviderView>('/api/admin/identity-providers', input(legacy, { enabled: false }))).data;
    await a.put('/api/admin/identity-providers', input(second, { enabled: false }));
    const denied = await finish(flow); expect(denied.headers.get('location')).toContain('login_error'); expect(cookieFrom(denied)).not.toContain('session_token');
    expect((await client(app).get<{ login: LoginOptions }>('/api/config')).data.login).toMatchObject({ passwordLogin: true, providers: [] });
  });
  it('Passkeys und Kontoverknüpfung sind für Gäste gesperrt', async () => {
    const opts = await a.get<{ challenge: string; rp: { id: string } }>('/api/auth/passkey/generate-register-options');
    expect(opts.status).toBe(200); expect(opts.data.rp.id).toBe('localhost'); expect(opts.data.challenge).toBeTruthy();
    const boardId = (await a.post<{ id: string }>('/api/boards', { title: 'Gastboard' })).data.id;
    const link = (await a.post<{ url: string }>(`/api/boards/${boardId}/share-links`, { name: 'G', role: 'viewer', expiresInDays: null })).data;
    const guest = await client(app).raw('POST', `/api/share/${link.url.split('/').pop()}/join`, { name: 'Gast' });
    const g = client(app, cookieFrom(guest));
    expect((await g.get('/api/auth/passkey/generate-register-options')).status).toBe(403);
    expect((await g.post('/api/auth/passkey/verify-registration', {})).status).toBe(403);
    expect((await g.post('/api/auth/link-social', { provider: 'oidc' })).status).toBe(403);
    expect((await g.get('/api/me/identity-providers')).status).toBe(403);
  });
});

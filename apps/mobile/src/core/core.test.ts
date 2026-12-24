import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import type { MobileConfig } from '@kaba/shared/native';
import { createApiClient } from './api';
import { parseBrowserReturn, startBrowserLogin } from './auth';
import { ConnectionManager, tokenKey } from './connections';
import { memoryRepo, memorySecrets } from './memory';
import { probeInstance } from './probe';
import type { Fetch } from './types';

const cfg = (over: Partial<MobileConfig> = {}): MobileConfig => ({
  product: 'kaba',
  instanceId: 'inst-a',
  instanceName: 'Atelier',
  serverVersion: '0.56.0',
  apiVersion: 1,
  minApiVersion: 1,
  publicUrl: 'https://a.example',
  capabilities: [],
  auth: { password: true, browser: true, oidc: null, passkeys: true, signup: 'invite' },
  maxUploadMb: 50,
  branding: null,
  ...over,
});
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

describe('probeInstance', () => {
  it('normalisiert, ruft nur /api/mobile/config ohne Weiterleitung und prüft den Vertrag', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const f: Fetch = async (url, init) => (calls.push({ url, init }), json(cfg()));
    const r = await probeInstance(' A.Example/ ', f);
    expect(r).toMatchObject({ ok: true, baseUrl: 'https://a.example', publicUrlDiffers: false });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://a.example/api/mobile/config');
    expect(calls[0]!.init?.redirect).toBe('manual');
    expect((calls[0]!.init?.headers as Record<string, string>).authorization).toBeUndefined();
  });
  it('unterscheidet Fehlerfälle', async () => {
    expect(await probeInstance('http://a.example', async () => json(cfg()))).toMatchObject({ ok: false, reason: 'input' });
    expect(await probeInstance('a.example', async () => Promise.reject(new TypeError('Network request failed')))).toMatchObject({ ok: false, reason: 'unreachable' });
    expect(await probeInstance('a.example', async () => new Response('', { status: 302, headers: { location: 'https://boese.example' } }))).toMatchObject({ ok: false, reason: 'redirect' });
    expect(await probeInstance('a.example', async () => new Response('<html>', { status: 200 }))).toMatchObject({ ok: false, reason: 'not-kaba' });
    expect(await probeInstance('a.example', async () => json({ error: 'Nicht gefunden' }, 404))).toMatchObject({ ok: false, reason: 'not-kaba' });
    expect(await probeInstance('a.example', async () => json(cfg({ minApiVersion: 9, apiVersion: 9 })))).toMatchObject({ ok: false, reason: 'app-too-old' });
    expect(await probeInstance('10.0.0.5', async () => json(cfg()))).toMatchObject({ ok: true, publicUrlDiffers: true });
  });
});

describe('Browser-Anmeldung', () => {
  it('Challenge passt zum Verifier, state wird geprüft', async () => {
    let n = 0;
    const s = await startBrowserLogin('https://a.example/', (len) => new Uint8Array(len).map(() => n++ % 256));
    const u = new URL(s.url);
    expect(u.origin + u.pathname).toBe('https://a.example/app-verbinden');
    expect(u.searchParams.get('challenge')).toBe(createHash('sha256').update(s.verifier).digest('base64url'));
    expect(u.searchParams.get('state')).toBe(s.state);
    expect(s.url).not.toContain(s.verifier);
    const code = 'x'.repeat(43);
    expect(parseBrowserReturn(`kaba://auth?code=${code}&state=${s.state}`, s.state)).toEqual({ ok: true, code });
    expect(parseBrowserReturn(`kaba://auth?code=${code}&state=fremd`, s.state)).toEqual({ ok: false, reason: 'state' });
    expect(parseBrowserReturn(`kaba://auth?error=cancelled&state=${s.state}`, s.state)).toEqual({ ok: false, reason: 'cancelled' });
    expect(parseBrowserReturn(`boese://auth?code=${code}&state=${s.state}`, s.state)).toEqual({ ok: false, reason: 'invalid' });
  });
});

describe('Verbindungen: Isolation', () => {
  const setup = () => {
    const repo = memoryRepo();
    const secrets = memorySecrets();
    const wiped: string[] = [];
    const calls: { url: string; auth?: string }[] = [];
    const f: Fetch = async (url, init) => {
      calls.push({ url, auth: (init?.headers as Record<string, string> | undefined)?.authorization });
      return new Response(null, { status: 204 });
    };
    let i = 0;
    const m = new ConnectionManager({ repo, secrets, fetch: f, newId: () => `c${++i}`, wipe: async (id) => void wiped.push(id) });
    return { m, repo, secrets, calls, wiped };
  };
  // Absichtlich identische Konto-IDs auf zwei Instanzen
  const user = { id: 'u1', name: 'Anna', email: 'anna@example.com' };

  it('zwei Instanzen mit gleichen IDs bleiben getrennt; gleiches Konto auf gleicher Instanz wird nicht doppelt angelegt', async () => {
    const { m, secrets } = setup();
    const a = await m.addSignedIn('https://a.example', cfg(), { token: 'kbm_A', user });
    const b = await m.addSignedIn('https://b.example', cfg({ instanceId: 'inst-b', instanceName: 'Bäckerei' }), { token: 'kbm_B', user });
    expect(a.connection.id).not.toBe(b.connection.id);
    expect(secrets.data.get(tokenKey(a.connection.id))).toBe('kbm_A');
    expect(secrets.data.get(tokenKey(b.connection.id))).toBe('kbm_B');
    expect(await m.activeId()).toBe(b.connection.id);
    const again = await m.addSignedIn('https://a.example', cfg(), { token: 'kbm_A2', user });
    expect(again).toMatchObject({ existed: true, connection: { id: a.connection.id } });
    expect(await m.list()).toHaveLength(2);
    const other = await m.addSignedIn('https://a.example', cfg(), { token: 'kbm_A3', user: { ...user, id: 'u2', email: 'bert@example.com' } });
    expect(other.existed).toBe(false);
  });

  it('API-Client bleibt an seine Verbindung gebunden, auch nach dem Wechsel', async () => {
    const { m } = setup();
    const a = (await m.addSignedIn('https://a.example', cfg(), { token: 'kbm_A', user })).connection;
    const seen: { url: string; auth?: string }[] = [];
    const f: Fetch = async (url, init) => (seen.push({ url, auth: (init?.headers as Record<string, string>).authorization }), json([]));
    const apiA = createApiClient({ connectionId: a.id, baseUrl: a.baseUrl, token: () => m.token(a.id), fetch: f });
    const b = (await m.addSignedIn('https://b.example', cfg({ instanceId: 'inst-b' }), { token: 'kbm_B', user })).connection;
    await m.activate(b.id);
    await apiA.get('/api/boards');
    expect(seen).toEqual([{ url: 'https://a.example/api/boards', auth: 'Bearer kbm_A' }]);
    expect(() => apiA.url('https://b.example/api/boards')).toThrow();
    expect(() => apiA.url('//b.example/x')).toThrow();
  });

  it('401 meldet nur die betroffene Verbindung ab', async () => {
    const { m } = setup();
    const a = (await m.addSignedIn('https://a.example', cfg(), { token: 'kbm_A', user })).connection;
    const b = (await m.addSignedIn('https://b.example', cfg({ instanceId: 'inst-b' }), { token: 'kbm_B', user })).connection;
    const api = createApiClient({ connectionId: a.id, baseUrl: a.baseUrl, token: () => m.token(a.id), fetch: async () => json({ error: 'Nicht angemeldet' }, 401), onUnauthorized: (id) => void m.markSignedOut(id) });
    await expect(api.get('/api/me')).rejects.toMatchObject({ status: 401 });
    await new Promise((r) => setTimeout(r, 0));
    expect((await m.get(a.id))?.signedIn).toBe(false);
    expect(await m.token(a.id)).toBeNull();
    expect((await m.get(b.id))?.signedIn).toBe(true);
    expect(await m.token(b.id)).toBe('kbm_B');
  });

  it('erneute Anmeldung nur mit demselben Konto und derselben Installation', async () => {
    const { m } = setup();
    const a = (await m.addSignedIn('https://a.example', cfg(), { token: 'kbm_A', user })).connection;
    await m.markSignedOut(a.id);
    await expect(m.reSignIn(a.id, cfg(), { token: 'x', user: { ...user, id: 'u2' } })).rejects.toThrow(/gehört zu anna@example.com/);
    await expect(m.reSignIn(a.id, cfg({ instanceId: 'neu' }), { token: 'x', user })).rejects.toThrow(/andere KaBa-Installation/);
    expect((await m.reSignIn(a.id, cfg(), { token: 'kbm_neu', user })).signedIn).toBe(true);
    expect(await m.token(a.id)).toBe('kbm_neu');
  });

  it('Abmelden beendet die Sitzung auf dem Server und behält die Verbindung; Entfernen löscht lokale Daten', async () => {
    const { m, calls, wiped } = setup();
    const a = (await m.addSignedIn('https://a.example', cfg(), { token: 'kbm_A', user })).connection;
    const b = (await m.addSignedIn('https://b.example', cfg({ instanceId: 'inst-b' }), { token: 'kbm_B', user })).connection;
    await m.signOut(a.id);
    expect(calls).toEqual([{ url: 'https://a.example/api/mobile/logout', auth: 'Bearer kbm_A' }]);
    expect(await m.list()).toHaveLength(2);
    await m.remove(b.id);
    expect(wiped).toEqual([b.id]);
    expect((await m.list()).map((c) => c.id)).toEqual([a.id]);
    expect(await m.activeId()).toBe(a.id);
  });
});

describe('Weiterleitungen (React Native folgt ihnen automatisch)', () => {
  const redirected = (url: string, body: unknown) => {
    const r = json(body);
    Object.defineProperty(r, 'url', { value: url });
    return r;
  };
  it('Prüfung und API-Client verwerfen Antworten von einem fremden Ursprung', async () => {
    expect(await probeInstance('a.example', async () => redirected('https://boese.example/api/mobile/config', cfg()))).toMatchObject({ ok: false, reason: 'redirect' });
    expect(await probeInstance('a.example', async () => redirected('https://a.example/api/mobile/config', cfg()))).toMatchObject({ ok: true });
    const api = createApiClient({ connectionId: 'c', baseUrl: 'https://a.example', token: async () => 't', fetch: async () => redirected('https://boese.example/x', []) });
    await expect(api.get('/api/boards')).rejects.toMatchObject({ status: 0 });
  });
});

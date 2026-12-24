import { beforeAll, expect, it } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

type App = Awaited<ReturnType<typeof makeApp>>;
const ORIGIN = 'http://localhost:3999';

const pkce = () => {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
};

dbDescribe('KaBa-App: Erkennung, Anmeldung, Sitzungen (0.56)', () => {
  let app: App;
  let anna: Awaited<ReturnType<typeof createUser>>;
  let bert: Awaited<ReturnType<typeof createUser>>;

  const req = (path: string, init: { method?: string; token?: string; cookie?: string; origin?: string | null; body?: unknown } = {}) =>
    app.request(path, {
      method: init.method ?? (init.body !== undefined ? 'POST' : 'GET'),
      headers: {
        ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
        ...(init.cookie ? { cookie: init.cookie } : {}),
        ...(init.origin === null ? {} : { origin: init.origin ?? ORIGIN }),
        ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
        'user-agent': 'Testgerät',
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
  const json = async <T = Record<string, unknown>>(r: Response | Promise<Response>) => {
    const res = await r;
    return { status: res.status, data: (await res.json().catch(() => null)) as T };
  };
  const me = (o: { token?: string; cookie?: string }) => json<{ email: string }>(req('/api/me', o));

  beforeAll(async () => {
    await resetDatabase();
    app = await makeApp();
    anna = await createUser('anna@example.com', { first: true });
    bert = await createUser('bert@example.com');
  });

  it('Erkennung ohne Anmeldung: Produkt, feste Instanzkennung, Vertrag', async () => {
    const a = await json<{ product: string; instanceId: string; apiVersion: number; auth: { password: boolean; browser: boolean }; capabilities: string[] }>(req('/api/mobile/config', { origin: null }));
    expect(a.status).toBe(200);
    expect(a.data.product).toBe('kaba');
    expect(a.data.apiVersion).toBe(1);
    expect(a.data.auth).toMatchObject({ password: true, browser: true });
    expect(a.data.capabilities).toContain('auth.password');
    const b = await json<{ instanceId: string }>(req('/api/mobile/config'));
    expect(b.data.instanceId).toBe(a.data.instanceId);
    expect(a.data.instanceId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('Passwort-Anmeldung liefert eigene App-Sitzung; falsches Passwort nicht', async () => {
    const bad = await json(req('/api/mobile/login', { origin: null, body: { email: 'anna@example.com', password: 'falsch123' } }));
    expect(bad.status).toBe(401);
    const ok = await json<{ token: string; user: { email: string } }>(req('/api/mobile/login', { origin: null, body: { email: 'anna@example.com', password: 'geheim1234', device: 'iPhone (Anna)' } }));
    expect(ok.status).toBe(200);
    expect(ok.data.token.startsWith('kbm_')).toBe(true);
    expect(ok.data.user.email).toBe('anna@example.com');
    expect((await me({ token: ok.data.token })).data.email).toBe('anna@example.com');
    // Bearer gewinnt, ein mitgeschicktes fremdes Cookie wird verworfen (keine Vermischung)
    expect((await me({ token: ok.data.token, cookie: bert.cookie })).data.email).toBe('anna@example.com');
    // Kaputter Token: nicht angemeldet, auch nicht über das mitgeschickte Cookie
    expect((await me({ token: `${ok.data.token.slice(0, -3)}xyz`, cookie: bert.cookie })).status).toBe(401);
    // App-Sitzung taucht in der Geräteliste auf
    const list = await json<{ device: string }[]>(req('/api/mobile/sessions', { cookie: anna.cookie }));
    expect(list.data.map((s) => s.device)).toContain('iPhone (Anna)');
  });

  it('Browser-Übergabe: nur eigene Herkunft, nur Browsersitzung; Code einmalig und an PKCE gebunden', async () => {
    const { verifier, challenge } = pkce();
    const body = { challenge, redirect: 'kaba://auth' };
    expect((await req('/api/mobile/handoff', { cookie: anna.cookie, origin: null, body })).status).toBe(403);
    expect((await req('/api/mobile/handoff', { cookie: anna.cookie, origin: 'https://boese.example', body })).status).toBe(403);
    expect((await req('/api/mobile/handoff', { cookie: anna.cookie, body: { ...body, redirect: 'https://boese.example/cb' } })).status).toBe(400);
    // Aus einer App-Sitzung heraus keine weiteren Sitzungen erzeugen
    const app1 = await json<{ token: string }>(req('/api/mobile/login', { origin: null, body: { email: 'anna@example.com', password: 'geheim1234' } }));
    expect((await req('/api/mobile/handoff', { token: app1.data.token, body })).status).toBe(403);

    const h = await json<{ code: string }>(req('/api/mobile/handoff', { cookie: anna.cookie, body }));
    expect(h.status).toBe(200);
    // Falscher Verifier verbraucht den Code
    const wrong = await json(req('/api/mobile/token', { origin: null, body: { code: h.data.code, verifier: pkce().verifier } }));
    expect(wrong.status).toBe(400);
    expect((await req('/api/mobile/token', { origin: null, body: { code: h.data.code, verifier } })).status).toBe(400);

    const h2 = await json<{ code: string }>(req('/api/mobile/handoff', { cookie: anna.cookie, body }));
    const t = await json<{ token: string }>(req('/api/mobile/token', { origin: null, body: { code: h2.data.code, verifier, device: 'Pixel' } }));
    expect(t.status).toBe(200);
    expect((await me({ token: t.data.token })).data.email).toBe('anna@example.com');
    // Zweites Einlösen scheitert
    expect((await req('/api/mobile/token', { origin: null, body: { code: h2.data.code, verifier } })).status).toBe(400);
    // Eigene Sitzung, nicht die Browsersitzung: Browser bleibt angemeldet, wenn die App sich abmeldet
    expect((await req('/api/mobile/logout', { token: t.data.token, body: {} })).status).toBe(204);
    expect((await me({ token: t.data.token })).status).toBe(401);
    expect((await me({ cookie: anna.cookie })).data.email).toBe('anna@example.com');
  });

  it('Abgelaufener Code wird nicht eingelöst', async () => {
    const { createHandoff, redeemHandoff } = await import('../src/mobile.js');
    const { verifier, challenge } = pkce();
    const code = await createHandoff(anna.id, challenge, new Date(Date.now() - 3 * 60_000));
    expect(await redeemHandoff(code, verifier)).toBeNull();
  });

  it('API-Tokens dürfen keine App-Anmeldung auslösen', async () => {
    const t = await client(app, anna.cookie).post<{ token: string }>('/api/me/tokens', { name: 'CI', scope: 'write', expiresInDays: null });
    expect(t.status).toBeLessThan(300);
    const { challenge } = pkce();
    expect((await req('/api/mobile/handoff', { token: t.data.token, body: { challenge, redirect: 'kaba://auth' } })).status).toBe(403);
  });

  it('Geräteliste: fremde Sitzungen nicht löschbar, eigene App aus dem Browser widerrufbar', async () => {
    const t = await json<{ token: string }>(req('/api/mobile/login', { origin: null, body: { email: 'anna@example.com', password: 'geheim1234', device: 'Tablet' } }));
    const list = await json<{ id: string; device: string }[]>(req('/api/mobile/sessions', { cookie: anna.cookie }));
    const tablet = list.data.find((s) => s.device === 'Tablet')!;
    expect((await req(`/api/mobile/sessions/${tablet.id}`, { method: 'DELETE', cookie: bert.cookie })).status).toBe(404);
    expect((await req(`/api/mobile/sessions/${tablet.id}`, { method: 'DELETE', cookie: anna.cookie, origin: 'https://boese.example' })).status).toBe(403);
    expect((await req(`/api/mobile/sessions/${tablet.id}`, { method: 'DELETE', cookie: anna.cookie })).status).toBe(204);
    expect((await me({ token: t.data.token })).status).toBe(401);
  });

  it('WebSocket-Header: App-Token ergibt dieselbe Sitzung', async () => {
    const { mobileHeaders } = await import('../src/mobile.js');
    const { auth } = await import('../src/auth.js');
    const t = await json<{ token: string }>(req('/api/mobile/login', { origin: null, body: { email: 'bert@example.com', password: 'geheim1234' } }));
    const h = await mobileHeaders(new Headers({ authorization: `Bearer ${t.data.token}`, cookie: anna.cookie }));
    const s = await auth.api.getSession({ headers: h! });
    expect(s?.user.email).toBe('bert@example.com');
    expect(await mobileHeaders(new Headers({ authorization: 'Bearer kaba_abc' }))).toBeNull();
  });
});

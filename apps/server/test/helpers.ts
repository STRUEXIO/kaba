import { describe } from 'vitest';

export const hasDb = !!process.env.KABA_TEST_DATABASE_URL;
/** describe, das ohne Test-Datenbank übersprungen wird (z. B. im Docker-Build) */
export const dbDescribe = describe.skipIf(!hasDb);

type App = { request: (input: string, init?: RequestInit) => Response | Promise<Response> };

/** Setzt die Test-Datenbank komplett zurück und spielt die Migrationen ein */
export async function resetDatabase() {
  const { sql, runMigrations } = await import('../src/db/index.js');
  await sql.unsafe('drop schema if exists public cascade; drop schema if exists drizzle cascade; create schema public;');
  await runMigrations();
}

export async function makeApp(): Promise<App> {
  const { createApp } = await import('../src/app.js');
  return createApp() as unknown as App;
}

/** Legt ein Konto an (über den geprüften Weg) und gibt das Session-Cookie zurück */
export async function createUser(email: string, opts: { name?: string; verified?: boolean; first?: boolean } = {}) {
  const { auth } = await import('../src/auth.js');
  const { signupContext } = await import('../src/setup.js');
  const { db, schema } = await import('../src/db/index.js');
  const { eq } = await import('drizzle-orm');
  const res = await signupContext.run({ kind: opts.first ? 'setup' : 'invite', email }, () =>
    auth.api.signUpEmail({ body: { name: opts.name ?? email.split('@')[0]!, email, password: 'geheim1234' }, asResponse: true }),
  );
  if (!res.ok) throw new Error(`Anlegen fehlgeschlagen: ${res.status} ${await res.text()}`);
  const cookie = cookieFrom(res);
  const [u] = await db.select().from(schema.user).where(eq(schema.user.email, email));
  if (opts.verified === false) await db.update(schema.user).set({ emailVerified: false }).where(eq(schema.user.id, u!.id));
  return { id: u!.id, email, cookie };
}

export function cookieFrom(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ');
}

export function client(app: App, cookie?: string) {
  const call = async <T = unknown>(method: string, path: string, body?: unknown): Promise<{ status: number; data: T }> => {
    const res = await app.request(path, {
      method,
      headers: {
        ...(cookie ? { cookie } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        origin: 'http://localhost:3999',
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    return { status: res.status, data: data as T };
  };
  return {
    get: <T = unknown>(p: string) => call<T>('GET', p),
    post: <T = unknown>(p: string, b: unknown = {}) => call<T>('POST', p, b),
    patch: <T = unknown>(p: string, b: unknown) => call<T>('PATCH', p, b),
    put: <T = unknown>(p: string, b: unknown) => call<T>('PUT', p, b),
    del: <T = unknown>(p: string, b?: unknown) => call<T>('DELETE', p, b),
    raw: (method: string, p: string, b?: unknown) =>
      app.request(p, {
        method,
        headers: { ...(cookie ? { cookie } : {}), 'content-type': 'application/json', origin: 'http://localhost:3999' },
        body: b !== undefined ? JSON.stringify(b) : undefined,
      }),
  };
}

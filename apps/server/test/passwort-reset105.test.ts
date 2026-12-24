import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';
import { db, schema } from '../src/db/index.js';

/** 0.105: Nach „Passwort vergessen“ darf kein alter Zugang mehr funktionieren */
dbDescribe('Passwort zurücksetzen beendet alle Zugänge (0.105)', () => {
  it('Sitzungen und API-Tokens der Person enden, andere Konten bleiben', async () => {
    const replacement = randomUUID();
    await resetDatabase();
    const app = await makeApp();
    const make = async (email: string, first = false) => {
      const u = await createUser(email, { first, name: email });
      const t = await client(app, u.cookie).post<unknown>('/api/me/tokens', { name: 'Skript', scope: 'write', expiresInDays: null });
      return { cookie: { cookie: u.cookie }, token: { authorization: `Bearer ${JSON.stringify(t.data).match(/kaba_[A-Za-z0-9_-]{20,}/)![0]}` }, id: u.id };
    };
    const status = async (headers: Record<string, string>) => (await app.request('/api/boards', { headers })).status;
    const anna = await make('anna@example.com', true);
    const ben = await make('ben@example.com');
    expect([await status(anna.cookie), await status(anna.token)]).toEqual([200, 200]);

    const post = (path: string, body: unknown) =>
      app.request(`/api/auth/${path}`, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://localhost:3999' }, body: JSON.stringify(body) });
    expect((await post('request-password-reset', { email: 'anna@example.com', redirectTo: '/' })).status).toBe(200);
    // Nur anfordern ändert nichts – sonst könnte jede fremde Person andere abmelden
    expect([await status(anna.cookie), await status(anna.token)]).toEqual([200, 200]);
    const [v] = await db.select().from(schema.verification);
    expect((await post('reset-password', { newPassword: replacement, token: v!.identifier.replace('reset-password:', '') })).status).toBe(200);

    expect([await status(anna.cookie), await status(anna.token)]).toEqual([401, 401]);
    expect(await db.select().from(schema.session).where(eq(schema.session.userId, anna.id))).toHaveLength(0);
    expect([await status(ben.cookie), await status(ben.token)]).toEqual([200, 200]);
    expect((await post('sign-in/email', { email: 'anna@example.com', password: replacement })).status).toBe(200);
  });
});

import { beforeAll, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers.js';

dbDescribe('Registrierungshinweise', () => {
  let app: Awaited<ReturnType<typeof makeApp>>, admin: ReturnType<typeof client>, owner: ReturnType<typeof client>, teamId: string;
  let modules: typeof import('../src/db/index.js');
  beforeAll(async () => {
    await resetDatabase(); app = await makeApp(); modules = await import('../src/db/index.js');
    admin = client(app, (await createUser('instance@kaba.test', { first: true })).cookie);
    owner = client(app, (await createUser('owner@kaba.test')).cookie);
    const unrelated = client(app, (await createUser('other@kaba.test')).cookie);
    teamId = (await owner.post<{id:string}>('/api/teams', { name: 'Team A' })).data.id;
    await unrelated.post('/api/teams', { name: 'Team B' });
  });
  it('meldet eine abgeschlossene Registrierung nur an Instanz- und zuständige Teamverwaltung', async () => {
    const invitation = await owner.post<{inviteUrl:string}>(`/api/teams/${teamId}/invitations`, { email: 'new@kaba.test' });
    const token = new URL(invitation.data.inviteUrl).searchParams.get('token');
    expect(token).toBeTruthy();
    const path = `/api/team-invitations/${token}/register`;
    expect((await client(app).post(path, { name: 'Franzi', password: 'geheim1234' })).status).toBe(200);
    const { db, schema } = modules;
    const mails = await db.select().from(schema.mailOutbox).where(eq(schema.mailOutbox.subject, 'Neue Registrierung in KaBa'));
    expect(mails.map(m => m.to).sort()).toEqual(['instance@kaba.test', 'owner@kaba.test']);
    expect(mails.every(m => m.text.includes('Franzi') && m.text.includes('new@kaba.test'))).toBe(true);
    expect((await client(app).post(path, { name: 'Franzi', password: 'geheim1234' })).status).toBe(409);
    expect(await db.select().from(schema.mailOutbox).where(eq(schema.mailOutbox.subject, 'Neue Registrierung in KaBa'))).toHaveLength(2);
  });
  it('ein ungültiger Registrierungsversuch erzeugt keinen Verwaltungshinweis', async () => {
    const { db, schema } = modules;
    const before = await db.select().from(schema.mailOutbox);
    expect((await client(app).post('/api/team-invitations/invalid/register', { name: 'X', password: 'short' })).status).toBe(400);
    expect(await db.select().from(schema.mailOutbox)).toHaveLength(before.length);
  });
  it('eine Board-Einladung informiert auch die einladende Person, ohne unbeteiligte Teams', async () => {
    const board = await owner.post<{id:string}>('/api/boards', { title: 'Planung' });
    const invitation = await owner.post<{inviteUrl:string}>(`/api/boards/${board.data.id}/members`, { email: 'board@kaba.test', role: 'editor' });
    const token = new URL(invitation.data.inviteUrl).searchParams.get('token');
    expect((await client(app).post(`/api/invitations/${token}/register`, { name: 'Berta', password: 'geheim1234' })).status).toBe(200);
    const { db, schema } = modules;
    const mails = (await db.select().from(schema.mailOutbox).where(eq(schema.mailOutbox.subject, 'Neue Registrierung in KaBa'))).filter(m=>m.text.includes('board@kaba.test'));
    expect(mails.map(m=>m.to).sort()).toEqual(['instance@kaba.test', 'owner@kaba.test']);
  });
  it('offene Registrierung meldet nur an Instanz-Admins und nennt die noch unbestätigte Adresse', async () => {
    const { setSetting } = await import('../src/settings.js');
    await setSetting('general', { signup: 'open' }, null);
    expect((await client(app).post('/api/auth/sign-up/email', { email: 'open@kaba.test', name: 'Offen', password: 'geheim1234' })).status).toBe(200);
    const { db, schema } = modules;
    const mails = (await db.select().from(schema.mailOutbox).where(eq(schema.mailOutbox.subject, 'Neue Registrierung in KaBa'))).filter(m=>m.text.includes('open@kaba.test'));
    expect(mails.map(m=>m.to)).toEqual(['instance@kaba.test']);
    expect(mails[0]?.text).toContain('noch nicht bestätigt');
  });
});

import { beforeAll, expect, it } from 'vitest';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

type App = Awaited<ReturnType<typeof makeApp>>;

dbDescribe('Einladungen und Mitglieder (R01, R08, R09)', () => {
  let app: App;
  let owner: Awaited<ReturnType<typeof createUser>>;
  let boardId: string;

  beforeAll(async () => {
    await resetDatabase();
    app = await makeApp();
    owner = await createUser('owner@example.com', { first: true });
    const b = await client(app, owner.cookie).post<{ id: string }>('/api/boards', { title: 'Team' });
    boardId = b.data.id;
  });

  it('R01: Registrieren nur mit der Adresse gewährt keinen Zugriff', async () => {
    const o = client(app, owner.cookie);
    const inv = await o.post<{ status: string; inviteUrl: string }>(`/api/boards/${boardId}/members`, { email: 'neu@example.com', role: 'editor' });
    expect(inv.data.status).toBe('invited');
    expect(inv.data.inviteUrl).toMatch(/\/einladung\?token=/);

    // Normale Registrierung (Modus „nur Einladung“) ist zu
    const anon = client(app);
    const signup = await anon.post('/api/auth/sign-up/email', { name: 'Fremd', email: 'neu@example.com', password: 'geheim1234' });
    expect(signup.status).toBeGreaterThanOrEqual(400);

    // Erfundener Token
    const bad = await anon.post('/api/invitations/abc123/register', { name: 'Fremd', password: 'geheim1234' });
    expect(bad.status).toBe(404);
  });

  it('R01: Mit gültigem Token klappt es genau einmal', async () => {
    const o = client(app, owner.cookie);
    const inv = await o.post<{ inviteUrl: string }>(`/api/boards/${boardId}/members`, { email: 'neu2@example.com', role: 'viewer' });
    const token = new URL(inv.data.inviteUrl).searchParams.get('token')!;
    const anon = client(app);
    const info = await anon.get<{ email: string; accountExists: boolean }>(`/api/invitations/${token}`);
    expect(info.data).toMatchObject({ email: 'neu2@example.com', accountExists: false });

    const res = await anon.raw('POST', `/api/invitations/${token}/register`, { name: 'Neu', password: 'geheim1234' });
    expect(res.status).toBe(200);
    const cookie = res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    const boards = await client(app, cookie).get<{ id: string }[]>('/api/boards');
    expect(boards.data.map((b) => b.id)).toContain(boardId);

    const again = await anon.post(`/api/invitations/${token}/register`, { name: 'Neu', password: 'geheim1234' });
    expect(again.status).toBe(404);
  });

  it('R01: Abgelaufener Token wird abgewiesen', async () => {
    const { db, schema } = await import('../src/db/index.js');
    const { eq } = await import('drizzle-orm');
    const o = client(app, owner.cookie);
    const inv = await o.post<{ inviteUrl: string }>(`/api/boards/${boardId}/members`, { email: 'alt@example.com', role: 'viewer' });
    await db.update(schema.invitation).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(schema.invitation.email, 'alt@example.com'));
    const token = new URL(inv.data.inviteUrl).searchParams.get('token')!;
    expect((await client(app).get(`/api/invitations/${token}`)).status).toBe(404);
  });

  it('R01: Bestehendes, unbestätigtes Konto braucht den Link; fremdes Konto kann ihn nicht nutzen', async () => {
    const victim = await createUser('konto@example.com', { verified: false });
    const other = await createUser('anders@example.com');
    const o = client(app, owner.cookie);
    const inv = await o.post<{ status: string; inviteUrl: string }>(`/api/boards/${boardId}/members`, { email: 'konto@example.com', role: 'editor' });
    expect(inv.data.status).toBe('invited');
    const token = new URL(inv.data.inviteUrl).searchParams.get('token')!;
    expect((await client(app, other.cookie).post(`/api/invitations/${token}/accept`)).status).toBe(403);
    expect((await client(app, victim.cookie).get(`/api/boards/${boardId}`)).status).toBe(404);
    expect((await client(app, victim.cookie).post(`/api/invitations/${token}/accept`)).status).toBe(200);
    expect((await client(app, victim.cookie).get(`/api/boards/${boardId}`)).status).toBe(200);
  });

  it('R08: Einladungsformular stuft bestehende Mitglieder nicht um – auch nicht den letzten Besitzer', async () => {
    const o = client(app, owner.cookie);
    const res = await o.post(`/api/boards/${boardId}/members`, { email: 'owner@example.com', role: 'viewer' });
    expect(res.status).toBe(409);
    const snap = await o.get<{ members: { id: string; role: string }[] }>(`/api/boards/${boardId}`);
    expect(snap.data.members.find((m) => m.id === owner.id)?.role).toBe('owner');
  });

  it('R08: Zwei gleichzeitige Herabstufungen lassen mindestens einen Besitzer übrig', async () => {
    const second = await createUser('zweiter@example.com');
    const o = client(app, owner.cookie);
    await o.post(`/api/boards/${boardId}/members`, { email: 'zweiter@example.com', role: 'owner' });
    const s = client(app, second.cookie);
    const results = await Promise.all([
      o.patch(`/api/boards/${boardId}/members/${owner.id}`, { role: 'editor' }),
      s.patch(`/api/boards/${boardId}/members/${second.id}`, { role: 'editor' }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const { db, schema } = await import('../src/db/index.js');
    const { and, eq } = await import('drizzle-orm');
    const owners = await db
      .select()
      .from(schema.boardAccess)
      .where(and(eq(schema.boardAccess.boardId, boardId), eq(schema.boardAccess.role, 'owner')));
    expect(owners.length).toBe(1);
  });

  it('R09: Nach dem Entfernen liefern alte Benachrichtigungen keine neuen Titel', async () => {
    const o = client(app, owner.cookie);
    const own = await o.post<{ id: string }>('/api/boards', { title: 'R09' });
    const boardId = own.data.id;
    const member = await createUser('mitglied@example.com');
    await o.post(`/api/boards/${boardId}/members`, { email: 'mitglied@example.com', role: 'editor' });
    const snap = await o.get<{ columns: { id: string }[] }>(`/api/boards/${boardId}`);
    const card = await o.post<{ id: string }>(`/api/boards/${boardId}/cards`, { columnId: snap.data.columns[0]!.id, title: 'Geheim alt' });
    await o.put(`/api/cards/${card.data.id}/assignees`, { ids: [member.id] });
    const m = client(app, member.cookie);
    const before = await m.get<{ notifications: { cardTitle: string | null }[] }>('/api/notifications');
    expect(before.data.notifications.some((n) => n.cardTitle === 'Geheim alt')).toBe(true);

    await o.del(`/api/boards/${boardId}/members/${member.id}`);
    const cardNow = await o.get<{ version: number }>(`/api/cards/${card.data.id}`);
    await o.patch(`/api/cards/${card.data.id}`, { title: 'Geheim neu', version: cardNow.data.version });
    const after = await m.get<{ notifications: { cardTitle: string | null; boardId: string | null }[] }>('/api/notifications');
    expect(after.data.notifications.some((n) => n.boardId === boardId)).toBe(false);
    expect(JSON.stringify(after.data)).not.toContain('Geheim neu');
  });
});

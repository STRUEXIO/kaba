import { beforeAll, expect, it } from 'vitest';
import { client, cookieFrom, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

type App = Awaited<ReturnType<typeof makeApp>>;
type Link = { id: string; url: string; role: string; memberCount: number };
type Snap = {
  columns: { id: string }[];
  members: { id: string; name: string; email: string; role: string; guest?: boolean }[];
  invitations: unknown[];
};

dbDescribe('Gastzugang', () => {
  let app: App;
  let owner: Awaited<ReturnType<typeof createUser>>;
  let o: ReturnType<typeof client>;
  let boardId: string;
  let colId: string;
  const tokenOf = (l: Link) => new URL(l.url).pathname.split('/').pop()!;
  const join = async (token: string, name: string, cookie?: string) => {
    const res = await client(app, cookie).raw('POST', `/api/share/${token}/join`, { name });
    return { status: res.status, cookie: cookieFrom(res), data: (await res.json()) as { boardId?: string; error?: string } };
  };

  beforeAll(async () => {
    await resetDatabase();
    app = await makeApp();
    owner = await createUser('owner@example.com', { first: true, name: 'Owner' });
    o = client(app, owner.cookie);
    boardId = (await o.post<{ id: string }>('/api/boards', { title: 'Messe' })).data.id;
    colId = (await o.get<Snap>(`/api/boards/${boardId}`)).data.columns[0]!.id;
    // eine offene Einladung, die Gäste nicht sehen dürfen
    await o.post(`/api/boards/${boardId}/members`, { email: 'extern@example.com', role: 'viewer' });
  });

  it('Bearbeiten-Link: Gast mit Namen kann Karten anlegen, sieht aber keine Adressen', async () => {
    const l = (await o.post<Link>(`/api/boards/${boardId}/share-links`, { name: 'Agentur', role: 'editor', expiresInDays: null })).data;
    expect(l.url).toMatch(/\/g\/kgst_/);
    const token = tokenOf(l);

    const preview = await client(app).get<{ boardTitle: string; role: string; me: null; member: boolean }>(`/api/share/${token}`);
    expect(preview.data).toMatchObject({ boardTitle: 'Messe', role: 'editor', me: null, member: false });

    expect((await join(token, '')).status).toBe(400);
    const j = await join(token, 'Anna Agentur');
    expect(j.status).toBe(200);
    expect(j.data.boardId).toBe(boardId);
    const g = client(app, j.cookie);

    const me = await g.get<{ name: string; isGuest: boolean; email: string }>('/api/me');
    expect(me.data).toMatchObject({ name: 'Anna Agentur', isGuest: true, email: '' });
    expect((await g.get<{ id: string }[]>('/api/boards')).data.map((b) => b.id)).toEqual([boardId]);
    const card = await g.post<{ id: string }>(`/api/boards/${boardId}/cards`, { columnId: colId, title: 'Vom Gast' });
    expect(card.status).toBe(201);

    const snap = (await g.get<Snap>(`/api/boards/${boardId}`)).data;
    expect(snap.members.every((m) => m.email === '')).toBe(true);
    expect(snap.invitations).toEqual([]);
    expect(snap.members.find((m) => m.name === 'Anna Agentur')).toMatchObject({ guest: true, role: 'editor' });
    // Besitzer sieht Adressen der Konten weiterhin, aber keine Platzhalter der Gäste
    const os = (await o.get<Snap>(`/api/boards/${boardId}`)).data;
    expect(os.members.find((m) => m.id === owner.id)!.email).toBe('owner@example.com');
    expect(os.members.find((m) => m.guest)!.email).toBe('');
    expect(os.invitations).toHaveLength(1);

    // Grenzen für Gäste
    expect((await g.post('/api/boards', { title: 'Eigenes' })).status).toBe(403);
    expect((await g.post('/api/me/tokens', { name: 'x', scope: 'read', expiresInDays: null })).status).toBe(403);
    expect((await g.post('/api/me/feeds', { boardId })).status).toBe(403);
    expect((await g.post(`/api/boards/${boardId}/save-as-template`, { name: 'x', includeCards: false, shared: false })).status).toBe(403);
    expect((await g.get(`/api/boards/${boardId}/share-links`)).status).toBe(403);
    // nie Besitzer
    const guestId = snap.members.find((m) => m.guest)!.id;
    expect((await o.patch(`/api/boards/${boardId}/members/${guestId}`, { role: 'owner' })).status).toBe(400);
    // Zweites Öffnen mit derselben Sitzung legt keinen neuen Gast an
    expect((await join(token, 'Anna Agentur', j.cookie)).status).toBe(200);
    expect((await o.get<Link[]>(`/api/boards/${boardId}/share-links`)).data[0]!.memberCount).toBe(1);
  });

  it('Lese-Link: ohne Namen als „Gast“, keine Änderungen; Rolle folgt dem Link', async () => {
    const l = (await o.post<Link>(`/api/boards/${boardId}/share-links`, { name: 'Öffentlich', role: 'viewer', expiresInDays: 30 })).data;
    const j = await join(tokenOf(l), '');
    expect(j.status).toBe(200);
    const g = client(app, j.cookie);
    expect((await g.get<{ name: string }>('/api/me')).data.name).toBe('Gast');
    expect((await g.post(`/api/boards/${boardId}/cards`, { columnId: colId, title: 'Nein' })).status).toBe(403);
    await o.patch(`/api/share-links/${l.id}`, { role: 'commenter' });
    const snap = (await o.get<Snap>(`/api/boards/${boardId}`)).data;
    expect(snap.members.filter((m) => m.guest && m.name === 'Gast').map((m) => m.role)).toEqual(['commenter']);
  });

  it('Mit Konto angemeldet: tritt als normales Mitglied bei', async () => {
    const l = (await o.post<Link>(`/api/boards/${boardId}/share-links`, { name: 'Partner', role: 'commenter', expiresInDays: null })).data;
    const partner = await createUser('partner@example.com', { name: 'Partner' });
    const preview = await client(app, partner.cookie).get<{ me: { isGuest: boolean } }>(`/api/share/${tokenOf(l)}`);
    expect(preview.data.me).toMatchObject({ isGuest: false });
    expect((await join(tokenOf(l), '', partner.cookie)).status).toBe(200);
    const snap = (await o.get<Snap>(`/api/boards/${boardId}`)).data;
    expect(snap.members.find((m) => m.id === partner.id)).toMatchObject({ role: 'commenter', email: 'partner@example.com' });
    // Bestehende Rollen werden nie herabgestuft
    const ownerJoin = await join(tokenOf(l), '', owner.cookie);
    expect(ownerJoin.status).toBe(200);
    expect((await o.get<Snap>(`/api/boards/${boardId}`)).data.members.find((m) => m.id === owner.id)!.role).toBe('owner');
  });

  it('Widerruf: Gäste verlieren Board und Sitzung', async () => {
    const l = (await o.post<Link>(`/api/boards/${boardId}/share-links`, { name: 'Kurz', role: 'editor', expiresInDays: null })).data;
    const j = await join(tokenOf(l), 'Bert');
    const g = client(app, j.cookie);
    expect((await g.get(`/api/boards/${boardId}`)).status).toBe(200);
    expect((await o.del(`/api/share-links/${l.id}`)).status).toBe(204);
    expect((await g.get('/api/me')).status).toBe(401);
    expect((await join(tokenOf(l), 'Bert')).status).toBe(404);
    expect((await o.get<Snap>(`/api/boards/${boardId}`)).data.members.some((m) => m.name === 'Bert')).toBe(false);
  });

  it('Ablauf: Beitritt abgelehnt, Beigetretene verlieren den Zugriff', async () => {
    const { db, schema } = await import('../src/db/index.js');
    const { eq } = await import('drizzle-orm');
    const { expireShareLinks } = await import('../src/routes/share.js');
    const l = (await o.post<Link>(`/api/boards/${boardId}/share-links`, { name: 'Ablauf', role: 'editor', expiresInDays: 1 })).data;
    const j = await join(tokenOf(l), 'Carla');
    await db.update(schema.shareLink).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(schema.shareLink.id, l.id));
    expect((await join(tokenOf(l), 'Dora')).status).toBe(410);
    await expireShareLinks();
    expect((await client(app, j.cookie).get('/api/me')).status).toBe(401);
    // Verlängern macht den Link wieder nutzbar
    await o.patch(`/api/share-links/${l.id}`, { expiresInDays: 7 });
    expect((await join(tokenOf(l), 'Dora')).status).toBe(200);
  });

  it('Gast meldet sich mit Konto an: Board kommt mit', async () => {
    const l = (await o.post<Link>(`/api/boards/${boardId}/share-links`, { name: 'Wechsel', role: 'editor', expiresInDays: null })).data;
    const j = await join(tokenOf(l), 'Erik');
    const erik = await createUser('erik@example.com', { name: 'Erik' });
    // eigenes Konto ohne Board
    expect((await client(app, erik.cookie).get<unknown[]>('/api/boards')).data).toEqual([]);
    const res = await client(app, j.cookie).raw('POST', '/api/auth/sign-in/email', { email: 'erik@example.com', password: 'geheim1234' });
    expect(res.status).toBe(200);
    expect((await client(app, erik.cookie).get<{ id: string }[]>('/api/boards')).data.map((b) => b.id)).toEqual([boardId]);
  });

  it('Gäste entstehen nur über Gastlinks', async () => {
    expect((await client(app).raw('POST', '/api/auth/sign-in/anonymous', {})).status).toBe(404);
    const { auth } = await import('../src/auth.js');
    await expect(auth.api.signInAnonymous({ headers: new Headers() })).rejects.toThrow();
    expect((await client(app).get('/api/share/kgst_gibtesnichtgibtesnicht1234')).status).toBe(404);
  });

  it('Admin-Liste zeigt keine Gäste; keine Mails an Gäste', async () => {
    const users = await o.get<{ email: string }[]>('/api/admin/users');
    expect(users.data.every((u) => !u.email.endsWith('.invalid'))).toBe(true);
    const { enqueueMail } = await import('../src/mail.js');
    const { db, schema } = await import('../src/db/index.js');
    const before = (await db.select().from(schema.mailOutbox)).length;
    await enqueueMail(db, { to: 'temp-x@gast.kaba.invalid', subject: 's', html: '', text: '' } as never);
    expect((await db.select().from(schema.mailOutbox)).length).toBe(before);
  });
});

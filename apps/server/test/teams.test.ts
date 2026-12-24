import { beforeAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

type Team = { id: string; name: string; myRole: string; memberCount: number };
type B = { id: string; teamId?: string | null; teamName?: string | null; role?: string };
type Detail = { team: Team; members: { id: string; role: string; groupIds: string[] }[]; groups: { id: string; name: string; memberIds: string[] }[]; invitations: unknown[]; blocks: { userId: string }[] };

dbDescribe('Teams, Gruppen und Freigaben (Paket 1)', () => {
  let o: ReturnType<typeof client>;
  let a: ReturnType<typeof client>;
  let m: ReturnType<typeof client>;
  let x: ReturnType<typeof client>;
  let ids: Record<string, string>;
  let teamId: string;
  let schemaMod: typeof import('../src/db/index.js');

  const role = async (boardId: string, userId: string) => {
    const { db, schema } = schemaMod;
    const [r] = await db
      .select({ role: schema.boardAccess.role })
      .from(schema.boardAccess)
      .where(and(eq(schema.boardAccess.boardId, boardId), eq(schema.boardAccess.userId, userId)));
    return r?.role ?? null;
  };

  beforeAll(async () => {
    await resetDatabase();
    const app = await makeApp();
    schemaMod = await import('../src/db/index.js');
    const owner = await createUser('owner@example.com', { first: true, name: 'Olga' });
    const admin = await createUser('admin@example.com', { name: 'Ada' });
    const member = await createUser('member@example.com', { name: 'Max' });
    const ext = await createUser('ext@example.com', { name: 'Xaver' });
    ids = { o: owner.id, a: admin.id, m: member.id, x: ext.id };
    o = client(app, owner.cookie);
    a = client(app, admin.cookie);
    m = client(app, member.cookie);
    x = client(app, ext.cookie);
  });

  it('Team anlegen: anlegende Person ist Besitzer', async () => {
    const r = await o.post<Team>('/api/teams', { name: 'Agentur' });
    expect(r.status).toBe(201);
    expect(r.data.myRole).toBe('owner');
    teamId = r.data.id;
    expect((await a.get(`/api/teams/${teamId}`)).status).toBe(404);
  });

  it('Mitglieder aufnehmen; Administratoren ernennen keine Besitzer', async () => {
    expect((await o.post(`/api/teams/${teamId}/invitations`, { email: 'admin@example.com', role: 'admin', direct: true })).data).toEqual({ status: 'added' });
    expect((await a.post(`/api/teams/${teamId}/invitations`, { email: 'member@example.com', role: 'owner', direct: true })).status).toBe(403);
    expect((await a.post(`/api/teams/${teamId}/invitations`, { email: 'member@example.com', direct: true })).data).toEqual({ status: 'added' });
    expect((await a.patch(`/api/teams/${teamId}/members/${ids.o}`, { role: 'member' })).status).toBe(403);
    expect((await a.patch(`/api/teams/${teamId}/members/${ids.a}`, { role: 'owner' })).status).toBe(403);
    const d = (await m.get<Detail>(`/api/teams/${teamId}`)).data;
    expect(d.members.map((x) => x.role).sort()).toEqual(['admin', 'member', 'owner']);
    expect(d.invitations).toEqual([]);
  });

  it('A01: Teambeitritt öffnet keine Boards', async () => {
    const b = (await o.post<B>('/api/boards', { title: 'Vertraulich', teamId })).data;
    expect(b.teamId).toBe(teamId);
    expect((await m.get(`/api/boards/${b.id}`)).status).toBe(404);
    expect((await m.get<B[]>('/api/boards')).data.some((x) => x.id === b.id)).toBe(false);
    // Fremde können kein Board in einem fremden Team anlegen
    expect((await x.post('/api/boards', { title: 'Fremd', teamId })).status).toBe(404);
    ids.secret = b.id;
  });

  it('A03: Besitzer nur für Teammitglieder; externe Gäste höchstens Bearbeiter', async () => {
    const b = ids.secret!;
    expect((await o.post(`/api/boards/${b}/members`, { email: 'ext@example.com', role: 'owner' })).status).toBe(400);
    expect((await o.post(`/api/boards/${b}/members`, { email: 'ext@example.com', role: 'editor' })).status).toBe(200);
    const snap = (await o.get<{ members: { id: string; external?: boolean }[] }>(`/api/boards/${b}`)).data;
    expect(snap.members.find((u) => u.id === ids.x)?.external).toBe(true);
    expect(snap.members.find((u) => u.id === ids.o)?.external).toBe(false);
    // Externe sehen den Teamnamen nicht
    expect((await x.get<B[]>('/api/boards')).data.find((y) => y.id === b)?.teamName).toBeNull();
    expect((await o.get<B[]>('/api/boards')).data.find((y) => y.id === b)?.teamName).toBe('Agentur');
  });

  it('A02: mehrere Quellen – höchste gültige zählt, Entfernen einer Quelle lässt andere bestehen', async () => {
    const { db, schema } = schemaMod;
    const b = ids.secret!;
    const [g1] = await db.insert(schema.teamGroup).values({ teamId, name: 'Gestaltung' }).returning();
    const [g2] = await db.insert(schema.teamGroup).values({ teamId, name: 'Entwicklung' }).returning();
    await db.insert(schema.groupMember).values([{ groupId: g1!.id, userId: ids.m! }, { groupId: g2!.id, userId: ids.m! }]);
    await o.post(`/api/boards/${b}/members`, { email: 'member@example.com', role: 'viewer' });
    expect(await role(b, ids.m!)).toBe('viewer');
    await db.insert(schema.boardGrant).values({ boardId: b, source: 'group', role: 'editor', groupId: g1!.id });
    await db.insert(schema.boardGrant).values({ boardId: b, source: 'group', role: 'editor', groupId: g2!.id });
    expect(await role(b, ids.m!)).toBe('editor');
    // Direkte Freigabe entfernen: weiterhin Bearbeiter über die Gruppen, die Antwort nennt sie
    const r = await o.del<{ remaining: { source: string; via: { name: string } | null }[] }>(`/api/boards/${b}/members/${ids.m}`);
    expect(r.data.remaining.map((s) => s.via?.name).sort()).toEqual(['Entwicklung', 'Gestaltung']);
    expect(await role(b, ids.m!)).toBe('editor');
    // Eine Gruppe löschen: die andere bleibt
    expect((await a.del(`/api/groups/${g1!.id}`)).status).toBe(204);
    expect(await role(b, ids.m!)).toBe('editor');
    // Aus der letzten Gruppe entfernen: kein Zugriff mehr
    expect((await a.put(`/api/groups/${g2!.id}/members`, { userIds: [] })).status).toBe(200);
    expect(await role(b, ids.m!)).toBeNull();
    // Gruppen eines fremden Teams wirken nicht, auch wenn jemand sie direkt einträgt
    const other = (await x.post<Team>('/api/teams', { name: 'Fremdteam' })).data;
    const [fg] = await db.insert(schema.teamGroup).values({ teamId: other.id, name: 'Fremd' }).returning();
    await db.insert(schema.groupMember).values({ groupId: fg!.id, userId: ids.x! });
    await db.insert(schema.boardGrant).values({ boardId: b, source: 'group', role: 'editor', groupId: fg!.id });
    expect(await role(b, ids.x!)).toBe('editor'); // nur seine direkte Freigabe
    await o.patch(`/api/boards/${b}/members/${ids.x}`, { role: 'viewer' });
    expect(await role(b, ids.x!)).toBe('viewer');
  });

  it('Gruppen: eindeutige Namen, nur Teammitglieder, Sichtbarkeit nach Rolle', async () => {
    const g = (await a.post<{ id: string }>(`/api/teams/${teamId}/groups`, { name: 'Projektleitung' })).data;
    expect((await a.post(`/api/teams/${teamId}/groups`, { name: ' projektleitung ' })).status).toBe(409);
    expect((await a.put(`/api/groups/${g.id}/members`, { userIds: [ids.x] })).status).toBe(400);
    expect((await m.post(`/api/teams/${teamId}/groups`, { name: 'Neu' })).status).toBe(403);
    await a.put(`/api/groups/${g.id}/members`, { userIds: [ids.a] });
    // Mitglied ohne Gruppe sieht die Gruppe nicht, der Administrator schon
    expect((await m.get<Detail>(`/api/teams/${teamId}`)).data.groups.some((x) => x.id === g.id)).toBe(false);
    expect((await a.get<Detail>(`/api/teams/${teamId}`)).data.groups.some((x) => x.id === g.id)).toBe(true);
  });

  it('A05: letzter Besitzer und allein besessene Boards bleiben geschützt', async () => {
    expect((await o.patch(`/api/teams/${teamId}/members/${ids.o}`, { role: 'admin' })).status).toBe(409);
    expect((await o.del(`/api/teams/${teamId}/members/${ids.o}`)).status).toBe(409);
    // Neuen Besitzer ernennen, dann darf Olga gehen – aber nicht, solange sie das Board allein besitzt
    await o.patch(`/api/teams/${teamId}/members/${ids.a}`, { role: 'owner' });
    const r = await o.del<{ error: string }>(`/api/teams/${teamId}/members/${ids.o}`);
    expect(r.status).toBe(409);
    expect(r.data.error).toMatch(/alleiniger Besitzer von 1 Board/);
  });

  it('A04: Entfernen mit Sperre beendet Zugriff; alter Link hebt die Sperre nicht auf', async () => {
    const b = ids.secret!;
    await o.post(`/api/boards/${b}/members`, { email: 'member@example.com', role: 'editor' });
    expect(await role(b, ids.m!)).toBe('editor');
    const lr = await o.post<{ url: string }>(`/api/boards/${b}/share-links`, { name: 'Alle', role: 'editor', expiresInDays: null });
    const link = lr.data;
    expect((await a.del(`/api/teams/${teamId}/members/${ids.m}`, { block: true })).status).toBe(204);
    expect(await role(b, ids.m!)).toBeNull();
    const token = link.url.split('/g/')[1]!;
    expect((await m.post(`/api/share/${token}/join`, {})).status).toBe(403);
    expect(await role(b, ids.m!)).toBeNull();
    // Auch eine direkte Freigabe wirkt während der Sperre nicht
    const { db, schema } = schemaMod;
    await db.insert(schema.boardGrant).values({ boardId: b, source: 'user', role: 'viewer', userId: ids.m! });
    expect(await role(b, ids.m!)).toBeNull();
    // Wiederaufnahme nur mit ausdrücklicher Aufhebung
    expect((await a.post(`/api/teams/${teamId}/invitations`, { email: 'member@example.com', direct: true })).status).toBe(409);
    expect((await a.post(`/api/teams/${teamId}/invitations`, { email: 'member@example.com', unblock: true, direct: true })).data).toEqual({ status: 'added' });
    // Alte Freigaben kommen dadurch nicht automatisch zurück, nur die eben eingetragene
    expect(await role(b, ids.m!)).toBe('viewer');
  });

  it('Bestand übernehmen: nur Besitzer, Mitbesitzer müssen im Team sein, Rechte bleiben gleich', async () => {
    const legacy = (await m.post<B>('/api/boards', { title: 'Alt' })).data;
    expect(legacy.teamId).toBeNull();
    await m.post(`/api/boards/${legacy.id}/members`, { email: 'ext@example.com', role: 'owner' });
    const r = await m.post<{ error: string }>(`/api/teams/${teamId}/adopt`, { boardIds: [legacy.id] });
    expect(r.status).toBe(409);
    expect(r.data.error).toMatch(/Xaver/);
    await m.patch(`/api/boards/${legacy.id}/members/${ids.x}`, { role: 'editor' });
    expect((await x.post(`/api/teams/${teamId}/adopt`, { boardIds: [legacy.id] })).status).toBe(404);
    const ok = await m.post<{ adopted: string[] }>(`/api/teams/${teamId}/adopt`, { boardIds: [legacy.id] });
    expect(ok.data.adopted).toEqual([legacy.id]);
    expect(await role(legacy.id, ids.x!)).toBe('editor');
    expect(await role(legacy.id, ids.m!)).toBe('owner');
  });

  it('Migration durch die Instanzverwaltung: Besitzer werden Teammitglieder, Rechte unverändert', async () => {
    const solo = (await x.post<B>('/api/boards', { title: 'Xavers Board' })).data;
    await x.post(`/api/boards/${solo.id}/members`, { email: 'owner@example.com', role: 'commenter' });
    const plan = (await o.get<{ boards: { id: string; owners: { id: string }[] }[] }>('/api/admin/teams/plan')).data;
    expect(plan.boards.find((b) => b.id === solo.id)?.owners.map((u) => u.id)).toEqual([ids.x]);
    expect((await a.get('/api/admin/teams/plan')).status).toBe(403);
    const before = [await role(solo.id, ids.x!), await role(solo.id, ids.o!)];
    const r = await o.post<{ boards: number; membersAdded: number }>(`/api/admin/teams/${teamId}/adopt`, { boardIds: [solo.id] });
    expect(r.data).toEqual({ boards: 1, membersAdded: 1 });
    expect([await role(solo.id, ids.x!), await role(solo.id, ids.o!)]).toEqual(before);
    expect((await x.get<Detail>(`/api/teams/${teamId}`)).data.members.find((u) => u.id === ids.x)?.role).toBe('member');
  });

  it('Protokoll hält Verwaltungsänderungen fest (nur für Administratoren)', async () => {
    const p = (await a.get<{ entries: { action: string; summary: string }[] }>(`/api/teams/${teamId}/protocol`)).data.entries;
    const actions = p.map((e) => e.action);
    for (const k of ['team.create', 'member.add', 'member.role', 'member.remove', 'member.unblock', 'group.create', 'group.delete', 'board.adopt']) expect(actions).toContain(k);
    expect((await x.get(`/api/teams/${teamId}/protocol`)).status).toBe(403);
  });
});

describe('Rollen-Hilfen', () => {
  it('teamRoleAtLeast', async () => {
    const { teamRoleAtLeast } = await import('@kaba/shared');
    expect(teamRoleAtLeast('admin', 'member')).toBe(true);
    expect(teamRoleAtLeast('member', 'admin')).toBe(false);
    expect(teamRoleAtLeast(null, 'member')).toBe(false);
  });
});

import { beforeAll, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

type Sharing = {
  teamId: string | null;
  people: { id: string; direct: string | null; effective: string | null; external: boolean; links: { id: string }[] }[];
  groups: { id: string; role: string; memberCount: number }[];
  candidates: { kind: string; id: string }[];
};
type Access = { id: string; role: string; sources: { source: string; role: string; via: { name: string } | null }[] }[];

dbDescribe('Freigaben mit Gruppen, Erklärung, Übergabe und Notfall (Paket 2)', () => {
  let o: ReturnType<typeof client>;
  let a: ReturnType<typeof client>;
  let m: ReturnType<typeof client>;
  let x: ReturnType<typeof client>;
  let ids: Record<string, string>;
  let teamId: string;
  let otherTeamGroup: string;
  let board: string;
  let gDesign: string;
  let gDev: string;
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
    teamId = (await o.post<{ id: string }>('/api/teams', { name: 'Agentur' })).data.id;
    await o.post(`/api/teams/${teamId}/invitations`, { email: 'admin@example.com', role: 'admin', direct: true });
    await o.post(`/api/teams/${teamId}/invitations`, { email: 'member@example.com', direct: true });
    gDesign = (await a.post<{ id: string }>(`/api/teams/${teamId}/groups`, { name: 'Gestaltung' })).data.id;
    gDev = (await a.post<{ id: string }>(`/api/teams/${teamId}/groups`, { name: 'Entwicklung' })).data.id;
    await a.put(`/api/groups/${gDesign}/members`, { userIds: [ids.m] });
    await a.put(`/api/groups/${gDev}/members`, { userIds: [ids.m] });
    const other = (await x.post<{ id: string }>('/api/teams', { name: 'Fremd' })).data.id;
    otherTeamGroup = (await x.post<{ id: string }>(`/api/teams/${other}/groups`, { name: 'Fremdgruppe' })).data.id;
    board = (await o.post<{ id: string }>('/api/boards', { title: 'Website', teamId })).data.id;
  });

  it('Gruppenfreigabe: höchstens Bearbeiter, nur Gruppen des eigenen Teams', async () => {
    expect((await o.put(`/api/boards/${board}/groups/${gDesign}`, { role: 'owner' })).status).toBe(400);
    expect((await o.put(`/api/boards/${board}/groups/${otherTeamGroup}`, { role: 'viewer' })).status).toBe(404);
    expect((await m.put(`/api/boards/${board}/groups/${gDesign}`, { role: 'editor' })).status).toBe(404);
    expect((await o.put(`/api/boards/${board}/groups/${gDesign}`, { role: 'editor' })).status).toBe(200);
    expect(await role(board, ids.m!)).toBe('editor');
    const s = (await o.get<Sharing>(`/api/boards/${board}/sharing`)).data;
    expect(s.groups).toEqual([expect.objectContaining({ id: gDesign, role: 'editor', memberCount: 1 })]);
    // Kandidaten: die andere Gruppe und Teammitglieder ohne persönliche Freigabe
    expect(s.candidates.map((c) => c.id).sort()).toEqual([gDev, ids.a, ids.m].sort());
  });

  it('A02: direkt + zwei Gruppen + Link; jede Quelle einzeln entfernen', async () => {
    await o.post(`/api/boards/${board}/members`, { email: 'member@example.com', role: 'viewer' });
    await o.put(`/api/boards/${board}/groups/${gDev}`, { role: 'commenter' });
    const link = (await o.post<{ id: string; url: string }>(`/api/boards/${board}/share-links`, { name: 'Kunde', role: 'commenter', expiresInDays: null })).data;
    await m.post(`/api/share/${link.url.split('/g/')[1]}/join`, {});
    let acc = (await o.get<Access>(`/api/boards/${board}/access`)).data.find((e) => e.id === ids.m)!;
    expect(acc.role).toBe('editor');
    // Angemeldete Mitglieder treten über einen Link nicht zusätzlich bei (sie haben schon Zugriff)
    expect(acc.sources.map((s) => `${s.source}:${s.role}:${s.via?.name ?? ''}`).sort()).toEqual(['group:commenter:Entwicklung', 'group:editor:Gestaltung', 'user:viewer:']);
    const sh = (await o.get<Sharing>(`/api/boards/${board}/sharing`)).data.people.find((p) => p.id === ids.m)!;
    expect(sh).toMatchObject({ direct: 'viewer', effective: 'editor', external: false });

    // Herabstufen der persönlichen Freigabe: Gruppe gibt weiter mehr – die Antwort sagt es (U03)
    const r = await o.patch<{ effectiveRole: string; sources: unknown[] }>(`/api/boards/${board}/members/${ids.m}`, { role: 'viewer' });
    expect(r.data.effectiveRole).toBe('editor');

    // Gestaltung entfernen → Entwicklung (Kommentierer) bleibt
    await o.del(`/api/boards/${board}/groups/${gDesign}`);
    expect(await role(board, ids.m!)).toBe('commenter');
    // Entwicklung entfernen → direkte Betrachter-Freigabe bleibt
    await o.del(`/api/boards/${board}/groups/${gDev}`);
    expect(await role(board, ids.m!)).toBe('viewer');
    // persönliche Freigabe entfernen → kein Zugriff
    const d = await o.del<{ remaining: unknown[] }>(`/api/boards/${board}/members/${ids.m}`);
    expect(d.data.remaining).toEqual([]);
    expect(await role(board, ids.m!)).toBeNull();
  });

  it('Gruppenmitglieder ändern wirkt sofort; Boardliste der Gruppe zeigt nur Sichtbares', async () => {
    await o.put(`/api/boards/${board}/groups/${gDesign}`, { role: 'editor' });
    const hidden = (await m.post<{ id: string }>('/api/boards', { title: 'Privat von Max', teamId })).data.id;
    await m.put(`/api/boards/${hidden}/groups/${gDesign}`, { role: 'viewer' });
    const gb = (await a.get<{ boards: { title: string }[]; hidden: boolean }>(`/api/groups/${gDesign}/boards`)).data;
    expect(gb.boards).toEqual([]);
    expect(gb.hidden).toBe(true);
    const go = (await o.get<{ boards: { title: string }[]; hidden: boolean }>(`/api/groups/${gDesign}/boards`)).status;
    expect(go).toBe(200);
    await a.put(`/api/groups/${gDesign}/members`, { userIds: [ids.m, ids.a] });
    expect(await role(board, ids.a!)).toBe('editor');
    const ga = (await a.get<{ boards: { title: string }[]; hidden: boolean }>(`/api/groups/${gDesign}/boards`)).data;
    expect(ga.boards.map((b) => b.title).sort()).toEqual(['Privat von Max', 'Website']);
    expect(ga.hidden).toBe(false);
    await a.put(`/api/groups/${gDesign}/members`, { userIds: [ids.m] });
    expect(await role(board, ids.a!)).toBeNull();
  });

  it('L02: Wer den Zugriff verliert, gibt offene Zuständigkeiten ab; Besitzer werden informiert', async () => {
    const snap = (await o.get<{ columns: { id: string }[] }>(`/api/boards/${board}`)).data;
    const card = (await o.post<{ id: string }>(`/api/boards/${board}/cards`, { columnId: snap.columns[0]!.id, title: 'Entwurf' })).data.id;
    await o.put(`/api/cards/${card}/assignees`, { ids: [ids.m] });
    await o.patch(`/api/cards/${card}`, { ownerId: ids.m });
    // Die Teamverwaltung nimmt Max aus der Gruppe → kein Zugriff mehr
    await a.put(`/api/groups/${gDesign}/members`, { userIds: [] });
    expect(await role(board, ids.m!)).toBeNull();
    const c = (await o.get<{ assigneeIds: string[]; ownerId: string | null }>(`/api/cards/${card}`)).data;
    expect(c.assigneeIds).toEqual([]);
    expect(c.ownerId).toBeNull();
    const { db, schema } = schemaMod;
    const n = await db.select().from(schema.notification).where(and(eq(schema.notification.userId, ids.o!), eq(schema.notification.boardId, board)));
    expect(n.some((x) => x.text?.startsWith('Neu zu vergeben'))).toBe(true);
    await a.put(`/api/groups/${gDesign}/members`, { userIds: [ids.m] });
    await o.del(`/api/boards/${board}/groups/${gDesign}`);
  });

  it('Besitz übergeben: Zielperson wird Besitzer, eigene Rolle sinkt in derselben Aktion', async () => {
    expect((await o.post(`/api/boards/${board}/transfer`, { userId: ids.x, myRole: 'editor' })).status).toBe(400);
    expect((await o.post(`/api/boards/${board}/transfer`, { userId: ids.a, myRole: 'editor' })).status).toBe(200);
    expect(await role(board, ids.a!)).toBe('owner');
    expect(await role(board, ids.o!)).toBe('editor');
    expect((await o.put(`/api/boards/${board}/groups/${gDesign}`, { role: 'viewer' })).status).toBe(403);
    await a.patch(`/api/boards/${board}/members/${ids.o}`, { role: 'owner' });
  });

  it('Externe: Liste für die Verwaltung und „Teamzugriff entziehen“ mit Sperre', async () => {
    await o.post(`/api/boards/${board}/members`, { email: 'ext@example.com', role: 'commenter' });
    const ex = (await a.get<{ id: string; boardCount: number }[]>(`/api/teams/${teamId}/externals`)).data;
    expect(ex).toEqual([expect.objectContaining({ id: ids.x, boardCount: 1 })]);
    expect((await m.get(`/api/teams/${teamId}/externals`)).status).toBe(403);
    expect((await a.post(`/api/teams/${teamId}/externals/${ids.m}/revoke`, {})).status).toBe(400);
    expect((await a.post(`/api/teams/${teamId}/externals/${ids.x}/revoke`, { block: true })).status).toBe(204);
    expect(await role(board, ids.x!)).toBeNull();
    // Gesperrt: auch eine erneute Freigabe wirkt nicht
    await o.post(`/api/boards/${board}/members`, { email: 'ext@example.com', role: 'viewer' });
    expect(await role(board, ids.x!)).toBeNull();
  });

  it('A05: Notfallsperre auch für alleinige Besitzer; Board bleibt lesbar, aber gesperrt, bis wiederhergestellt', async () => {
    const own = (await m.post<{ id: string; columns?: unknown }>('/api/boards', { title: 'Max allein', teamId })).data.id;
    await m.post(`/api/boards/${own}/members`, { email: 'admin@example.com', role: 'editor' });
    // Normales Entfernen scheitert, die Antwort nennt das Board nur Berechtigten
    const r = await a.del<{ details: { boards: { title: string }[]; emergencyPossible: boolean } }>(`/api/teams/${teamId}/members/${ids.m}`);
    expect(r.status).toBe(409);
    expect(r.data.details.boards.map((b) => b.title)).toEqual(['Max allein']);
    expect(r.data.details.emergencyPossible).toBe(false);
    // Nur Teambesitzer dürfen im Notfall sperren
    expect((await a.post(`/api/teams/${teamId}/members/${ids.m}/emergency`, {})).status).toBe(403);
    const e = await o.post<{ ownerless: number }>(`/api/teams/${teamId}/members/${ids.m}/emergency`, { reason: 'Konto übernommen' });
    expect(e.data.ownerless).toBe(2); // „Max allein“ und „Privat von Max“
    expect(await role(own, ids.m!)).toBeNull();
    // Mitbearbeiter darf nur noch lesen
    expect(await role(own, ids.a!)).toBe('viewer');
    const snap = (await a.get<{ board: { ownerMissingSince: string | null }; columns: { id: string }[] }>(`/api/boards/${own}`)).data;
    expect(snap.board.ownerMissingSince).toBeTruthy();
    expect((await a.post(`/api/boards/${own}/cards`, { columnId: snap.columns[0]!.id, title: 'x' })).status).toBe(403);
    // Wiederherstellung
    const list = (await o.get<{ id: string; title: string; formerOwner: string }[]>(`/api/teams/${teamId}/ownerless`)).data;
    expect(list.map((b) => b.title).sort()).toEqual(['Max allein', 'Privat von Max']);
    expect(list[0]!.formerOwner).toBe('Max');
    expect((await a.get(`/api/teams/${teamId}/ownerless`)).status).toBe(403);
    expect((await o.post(`/api/teams/${teamId}/ownerless/${own}/recover`, { userId: ids.m })).status).toBe(400);
    expect((await o.post(`/api/teams/${teamId}/ownerless/${own}/recover`, { userId: ids.a })).status).toBe(200);
    expect(await role(own, ids.a!)).toBe('owner');
    expect((await a.post(`/api/boards/${own}/cards`, { columnId: snap.columns[0]!.id, title: 'wieder da' })).status).toBe(201);
    const prot = (await o.get<{ entries: { action: string }[] }>(`/api/teams/${teamId}/protocol`)).data.entries.map((p) => p.action);
    expect(prot).toEqual(expect.arrayContaining(['member.emergency', 'board.recover', 'board.transfer', 'external.revoke']));
  });
});


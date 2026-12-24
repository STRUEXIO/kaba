import { beforeAll, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

type Member = { id: string; role: string; groupIds: string[] };
type Invitation = { id: string; email: string; groupIds: string[]; invitedByName: string | null; expiresAt: string | null };
type Detail = { members: Member[]; groups: { id: string; name: string; memberIds: string[] }[]; invitations: Invitation[] };
type Entry = { action: string; category: string; summary: string; details: string[]; actorName: string | null; targetName: string | null; important: boolean };
type Page = { entries: Entry[]; nextCursor: string | null };
type Impact = { members: number; boards: { id: string; title: string; losing: string[] }[]; hiddenBoards: boolean; reminderRules: number };

dbDescribe('Teams Paket 4: Mitgliederverwaltung, Protokoll, Gruppenlöschung', () => {
  let o: ReturnType<typeof client>;
  let a: ReturnType<typeof client>;
  let n: ReturnType<typeof client>;
  let app: Awaited<ReturnType<typeof makeApp>>;
  let ids: Record<string, string>;
  let teamId: string;
  let design: string;
  let pl: string;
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
    app = await makeApp();
    schemaMod = await import('../src/db/index.js');
    const owner = await createUser('owner@example.com', { first: true, name: 'Olga' });
    const admin = await createUser('admin@example.com', { name: 'Ada' });
    const neu = await createUser('neu@example.com', { name: 'Nina', verified: false });
    const max = await createUser('max@example.com', { name: 'Max' });
    ids = { o: owner.id, a: admin.id, n: neu.id, m: max.id };
    o = client(app, owner.cookie);
    a = client(app, admin.cookie);
    n = client(app, neu.cookie);
    teamId = (await o.post<{ id: string }>('/api/teams', { name: 'Agentur' })).data.id;
    await o.post(`/api/teams/${teamId}/invitations`, { email: 'admin@example.com', role: 'admin', direct: true });
    design = (await o.post<{ id: string }>(`/api/teams/${teamId}/groups`, { name: 'Gestaltung' })).data.id;
    pl = (await o.post<{ id: string }>(`/api/teams/${teamId}/groups`, { name: 'Projektleitung' })).data.id;
  });

  it('L01: geplante Gruppen werden erst mit dem Beitritt wirksam', async () => {
    const other = (await client(app, (await createUser('fremd@example.com')).cookie).post<{ id: string }>('/api/teams', { name: 'Fremd' })).data.id;
    // fremde Gruppen-IDs werden abgewiesen (M01)
    expect((await a.post(`/api/teams/${teamId}/invitations`, { email: 'neu@example.com', groupIds: [other] })).status).toBe(400);
    const r = await a.post<{ status: string; inviteUrl: string }>(`/api/teams/${teamId}/invitations`, { email: 'neu@example.com', groupIds: [design] });
    expect(r.data.status).toBe('invited');
    let d = (await o.get<Detail>(`/api/teams/${teamId}`)).data;
    const inv = d.invitations.find((i) => i.email === 'neu@example.com')!;
    expect(inv.groupIds).toEqual([design]);
    expect(inv.invitedByName).toBe('Ada');
    expect(d.groups.find((g) => g.id === design)!.memberIds).not.toContain(ids.n);

    // Erneut senden: neuer Link, alter Link ungültig
    const oldToken = new URL(r.data.inviteUrl).searchParams.get('token')!;
    const re = await a.post<{ inviteUrl: string }>(`/api/teams/${teamId}/invitations/${inv.id}/resend`);
    expect(re.status).toBe(200);
    expect((await n.post(`/api/team-invitations/${oldToken}/accept`)).status).toBe(404);
    const token = new URL(re.data.inviteUrl).searchParams.get('token')!;
    expect((await n.post(`/api/team-invitations/${token}/accept`)).status).toBe(200);
    d = (await o.get<Detail>(`/api/teams/${teamId}`)).data;
    expect(d.members.find((m) => m.id === ids.n)!.groupIds).toEqual([design]);
  });

  it('Gruppen je Person setzen – Boardzugriff folgt sofort', async () => {
    const board = (await o.post<{ id: string }>('/api/boards', { title: 'Website', teamId })).data.id;
    expect((await o.put(`/api/boards/${board}/groups/${pl}`, { role: 'editor' })).status).toBe(200);
    // Max direkt hinzufügen (bestätigtes Konto) mit geplanter Gruppe → sofort wirksam
    expect((await a.post(`/api/teams/${teamId}/invitations`, { email: 'max@example.com', groupIds: [pl], direct: true })).data).toEqual({ status: 'added' });
    expect(await role(board, ids.m!)).toBe('editor');
    // Gruppen von Max ändern: aus Projektleitung raus → Zugriff weg
    const r = await a.put<{ added: string[]; removed: string[] }>(`/api/teams/${teamId}/members/${ids.m}/groups`, { groupIds: [design] });
    expect(r.data).toEqual({ added: [design], removed: [pl] });
    expect(await role(board, ids.m!)).toBe(null);
    // fremde Gruppen und Nicht-Mitglieder werden abgewiesen
    expect((await a.put(`/api/teams/${teamId}/members/${ids.m}/groups`, { groupIds: ['00000000-0000-4000-8000-000000000000'] })).status).toBe(400);
    expect((await n.put(`/api/teams/${teamId}/members/${ids.m}/groups`, { groupIds: [] })).status).toBe(403);
  });

  it('Gruppenlöschung zeigt vorher die Wirkung – nur sichtbare Boards mit Namen', async () => {
    const board = (await o.post<{ id: string }>('/api/boards', { title: 'Kampagne', teamId })).data.id;
    const secret = (await o.post<{ id: string }>('/api/boards', { title: 'Geheim', teamId })).data.id;
    await o.put(`/api/boards/${board}/groups/${design}`, { role: 'commenter' });
    await o.put(`/api/boards/${secret}/groups/${design}`, { role: 'viewer' });
    // Nina hat zusätzlich eine direkte Freigabe auf „Kampagne“ und verliert daher nichts
    await o.post(`/api/boards/${board}/members`, { email: 'neu@example.com', role: 'viewer' });
    await o.post(`/api/boards/${board}/reminders`, {
      scope: 'board',
      name: 'An Gestaltung',
      trigger: { type: 'due' },
      stages: [{ offset: { mode: 'at' }, recipients: { assignees: false, owner: false, watchers: false, me: false, users: [], groups: [design] } }],
    });
    // Ada (Admin) sieht keines der Boards: keine Namen, nur allgemeiner Hinweis (U03)
    const ia = (await a.get<Impact>(`/api/groups/${design}/impact`)).data;
    expect(ia.boards).toEqual([]);
    expect(ia.hiddenBoards).toBe(true);
    expect(ia.members).toBe(2);
    // Olga sieht beide Boards und wer den Zugriff verliert
    const io = (await o.get<Impact>(`/api/groups/${design}/impact`)).data;
    const k = io.boards.find((b) => b.title === 'Kampagne')!;
    expect(k.losing).toEqual(['Max']);
    expect(io.boards.find((b) => b.title === 'Geheim')!.losing).toEqual(['Max', 'Nina']);
    expect(io.reminderRules).toBe(1);
    // Die Probe ändert nichts
    expect(await role(secret, ids.m!)).toBe('viewer');
  });

  it('Protokoll: verständliche Sätze mit Namen, Filter und Seiten', async () => {
    const all = (await o.get<Page>(`/api/teams/${teamId}/protocol`)).data;
    const groupsEntry = all.entries.find((e) => e.action === 'member.groups' && e.targetName === 'Max' && e.actorName === 'Ada')!;
    expect(groupsEntry.summary).toBe('hat die Gruppen von Max geändert');
    expect(groupsEntry.details).toEqual(['Hinzugefügt: Gestaltung', 'Entfernt: Projektleitung']);
    const invite = all.entries.find((e) => e.action === 'member.invite')!;
    expect(invite.details).toEqual(['Gruppen nach dem Beitritt: Gestaltung']);
    // Gruppenfreigaben mit Boardnamen nur für Personen, die das Board sehen
    expect(all.entries.some((e) => e.summary === 'hat das Board „Geheim“ für die Gruppe „Gestaltung“ freigegeben' && e.details[0] === 'Rolle: Betrachter')).toBe(true);
    const forAda = (await a.get<Page>(`/api/teams/${teamId}/protocol?cat=freigaben`)).data.entries;
    expect(forAda.length).toBeGreaterThan(0);
    expect(forAda.every((e) => e.category === 'freigaben')).toBe(true);
    expect(forAda.some((e) => e.summary.includes('Geheim'))).toBe(false);
    // Filter nach Person (handelnd oder betroffen)
    const max = (await o.get<Page>(`/api/teams/${teamId}/protocol?person=${ids.m}`)).data.entries;
    expect(max.length).toBeGreaterThan(0);
    expect(max.every((e) => e.targetName === 'Max' || e.actorName === 'Max')).toBe(true);
    // Seiten: Cursor liefert ältere Einträge ohne Überschneidung
    for (let i = 0; i < 60; i++) await o.patch(`/api/groups/${pl}`, { description: `v${i}` });
    const p1 = (await o.get<Page>(`/api/teams/${teamId}/protocol`)).data;
    expect(p1.entries).toHaveLength(50);
    expect(p1.nextCursor).toBeTruthy();
    const p2 = (await o.get<Page>(`/api/teams/${teamId}/protocol?cursor=${p1.nextCursor}`)).data;
    expect(p2.entries.length).toBeGreaterThan(0);
    expect((await o.get(`/api/teams/${teamId}/protocol?cat=quatsch`)).status).toBe(400);
  });

  it('Gruppe löschen: Protokoll hervorgehoben, gleichnamige neue Gruppe erbt nichts', async () => {
    expect((await o.del(`/api/groups/${design}`)).status).toBe(204);
    const again = (await o.post<{ id: string }>(`/api/teams/${teamId}/groups`, { name: 'Gestaltung' })).data.id;
    const d = (await o.get<Detail>(`/api/teams/${teamId}`)).data;
    expect(d.groups.find((g) => g.id === again)!.memberIds).toEqual([]);
    const del = (await o.get<Page>(`/api/teams/${teamId}/protocol?cat=gruppen`)).data.entries.find((e) => e.action === 'group.delete')!;
    expect(del.important).toBe(true);
    expect(del.summary).toBe('hat die Gruppe „Gestaltung“ gelöscht');
  });
});

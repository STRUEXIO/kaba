import { beforeAll, expect, it } from 'vitest';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

type Placement = { kind: string; areaId: string | null; areaName: string | null; folderId: string | null; folderName: string | null; version: number };
type B = { id: string; title: string; placement?: Placement; favorite?: boolean; archivedAt?: string | null; teamId?: string | null };
type Nav = { areas: { id: string; name: string; boardCount: number; myRole: string; folders: { id: string; name: string; boardCount: number }[] }[] };

dbDescribe('Boardstruktur: Bereiche und Ordner', () => {
  let o: ReturnType<typeof client>;
  let m: ReturnType<typeof client>;
  let x: ReturnType<typeof client>;
  let ids: Record<string, string>;
  let teamId: string;
  let otherTeam: string;
  let area: string;
  let folder: string;
  let legacy: string;

  const boards = async (c: ReturnType<typeof client>, archived = false) => (await c.get<B[]>(`/api/boards${archived ? '?archived=1' : ''}`)).data;
  const nav = async (c: ReturnType<typeof client>) => (await c.get<Nav>('/api/nav')).data;

  beforeAll(async () => {
    await resetDatabase();
    const app = await makeApp();
    const owner = await createUser('owner@example.com', { first: true, name: 'Olga' });
    const member = await createUser('member@example.com', { name: 'Max' });
    const ext = await createUser('ext@example.com', { name: 'Xaver' });
    ids = { o: owner.id, m: member.id, x: ext.id };
    o = client(app, owner.cookie);
    m = client(app, member.cookie);
    x = client(app, ext.cookie);
    legacy = (await o.post<B>('/api/boards', { title: 'Altbestand' })).data.id;
    teamId = (await o.post<{ id: string }>('/api/teams', { name: 'Agentur' })).data.id;
    await o.post(`/api/teams/${teamId}/invitations`, { email: 'member@example.com', direct: true });
    otherTeam = (await x.post<{ id: string }>('/api/teams', { name: 'Fremd' })).data.id;
  });

  it('A01: Bestand ohne Zuordnung, „Nicht einsortiert“, alles unter Alle Boards', async () => {
    const list = await boards(o);
    expect(list.map((b) => b.title)).toEqual(['Altbestand']);
    expect(list[0]!.placement).toMatchObject({ kind: 'none', version: 0 });
  });

  it('Bereich anlegen: Teammitglied wird Verwalter; Ordner mit eindeutigem Namen', async () => {
    expect((await x.post(`/api/teams/${teamId}/areas`, { name: 'Kunden' })).status).toBe(404);
    const r = await o.post<{ id: string }>(`/api/teams/${teamId}/areas`, { name: '  Kundenprojekte ' });
    expect(r.status).toBe(201);
    area = r.data.id;
    expect((await o.post(`/api/teams/${teamId}/areas`, { name: '   ' })).status).toBe(400);
    folder = (await o.post<{ id: string }>(`/api/areas/${area}/folders`, { name: 'Kunde Müller' })).data.id;
    expect((await o.post(`/api/areas/${area}/folders`, { name: 'kunde müller' })).status).toBe(409);
    const n = await nav(o);
    expect(n.areas).toEqual([expect.objectContaining({ name: 'Kundenprojekte', myRole: 'manager', folders: [expect.objectContaining({ name: 'Kunde Müller' })] })]);
    // Nicht-Mitglieder sehen den Bereich nicht
    expect((await nav(m)).areas).toEqual([]);
    expect((await m.get(`/api/areas/${area}/members`)).status).toBe(404);
  });

  it('A03: Neues Board im Ziel; ungültiges Ziel legt nichts an', async () => {
    const b = (await o.post<B>('/api/boards', { title: 'Website', areaId: area, folderId: folder })).data;
    expect(b.teamId).toBe(teamId);
    expect(b.placement).toMatchObject({ kind: 'visible', areaName: 'Kundenprojekte', folderName: 'Kunde Müller' });
    const before = (await boards(m)).length;
    expect((await m.post('/api/boards', { title: 'Heimlich', areaId: area })).status).toBe(404);
    expect((await boards(m)).length).toBe(before);
    // Ordner ohne Bereich bzw. Ordner eines anderen Bereichs
    expect((await o.post('/api/boards', { title: 'x', folderId: folder })).status).toBe(400);
    const area2 = (await o.post<{ id: string }>(`/api/teams/${teamId}/areas`, { name: 'Intern' })).data.id;
    expect((await o.post('/api/boards', { title: 'x', areaId: area2, folderId: folder })).status).toBe(404);
    expect((await boards(o)).filter((b) => b.title === 'x')).toEqual([]);
  });

  it('A02/A04: Verschieben mit Version, Rückgängig ohne stilles Überschreiben', async () => {
    // Board ohne Team gehört nicht in einen Bereich
    const r0 = await o.put<{ error: string }>(`/api/boards/${legacy}/placement`, { areaId: area, folderId: null, expectedVersion: 0 });
    expect(r0.status).toBe(400);
    expect(r0.data.error).toMatch(/ins Team/);
    // Bereich eines anderen Teams
    const foreign = (await x.post<{ id: string }>(`/api/teams/${otherTeam}/areas`, { name: 'Fremdbereich' })).data.id;
    const site = (await boards(o)).find((b) => b.title === 'Website')!;
    expect((await o.put(`/api/boards/${site.id}/placement`, { areaId: foreign, folderId: null, expectedVersion: site.placement!.version })).status).toBe(404);
    // Verschieben direkt in den Bereich
    const v = site.placement!.version;
    const r1 = await o.put<B>(`/api/boards/${site.id}/placement`, { areaId: area, folderId: null, expectedVersion: v });
    expect(r1.data.placement).toMatchObject({ kind: 'visible', folderId: null, version: v + 1 });
    // veraltete Version → Konflikt
    expect((await o.put(`/api/boards/${site.id}/placement`, { areaId: null, folderId: null, expectedVersion: v })).status).toBe(409);
    // Rückgängig = dieselbe Operation mit neuer Version
    const r2 = await o.put<B>(`/api/boards/${site.id}/placement`, { areaId: area, folderId: folder, expectedVersion: v + 1 });
    expect(r2.data.placement).toMatchObject({ folderName: 'Kunde Müller', version: v + 2 });
  });

  it('A05/A06: Bereich gibt keinen Boardzugriff; Boardmitglied ohne Bereich sieht keine Namen', async () => {
    await o.put(`/api/areas/${area}/members/${ids.m}`, { role: 'manager' });
    const site = (await boards(o)).find((b) => b.title === 'Website')!;
    expect((await m.get(`/api/boards/${site.id}`)).status).toBe(404);
    expect((await boards(m)).find((b) => b.title === 'Website')).toBeUndefined();
    // Zähler nur sichtbarer Boards
    const n = await nav(m);
    expect(n.areas[0]!.folders[0]!.boardCount).toBe(0);
    expect((await nav(o)).areas.find((a) => a.id === area)!.folders[0]!.boardCount).toBe(1);
    // Verwalter ohne Boardbesitz kann die Ablage nicht ändern
    expect((await m.put(`/api/boards/${site.id}/placement`, { areaId: null, folderId: null, expectedVersion: site.placement!.version })).status).toBe(404);
    await o.post(`/api/boards/${site.id}/members`, { email: 'member@example.com', role: 'editor' });
    expect((await m.put(`/api/boards/${site.id}/placement`, { areaId: null, folderId: null, expectedVersion: site.placement!.version })).status).toBe(403);
    // Externe Person mit Boardfreigabe: Pfad verborgen
    await o.post(`/api/boards/${site.id}/members`, { email: 'ext@example.com', role: 'viewer' });
    const forX = (await boards(x)).find((b) => b.id === site.id)!;
    expect(forX.placement).toEqual({ kind: 'hidden', areaId: null, areaName: null, folderId: null, folderName: null, version: site.placement!.version });
    expect(JSON.stringify(await x.get(`/api/boards/${site.id}`))).not.toContain('Kundenprojekte');
  });

  it('Mitglieder: nur Teammitglieder, mindestens ein Verwalter, Verlassen behält Boardzugriff', async () => {
    expect((await o.put(`/api/areas/${area}/members/${ids.x}`, { role: 'member' })).status).toBe(400);
    await o.put(`/api/areas/${area}/members/${ids.m}`, { role: 'member' });
    expect((await o.put(`/api/areas/${area}/members/${ids.o}`, { role: 'member' })).status).toBe(409);
    expect((await o.del(`/api/areas/${area}/members/${ids.o}`)).status).toBe(409);
    const site = (await boards(m)).find((b) => b.title === 'Website')!;
    expect(site.placement!.kind).toBe('visible');
    expect((await m.del(`/api/areas/${area}/members/${ids.m}`)).status).toBe(204);
    const after = (await boards(m)).find((b) => b.title === 'Website')!;
    expect(after.placement!.kind).toBe('hidden');
  });

  it('A08: Entfernen nur leerer Ordner und Bereiche – auch archivierte Boards zählen', async () => {
    const site = (await boards(o)).find((b) => b.title === 'Website')!;
    expect((await o.del(`/api/folders/${folder}`)).status).toBe(409);
    expect((await o.del(`/api/areas/${area}`)).status).toBe(409);
    await o.put(`/api/boards/${site.id}/favorite`, { favorite: true });
    expect((await o.del(`/api/boards/${site.id}`)).status).toBe(204);
    // archiviert, aber weiterhin im Ordner → nicht leer
    expect((await o.del(`/api/folders/${folder}`)).status).toBe(409);
    expect((await boards(o)).find((b) => b.id === site.id)).toBeUndefined();
    const arch = await boards(o, true);
    expect(arch.map((b) => b.id)).toEqual([site.id]);
    // A09: Wiederherstellen mit ID, Ablage und Favorit
    const r = await o.post<B>(`/api/boards/${site.id}/restore`);
    expect(r.data.placement).toMatchObject({ folderName: 'Kunde Müller' });
    const back = (await boards(o)).find((b) => b.id === site.id)!;
    expect(back.favorite).toBe(true);
    // Leeren und entfernen
    await o.put(`/api/boards/${site.id}/placement`, { areaId: null, folderId: null, expectedVersion: back.placement!.version });
    expect((await o.del(`/api/folders/${folder}`)).status).toBe(204);
    expect((await o.del(`/api/areas/${area}`)).status).toBe(204);
    expect((await nav(o)).areas.map((a) => a.name)).toEqual(['Intern']);
  });

  it('Teambesitzer übernehmen Bereiche ohne Verwalter', async () => {
    const a = (await m.post<{ id: string }>(`/api/teams/${teamId}/areas`, { name: 'Max’ Bereich' })).data.id;
    // Max verlässt das Team → Bereich ohne Verwalter
    await m.del(`/api/teams/${teamId}/members/${ids.m}`);
    const list = (await o.get<{ id: string }[]>(`/api/teams/${teamId}/areas/unmanaged`)).data;
    expect(list.map((x) => x.id)).toContain(a);
    expect((await o.post(`/api/areas/${a}/claim`)).status).toBe(200);
    expect((await nav(o)).areas.map((x) => x.name)).toContain('Max’ Bereich');
  });
});

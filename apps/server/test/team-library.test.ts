import { beforeAll, expect, it } from 'vitest';
import sharp from 'sharp';
import type { Attachment, LibraryFile, LibraryListing, LibraryTeamBoard, LibraryUsage } from '@kaba/shared';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

type App = Awaited<ReturnType<typeof makeApp>>;
type C = ReturnType<typeof client>;

dbDescribe('Team-Bibliothek (0.57): Rechte, Freigabe an Boards, Verwendung in Karten', () => {
  let app: App;
  let O: C, M: C, X: C, F: C;
  let cookies: Record<'o' | 'm' | 'x', string>;
  let teamId: string;
  let b1: string, b2: string;
  let card1: string, card2: string;
  let logos: string;
  let logoId: string;
  let internId: string;
  const upload = async (path: string, buf: Buffer, name: string, type: string, who: string, extra: Record<string, string> = {}) => {
    const fd = new FormData();
    fd.set('file', new File([new Uint8Array(buf)], name, { type }));
    for (const [k, v] of Object.entries(extra)) fd.set(k, v);
    return app.request(path, { method: 'POST', body: fd, headers: { cookie: who, origin: 'http://localhost:3999' } });
  };
  const teamLib = (who: C, qs = '') => who.get<LibraryListing>(`/api/teams/${teamId}/library${qs}`);
  const boardTeamLib = (who: C, boardId: string, qs = '') => who.get<LibraryListing>(`/api/boards/${boardId}/team-library${qs}`);

  beforeAll(async () => {
    await resetDatabase();
    app = await makeApp();
    const o = await createUser('owner@example.com', { first: true, name: 'Olga' });
    const m = await createUser('member@example.com', { name: 'Mia' });
    const x = await createUser('extern@example.com', { name: 'Xaver' });
    const f = await createUser('fremd@example.com', { name: 'Fremd' });
    cookies = { o: o.cookie, m: m.cookie, x: x.cookie };
    O = client(app, o.cookie);
    M = client(app, m.cookie);
    X = client(app, x.cookie);
    F = client(app, f.cookie);
    teamId = (await O.post<{ id: string }>('/api/teams', { name: 'Verein' })).data.id;
    await O.post(`/api/teams/${teamId}/invitations`, { email: 'member@example.com', direct: true });
    b1 = (await O.post<{ id: string }>('/api/boards', { title: 'Sommerfest', teamId })).data.id;
    b2 = (await O.post<{ id: string }>('/api/boards', { title: 'Vorstand', teamId })).data.id;
    // Xaver ist nicht im Team, bearbeitet aber das Board „Sommerfest“
    expect((await O.post(`/api/boards/${b1}/members`, { email: 'extern@example.com', role: 'editor' })).status).toBeLessThan(300);
    const col = async (b: string) => (await O.get<{ columns: { id: string }[] }>(`/api/boards/${b}`)).data.columns[0]!.id;
    card1 = (await O.post<{ id: string }>(`/api/boards/${b1}/cards`, { columnId: await col(b1), title: 'Plakat' })).data.id;
    card2 = (await O.post<{ id: string }>(`/api/boards/${b2}/cards`, { columnId: await col(b2), title: 'Protokoll' })).data.id;
  });

  it('Lesen nur im Team; ändern zuerst nur Admins, nach Einstellung alle Mitglieder', async () => {
    expect((await teamLib(M)).status).toBe(200);
    expect((await teamLib(M)).data).toMatchObject({ canEdit: false, canPublish: false, teamName: 'Verein', teamEdit: 'admins' });
    expect((await teamLib(X)).status).toBe(404);
    expect((await teamLib(F)).status).toBe(404);
    expect((await M.post(`/api/teams/${teamId}/library/folders`, { name: 'x', parentId: null })).status).toBe(403);
    logos = (await O.post<{ id: string }>(`/api/teams/${teamId}/library/folders`, { name: 'Logos', parentId: null })).data.id;
    const png = await sharp({ create: { width: 800, height: 400, channels: 3, background: { r: 10, g: 120, b: 60 } } }).png().toBuffer();
    const r = await upload(`/api/teams/${teamId}/library/files`, png, 'vereinslogo.png', 'image/png', cookies.o, { folderId: logos });
    expect(r.status).toBe(201);
    logoId = ((await r.json()) as LibraryFile).id;
    internId = ((await (await upload(`/api/teams/${teamId}/library/files`, Buffer.from('intern'), 'intern.txt', 'text/plain', cookies.o)).json()) as LibraryFile).id;
    // Ordner aus der Board-Bibliothek ist kein Team-Ordner
    const boardFolder = (await O.post<{ id: string }>(`/api/boards/${b1}/library/folders`, { name: 'Board', parentId: null })).data.id;
    expect((await upload(`/api/teams/${teamId}/library/files`, Buffer.from('x'), 'x.txt', 'text/plain', cookies.o, { folderId: boardFolder })).status).toBe(400);
    expect((await upload(`/api/teams/${teamId}/library/files`, Buffer.from('m'), 'm.txt', 'text/plain', cookies.m)).status).toBe(403);
    expect((await M.patch(`/api/teams/${teamId}/library/settings`, { edit: 'members' })).status).toBe(403);
    expect((await O.patch(`/api/teams/${teamId}/library/settings`, { edit: 'members' })).status).toBe(204);
    expect((await teamLib(M)).data).toMatchObject({ canEdit: true, canPublish: false, teamEdit: 'members' });
    expect((await upload(`/api/teams/${teamId}/library/files`, Buffer.from('m'), 'mia.txt', 'text/plain', cookies.m)).status).toBe(201);
    const top = (await teamLib(O)).data;
    expect(top.folders).toEqual([expect.objectContaining({ name: 'Logos', publish: { mode: 'none', boardIds: [] } })]);
    expect(top.files.map((f) => f.name)).toEqual(['intern.txt', 'mia.txt']);
  });

  it('Freigabe: nur Admins, nur oberste Ebene, nur Boards des Teams; Board sieht nur Freigegebenes', async () => {
    // Noch nichts freigegeben
    let v = (await boardTeamLib(X, b1)).data;
    expect(v).toMatchObject({ folders: [], files: [], canEdit: false, teamMember: false });
    expect(v.teamName).toBeUndefined();
    expect((await X.get(`/api/library/files/${logoId}/orig`)).status).toBe(404);
    expect((await M.put(`/api/library/folders/${logos}/publish`, { mode: 'all' })).status).toBe(403);
    expect((await O.put(`/api/library/folders/${logos}/publish`, { mode: 'boards', boardIds: [] })).status).toBe(400);
    const other = (await O.post<{ id: string }>('/api/boards', { title: 'Privat' })).data.id;
    expect((await O.put(`/api/library/folders/${logos}/publish`, { mode: 'boards', boardIds: [other] })).status).toBe(400);
    const boards = (await O.get<LibraryTeamBoard[]>(`/api/teams/${teamId}/library/boards`)).data;
    expect(boards.map((b) => b.title)).toEqual(['Sommerfest', 'Vorstand']);
    expect((await O.put(`/api/library/folders/${logos}/publish`, { mode: 'boards', boardIds: [b1] })).status).toBe(204);

    v = (await boardTeamLib(X, b1)).data;
    expect(v.folders.map((f) => f.name)).toEqual(['Logos']);
    expect(v.folders[0]!.publish).toBeUndefined();
    expect(v.files).toEqual([]); // Dateien der obersten Ebene bleiben im Team
    const inner = (await boardTeamLib(X, b1, `?folder=${logos}`)).data;
    expect(inner.files.map((f) => f.name)).toEqual(['vereinslogo.png']);
    expect((await boardTeamLib(X, b1, '?q=txt')).data.files).toEqual([]);
    expect((await boardTeamLib(X, b1, '?q=logo')).data.files.map((f) => f.name)).toEqual(['vereinslogo.png']);
    expect((await X.get(`/api/library/files/${logoId}/orig`)).status).toBe(200);
    expect((await X.get(`/api/library/files/${internId}/orig`)).status).toBe(404);
    expect((await F.get(`/api/library/files/${logoId}/orig`)).status).toBe(404);
    // Board 2 ist nicht ausgewählt
    expect((await boardTeamLib(O, b2)).data.folders).toEqual([]);
    // Unterordner lassen sich nicht einzeln freigeben
    const sub = (await O.post<{ id: string }>(`/api/teams/${teamId}/library/folders`, { name: 'Druck', parentId: logos })).data.id;
    expect((await O.put(`/api/library/folders/${sub}/publish`, { mode: 'all' })).status).toBe(400);
    // Board-Ordner lassen sich nicht freigeben
    const bf = (await O.get<LibraryListing>(`/api/boards/${b1}/library`)).data.folders[0]!.id;
    expect((await O.put(`/api/library/folders/${bf}/publish`, { mode: 'all' })).status).toBe(400);
    // Protokoll
    const proto = (await O.get<{ entries: { action: string; summary: string }[] }>(`/api/teams/${teamId}/protocol`)).data.entries;
    expect(proto.find((e) => e.action === 'library.publish')?.summary).toContain('„Logos“');
    expect(proto.some((e) => e.action === 'library.settings')).toBe(true);
  });

  it('An Karten hängen: nur in freigegebenen Boards; Verwendung zeigt nur sichtbare Boards', async () => {
    const att = await X.post<Attachment>(`/api/cards/${card1}/attachments/from-library`, { fileId: logoId, asCover: true });
    expect(att.status).toBe(201);
    expect((await X.post(`/api/cards/${card1}/attachments/from-library`, { fileId: internId, asCover: false })).status).toBe(404);
    expect((await O.post(`/api/cards/${card2}/attachments/from-library`, { fileId: logoId, asCover: false })).status).toBe(404);
    // Für alle Boards freigeben → auch Board 2
    expect((await O.put(`/api/library/folders/${logos}/publish`, { mode: 'all' })).status).toBe(204);
    expect((await O.post(`/api/cards/${card2}/attachments/from-library`, { fileId: logoId, asCover: false })).status).toBe(201);
    const uo = (await O.get<LibraryUsage>(`/api/library/files/${logoId}/usage`)).data;
    expect(uo.cards.map((x) => x.boardTitle).sort()).toEqual(['Sommerfest', 'Vorstand']);
    const ux = (await X.get<LibraryUsage>(`/api/library/files/${logoId}/usage`)).data;
    expect(ux.cards.map((x) => x.boardTitle)).toEqual(['Sommerfest']);
    expect((await teamLib(O, `?folder=${logos}`)).data.files[0]!.usage).toBe(2);
  });

  it('Neue Fassung: aktualisieren nur in Boards, die man bearbeiten darf', async () => {
    const png = await sharp({ create: { width: 800, height: 400, channels: 3, background: { r: 200, g: 20, b: 60 } } }).png().toBuffer();
    expect((await upload(`/api/library/files/${logoId}/versions`, png, 'logo-neu.png', 'image/png', cookies.m)).status).toBe(201);
    // Mia ist Teammitglied, hat aber keinen Zugriff auf die Boards
    const r = await M.post<{ updated: number; skipped: number }>(`/api/library/files/${logoId}/update-attachments`, {});
    expect(r.data).toEqual({ updated: 0, cards: 0, skipped: 2 });
    const r2 = await O.post<{ updated: number; skipped: number }>(`/api/library/files/${logoId}/update-attachments`, {});
    expect(r2.data).toEqual({ updated: 2, cards: 2, skipped: 0 });
  });

  it('Verschieben eines freigegebenen Ordners hebt seine Freigabe auf; „Nur im Team“ nimmt sie zurück', async () => {
    const parent = (await O.post<{ id: string }>(`/api/teams/${teamId}/library/folders`, { name: 'Archiv', parentId: null })).data.id;
    expect((await O.patch(`/api/library/folders/${logos}`, { parentId: parent })).status).toBe(204);
    expect((await boardTeamLib(X, b1)).data.folders).toEqual([]);
    expect((await X.get(`/api/library/files/${logoId}/orig`)).status).toBe(404);
    expect((await O.patch(`/api/library/folders/${logos}`, { parentId: null })).status).toBe(204);
    expect((await teamLib(O)).data.folders.find((f) => f.id === logos)?.publish).toEqual({ mode: 'none', boardIds: [] });
    // Anhänge in Karten bleiben trotzdem nutzbar
    const detail = (await X.get<{ attachments: Attachment[] }>(`/api/cards/${card1}`)).data;
    expect(detail.attachments).toHaveLength(1);
    expect((await X.get(detail.attachments[0]!.url)).status).toBe(200);
  });

  it('Sammelaktionen und ZIP in der Team-Bibliothek', async () => {
    const files = (await teamLib(O)).data.files.map((f) => f.id);
    expect((await X.post(`/api/teams/${teamId}/library/bulk`, { action: 'trash', fileIds: files })).status).toBe(404);
    expect((await M.post(`/api/teams/${teamId}/library/bulk`, { action: 'trash', fileIds: files })).data).toEqual({ done: 2 });
    // Team-IDs über die Board-Route → 404
    expect((await O.post(`/api/boards/${b1}/library/bulk`, { action: 'restore', fileIds: files })).status).toBe(404);
    expect((await O.post(`/api/teams/${teamId}/library/bulk`, { action: 'restore', fileIds: files })).data).toEqual({ done: 2 });
    const zip = await app.request(`/api/teams/${teamId}/library/zip`, {
      method: 'POST',
      body: new URLSearchParams({ ids: files.join(',') }),
      headers: { cookie: cookies.m, origin: 'http://localhost:3999', 'content-type': 'application/x-www-form-urlencoded' },
    });
    expect(zip.status).toBe(200);
    expect(decodeURIComponent(zip.headers.get('content-disposition') ?? '')).toContain('Verein – Dateien.zip');
  });

  it('0.58: Anhang in die Team-Bibliothek ablegen; Karte zeigt neuere Fassung und aktualisiert ohne Team-Rechte', async () => {
    // Datei an Karte hochladen (Olga) und in die Team-Bibliothek ablegen
    const up = await upload(`/api/cards/${card1}/attachments`, Buffer.from('%PDF-1.4\n%%EOF'), 'satzung.pdf', 'application/pdf', cookies.o);
    expect(up.status).toBe(201);
    const att = (await up.json()) as Attachment;
    const other = (await O.post<{ id: string }>('/api/teams', { name: 'Anderes Team' })).data.id;
    expect((await O.post(`/api/attachments/${att.id}/to-library`, { folderId: null, teamId: other })).status).toBe(400);
    expect((await X.post(`/api/attachments/${att.id}/to-library`, { folderId: null, teamId })).status).toBe(404);
    expect((await O.post(`/api/attachments/${att.id}/to-library`, { folderId: logos, teamId })).status).toBe(201);
    const inTeam = (await teamLib(O, `?folder=${logos}`)).data.files.find((f) => f.name === 'satzung.pdf')!;
    expect(inTeam).toBeTruthy();
    // Für Board 1 freigeben, neue Fassung → Xaver sieht den Hinweis in der Karte
    await O.put(`/api/library/folders/${logos}/publish`, { mode: 'boards', boardIds: [b1] });
    let detail = (await X.get<{ attachments: Attachment[] }>(`/api/cards/${card1}`)).data;
    expect(detail.attachments.find((a) => a.id === att.id)?.libraryUpdate ?? null).toBeNull();
    expect((await upload(`/api/library/files/${inTeam.id}/versions`, Buffer.from('%PDF-1.5\n%%EOF'), 'satzung-2.pdf', 'application/pdf', cookies.o)).status).toBe(201);
    detail = (await X.get<{ attachments: Attachment[] }>(`/api/cards/${card1}`)).data;
    expect(detail.attachments.find((a) => a.id === att.id)?.libraryUpdate).toEqual({ fileId: inTeam.id, version: 2, team: true });
    // Xaver hat keine Rechte an der Team-Bibliothek, darf aber seine Karte aktualisieren
    const r = await X.post<{ updated: number }>(`/api/library/files/${inTeam.id}/update-attachments`, { attachmentIds: [att.id] });
    expect(r.data.updated).toBe(1);
    detail = (await X.get<{ attachments: Attachment[] }>(`/api/cards/${card1}`)).data;
    expect(detail.attachments.find((a) => a.id === att.id)?.libraryUpdate ?? null).toBeNull();
    // Fremde ohne Zugriff → 404
    expect((await F.post(`/api/library/files/${inTeam.id}/update-attachments`, {})).status).toBe(404);
  });
});

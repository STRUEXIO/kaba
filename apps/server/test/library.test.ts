import { existsSync } from 'node:fs';
import { beforeAll, expect, it } from 'vitest';
import sharp from 'sharp';
import type { Attachment, CardDetail, LibraryFile, LibraryListing, LibraryUsage } from '@kaba/shared';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';
import { storagePath } from '../src/storage.js';
import { db, schema } from '../src/db/index.js';
import { eq } from 'drizzle-orm';

type App = Awaited<ReturnType<typeof makeApp>>;

dbDescribe('Dateibibliothek (0.54)', () => {
  let app: App;
  let A: ReturnType<typeof client>;
  let V: ReturnType<typeof client>;
  let F: ReturnType<typeof client>;
  let cookie: string;
  let viewerCookie: string;
  let boardId: string;
  let cardId: string;
  let card2: string;
  const upload = async (path: string, buf: Buffer, name: string, type: string, extra: Record<string, string> = {}, who = cookie) => {
    const fd = new FormData();
    fd.set('file', new File([new Uint8Array(buf)], name, { type }));
    for (const [k, v] of Object.entries(extra)) fd.set(k, v);
    return app.request(path, { method: 'POST', body: fd, headers: { cookie: who, origin: 'http://localhost:3999' } });
  };
  const list = async (qs = '') => (await A.get<LibraryListing>(`/api/boards/${boardId}/library${qs}`)).data;
  const fileOnDisk = async (id: string) => {
    const [f] = await db.select().from(schema.libraryFile).where(eq(schema.libraryFile.id, id));
    return f;
  };

  beforeAll(async () => {
    await resetDatabase();
    app = await makeApp();
    const anna = await createUser('anna@example.com', { first: true, name: 'Anna' });
    const vera = await createUser('vera@example.com', { name: 'Vera' });
    const fremd = await createUser('fremd@example.com', { name: 'Fremd' });
    cookie = anna.cookie;
    viewerCookie = vera.cookie;
    A = client(app, anna.cookie);
    V = client(app, vera.cookie);
    F = client(app, fremd.cookie);
    boardId = (await A.post<{ id: string }>('/api/boards', { title: 'Verein' })).data.id;
    await A.post(`/api/boards/${boardId}/members`, { email: 'vera@example.com', role: 'viewer' });
    const col = (await A.get<{ columns: { id: string }[] }>(`/api/boards/${boardId}`)).data.columns[0]!.id;
    cardId = (await A.post<{ id: string }>(`/api/boards/${boardId}/cards`, { columnId: col, title: 'Sommerfest' })).data.id;
    card2 = (await A.post<{ id: string }>(`/api/boards/${boardId}/cards`, { columnId: col, title: 'Herbstfest' })).data.id;
  });

  it('Ordner bis vier Ebenen, keine Zyklen, nur leere löschen', async () => {
    const mk = async (name: string, parentId: string | null) => A.post<{ id: string }>(`/api/boards/${boardId}/library/folders`, { name, parentId });
    const logos = (await mk('Logos', null)).data.id;
    const l2 = (await mk('2026', logos)).data.id;
    const l3 = (await mk('Druck', l2)).data.id;
    const l4 = (await mk('Farbig', l3)).data.id;
    expect((await mk('Zu tief', l4)).status).toBe(400);
    // In eigenen Unterordner verschieben → Zyklus
    expect((await A.patch(`/api/library/folders/${logos}`, { parentId: l3 })).status).toBe(400);
    // Umbenennen geht
    expect((await A.patch(`/api/library/folders/${l2}`, { name: 'Jahr 2026' })).status).toBe(204);
    // Nicht leer → 409
    expect((await A.del(`/api/library/folders/${l3}`)).status).toBe(409);
    expect((await A.del(`/api/library/folders/${l4}`)).status).toBe(204);
    const top = await list();
    expect(top.folders.map((f) => f.name)).toEqual(['Logos']);
    expect(top.folders[0]).toMatchObject({ folders: 1, files: 0 });
    const inner = await list(`?folder=${l3}`);
    expect(inner.path.map((p) => p.name)).toEqual(['Logos', 'Jahr 2026', 'Druck']);
    // Lesende dürfen nichts anlegen, Fremde sehen nichts
    expect((await V.post(`/api/boards/${boardId}/library/folders`, { name: 'x', parentId: null })).status).toBe(403);
    expect((await F.get(`/api/boards/${boardId}/library`)).status).toBe(404);
  });

  it('Hochladen, Vorschau mit Rechteprüfung, Suche über Unterordner, Verwendung in Karten', async () => {
    const logos = (await list()).folders[0]!.id;
    const img = await sharp({ create: { width: 900, height: 500, channels: 3, background: { r: 200, g: 50, b: 50 } } }).png().toBuffer();
    const r = await upload(`/api/boards/${boardId}/library/files`, img, 'vereinslogo.png', 'image/png', { folderId: logos });
    expect(r.status).toBe(201);
    const file = (await r.json()) as LibraryFile;
    expect(file).toMatchObject({ name: 'vereinslogo.png', folderId: logos, isImage: true, usage: 0 });
    expect((await upload(`/api/boards/${boardId}/library/files`, img, 'x.png', 'image/png', {}, viewerCookie)).status).toBe(403);
    // Vorschau: Lesende ja, Fremde nein
    expect((await V.raw('GET', `/api/library/files/${file.id}/640`)).status).toBe(200);
    expect((await F.raw('GET', `/api/library/files/${file.id}/orig`)).status).toBe(404);
    // Suche findet die Datei aus dem Unterordner, mit Pfad
    const found = await list('?q=logo');
    expect(found.files.map((f) => [f.name, f.path])).toEqual([['vereinslogo.png', 'Logos']]);
    // In zwei Karten verwenden, einmal als Titelbild – ohne erneute Übertragung
    const a1 = await A.post<Attachment>(`/api/cards/${cardId}/attachments/from-library`, { fileId: file.id, asCover: true });
    expect(a1.status).toBe(201);
    await A.post(`/api/cards/${card2}/attachments/from-library`, { fileId: file.id });
    const d = (await A.get<CardDetail>(`/api/cards/${cardId}`)).data;
    expect(d.cover).toMatchObject({ type: 'image' });
    expect(d.attachments[0]!.filename).toBe('vereinslogo.png');
    const [att] = await db.select().from(schema.attachment).where(eq(schema.attachment.id, a1.data.id));
    expect(att!.storageKey).toBe((await fileOnDisk(file.id))!.storageKey);
    const usage = (await A.get<LibraryUsage>(`/api/library/files/${file.id}/usage`)).data;
    expect(usage.cards.map((c) => c.title).sort()).toEqual(['Herbstfest', 'Sommerfest']);
    expect((await list(`?folder=${logos}`)).files[0]!.usage).toBe(2);
    // Umbenennen in der Bibliothek ändert den Kartenanhang nicht
    await A.patch(`/api/library/files/${file.id}`, { name: 'logo-neu.png' });
    expect((await A.get<CardDetail>(`/api/cards/${cardId}`)).data.attachments[0]!.filename).toBe('vereinslogo.png');
    // 0.74: Titelbild aus der Bibliothek – hängt die Datei schon an, wird sie nur Titelbild (Größe bleibt)
    await A.patch(`/api/cards/${card2}`, { cover: { type: 'color', color: 'green', size: 'full', focusX: 0.5, focusY: 0.5 } });
    const again = await A.post<Attachment>(`/api/cards/${card2}/attachments/from-library`, { fileId: file.id, asCover: true });
    expect(again.status).toBe(200);
    const d2 = (await A.get<CardDetail>(`/api/cards/${card2}`)).data;
    expect(d2.attachments).toHaveLength(1);
    expect(d2.cover).toMatchObject({ type: 'image', attachmentId: again.data.id, size: 'full' });
    // Kein Bild → klare Meldung statt stillem Anhang
    const txt = (await (await upload(`/api/boards/${boardId}/library/files`, Buffer.from('Hallo'), 'notiz.txt', 'text/plain', {})).json()) as LibraryFile;
    const bad = await A.post<{ error?: string; message?: string }>(`/api/cards/${card2}/attachments/from-library`, { fileId: txt.id, asCover: true });
    expect(bad.status).toBe(400);
    expect((await A.get<CardDetail>(`/api/cards/${card2}`)).data.attachments).toHaveLength(1);
    await A.post(`/api/library/files/${txt.id}/trash`);
    await A.del(`/api/library/files/${txt.id}`);
  });

  it('Papierkorb: keine neue Verwendung; endgültig löschen lässt Kartenanhänge bestehen; Binärdatei erst ohne Bezug weg', async () => {
    const logos = (await list()).folders[0]!.id;
    const file = (await list(`?folder=${logos}`)).files[0]!;
    expect((await A.del(`/api/library/files/${file.id}`)).status).toBe(409); // erst Papierkorb
    expect((await A.post(`/api/library/files/${file.id}/trash`)).status).toBe(204);
    expect((await list(`?folder=${logos}`)).files).toHaveLength(0);
    expect((await list('?trash=1')).files.map((f) => f.id)).toEqual([file.id]);
    expect((await A.post(`/api/cards/${cardId}/attachments/from-library`, { fileId: file.id })).status).toBe(409);
    // Ordner mit Datei im Papierkorb ist nicht leer
    expect((await A.del(`/api/library/folders/${logos}`)).status).toBe(409);
    const key = (await fileOnDisk(file.id))!.storageKey;
    expect((await A.del(`/api/library/files/${file.id}`)).status).toBe(204);
    // Kartenanhänge funktionieren weiter
    const d = (await A.get<CardDetail>(`/api/cards/${cardId}`)).data;
    expect((await A.raw('GET', `/api/files/${d.attachments[0]!.id}/download`)).status).toBe(200);
    expect(existsSync(storagePath(key))).toBe(true);
    // Beide Anhänge löschen → Binärdatei wird freigegeben
    await A.del(`/api/attachments/${d.attachments[0]!.id}`);
    expect(existsSync(storagePath(key))).toBe(true);
    const d2 = (await A.get<CardDetail>(`/api/cards/${card2}`)).data;
    await A.del(`/api/attachments/${d2.attachments[0]!.id}`);
    expect(existsSync(storagePath(key))).toBe(false);
  });

  it('Kartenanhang in die Bibliothek übernehmen: gleiche Datei; Löschen des Anhangs lässt die Bibliothek intakt', async () => {
    const pdf = Buffer.from('%PDF-1.4\n%%EOF');
    const r = await upload(`/api/cards/${cardId}/attachments`, pdf, 'satzung.pdf', 'application/pdf');
    const att = (await r.json()) as Attachment;
    const lib = await A.post<LibraryFile>(`/api/attachments/${att.id}/to-library`, { folderId: null });
    expect(lib.status).toBe(201);
    expect(lib.data).toMatchObject({ name: 'satzung.pdf', folderId: null });
    // Kommentarentwürfe bleiben privat
    const draft = (await (await upload(`/api/cards/${cardId}/comment-files`, pdf, 'entwurf.pdf', 'application/pdf')).json()) as Attachment;
    expect((await A.post(`/api/attachments/${draft.id}/to-library`, { folderId: null })).status).toBe(404);
    // Anhang löschen → Bibliotheksdatei bleibt abrufbar
    await A.del(`/api/attachments/${att.id}`);
    expect((await A.raw('GET', `/api/library/files/${lib.data.id}/download`)).status).toBe(200);
    // Verschieben in einen Ordner eines anderen Boards geht nicht
    const other = (await A.post<{ id: string }>('/api/boards', { title: 'Anderes' })).data.id;
    const foreign = (await A.post<{ id: string }>(`/api/boards/${other}/library/folders`, { name: 'Fremd', parentId: null })).data.id;
    expect((await A.patch(`/api/library/files/${lib.data.id}`, { folderId: foreign })).status).toBe(400);
    // Datei eines anderen Boards nicht an diese Karte hängen
    const r2 = await upload(`/api/boards/${other}/library/files`, pdf, 'fremd.pdf', 'application/pdf');
    const f2 = (await r2.json()) as LibraryFile;
    expect((await A.post(`/api/cards/${cardId}/attachments/from-library`, { fileId: f2.id })).status).toBe(404);
  });

  it('Board löschen entfernt Ordner und Bibliotheksdateien mit (keine Fremdschlüssel-Sperre)', async () => {
    const b = (await A.post<{ id: string }>('/api/boards', { title: 'Weg' })).data.id;
    const top = (await A.post<{ id: string }>(`/api/boards/${b}/library/folders`, { name: 'A', parentId: null })).data.id;
    const sub = (await A.post<{ id: string }>(`/api/boards/${b}/library/folders`, { name: 'B', parentId: top })).data.id;
    await upload(`/api/boards/${b}/library/files`, Buffer.from('x'), 'a.txt', 'text/plain', { folderId: sub });
    await db.delete(schema.board).where(eq(schema.board.id, b));
    expect(await db.select().from(schema.libraryFolder).where(eq(schema.libraryFolder.boardId, b))).toHaveLength(0);
  });
});

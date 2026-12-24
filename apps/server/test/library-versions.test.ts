import { existsSync } from 'node:fs';
import { crc32 } from 'node:zlib';
import { beforeAll, expect, it } from 'vitest';
import sharp from 'sharp';
import type { Attachment, CardDetail, LibraryFile, LibraryListing, LibraryUsage, LibraryVersion } from '@kaba/shared';
import { eq } from 'drizzle-orm';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';
import { storagePath } from '../src/storage.js';
import { db, schema } from '../src/db/index.js';
import { purgeLibraryTrash } from '../src/routes/library.js';
import { uniqueNames } from '../src/zip.js';

type App = Awaited<ReturnType<typeof makeApp>>;

/** Mini-ZIP-Leser für den Test: Namen und Inhalte über das zentrale Verzeichnis */
function readZip(buf: Buffer): { name: string; data: Buffer; crcOk: boolean }[] {
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const n = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = [];
  for (let i = 0; i < n; i++) {
    const crc = buf.readUInt32LE(p + 16);
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const off = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    const localName = buf.readUInt16LE(off + 26);
    const data = buf.subarray(off + 30 + localName, off + 30 + localName + size);
    out.push({ name, data, crcOk: crc32(data) >>> 0 === crc });
    p += 46 + nameLen;
  }
  return out;
}

dbDescribe('Bibliothek Stufe 2 (0.55): Fassungen, Papierkorb-Frist, Sammelaktionen, ZIP', () => {
  let app: App;
  let A: ReturnType<typeof client>;
  let V: ReturnType<typeof client>;
  let cookie: string;
  let viewerCookie: string;
  let boardId: string;
  let cardId: string;
  const upload = async (path: string, buf: Buffer, name: string, type: string, extra: Record<string, string> = {}, who = cookie) => {
    const fd = new FormData();
    fd.set('file', new File([new Uint8Array(buf)], name, { type }));
    for (const [k, v] of Object.entries(extra)) fd.set(k, v);
    return app.request(path, { method: 'POST', body: fd, headers: { cookie: who, origin: 'http://localhost:3999' } });
  };
  const png = (r: number) => sharp({ create: { width: 700, height: 400, channels: 3, background: { r, g: 40, b: 40 } } }).png().toBuffer();
  const list = async (qs = '') => (await A.get<LibraryListing>(`/api/boards/${boardId}/library${qs}`)).data;
  const zip = (ids: string[], who = cookie) => {
    const body = new URLSearchParams({ ids: ids.join(',') });
    return app.request(`/api/boards/${boardId}/library/zip`, { method: 'POST', body, headers: { cookie: who, origin: 'http://localhost:3999', 'content-type': 'application/x-www-form-urlencoded' } });
  };

  beforeAll(async () => {
    await resetDatabase();
    app = await makeApp();
    const anna = await createUser('anna@example.com', { first: true, name: 'Anna' });
    const vera = await createUser('vera@example.com', { name: 'Vera' });
    cookie = anna.cookie;
    viewerCookie = vera.cookie;
    A = client(app, anna.cookie);
    V = client(app, vera.cookie);
    boardId = (await A.post<{ id: string }>('/api/boards', { title: 'Verein' })).data.id;
    await A.post(`/api/boards/${boardId}/members`, { email: 'vera@example.com', role: 'viewer' });
    const col = (await A.get<{ columns: { id: string }[] }>(`/api/boards/${boardId}`)).data.columns[0]!.id;
    cardId = (await A.post<{ id: string }>(`/api/boards/${boardId}/cards`, { columnId: col, title: 'Sommerfest' })).data.id;
  });

  it('Neue Fassung: Karten behalten ihre Fassung, bis man sie bewusst aktualisiert; Titelbild bleibt', async () => {
    const v1 = (await (await upload(`/api/boards/${boardId}/library/files`, await png(200), 'Plakat.png', 'image/png')).json()) as LibraryFile;
    expect(v1.version).toBe(1);
    const att = (await A.post<Attachment>(`/api/cards/${cardId}/attachments/from-library`, { fileId: v1.id, asCover: true })).data;
    // Neue Fassung (andere Endung → Name passt sich an)
    const r = await upload(`/api/library/files/${v1.id}/versions`, await png(30), 'plakat-final.webp', 'image/webp');
    expect(r.status).toBe(201);
    const v2 = (await r.json()) as LibraryFile;
    expect(v2).toMatchObject({ id: v1.id, version: 2, name: 'Plakat.webp' });
    // Lesende dürfen keine Fassung hochladen
    expect((await upload(`/api/library/files/${v1.id}/versions`, await png(10), 'x.png', 'image/png', {}, viewerCookie)).status).toBe(403);

    const vers = (await V.get<LibraryVersion[]>(`/api/library/files/${v1.id}/versions`)).data;
    expect(vers.map((v) => [v.version, v.current, v.usage])).toEqual([
      [2, true, 0],
      [1, false, 1],
    ]);
    // Ältere Fassung ansehen/herunterladen (auch Lesende)
    expect((await app.request(vers[1]!.downloadUrl, { headers: { cookie: viewerCookie } })).status).toBe(200);

    // Verwendung zeigt die ältere Fassung
    let usage = (await A.get<LibraryUsage>(`/api/library/files/${v1.id}/usage`)).data;
    expect(usage.cards).toEqual([expect.objectContaining({ id: cardId, current: false, version: 1 })]);
    expect((await A.get<LibraryListing>(`/api/boards/${boardId}/library`)).data.files[0]!.usage).toBe(1);

    // Anhang aktualisieren → zeigt auf die neue Binärdatei, Titelbild bleibt (neue Fassung ist ein Bild)
    const up = await A.post<{ updated: number; cards: number }>(`/api/library/files/${v1.id}/update-attachments`, {});
    expect(up.data).toEqual({ updated: 1, cards: 1, skipped: 0 });
    const detail = (await A.get<CardDetail>(`/api/cards/${cardId}`)).data;
    const now = detail.attachments.find((x) => x.id === att.id)!;
    expect(now.filename).toBe('Plakat.webp');
    expect(detail.cover).toMatchObject({ type: 'image', attachmentId: att.id });
    usage = (await A.get<LibraryUsage>(`/api/library/files/${v1.id}/usage`)).data;
    expect(usage.cards[0]).toMatchObject({ current: true, version: 2 });
    // Fassung 1 liegt noch im Speicher (Fassungsliste hält sie)
    const [old] = await db.select().from(schema.libraryFileVersion).where(eq(schema.libraryFileVersion.fileId, v1.id));
    expect(existsSync(storagePath(old!.storageKey))).toBe(true);

    // Fassung 1 wiederherstellen → wird Fassung 3, nichts geht verloren
    const back = (await A.post<LibraryFile>(`/api/library/versions/${old!.id}/restore`, {})).data;
    expect(back).toMatchObject({ version: 3, name: 'Plakat.png', mime: 'image/png' });
    const vers2 = (await A.get<LibraryVersion[]>(`/api/library/files/${v1.id}/versions`)).data;
    expect(vers2.map((v) => v.version)).toEqual([3, 2, 1]);

    // Fassung 2 löschen: die Karte nutzt sie noch → Binärdatei bleibt
    const f2 = vers2.find((v) => v.version === 2)!;
    const [row2] = await db.select().from(schema.libraryFileVersion).where(eq(schema.libraryFileVersion.id, f2.id));
    expect((await V.del(`/api/library/versions/${f2.id}`)).status).toBe(403);
    expect((await A.del(`/api/library/versions/${f2.id}`)).status).toBe(204);
    expect(existsSync(storagePath(row2!.storageKey))).toBe(true);
    // Aktualisieren auf Fassung 3 → die Binärdatei von Fassung 2 hat keinen Bezug mehr und verschwindet
    expect((await A.post<{ updated: number }>(`/api/library/files/${v1.id}/update-attachments`, { attachmentIds: [att.id] })).data.updated).toBe(1);
    expect(existsSync(storagePath(row2!.storageKey))).toBe(false);
  });

  it('Neue Fassung ohne Bild entfernt das Titelbild der aktualisierten Karte', async () => {
    const f = (await (await upload(`/api/boards/${boardId}/library/files`, await png(90), 'Titel.png', 'image/png')).json()) as LibraryFile;
    await A.post(`/api/cards/${cardId}/attachments/from-library`, { fileId: f.id, asCover: true });
    await upload(`/api/library/files/${f.id}/versions`, Buffer.from('%PDF-1.4\n%%EOF'), 'Titel.pdf', 'application/pdf');
    await A.post(`/api/library/files/${f.id}/update-attachments`, {});
    expect((await A.get<CardDetail>(`/api/cards/${cardId}`)).data.cover).toBeNull();
  });

  it('Sammelaktionen: verschieben, Papierkorb, wiederherstellen, endgültig löschen', async () => {
    const folder = (await A.post<{ id: string }>(`/api/boards/${boardId}/library/folders`, { name: 'Archiv', parentId: null })).data.id;
    const ids: string[] = [];
    for (const n of ['a.txt', 'b.txt', 'c.txt']) ids.push(((await (await upload(`/api/boards/${boardId}/library/files`, Buffer.from(n), n, 'text/plain')).json()) as LibraryFile).id);
    const bulk = (body: object, who = A) => who.post<{ done: number }>(`/api/boards/${boardId}/library/bulk`, body);
    expect((await bulk({ action: 'move', fileIds: ids, folderId: folder }, V)).status).toBe(403);
    expect((await bulk({ action: 'move', fileIds: ids, folderId: folder })).data.done).toBe(3);
    expect((await list(`?folder=${folder}`)).files.map((f) => f.name)).toEqual(['a.txt', 'b.txt', 'c.txt']);
    // Endgültig löschen nur aus dem Papierkorb
    expect((await bulk({ action: 'delete', fileIds: ids })).status).toBe(409);
    await bulk({ action: 'trash', fileIds: ids });
    const trash = await list('?trash=1');
    expect(trash.files.filter((f) => ids.includes(f.id))).toHaveLength(3);
    const t = trash.files.find((f) => f.id === ids[0])!;
    expect(new Date(t.purgeAt!).getTime() - new Date(t.trashedAt!).getTime()).toBe(30 * 86_400_000);
    // Verschieben aus dem Papierkorb geht nicht
    expect((await bulk({ action: 'move', fileIds: ids, folderId: null })).status).toBe(409);
    await bulk({ action: 'restore', fileIds: [ids[0]!] });
    await bulk({ action: 'trash', fileIds: [ids[0]!] });
    expect((await bulk({ action: 'delete', fileIds: ids })).data.done).toBe(3);
    expect((await list('?trash=1')).files.filter((f) => ids.includes(f.id))).toHaveLength(0);
    // Fremde IDs → 404, nichts passiert
    expect((await bulk({ action: 'trash', fileIds: ['00000000-0000-4000-8000-000000000000'] })).status).toBe(404);
  });

  it('Papierkorb-Frist: nach 30 Tagen automatisch gelöscht (mit allen Fassungen), jüngere bleiben', async () => {
    const f = (await (await upload(`/api/boards/${boardId}/library/files`, Buffer.from('alt'), 'alt.txt', 'text/plain')).json()) as LibraryFile;
    await upload(`/api/library/files/${f.id}/versions`, Buffer.from('neu'), 'alt.txt', 'text/plain');
    const young = (await (await upload(`/api/boards/${boardId}/library/files`, Buffer.from('jung'), 'jung.txt', 'text/plain')).json()) as LibraryFile;
    await A.post(`/api/library/files/${f.id}/trash`, {});
    await A.post(`/api/library/files/${young.id}/trash`, {});
    const rows = await db.select().from(schema.libraryFileVersion).where(eq(schema.libraryFileVersion.fileId, f.id));
    const [cur] = await db.select().from(schema.libraryFile).where(eq(schema.libraryFile.id, f.id));
    await db.update(schema.libraryFile).set({ trashedAt: new Date(Date.now() - 31 * 86_400_000) }).where(eq(schema.libraryFile.id, f.id));
    expect(await purgeLibraryTrash()).toBe(1);
    const left = (await list('?trash=1')).files.map((x) => x.id);
    expect(left).toContain(young.id);
    expect(left).not.toContain(f.id);
    expect(existsSync(storagePath(cur!.storageKey))).toBe(false);
    expect(existsSync(storagePath(rows[0]!.storageKey))).toBe(false);
    expect(await db.select().from(schema.libraryFileVersion).where(eq(schema.libraryFileVersion.fileId, f.id))).toHaveLength(0);
  });

  it('ZIP: mehrere Dateien, doppelte Namen eindeutig, Prüfsummen stimmen; Lesende dürfen, Fremde nicht', async () => {
    const ids: string[] = [];
    for (const [n, body] of [
      ['Bericht.txt', 'eins'],
      ['bericht.txt', 'zwei'],
      ['Übersicht ä.txt', 'drei'],
    ] as const)
      ids.push(((await (await upload(`/api/boards/${boardId}/library/files`, Buffer.from(body), n, 'text/plain')).json()) as LibraryFile).id);
    const r = await zip(ids, viewerCookie);
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toBe('application/zip');
    const entries = readZip(Buffer.from(await r.arrayBuffer()));
    expect(entries.map((e) => e.name).sort()).toEqual(['Bericht.txt', 'bericht (2).txt', 'Übersicht ä.txt'].sort());
    expect(entries.every((e) => e.crcOk)).toBe(true);
    expect(entries.map((e) => e.data.toString()).sort()).toEqual(['drei', 'eins', 'zwei']);
    const fremd = await createUser('fremd2@example.com', { name: 'Fremd' });
    expect((await zip(ids, fremd.cookie)).status).toBe(404);
    expect((await zip([])).status).toBe(400);
    expect(uniqueNames(['a.png', 'A.png', 'a.png', 'b'])).toEqual(['a.png', 'A (2).png', 'a (3).png', 'b']);
  });
});

dbDescribe('Termine vor 1900 (0.55)', () => {
  it('Server lehnt Jahre außerhalb 1900–2999 ab; die Karte bleibt ladbar', async () => {
    await resetDatabase();
    const app = await makeApp();
    const anna = await createUser('anna@example.com', { first: true, name: 'Anna' });
    const A = client(app, anna.cookie);
    const boardId = (await A.post<{ id: string }>('/api/boards', { title: 'Termine' })).data.id;
    const col = (await A.get<{ columns: { id: string }[] }>(`/api/boards/${boardId}`)).data.columns[0]!.id;
    const card = (await A.post<{ id: string; version: number }>(`/api/boards/${boardId}/cards`, { columnId: col, title: 'X' })).data;
    const r = await A.patch(`/api/cards/${card.id}`, { dueAt: '0002-11-17T00:00:00.000Z', dueHasTime: false, expectedVersion: card.version });
    expect(r.status).toBe(400);
    expect((await A.patch(`/api/cards/${card.id}`, { dueAt: '2026-11-17T00:00:00.000Z', dueHasTime: false, expectedVersion: card.version })).status).toBe(200);
    expect((await A.get(`/api/boards/${boardId}`)).status).toBe(200);
  });
});

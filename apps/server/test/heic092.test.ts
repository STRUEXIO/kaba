import { readFileSync } from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { eq } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import type { LibraryFile } from '@kaba/shared';
import { client, createUser, hasDb, makeApp, resetDatabase } from './helpers';
import { backfillHeif, heifAvailable, isHeif } from '../src/storage';
import { db, schema } from '../src/db';

type App = Awaited<ReturnType<typeof makeApp>>;
type Att = { id: string; mime: string; isImage: boolean; width: number | null; height: number | null; thumbUrl: string | null; previewUrl: string | null };
const fixture = (n: string) => readFileSync(path.join(__dirname, 'fixtures', n));

describe('HEIC erkennen (0.92)', () => {
  it('an Typ, Endung oder Dateikopf', () => {
    expect(isHeif('image/heic', 'x')).toBe(true);
    expect(isHeif('', 'IMG_0001.HEIC')).toBe(true);
    expect(isHeif('application/octet-stream', 'foto', fixture('foto.heic'))).toBe(true);
    expect(isHeif('image/jpeg', 'foto.jpg', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]))).toBe(false);
  });
});

describe.skipIf(!hasDb || !heifAvailable())('HEIC-Fotos in der Vorschau (0.92)', () => {
  let app: App;
  let cookie: string;
  let A: ReturnType<typeof client>;
  let boardId: string;
  let cardId: string;
  const upload = async (p: string, buf: Buffer, name: string, type: string) => {
    const fd = new FormData();
    fd.set('file', new File([new Uint8Array(buf)], name, { type }));
    const r = await app.request(p, { method: 'POST', body: fd, headers: { cookie, origin: 'http://localhost:3999' } });
    expect(r.status, await r.clone().text()).toBeLessThan(300);
    return (await r.json()) as Att;
  };
  const pixel = async (url: string, x: number, y: number) => {
    const buf = Buffer.from(await (await app.request(url, { headers: { cookie } })).arrayBuffer());
    const { data, info } = await sharp(buf).raw().toBuffer({ resolveWithObject: true });
    const i = (Math.round(y * (info.height - 1)) * info.width + Math.round(x * (info.width - 1))) * info.channels;
    return { r: data[i]!, g: data[i + 1]!, b: data[i + 2]!, w: info.width, h: info.height };
  };

  beforeAll(async () => {
    await resetDatabase();
    app = await makeApp();
    const anna = await createUser('anna@example.com', { first: true, name: 'Anna' });
    cookie = anna.cookie;
    A = client(app, cookie);
    boardId = (await A.post<{ id: string }>('/api/boards', { title: 'Fotos' })).data.id;
    const col = (await A.get<{ columns: { id: string }[] }>(`/api/boards/${boardId}`)).data.columns[0]!.id;
    cardId = (await A.post<{ id: string }>(`/api/boards/${boardId}/cards`, { columnId: col, title: 'Baustelle' })).data.id;
  });

  it('Anhang: Vorschaubilder, Maße, Farben bleiben, Original unverändert', async () => {
    const a = await upload(`/api/cards/${cardId}/attachments`, fixture('foto.heic'), 'IMG_0815.HEIC', '');
    expect(a.mime).toBe('image/heic');
    expect(a.isImage).toBe(true);
    expect([a.width, a.height]).toEqual([900, 600]);
    expect(a.thumbUrl).toBeTruthy();
    const left = await pixel(a.thumbUrl!, 0.1, 0.5);
    const right = await pixel(a.thumbUrl!, 0.9, 0.5);
    expect(left.r).toBeGreaterThan(200);
    expect(left.b).toBeLessThan(60);
    expect(right.b).toBeGreaterThan(200);
    const orig = Buffer.from(await (await app.request(`/api/files/${a.id}/download`, { headers: { cookie } })).arrayBuffer());
    expect(orig.equals(fixture('foto.heic'))).toBe(true);
  });

  it('Drehung aus der Datei wird genau einmal angewendet', async () => {
    const a = await upload(`/api/cards/${cardId}/attachments`, fixture('foto-gedreht.heic'), 'hochkant.heic', 'image/heic');
    expect([a.width, a.height]).toEqual([600, 900]);
    const p = await pixel(a.previewUrl!, 0.5, 0.5);
    expect(p.h).toBeGreaterThan(p.w);
  });

  it('Bibliothek und Profilbild', async () => {
    const f = (await upload(`/api/boards/${boardId}/library/files`, fixture('foto.heic'), 'Logo.heic', 'application/octet-stream')) as unknown as LibraryFile;
    expect(f.isImage).toBe(true);
    expect(f.mime).toBe('image/heic');
    const fd = new FormData();
    fd.set('file', new File([new Uint8Array(fixture('foto-gedreht.heic'))], 'ich.heic', { type: 'image/heic' }));
    const r = await app.request('/api/me/avatar', { method: 'POST', body: fd, headers: { cookie, origin: 'http://localhost:3999' } });
    expect(r.status, await r.clone().text()).toBeLessThan(300);
  });

  it('ältere HEIC-Anhänge werden nachgerüstet; unlesbare nur einmal versucht', async () => {
    const a = await upload(`/api/cards/${cardId}/attachments`, fixture('foto.heic'), 'alt.heic', '');
    // Stand vor 0.92: kein Vorschaubild, Typ allgemein
    await db.update(schema.attachment).set({ variants: {}, width: null, height: null, placeholder: null, mime: 'application/octet-stream' }).where(eq(schema.attachment.id, a.id));
    const bad = await upload(`/api/cards/${cardId}/attachments`, Buffer.from('kein Foto'), 'kaputt.heic', '');
    expect(bad.isImage).toBe(false);
    expect(await backfillHeif()).toBeGreaterThanOrEqual(1);
    const [row] = await db.select().from(schema.attachment).where(eq(schema.attachment.id, a.id));
    expect(row!.mime).toBe('image/heic');
    expect(row!.width).toBe(900);
    expect(row!.variants.webp?.['640']).toBeTruthy();
    const [b] = await db.select().from(schema.attachment).where(eq(schema.attachment.id, bad.id));
    expect(b!.variants.noHeif).toBe(true);
    expect(await backfillHeif()).toBe(0);
  });
});

import { beforeAll, expect, it } from 'vitest';
import sharp from 'sharp';
import type { MediaItem } from '@kaba/shared';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

type App = Awaited<ReturnType<typeof makeApp>>;
type Res = { total: number; items: MediaItem[] };

dbDescribe('Medienübersicht (Z02, 0.41)', () => {
  let app: App;
  let A: ReturnType<typeof client>;
  let annaCookie: string;
  let boardId: string;
  const upload = async (path: string, buf: Buffer, name: string, type: string) => {
    const fd = new FormData();
    fd.set('file', new File([new Uint8Array(buf)], name, { type }));
    const r = await app.request(path, { method: 'POST', body: fd, headers: { cookie: annaCookie, origin: 'http://localhost:3999' } });
    expect(r.status, await r.clone().text()).toBeLessThan(300);
    return (await r.json()) as { id: string };
  };
  const list = async (who: ReturnType<typeof client>, qs = '') => (await who.get<Res>(`/api/boards/${boardId}/media${qs}`)).data;

  beforeAll(async () => {
    await resetDatabase();
    app = await makeApp();
    const anna = await createUser('anna@example.com', { first: true, name: 'Anna' });
    await createUser('ben@example.com', { name: 'Ben' });
    annaCookie = anna.cookie;
    A = client(app, anna.cookie);
    boardId = (await A.post<{ id: string }>('/api/boards', { title: 'Messe' })).data.id;
    const col = (await A.get<{ columns: { id: string }[] }>(`/api/boards/${boardId}`)).data.columns[0]!.id;
    const c1 = (await A.post<{ id: string; version: number }>(`/api/boards/${boardId}/cards`, { columnId: col, title: 'Plakat' })).data;
    const c2 = (await A.post<{ id: string; version: number }>(`/api/boards/${boardId}/cards`, { columnId: col, title: 'Vertrag' })).data;
    const img = await sharp({ create: { width: 800, height: 600, channels: 3, background: { r: 10, g: 100, b: 200 } } }).png().toBuffer();
    await upload(`/api/cards/${c1.id}/attachments`, img, 'plakat-entwurf.png', 'image/png');
    await upload(`/api/cards/${c2.id}/attachments`, Buffer.from('%PDF-1.4\n%%EOF'), 'vertrag.pdf', 'application/pdf');
    await upload(`/api/cards/${c2.id}/attachments`, Buffer.from('a;b\n1;2'), 'liste.csv', 'text/csv');
    // Entwurf eines Kommentars: unsichtbar
    await upload(`/api/cards/${c1.id}/comment-files`, Buffer.from('geheim'), 'entwurf.txt', 'text/plain');
    // Archivierte Karte
    const c3 = (await A.post<{ id: string; version: number }>(`/api/boards/${boardId}/cards`, { columnId: col, title: 'Alt' })).data;
    await upload(`/api/cards/${c3.id}/attachments`, Buffer.from('alt'), 'alt.txt', 'text/plain');
    expect((await A.del(`/api/cards/${c3.id}`)).status).toBeLessThan(300);
  });

  it('Filter nach Art, Suche, Sortierung; keine Entwürfe; Archiv nur auf Wunsch', async () => {
    const all = await list(A);
    expect(all.items.map((x) => x.filename).sort()).toEqual(['liste.csv', 'plakat-entwurf.png', 'vertrag.pdf']);
    expect(all.items.every((x) => x.cardTitle)).toBe(true);
    expect((await list(A, '?type=image')).items.map((x) => x.filename)).toEqual(['plakat-entwurf.png']);
    expect((await list(A, '?type=pdf')).items.map((x) => x.filename)).toEqual(['vertrag.pdf']);
    expect((await list(A, '?type=doc')).items.map((x) => x.filename)).toEqual(['liste.csv']);
    // Suche nach Kartentitel
    expect((await list(A, '?q=Vertrag')).items.map((x) => x.filename).sort()).toEqual(['liste.csv', 'vertrag.pdf']);
    expect((await list(A, '?q=%25')).total).toBe(0); // Platzhalter werden nicht ausgewertet
    expect((await list(A, '?sort=name')).items.map((x) => x.filename)).toEqual(['liste.csv', 'plakat-entwurf.png', 'vertrag.pdf']);
    expect((await list(A, '?archived=1')).items.some((x) => x.filename === 'alt.txt' && x.cardArchived)).toBe(true);
    const img = all.items.find((x) => x.isImage)!;
    expect(img.thumbUrl).toMatch(/^\/api\/files\//);
  });

  it('Nur mit Zugriff aufs Board', async () => {
    const ben = client(app, (await createUser('x@example.com')).cookie);
    expect((await ben.get(`/api/boards/${boardId}/media`)).status).toBe(404);
  });
});

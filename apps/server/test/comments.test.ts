import { beforeAll, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';

type Att = { id: string; filename: string; commentId: string | null; isImage: boolean };
type Cm = { id: string; body: string; format: number; mentionIds: string[]; attachments: Att[] };
type CardD = { attachments: Att[] };

dbDescribe('Kommentare mit Formatierung und Dateien', () => {
  let app: Awaited<ReturnType<typeof makeApp>>;
  let o: ReturnType<typeof client>;
  let k: ReturnType<typeof client>;
  let v: ReturnType<typeof client>;
  let kCookie: string;
  let oCookie: string;
  let ownerId: string;
  let cardId: string;

  const upload = async (cookie: string, path: string, name: string, type: string, content: BlobPart = 'inhalt') => {
    const form = new FormData();
    form.append('file', new File([content], name, { type }));
    const res = await app.request(path, { method: 'POST', body: form, headers: { cookie, origin: 'http://localhost:3999' } });
    return { status: res.status, data: (await res.json().catch(() => null)) as Att };
  };
  const fileStatus = async (cookie: string, id: string) =>
    (await app.request(`/api/files/${id}/orig`, { headers: { cookie, origin: 'http://localhost:3999' } })).status;
  const comments = async (c = o) => (await c.get<{ comments: Cm[] }>(`/api/cards/${cardId}/comments`)).data.comments;
  const detail = async () => (await o.get<CardD>(`/api/cards/${cardId}`)).data;

  beforeAll(async () => {
    await resetDatabase();
    app = await makeApp();
    const owner = await createUser('owner@example.com', { first: true, name: 'Olga' });
    const kom = await createUser('kom@example.com', { name: 'Kai' });
    const view = await createUser('view@example.com', { name: 'Vera' });
    oCookie = owner.cookie;
    kCookie = kom.cookie;
    ownerId = owner.id;
    o = client(app, owner.cookie);
    k = client(app, kom.cookie);
    v = client(app, view.cookie);
    const board = (await o.post<{ id: string }>('/api/boards', { title: 'Kommentare' })).data;
    await o.post(`/api/boards/${board.id}/members`, { email: 'kom@example.com', role: 'commenter' });
    await o.post(`/api/boards/${board.id}/members`, { email: 'view@example.com', role: 'viewer' });
    const snap = (await o.get<{ columns: { id: string }[] }>(`/api/boards/${board.id}`)).data;
    cardId = (await o.post<{ id: string }>(`/api/boards/${board.id}/cards`, { columnId: snap.columns[0]!.id, title: 'K' })).data.id;
  });

  it('Kommentierende laden Dateien nur für Kommentare hoch; Entwürfe sieht nur, wer sie hochgeladen hat', async () => {
    expect((await upload(kCookie, `/api/cards/${cardId}/attachments`, 'a.txt', 'text/plain')).status).toBe(403);
    const r = await upload(kCookie, `/api/cards/${cardId}/comment-files`, 'entwurf.txt', 'text/plain');
    expect(r.status).toBe(201);
    expect((await detail()).attachments.some((a) => a.id === r.data.id)).toBe(false);
    expect(await fileStatus(kCookie, r.data.id)).toBe(200);
    expect(await fileStatus(oCookie, r.data.id)).toBe(404);
    expect((await v.post(`/api/cards/${cardId}/comments`, { body: 'x' })).status).toBe(403);
    const vr = await upload((await createUser('x@example.com')).cookie, `/api/cards/${cardId}/comment-files`, 'n.txt', 'text/plain');
    expect(vr.status).toBe(404);
  });

  it('veröffentlicht Text, Erwähnung und Dateien gemeinsam; HTML wird bereinigt', async () => {
    const a1 = (await upload(kCookie, `/api/cards/${cardId}/comment-files`, 'plan.txt', 'text/plain')).data;
    const a2 = (await upload(kCookie, `/api/cards/${cardId}/comment-files`, 'liste.csv', 'text/csv')).data;
    const body = `<p>Hallo <span data-mention="${ownerId}" data-label="Olga">@Olga</span><script>alert(1)</script> <a href="javascript:x">böse</a> <strong>fett</strong></p>`;
    const r = await k.post<Cm>(`/api/cards/${cardId}/comments`, { body, format: 2, attachmentIds: [a1.id, a2.id], clientId: 'client-0001' });
    expect(r.status).toBe(201);
    expect(r.data.format).toBe(2);
    expect(r.data.body).toBe(`<p>Hallo <span data-mention="${ownerId}" data-label="Olga">@Olga</span> böse <strong>fett</strong></p>`);
    expect(r.data.mentionIds).toEqual([ownerId]);
    expect(r.data.attachments.map((a) => a.filename)).toEqual(['plan.txt', 'liste.csv']);
    // Unter „Dateien“ genau einmal, mit Verweis auf den Kommentar
    const files = (await detail()).attachments.filter((a) => a.commentId === r.data.id);
    expect(files.map((a) => a.id).sort()).toEqual([a1.id, a2.id].sort());
    expect(await fileStatus(oCookie, a1.id)).toBe(200);
    // Benachrichtigung mit lesbarem Text
    const items = (await o.get<{ notifications: { text: string; type: string }[] }>('/api/notifications')).data.notifications;
    expect(items.find((n) => n.type === 'mentioned')?.text).toBe('Hallo @Olga böse fett');
  });

  it('erneutes Senden mit derselben clientId legt keinen zweiten Kommentar an', async () => {
    const before = (await comments()).length;
    const r = await k.post<Cm>(`/api/cards/${cardId}/comments`, { body: '<p>Hallo</p>', format: 2, clientId: 'client-0001' });
    expect(r.status).toBe(200);
    expect(r.data.attachments).toHaveLength(2);
    expect((await comments()).length).toBe(before);
  });

  it('Dateien gehören zu genau einem Kommentar; unvollständige Kommentare entstehen nie', async () => {
    const used = (await comments())[0]!.attachments[0]!.id;
    const before = (await comments()).length;
    const r = await k.post(`/api/cards/${cardId}/comments`, { body: '<p>nochmal</p>', format: 2, attachmentIds: [used] });
    expect(r.status).toBe(409);
    // Fremder Entwurf
    const fremd = (await upload(oCookie, `/api/cards/${cardId}/comment-files`, 'o.txt', 'text/plain')).data;
    expect((await k.post(`/api/cards/${cardId}/comments`, { body: '<p>x</p>', format: 2, attachmentIds: [fremd.id] })).status).toBe(409);
    expect((await comments()).length).toBe(before);
  });

  it('nur Bild oder nur Datei ist erlaubt, ganz leer nicht', async () => {
    expect((await k.post(`/api/cards/${cardId}/comments`, { body: '<p> </p>', format: 2 })).status).toBe(400);
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
    const img = (await upload(kCookie, `/api/cards/${cardId}/comment-files`, 'foto.png', 'image/png', png)).data;
    const r = await k.post<Cm>(`/api/cards/${cardId}/comments`, { body: '', format: 2, attachmentIds: [img.id] });
    expect(r.status).toBe(201);
    expect(r.data.attachments[0]!.isImage).toBe(true);
  });

  it('alte Kommentare (reiner Text) bleiben gültig', async () => {
    const r = await o.post<Cm>(`/api/cards/${cardId}/comments`, { body: '<b>kein HTML</b> @Kai', mentionIds: [] });
    expect(r.status).toBe(201);
    expect(r.data.format).toBe(1);
    expect(r.data.body).toBe('<b>kein HTML</b> @Kai');
    // Bearbeiten im neuen Editor stellt auf das neue Format um
    const e = await o.patch<Cm>(`/api/comments/${r.data.id}`, { body: '<p><em>neu</em></p>', format: 2 });
    expect(e.data.format).toBe(2);
    expect(e.data.body).toBe('<p><em>neu</em></p>');
  });

  it('eigene Kommentardateien löschen ohne Bearbeitungsrecht, fremde nicht', async () => {
    const own = (await comments()).find((c) => c.attachments.length === 2)!;
    expect((await k.del(`/api/attachments/${own.attachments[1]!.id}`)).status).toBe(204);
    const other = (await upload(oCookie, `/api/cards/${cardId}/attachments`, 'karte.txt', 'text/plain')).data;
    expect((await k.del(`/api/attachments/${other.id}`)).status).toBe(403);
  });

  it('Kommentar löschen entfernt seine Dateien', async () => {
    const own = (await comments()).find((c) => c.attachments.length === 1 && c.attachments[0]!.filename === 'plan.txt')!;
    expect((await k.del(`/api/comments/${own.id}`)).status).toBe(204);
    expect((await detail()).attachments.some((a) => a.id === own.attachments[0]!.id)).toBe(false);
  });

  it('nie gesendete Entwürfe werden nach zwei Tagen aufgeräumt', async () => {
    const d = (await upload(kCookie, `/api/cards/${cardId}/comment-files`, 'alt.txt', 'text/plain')).data;
    const { db, schema } = await import('../src/db/index.js');
    await db.update(schema.attachment).set({ createdAt: sql`now() - interval '3 days'` as unknown as Date }).where(eq(schema.attachment.id, d.id));
    const { cleanupDraftAttachments } = await import('../src/routes/cards.js');
    expect(await cleanupDraftAttachments()).toBeGreaterThanOrEqual(1);
    expect(await fileStatus(kCookie, d.id)).toBe(404);
  });
});

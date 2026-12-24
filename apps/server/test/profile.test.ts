import { beforeAll, expect, it } from 'vitest';
import sharp from 'sharp';
import { eq } from 'drizzle-orm';
import type { Attachment, Me, PersonInfo } from '@kaba/shared';
import { client, createUser, dbDescribe, makeApp, resetDatabase } from './helpers';
import { db, schema } from '../src/db/index.js';
import { backfillLargeVariants } from '../src/routes/cards.js';

type App = Awaited<ReturnType<typeof makeApp>>;

dbDescribe('Profil, Profilbild und Bildvorschau (0.35)', () => {
  let app: App;
  let anna: Awaited<ReturnType<typeof createUser>>;
  let ben: Awaited<ReturnType<typeof createUser>>;
  let fremd: Awaited<ReturnType<typeof createUser>>;
  let boardId: string;
  let colId: string;
  const A = () => client(app, anna.cookie);
  const raw = (path: string, cookie?: string) => app.request(path, { headers: cookie ? { cookie } : {} });
  const upload = async (cookie: string, path: string, buf: Buffer, name: string, type: string) => {
    const fd = new FormData();
    fd.set('file', new File([new Uint8Array(buf)], name, { type }));
    const res = await app.request(path, { method: 'POST', body: fd, headers: { cookie, origin: 'http://localhost:3999' } });
    return { status: res.status, data: (await res.json()) as Record<string, unknown> };
  };
  const jpeg = (w: number, h: number) => sharp({ create: { width: w, height: h, channels: 3, background: { r: 30, g: 120, b: 200 } } }).jpeg().toBuffer();

  beforeAll(async () => {
    await resetDatabase();
    app = await makeApp();
    anna = await createUser('anna@example.com', { first: true, name: 'Anna Apfel' });
    ben = await createUser('ben@example.com', { name: 'Ben Birne' });
    fremd = await createUser('fremd@example.com', { name: 'Fremd' });
    boardId = (await A().post<{ id: string }>('/api/boards', { title: 'Messe' })).data.id;
    await A().post(`/api/boards/${boardId}/members`, { email: 'ben@example.com', role: 'viewer' });
    colId = (await A().get<{ columns: { id: string }[] }>(`/api/boards/${boardId}`)).data.columns[0]!.id;
  });

  it('Profilangaben speichern und prüfen', async () => {
    const me0 = (await A().get<Me>('/api/me')).data;
    expect(me0.profile).toMatchObject({ company: '', visible: true });
    const bad = await A().put('/api/me/profile', { ...me0.profile, phone: 'ruf an!' });
    expect(bad.status).toBe(400);
    expect((await A().put('/api/me/profile', { ...me0.profile, website: 'javascript:alert(1)' })).status).toBe(400);
    const ok = await A().put('/api/me/profile', {
      ...me0.profile,
      company: 'Apfel GmbH',
      jobTitle: 'Projektleitung',
      phone: '+49 711 123-45',
      website: 'https://apfel.example',
      about: 'Ansprechbar für Messen.',
    });
    expect(ok.status).toBe(200);
    expect((await A().get<Me>('/api/me')).data.profile).toMatchObject({ company: 'Apfel GmbH', phone: '+49 711 123-45' });
  });

  it('Andere sehen das Profil nur mit gemeinsamem Board; Kurzzeile in der Mitgliederliste', async () => {
    const seen = await client(app, ben.cookie).get<PersonInfo>(`/api/people/${anna.id}`);
    expect(seen.status).toBe(200);
    expect(seen.data).toMatchObject({ name: 'Anna Apfel', email: 'anna@example.com', profile: { company: 'Apfel GmbH', jobTitle: 'Projektleitung' } });
    expect((await client(app, fremd.cookie).get(`/api/people/${anna.id}`)).status).toBe(404);
    const snap = (await client(app, ben.cookie).get<{ members: { id: string; headline?: string }[] }>(`/api/boards/${boardId}`)).data;
    expect(snap.members.find((m) => m.id === anna.id)?.headline).toBe('Projektleitung · Apfel GmbH');

    // Nicht freigegeben: nur Name, Bild, E-Mail
    const me = (await A().get<Me>('/api/me')).data;
    await A().put('/api/me/profile', { ...me.profile, visible: false });
    const hidden = (await client(app, ben.cookie).get<PersonInfo>(`/api/people/${anna.id}`)).data;
    expect(hidden.profile).toBeNull();
    expect(hidden.email).toBe('anna@example.com');
    expect((await A().get<PersonInfo>(`/api/people/${anna.id}`)).data.profile).not.toBeNull(); // selbst immer
    const snap2 = (await client(app, ben.cookie).get<{ members: { id: string; headline?: string }[] }>(`/api/boards/${boardId}`)).data;
    expect(snap2.members.find((m) => m.id === anna.id)?.headline ?? '').toBe('');
    await A().put('/api/me/profile', { ...me.profile, visible: true });
  });

  it('Profilbild: quadratisch verkleinert, nur für Angemeldete, altes wird ersetzt und entfernt', async () => {
    const big = await jpeg(3000, 2000);
    expect((await upload(anna.cookie, '/api/me/avatar', Buffer.from('<svg/>'), 'x.png', 'image/png')).status).toBe(415);
    const up = await upload(anna.cookie, '/api/me/avatar', big, 'ich.jpg', 'image/jpeg');
    expect(up.status, JSON.stringify(up.data)).toBe(201);
    const image = up.data.image as string;
    expect(image).toMatch(/^\/api\/avatars\//);
    const r256 = await raw(`${image}?s=256`, ben.cookie);
    expect(r256.status).toBe(200);
    const meta = await sharp(Buffer.from(await r256.arrayBuffer())).metadata();
    expect([meta.width, meta.height, meta.format]).toEqual([256, 256, 'webp']);
    const r64 = await raw(`${image}?s=64`, ben.cookie);
    expect((await sharp(Buffer.from(await r64.arrayBuffer())).metadata()).width).toBe(64);
    expect((await raw(`${image}?s=256`)).status).toBe(401);
    expect((await A().get<Me>('/api/me')).data.image).toBe(image);

    // Neues Bild: alte Adresse ist weg
    const up2 = await upload(anna.cookie, '/api/me/avatar', await jpeg(400, 400), 'neu.jpg', 'image/jpeg');
    expect(up2.data.image).not.toBe(image);
    expect((await raw(`${image}?s=64`, ben.cookie)).status).toBe(404);
    expect((await A().del('/api/me/avatar')).status).toBe(204);
    expect((await A().get<Me>('/api/me')).data.image).toBeNull();
    expect((await raw(`${up2.data.image as string}?s=64`, ben.cookie)).status).toBe(404);
  });

  it('Fremde Bildadressen lassen sich nicht über Better Auth setzen', async () => {
    const r = await A().post('/api/auth/update-user', { image: 'https://tracker.example/pixel.png', name: 'Anna A. Apfel' });
    expect(r.status).toBeLessThan(500);
    const [u] = await db.select({ image: schema.user.image, name: schema.user.name }).from(schema.user).where(eq(schema.user.id, anna.id));
    expect(u!.image).toBeNull();
    expect(u!.name).toBe('Anna A. Apfel'); // der Rest der Änderung gilt weiter
    await A().post('/api/auth/update-user', { name: 'Anna Apfel' });
  });

  it('Große Bilder: Vorschauvariante statt Original, Original bleibt zum Download; Nachrüstung für alte Bilder', async () => {
    const card = (await A().post<{ id: string }>(`/api/boards/${boardId}/cards`, { columnId: colId, title: 'Plakat' })).data;
    const big = await jpeg(4000, 3000);
    const up = await upload(anna.cookie, `/api/cards/${card.id}/attachments`, big, 'plakat.jpg', 'image/jpeg');
    expect(up.status).toBe(201);
    const att = up.data as unknown as Attachment;
    expect(att.previewUrl).toBe(`/api/files/${att.id}/2048`);
    expect(att.previewWidth).toBe(2048);
    const prev = await raw(att.previewUrl!, anna.cookie);
    expect((await sharp(Buffer.from(await prev.arrayBuffer())).metadata()).width).toBe(2048);
    const orig = await raw(`/api/files/${att.id}/download`, anna.cookie);
    expect((await sharp(Buffer.from(await orig.arrayBuffer())).metadata()).width).toBe(4000);

    // Altbestand ohne 2048: Nachrüstung
    const [row] = await db.select().from(schema.attachment).where(eq(schema.attachment.id, att.id));
    const webp = { ...(row!.variants.webp ?? {}) } as Record<string, string>;
    delete webp['2048'];
    await db.update(schema.attachment).set({ variants: { ...row!.variants, webp } }).where(eq(schema.attachment.id, att.id));
    const before = (await A().get<{ attachments: Attachment[] }>(`/api/cards/${card.id}`)).data.attachments.find((a) => a.id === att.id)!;
    expect(before.previewUrl).toBe(`/api/files/${att.id}/1280`);
    expect(await backfillLargeVariants()).toBe(1);
    const after = (await A().get<{ attachments: Attachment[] }>(`/api/cards/${card.id}`)).data.attachments.find((a) => a.id === att.id)!;
    expect(after.previewUrl).toBe(`/api/files/${att.id}/2048`);
    expect(await backfillLargeVariants()).toBe(0);
  });
});

import { trK } from '../locale.js';
/*
 * Profil (0.35): freiwillige Angaben, Profilbild und die Profilansicht anderer Personen.
 * Profilbilder werden beim Hochladen quadratisch zugeschnitten, verkleinert (64/256 px) und ohne
 * Metadaten gespeichert; das Original wird nicht aufbewahrt.
 */
import { createReadStream } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { HTTPException } from 'hono/http-exception';
import { eq, sql as dsql } from 'drizzle-orm';
import sharp from 'sharp';
import { EMPTY_PROFILE, userProfileSchema, type PersonInfo, type UserProfile } from '@kaba/shared';
import { noGuests, requireUser, type AppEnv } from '../access.js';
import { db, schema } from '../db/index.js';
import { isHeif, sharpInput, storagePath } from '../storage.js';

export const AVATAR_SIZES = [64, 256] as const;
const MAX_AVATAR_BYTES = 10 * 1024 * 1024;

export const profileOf = (p: Partial<UserProfile> | null | undefined): UserProfile => ({ ...EMPTY_PROFILE, ...(p ?? {}) });

/** Teilen zwei Personen ein Board oder ein Team? */
async function related(a: string, b: string): Promise<boolean> {
  if (a === b) return true;
  const rows = (await db.execute(dsql`
    select 1 from board_access x join board_access y on y.board_id = x.board_id where x.user_id = ${a} and y.user_id = ${b}
    union all
    select 1 from team_member x join team_member y on y.team_id = x.team_id where x.user_id = ${a} and y.user_id = ${b}
    limit 1`)) as unknown as unknown[];
  return rows.length > 0;
}

export const people = new Hono<AppEnv>()
  .use(requireUser)

  .put('/me/profile', noGuests, zValidator('json', userProfileSchema), async (c) => {
    const user = c.get('user');
    const body = c.req.valid('json');
    await db.update(schema.user).set({ profile: body, updatedAt: new Date() }).where(eq(schema.user.id, user.id));
    return c.json(body);
  })

  .post('/me/avatar', async (c) => {
    const user = c.get('user');
    const len = Number(c.req.header('content-length') ?? 0);
    if (len > MAX_AVATAR_BYTES + 64 * 1024) throw new HTTPException(413, { message: trK("Das Foto ist zu groß (max. 10 MB).") });
    const body = await c.req.parseBody();
    const file = body.file;
    if (!(file instanceof File)) throw new HTTPException(400, { message: trK("Datei fehlt") });
    if (file.size > MAX_AVATAR_BYTES) throw new HTTPException(413, { message: trK("Das Foto ist zu groß (max. 10 MB).") });
    const buf = Buffer.from(await file.arrayBuffer());
    const head = buf.subarray(0, 16).toString('hex');
    const heif = isHeif('', '', buf); // 0.92: iPhone-Fotos (HEIC) – Typ/Name zählen hier nicht, nur der Dateikopf
    const ok = heif || head.startsWith('ffd8ff') || head.startsWith('89504e470d0a1a0a') || (head.startsWith('52494646') && head.slice(16, 24) === '57454250');
    if (!ok) throw new HTTPException(415, { message: trK("Bitte ein JPEG-, PNG-, WebP- oder HEIC-Foto hochladen.") });
    const src = heif ? await sharpInput(buf, 'image/heic', 'foto.heic') : { input: buf, decoded: false };
    if (!src) throw new HTTPException(415, { message: trK("Das Foto ließ sich nicht lesen.") });
    const v = randomBytes(8).toString('hex');
    const dir = `avatars/${user.id}`;
    await mkdir(storagePath(dir), { recursive: true });
    try {
      for (const s of AVATAR_SIZES) {
        // Quadratisch um die Bildmitte (bzw. das auffälligste Motiv), ohne Metadaten
        const img = sharp(src.input, { failOn: 'error', limitInputPixels: 40_000_000 });
        const out = await (src.decoded ? img : img.rotate()).resize(s, s, { fit: 'cover', position: sharp.strategy.attention }).webp({ quality: 85 }).toBuffer();
        await writeFile(storagePath(`${dir}/${v}-${s}.webp`), out);
      }
    } catch {
      throw new HTTPException(415, { message: trK("Das Foto ließ sich nicht lesen.") });
    }
    const [old] = await db.select({ image: schema.user.image }).from(schema.user).where(eq(schema.user.id, user.id));
    const image = `/api/avatars/${user.id}/${v}`;
    await db.update(schema.user).set({ image, updatedAt: new Date() }).where(eq(schema.user.id, user.id));
    // Vorheriges Bild entfernen
    const prev = old?.image?.match(/^\/api\/avatars\/[^/]+\/([a-z0-9]+)$/)?.[1];
    if (prev) for (const s of AVATAR_SIZES) await rm(storagePath(`${dir}/${prev}-${s}.webp`), { force: true });
    return c.json({ image }, 201);
  })

  .delete('/me/avatar', async (c) => {
    const user = c.get('user');
    await db.update(schema.user).set({ image: null, updatedAt: new Date() }).where(eq(schema.user.id, user.id));
    await rm(storagePath(`avatars/${user.id}`), { recursive: true, force: true });
    return c.body(null, 204);
  })

  /** Profilbild: für angemeldete Personen (auch Gäste), wie der Name in Mitgliederlisten */
  .get('/avatars/:userId/:v', async (c) => {
    const userId = c.req.param('userId');
    const v = c.req.param('v');
    const s = c.req.query('s') === '64' ? 64 : 256;
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(userId) || !/^[a-z0-9]{6,32}$/.test(v)) throw new HTTPException(404);
    const [u] = await db.select({ image: schema.user.image }).from(schema.user).where(eq(schema.user.id, userId));
    if (u?.image !== `/api/avatars/${userId}/${v}`) throw new HTTPException(404);
    c.header('Content-Type', 'image/webp');
    c.header('Cache-Control', 'private, max-age=31536000, immutable');
    c.header('X-Content-Type-Options', 'nosniff');
    return c.body(Readable.toWeb(createReadStream(storagePath(`avatars/${userId}/${v}-${s}.webp`))) as ReadableStream);
  })

  /** Profil einer Person: nur bei gemeinsamem Board oder Team; Angaben nur, wenn freigegeben */
  .get('/people/:id', async (c) => {
    const user = c.get('user');
    const id = c.req.param('id');
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id) || !(await related(user.id, id))) throw new HTTPException(404, { message: trK("Diese Person gibt es nicht oder ihr teilt kein Board.") });
    const [u] = await db
      .select({ id: schema.user.id, name: schema.user.name, email: schema.user.email, image: schema.user.image, guest: schema.user.isAnonymous, profile: schema.user.profile })
      .from(schema.user)
      .where(eq(schema.user.id, id));
    if (!u) throw new HTTPException(404);
    const p = profileOf(u.profile);
    const { visible, ...fields } = p;
    const out: PersonInfo = {
      id: u.id,
      name: u.name,
      image: u.image,
      email: u.guest || user.isGuest ? '' : u.email,
      guest: u.guest,
      profile: u.guest ? null : visible || id === user.id ? fields : null,
    };
    return c.json(out);
  });

import { trK } from '../locale.js';
/*
 * Erscheinungsbild: Einstellungen je Ebene, Medien-Upload und autorisierte Auslieferung (U01, T01–T05, S01).
 */
import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { HTTPException } from 'hono/http-exception';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { roleAtLeast, saveBrandingSchema, teamRoleAtLeast, type BrandingEditState, type BrandingValues } from '@kaba/shared';
import { requireUser, boardRole, assertBoard, noGuests, type AppEnv } from '../access.js';
import { auth } from '../auth.js';
import { db, schema } from '../db/index.js';
import { emitEvent } from '../events.js';
import { assertTeam, audit, teamRole } from '../grants.js';
import { storagePath } from '../storage.js';
import { sha256 } from '../tokens.js';
import { canSubmitInternal } from '../forms.js';
import { shareLinkBoard } from './share.js';
import { invitationBoard } from './invites.js';
import {
  assetInBoardBranding,
  assetInTeamBranding,
  assetUrl,
  editView,
  loadConfig,
  resolveBoard,
  saveConfig,
  storeBrandAsset,
  valuesOf,
  type AssetCtx,
  type BrandTarget,
} from '../branding.js';

const uuid = z.string().uuid();

async function editState(t: BrandTarget, canEdit: boolean): Promise<BrandingEditState> {
  const row = await loadConfig(t);
  const values = valuesOf(row);
  const { resolved, parent } = await editView(t, values);
  const ctx: AssetCtx = t.scope === 'team' ? { team: t.teamId } : t.scope === 'board' ? { board: t.boardId } : null;
  const own = await db
    .select()
    .from(schema.brandingAsset)
    .where(
      t.scope === 'instance'
        ? eq(schema.brandingAsset.scope, 'instance')
        : t.scope === 'team'
          ? eq(schema.brandingAsset.teamId, t.teamId)
          : eq(schema.brandingAsset.boardId, t.boardId),
    );
  const assets: BrandingEditState['assets'] = {};
  for (const a of own) {
    const variant = a.kind === 'logo' ? (a.variants.h128 ? 'h128' : Object.keys(a.variants)[0]!) : (a.variants.w960 ? 'w960' : Object.keys(a.variants)[0]!);
    assets[a.id] = { url: assetUrl(a, variant, ctx), width: a.width, height: a.height, kind: a.kind };
  }
  return { scope: t.scope, values, version: row?.version ?? 0, resolved, parent, assets, canEdit };
}

/** Alle betroffenen offenen Boards neu einfärben (U02) */
async function notifyBoards(boardIds: string[], actorId: string) {
  for (const boardId of boardIds) await db.transaction((tx) => emitEvent(tx, { boardId, type: 'branding.changed', actorId }));
}

export const branding = new Hono<AppEnv>()
  .use(requireUser)

  /* ---------- Installation (Administration) ---------- */
  .get('/branding/instance', async (c) => {
    const user = c.get('user');
    const [u] = await db.select({ isAdmin: schema.user.isAdmin }).from(schema.user).where(eq(schema.user.id, user.id));
    if (!u?.isAdmin) throw new HTTPException(403, { message: trK("Nur für die Administration.") });
    return c.json(await editState({ scope: 'instance' }, true));
  })
  .put('/branding/instance', zValidator('json', saveBrandingSchema), async (c) => {
    const user = c.get('user');
    const [u] = await db.select({ isAdmin: schema.user.isAdmin }).from(schema.user).where(eq(schema.user.id, user.id));
    if (!u?.isAdmin) throw new HTTPException(403, { message: trK("Nur für die Administration.") });
    const { values, version } = c.req.valid('json');
    await saveConfig({ scope: 'instance' }, values as BrandingValues, version, user.id);
    return c.json(await editState({ scope: 'instance' }, true));
  })

  /* ---------- Team (Administratoren und Besitzer) ---------- */
  .get('/teams/:id/branding', async (c) => {
    const user = c.get('user');
    const teamId = uuid.parse(c.req.param('id'));
    const role = await assertTeam(teamId, user.id, 'member');
    return c.json(await editState({ scope: 'team', teamId }, teamRoleAtLeast(role, 'admin')));
  })
  .put('/teams/:id/branding', zValidator('json', saveBrandingSchema), async (c) => {
    const user = c.get('user');
    const teamId = uuid.parse(c.req.param('id'));
    await assertTeam(teamId, user.id, 'admin');
    const { values, version } = c.req.valid('json');
    await saveConfig({ scope: 'team', teamId }, values as BrandingValues, version, user.id);
    await audit(db, { teamId, actorId: user.id, action: 'team.branding', targetType: 'team', targetId: teamId });
    const boards = await db.select({ id: schema.board.id }).from(schema.board).where(eq(schema.board.teamId, teamId));
    await notifyBoards(
      boards.map((b) => b.id),
      user.id,
    );
    return c.json(await editState({ scope: 'team', teamId }, true));
  })

  /* ---------- Board (nur Boardbesitzer ändern das gemeinsame Erscheinungsbild) ---------- */
  .get('/boards/:id/branding', async (c) => {
    const user = c.get('user');
    const boardId = uuid.parse(c.req.param('id'));
    const role = await assertBoard(boardId, user.id, 'viewer');
    return c.json(await editState({ scope: 'board', boardId }, roleAtLeast(role, 'owner') && !user.isGuest));
  })
  .get('/boards/:id/branding/resolved', async (c) => {
    const user = c.get('user');
    const boardId = uuid.parse(c.req.param('id'));
    await assertBoard(boardId, user.id, 'viewer');
    return c.json(await resolveBoard(boardId));
  })
  .put('/boards/:id/branding', noGuests, zValidator('json', saveBrandingSchema), async (c) => {
    const user = c.get('user');
    const boardId = uuid.parse(c.req.param('id'));
    await assertBoard(boardId, user.id, 'owner');
    const { values, version } = c.req.valid('json');
    await saveConfig({ scope: 'board', boardId }, values as BrandingValues, version, user.id);
    await notifyBoards([boardId], user.id);
    return c.json(await editState({ scope: 'board', boardId }, true));
  })

  /* ---------- Medien hochladen ---------- */
  .post('/branding/assets', noGuests, async (c) => {
    const user = c.get('user');
    const body = await c.req.parseBody();
    const file = body.file;
    if (!(file instanceof File)) throw new HTTPException(400, { message: trK("Datei fehlt") });
    const kind = body.kind === 'background' ? 'background' : body.kind === 'logo' ? 'logo' : null;
    if (!kind) throw new HTTPException(400, { message: trK("Unbekannte Bildart") });
    const scope = String(body.scope ?? '');
    const scopeId = typeof body.scopeId === 'string' ? body.scopeId : '';
    let t: BrandTarget;
    if (scope === 'instance') {
      const [u] = await db.select({ isAdmin: schema.user.isAdmin }).from(schema.user).where(eq(schema.user.id, user.id));
      if (!u?.isAdmin) throw new HTTPException(403, { message: trK("Nur für die Administration.") });
      t = { scope: 'instance' };
    } else if (scope === 'team') {
      await assertTeam(uuid.parse(scopeId), user.id, 'admin');
      t = { scope: 'team', teamId: scopeId };
    } else if (scope === 'board') {
      await assertBoard(uuid.parse(scopeId), user.id, 'owner');
      t = { scope: 'board', boardId: scopeId };
    } else throw new HTTPException(400, { message: trK("Unbekannte Ebene") });
    const a = await storeBrandAsset(t, kind, file, user.id);
    const ctx: AssetCtx = t.scope === 'team' ? { team: t.teamId } : t.scope === 'board' ? { board: t.boardId } : null;
    const variant = kind === 'logo' ? (a.variants.h128 ? 'h128' : Object.keys(a.variants)[0]!) : (a.variants.w960 ? 'w960' : Object.keys(a.variants)[0]!);
    return c.json({ id: a.id, kind, url: assetUrl(a, variant, ctx), width: a.width, height: a.height }, 201);
  });

/**
 * Auslieferung: Installationsbilder öffentlich (Anmeldeseite), alles andere nur im geprüften Kontext.
 * Board-Kontext (`?b=`): Zugriff aufs Board und das Bild gehört zu dessen wirksamer Gestaltung – so sehen
 * auch Gäste ein geerbtes Teamlogo, ohne das Team zu sehen (S01).
 */
async function boardOfEntry(q: Record<string, string>, headers: Headers): Promise<string | null> {
  const tokenOk = (t: string | undefined) => !!t && /^[A-Za-z0-9_.~-]{16,200}$/.test(t);
  if (tokenOk(q.l)) return shareLinkBoard(q.l!);
  if (tokenOk(q.i)) return invitationBoard(q.i!);
  if (tokenOk(q.pf)) {
    const [f] = await db.select({ boardId: schema.boardForm.boardId, publicEnabled: schema.boardForm.publicEnabled }).from(schema.boardForm).where(eq(schema.boardForm.linkTokenHash, sha256(q.pf!)));
    return f?.publicEnabled ? f.boardId : null;
  }
  if (q.f && uuid.safeParse(q.f).success) {
    const session = await auth.api.getSession({ headers });
    if (!session || (session.user as { isAnonymous?: boolean | null }).isAnonymous) return null;
    const [f] = await db.select().from(schema.boardForm).where(eq(schema.boardForm.id, q.f));
    if (!f) return null;
    const [board] = await db.select({ teamId: schema.board.teamId }).from(schema.board).where(eq(schema.board.id, f.boardId));
    if (!board) return null;
    return (await canSubmitInternal(db, f, board, session.user.id)) || (await boardRole(f.boardId, session.user.id)) ? f.boardId : null;
  }
  return null;
}

export const brandingPublic = new Hono().get('/branding/assets/:id/:variant', async (c) => {
  const id = uuid.safeParse(c.req.param('id'));
  const variant = c.req.param('variant');
  if (!id.success || !/^[hw]\d{2,4}$/.test(variant)) throw new HTTPException(404);
  const [a] = await db.select().from(schema.brandingAsset).where(eq(schema.brandingAsset.id, id.data));
  const key = a?.variants[variant];
  if (!a || !key) throw new HTTPException(404);
  let allowed = a.scope === 'instance';
  // Einstiege ohne Boardzugriff: Link erneut prüfen, Bild muss zur wirksamen Gestaltung gehören (S01)
  if (!allowed) {
    const entryBoard = await boardOfEntry(c.req.query(), c.req.raw.headers);
    if (entryBoard) allowed = await assetInBoardBranding(a.id, entryBoard);
  }
  if (!allowed) {
    const session = await auth.api.getSession({ headers: c.req.raw.headers });
    const userId = session?.user.id;
    if (userId) {
      const b = c.req.query('b');
      const t = c.req.query('t');
      if (a.createdBy === userId) allowed = true;
      else if (b && uuid.safeParse(b).success && (await boardRole(b, userId))) allowed = await assetInBoardBranding(a.id, b);
      else if (t && uuid.safeParse(t).success && (await teamRole(db, t, userId))) allowed = a.teamId === t || (await assetInTeamBranding(a.id, t));
    }
  }
  // Kein Hinweis, ob es das Bild gibt
  if (!allowed) throw new HTTPException(404);
  c.header('Content-Type', a.mime);
  c.header('X-Content-Type-Options', 'nosniff');
  // Inhalte sind unveränderlich (neue Datei = neue ID); private Bilder nicht öffentlich cachen (T06)
  c.header('Cache-Control', a.scope === 'instance' ? 'public, max-age=31536000, immutable' : 'private, max-age=86400');
  return c.body(Readable.toWeb(createReadStream(storagePath(key))) as ReadableStream);
});


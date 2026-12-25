import { trK } from './locale.js';
/*
 * Erscheinungsbild: Laden, Auflösen (Installation → Team → Board), Medien (T01–T05).
 * Private Team- und Boardbilder werden nur im autorisierten Kontext ausgeliefert; die URL trägt den
 * Kontext (`?b=` Board, `?t=` Team), der Server prüft ihn bei jeder Auslieferung erneut.
 */
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { HTTPException } from 'hono/http-exception';
import { eq, inArray, lt } from 'drizzle-orm';
import sharp, { type Metadata } from 'sharp';
import {
  brandingAssetIds,
  EMPTY_BRANDING,
  resolveBrandChain,
  type BoardBrand,
  type EntryBrand,
  type BrandLevel,
  type BrandingValues,
  type BrandScope,
  type ResolvedBranding,
} from '@kaba/shared';
import { db, schema } from './db/index.js';
import { storagePath } from './storage.js';

type ConfigRow = typeof schema.brandingConfig.$inferSelect;
export type AssetRow = typeof schema.brandingAsset.$inferSelect;
export type BrandTarget = { scope: 'instance' } | { scope: 'team'; teamId: string } | { scope: 'board'; boardId: string };
/** Auslieferungskontext für Bild-URLs */
/**
 * Einstiege ohne Boardzugriff (S01): Gastlink (`l`), Board-Einladung (`i`), öffentliches Formular (`pf`),
 * internes Formular (`f`). Der Server prüft den Einstieg bei jeder Auslieferung erneut.
 */
export type EntryKind = 'l' | 'i' | 'pf' | 'f';
export type AssetCtx = { board?: string; team?: string; entry?: { kind: EntryKind; token: string } } | null;

export const LOGO_HEIGHTS = [64, 128, 256] as const;
export const BACKGROUND_WIDTHS = [960, 1600, 2400] as const;
export const BRAND_LIMITS = { logo: 5 * 1024 * 1024, background: 10 * 1024 * 1024, pixels: 25_000_000 };

const whereTarget = (t: BrandTarget) =>
  t.scope === 'instance'
    ? eq(schema.brandingConfig.scope, 'instance')
    : t.scope === 'team'
      ? eq(schema.brandingConfig.teamId, t.teamId)
      : eq(schema.brandingConfig.boardId, t.boardId);

export async function loadConfig(t: BrandTarget): Promise<ConfigRow | null> {
  const [r] = await db.select().from(schema.brandingConfig).where(whereTarget(t));
  return r ?? null;
}

/** Werte mit Standard ergänzen (ältere oder unvollständige Zeilen) */
export const valuesOf = (r: ConfigRow | null | undefined): BrandingValues => ({ ...EMPTY_BRANDING, ...(r?.values ?? {}) });

async function assetsById(ids: string[]): Promise<Map<string, AssetRow>> {
  if (!ids.length) return new Map();
  const rows = await db.select().from(schema.brandingAsset).where(inArray(schema.brandingAsset.id, [...new Set(ids)]));
  return new Map(rows.map((a) => [a.id, a]));
}

export function assetUrl(a: AssetRow, variant: string, ctx: AssetCtx): string {
  const q = new URLSearchParams();
  if (ctx?.entry) q.set(ctx.entry.kind, ctx.entry.token);
  else if (ctx?.board) q.set('b', ctx.board);
  else if (ctx?.team) q.set('t', ctx.team);
  return `/api/branding/assets/${a.id}/${variant}${q.size ? `?${q}` : ''}`;
}
const logoVariant = (a: AssetRow) => (a.variants.h128 ? 'h128' : (Object.keys(a.variants)[0] ?? 'h128'));

/** Kette laden: Installation, optional Team, optional Board */
async function chain(teamId: string | null, boardId: string | null): Promise<{ levels: (BrandLevel & { version: number })[] }> {
  const rows = await db.select().from(schema.brandingConfig).where(eq(schema.brandingConfig.scope, 'instance'));
  const levels: (BrandLevel & { version: number })[] = rows.map((r) => ({ scope: 'instance' as const, values: valuesOf(r), version: r.version }));
  if (teamId) {
    const t = await loadConfig({ scope: 'team', teamId });
    if (t) levels.push({ scope: 'team', values: valuesOf(t), version: t.version });
  }
  if (boardId) {
    const b = await loadConfig({ scope: 'board', boardId });
    if (b) levels.push({ scope: 'board', values: valuesOf(b), version: b.version });
  }
  return { levels };
}

/** Aus einer Kette das ausgelieferte Ergebnis bauen */
export async function finish(levels: (BrandLevel & { version: number })[], ctx: AssetCtx): Promise<ResolvedBranding> {
  const r = resolveBrandChain(levels);
  const ids = [
    ...(r.logo.set ? [r.logo.set.main, r.logo.set.dark, r.logo.set.mark].filter((x): x is string => !!x) : []),
    ...(r.background.value.mode === 'image' ? [r.background.value.image] : []),
  ];
  const assets = await assetsById(ids);
  let logo: ResolvedBranding['logo'] = null;
  if (r.logo.set) {
    const main = assets.get(r.logo.set.main);
    if (main) {
      const dark = r.logo.set.dark ? assets.get(r.logo.set.dark) : undefined;
      const mark = r.logo.set.mark ? assets.get(r.logo.set.mark) : undefined;
      logo = {
        main: assetUrl(main, logoVariant(main), ctx),
        dark: dark ? assetUrl(dark, logoVariant(dark), ctx) : null,
        mark: mark ? assetUrl(mark, logoVariant(mark), ctx) : null,
        ratio: main.width / main.height,
        markRatio: mark ? mark.width / mark.height : null,
      };
    }
  }
  let background: ResolvedBranding['background'] = r.background.value;
  if (r.background.value.mode === 'image') {
    const img = assets.get(r.background.value.image);
    // Fehlendes Bild: auf die gespeicherte Farbe zurückfallen (V05)
    background = img
      ? { ...r.background.value, urls: Object.fromEntries(Object.keys(img.variants).map((v) => [v, assetUrl(img, v, ctx)])) }
      : { mode: 'solid', color: r.background.value.color };
  }
  return {
    logo,
    logoOrigin: r.logo.origin,
    accent: r.accent.hex,
    accentOrigin: r.accent.origin,
    header: r.header.value,
    headerOrigin: r.header.origin,
    background,
    backgroundOrigin: r.background.origin,
    version: levels.map((l) => `${l.scope[0]}${l.version}`).join('.') || '0',
  };
}

export async function resolveInstance(): Promise<ResolvedBranding> {
  return finish((await chain(null, null)).levels, null);
}

export async function resolveTeam(teamId: string): Promise<ResolvedBranding> {
  return finish((await chain(teamId, null)).levels, { team: teamId });
}

export async function resolveBoard(boardId: string, ctx?: AssetCtx): Promise<ResolvedBranding> {
  const [b] = await db.select({ teamId: schema.board.teamId }).from(schema.board).where(eq(schema.board.id, boardId));
  return finish((await chain(b?.teamId ?? null, boardId)).levels, ctx ?? { board: boardId });
}

/** Für Einstiegsseiten: nur Logo und Farbe – nie Hintergrund oder andere Boarddaten (S01) */
export async function entryBrand(boardId: string, entry: { kind: EntryKind; token: string }): Promise<EntryBrand> {
  const r = await resolveBoard(boardId, { entry });
  return { logo: r.logo, accent: r.accent };
}

/** Elternstand einer Ebene (was „Standard übernehmen“ ergibt) und den wirksamen Stand mit eigenen Werten */
export async function editView(t: BrandTarget, values: BrandingValues): Promise<{ resolved: ResolvedBranding; parent: ResolvedBranding }> {
  let teamId: string | null = null;
  let ctx: AssetCtx = null;
  if (t.scope === 'team') {
    teamId = t.teamId;
    ctx = { team: t.teamId };
  }
  if (t.scope === 'board') {
    const [b] = await db.select({ teamId: schema.board.teamId }).from(schema.board).where(eq(schema.board.id, t.boardId));
    teamId = b?.teamId ?? null;
    ctx = { board: t.boardId };
  }
  const { levels } = await chain(t.scope === 'board' ? teamId : null, null);
  // Für Team: Installation ist Eltern; für Board: Installation + Team; für Installation: nur Standard
  const parentLevels = t.scope === 'instance' ? [] : levels;
  const own = { scope: t.scope as BrandScope, values, version: 0 };
  return { parent: await finish(parentLevels, ctx), resolved: await finish([...parentLevels, own], ctx) };
}

/** Kurzform für viele Boards auf einmal (Board-Liste) */
export async function boardBrands(boards: { id: string; teamId: string | null }[]): Promise<Map<string, BoardBrand | null>> {
  const out = new Map<string, BoardBrand | null>();
  if (!boards.length) return out;
  const teamIds = [...new Set(boards.map((b) => b.teamId).filter((x): x is string => !!x))];
  const rows = await db.select().from(schema.brandingConfig);
  const inst = rows.find((r) => r.scope === 'instance');
  const byTeam = new Map(rows.filter((r) => r.teamId && teamIds.includes(r.teamId)).map((r) => [r.teamId!, r]));
  const byBoard = new Map(rows.filter((r) => r.boardId).map((r) => [r.boardId!, r]));
  const relevant = boards.filter((b) => byBoard.has(b.id) || (b.teamId && byTeam.has(b.teamId)));
  // Ohne eigene Team-/Boardgestaltung: nichts zeigen (die Übersicht trägt schon die Installationsmarke)
  const ids: string[] = [];
  const chains = new Map<string, BrandLevel[]>();
  for (const b of relevant) {
    const levels: BrandLevel[] = [];
    if (inst) levels.push({ scope: 'instance', values: valuesOf(inst) });
    const t = b.teamId ? byTeam.get(b.teamId) : undefined;
    if (t) levels.push({ scope: 'team', values: valuesOf(t) });
    const own = byBoard.get(b.id);
    if (own) levels.push({ scope: 'board', values: valuesOf(own) });
    chains.set(b.id, levels);
    const r = resolveBrandChain(levels);
    if (r.logo.set) ids.push(r.logo.set.main, ...(r.logo.set.mark ? [r.logo.set.mark] : []));
  }
  const assets = await assetsById(ids);
  for (const b of boards) {
    const levels = chains.get(b.id);
    if (!levels) {
      out.set(b.id, null);
      continue;
    }
    const r = resolveBrandChain(levels);
    // Nur zeigen, was vom Team oder Board kommt
    const logoOwn = r.logo.origin === 'team' || r.logo.origin === 'board';
    const main = logoOwn && r.logo.set ? assets.get(r.logo.set.main) : undefined;
    const mark = logoOwn && r.logo.set?.mark ? assets.get(r.logo.set.mark) : undefined;
    const accent = r.accent.origin === 'team' || r.accent.origin === 'board' ? r.accent.hex : null;
    if (!main && !accent) {
      out.set(b.id, null);
      continue;
    }
    out.set(b.id, {
      logo: main ? assetUrl(main, logoVariant(main), { board: b.id }) : null,
      ratio: main ? main.width / main.height : 1,
      mark: mark ? assetUrl(mark, logoVariant(mark), { board: b.id }) : null,
      accent,
    });
  }
  return out;
}

/* ---------- Speichern ---------- */

/** Asset-IDs müssen zur Ebene gehören (fremde IDs ablehnen, T01) */
export async function checkAssets(t: BrandTarget, values: BrandingValues): Promise<void> {
  const ids = brandingAssetIds(values);
  if (!ids.length) return;
  const found = await assetsById(ids);
  for (const id of ids) {
    const a = found.get(id);
    const ok =
      !!a &&
      a.scope === t.scope &&
      (t.scope === 'instance' || (t.scope === 'team' ? a.teamId === t.teamId : a.boardId === t.boardId));
    if (!ok) throw new HTTPException(400, { message: trK("Ein gewähltes Bild gehört nicht zu dieser Gestaltung. Bitte lade es hier hoch.") });
  }
  if (values.logo.mode === 'custom') {
    for (const id of [values.logo.main, values.logo.dark, values.logo.mark]) if (id && found.get(id)!.kind !== 'logo') throw new HTTPException(400, { message: trK("Als Logo bitte ein Logo hochladen.") });
  }
  if (values.background.mode === 'image' && found.get(values.background.image)!.kind !== 'background')
    throw new HTTPException(400, { message: trK("Als Hintergrund bitte ein Hintergrundbild hochladen.") });
}

/** Speichern mit Versionsprüfung: atomar umschalten (T03, U02) */
export async function saveConfig(t: BrandTarget, values: BrandingValues, version: number, userId: string): Promise<ConfigRow> {
  await checkAssets(t, values);
  return db.transaction(async (tx) => {
    const [cur] = await tx.select().from(schema.brandingConfig).where(whereTarget(t)).for('update');
    if ((cur?.version ?? 0) !== version)
      throw new HTTPException(409, { message: trK("Die Gestaltung wurde inzwischen von jemand anderem geändert."), cause: { version: cur?.version ?? 0, values: valuesOf(cur) } });
    if (cur) {
      const [r] = await tx
        .update(schema.brandingConfig)
        .set({ values, version: cur.version + 1, updatedAt: new Date(), updatedBy: userId })
        .where(eq(schema.brandingConfig.id, cur.id))
        .returning();
      return r!;
    }
    const [r] = await tx
      .insert(schema.brandingConfig)
      .values({
        scope: t.scope,
        teamId: t.scope === 'team' ? t.teamId : null,
        boardId: t.scope === 'board' ? t.boardId : null,
        values,
        version: 1,
        updatedBy: userId,
      })
      .returning();
    return r!;
  });
}

/* ---------- Medien ---------- */

async function sniffImage(buf: Buffer): Promise<'image/png' | 'image/jpeg' | 'image/webp' | null> {
  const hex = buf.subarray(0, 16).toString('hex');
  if (hex.startsWith('ffd8ff')) return 'image/jpeg';
  if (hex.startsWith('89504e470d0a1a0a')) return 'image/png';
  if (hex.startsWith('52494646') && hex.slice(16, 24) === '57454250') return 'image/webp';
  return null;
}

/** Bild prüfen, Orientierung korrigieren, Metadaten entfernen, Varianten erzeugen (T01) */
export async function storeBrandAsset(t: BrandTarget, kind: 'logo' | 'background', file: File, userId: string): Promise<AssetRow> {
  const max = kind === 'logo' ? BRAND_LIMITS.logo : BRAND_LIMITS.background;
  if (file.size > max) throw new HTTPException(413, { message: trK("Die Datei ist zu groß (max. {0} MB).", max / 1024 / 1024) });
  const buf = Buffer.from(await file.arrayBuffer());
  const mime = await sniffImage(buf);
  if (!mime) throw new HTTPException(415, { message: trK("Bitte ein PNG-, JPEG- oder WebP-Bild hochladen.") });
  let meta: Metadata;
  try {
    meta = await sharp(buf, { failOn: 'error', limitInputPixels: BRAND_LIMITS.pixels }).metadata();
  } catch {
    throw new HTTPException(415, { message: trK("Das Bild ließ sich nicht lesen oder ist größer als 25 Megapixel.") });
  }
  if ((meta.pages ?? 1) > 1) throw new HTTPException(415, { message: trK("Animierte Bilder sind hier nicht möglich.") });
  const swapped = (meta.orientation ?? 1) >= 5;
  const width = (swapped ? meta.height : meta.width) ?? 0;
  const height = (swapped ? meta.width : meta.height) ?? 0;
  if (!width || !height) throw new HTTPException(415, { message: trK("Das Bild ließ sich nicht lesen.") });
  const id = crypto.randomUUID();
  const dir = `branding/${id}`;
  await mkdir(storagePath(dir), { recursive: true });
  const variants: Record<string, string> = {};
  let size = 0;
  try {
    const base = sharp(buf, { failOn: 'error', limitInputPixels: BRAND_LIMITS.pixels }).rotate();
    if (kind === 'logo') {
      // Ohne Beschnitt, mit Transparenz (Logos nie umfärben)
      for (const h of LOGO_HEIGHTS) {
        if (h > height && Object.keys(variants).length) break;
        const out = await base.clone().resize({ height: h, withoutEnlargement: true }).webp({ quality: 90, alphaQuality: 100 }).toBuffer();
        const key = `${dir}/h${h}.webp`;
        await writeFile(storagePath(key), out);
        variants[`h${h}`] = key;
        size += out.length;
      }
    } else {
      for (const w of BACKGROUND_WIDTHS) {
        if (w > width && Object.keys(variants).length) break;
        const out = await base.clone().resize({ width: w, withoutEnlargement: true }).webp({ quality: 78 }).toBuffer();
        const key = `${dir}/w${w}.webp`;
        await writeFile(storagePath(key), out);
        variants[`w${w}`] = key;
        size += out.length;
      }
    }
  } catch {
    await rm(storagePath(dir), { recursive: true, force: true });
    throw new HTTPException(415, { message: trK("Das Bild ließ sich nicht verarbeiten.") });
  }
  const [row] = await db
    .insert(schema.brandingAsset)
    .values({
      id,
      scope: t.scope,
      teamId: t.scope === 'team' ? t.teamId : null,
      boardId: t.scope === 'board' ? t.boardId : null,
      kind,
      mime: 'image/webp',
      width,
      height,
      variants,
      size,
      createdBy: userId,
    })
    .returning();
  return row!;
}

/** Nicht (mehr) verwendete Medien nach der Aufbewahrungszeit entfernen (T03) */
export async function cleanupBrandAssets(now = new Date(), keepDays = 7): Promise<number> {
  const used = new Set((await db.select({ values: schema.brandingConfig.values }).from(schema.brandingConfig)).flatMap((r) => brandingAssetIds(valuesOf({ values: r.values } as ConfigRow))));
  const old = await db
    .select({ id: schema.brandingAsset.id })
    .from(schema.brandingAsset)
    .where(lt(schema.brandingAsset.createdAt, new Date(now.getTime() - keepDays * 86_400_000)));
  let n = 0;
  for (const a of old) {
    if (used.has(a.id)) continue;
    await db.delete(schema.brandingAsset).where(eq(schema.brandingAsset.id, a.id));
    await rm(storagePath(`branding/${a.id}`), { recursive: true, force: true });
    n++;
  }
  return n;
}

/** Ist das Bild Teil der wirksamen Gestaltung dieses Boards? */
export async function assetInBoardBranding(assetId: string, boardId: string): Promise<boolean> {
  const [b] = await db.select({ teamId: schema.board.teamId }).from(schema.board).where(eq(schema.board.id, boardId));
  if (!b) return false;
  const { levels } = await chain(b.teamId, boardId);
  const r = resolveBrandChain(levels);
  const ids = [...(r.logo.set ? [r.logo.set.main, r.logo.set.dark, r.logo.set.mark] : []), ...(r.background.value.mode === 'image' ? [r.background.value.image] : [])];
  return ids.includes(assetId);
}

export async function assetInTeamBranding(assetId: string, teamId: string): Promise<boolean> {
  const { levels } = await chain(teamId, null);
  const r = resolveBrandChain(levels);
  const ids = [...(r.logo.set ? [r.logo.set.main, r.logo.set.dark, r.logo.set.mark] : []), ...(r.background.value.mode === 'image' ? [r.background.value.image] : [])];
  return ids.includes(assetId);
}

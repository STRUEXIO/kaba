import { trK } from '../locale.js';
/*
 * Dateibibliothek (0.54, Prüfbericht 0.51 Paket C/D): Ordner (bis 4 Ebenen) und dauerhaft abgelegte
 * Dateien, unabhängig von Karten – je Board und (0.57) je Team.
 *
 * - Board-Bibliothek: Lesen alle mit Boardzugriff außer Gästen, ändern ab „Bearbeiten“.
 * - Team-Bibliothek (0.57): Lesen alle Teammitglieder; ändern je nach Teameinstellung Admins oder
 *   alle Mitglieder (`team.library_edit`); freigeben nur Admins. Ordner der obersten Ebene werden für
 *   Boards des Teams freigegeben (alle oder ausgewählte). Nur freigegebene Ordner erscheinen in Boards
 *   (`/boards/:id/team-library`) und lassen sich dort an Karten hängen – auch für Boardmitglieder
 *   außerhalb des Teams. Die Freigabe gilt nur, solange das Board zum Team gehört.
 * - Jede Vorschau und jeder Download prüft die Rechte erneut – eine bekannte Datei-ID ist kein Zugriff.
 * - Kartenanhänge aus der Bibliothek bekommen eine eigene Anhang-Zeile mit derselben Binärdatei;
 *   Umbenennen, Verschieben oder Löschen in der Bibliothek ändert vorhandene Anhänge nicht.
 * - Papierkorb: keine neue Verwendung; endgültig löschen gibt die Binärdatei nur frei, wenn kein
 *   Anhang sie mehr nutzt (`releaseStorage`). 0.55: nach LIBRARY_TRASH_DAYS Tagen automatisch (`purgeLibraryTrash`).
 * - 0.55 Fassungen: „Neue Fassung“ schiebt die bisherige nach library_file_version. Kartenanhänge
 *   (verknüpft über attachment.library_file_id) behalten ihre Fassung, bis jemand sie bewusst
 *   aktualisiert (`update-attachments`).
 * - 0.55 Sammelaktionen (`bulk`) und ZIP-Download mehrerer Dateien.
 */
import { officePdf } from '../office.js';
import { serveStored } from '../serveFile.js';
import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import { Hono, type Context } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { HTTPException } from 'hono/http-exception';
import { and, asc, count, desc, eq, ilike, inArray, isNotNull, isNull, like, lt, ne, notLike, or, sql as dsql, type SQL } from 'drizzle-orm';
import {
  LIBRARY_BULK_MAX,
  LIBRARY_MAX_DEPTH,
  LIBRARY_TRASH_DAYS,
  libraryBulkSchema,
  libraryFilePatchSchema,
  libraryFolderPatchSchema,
  libraryFolderSchema,
  libraryPublishSchema,
  libraryTeamSettingsSchema,
  libraryToSchema,
  libraryUpdateAttachmentsSchema,
  libraryUseSchema,
  roleAtLeast,
  teamRoleAtLeast,
  type Cover,
  type LibraryFile,
  type LibraryFolder,
  type LibraryListing,
  type LibraryTeamBoard,
  type LibraryUsage,
  type LibraryVersion,
  type MediaKind,
  uploadMime,
  isOfficeFile,
} from '@kaba/shared';
import { assertBoard, assertCard, boardRole, noGuests, requireUser, uuidParam, type AppEnv } from '../access.js';
import { db, schema, type Tx } from '../db/index.js';
import { emitEvent } from '../events.js';
import { logActivity } from '../collab.js';
import { assertTeam, audit, teamRole } from '../grants.js';
import { attachmentDto } from '../serialize.js';
import { fileSize, releaseStorage, storagePath, storeUpload } from '../storage.js';
import { emitCard, readUpload } from './cards.js';
import { uniqueNames, ZIP_MAX_BYTES, zipStream } from '../zip.js';

type FileRow = typeof schema.libraryFile.$inferSelect;
type FolderRow = typeof schema.libraryFolder.$inferSelect;
type VersionRow = typeof schema.libraryFileVersion.$inferSelect;
type Q = Tx | typeof db;
const TRASH_MS = LIBRARY_TRASH_DAYS * 86_400_000;
const dirOf = (key: string) => key.replace(/\/[^/]+$/, '');

const libUrl = (id: string, variant = 'orig') => `/api/library/files/${id}/${variant}`;
const esc = (q: string) => q.replace(/[\\%_]/g, (m) => `\\${m}`);
const cleanName = (n: string) => n.replace(/[\\/\r\n"]/g, '_').trim().slice(0, 120) || 'datei';

/* ---------- Eigentümer: Board oder Team (0.57) ---------- */

interface Owner {
  kind: 'board' | 'team';
  id: string;
}
const ownerOf = (r: { boardId: string | null; teamId: string | null }): Owner => (r.boardId ? { kind: 'board', id: r.boardId } : { kind: 'team', id: r.teamId! });
const ownerCols = (o: Owner) => ({ boardId: o.kind === 'board' ? o.id : null, teamId: o.kind === 'team' ? o.id : null });
const sameOwner = (a: Owner, b: Owner) => a.kind === b.kind && a.id === b.id;
const folderOwnerIs = (o: Owner) => (o.kind === 'board' ? eq(schema.libraryFolder.boardId, o.id) : eq(schema.libraryFolder.teamId, o.id));
const fileOwnerIs = (o: Owner) => (o.kind === 'board' ? eq(schema.libraryFile.boardId, o.id) : eq(schema.libraryFile.teamId, o.id));
/** Speicherort: Board-Dateien unter der Board-ID, Team-Dateien unter `team-<id>` */
const prefixOf = (o: Owner) => (o.kind === 'board' ? o.id : `team-${o.id}`);
function ownerParam(c: Context<AppEnv>): Owner {
  return { kind: c.req.param('scope') === 'teams' ? 'team' : 'board', id: uuidParam(c.req.param('id')!) };
}

interface TeamAccess {
  role: Awaited<ReturnType<typeof teamRole>>;
  canEdit: boolean;
  canPublish: boolean;
  edit: 'admins' | 'members';
  name: string;
}
async function teamAccess(teamId: string, userId: string, q: Q = db): Promise<TeamAccess> {
  const [t] = await q.select({ name: schema.team.name, edit: schema.team.libraryEdit }).from(schema.team).where(eq(schema.team.id, teamId));
  const role = t ? await teamRole(q, teamId, userId) : null;
  const edit = t?.edit ?? 'admins';
  return {
    role,
    canEdit: !!role && (edit === 'members' || teamRoleAtLeast(role, 'admin')),
    canPublish: !!role && teamRoleAtLeast(role, 'admin'),
    edit,
    name: t?.name ?? '',
  };
}

/** Rechte am Eigentümer prüfen: lesen, ändern oder (Team) freigeben */
async function assertOwner(o: Owner, userId: string, need: 'read' | 'write' | 'publish'): Promise<TeamAccess | null> {
  if (o.kind === 'board') {
    if (need === 'publish') throw new HTTPException(400, { message: trK("Nur Ordner der Team-Bibliothek lassen sich freigeben.") });
    await assertBoard(o.id, userId, need === 'read' ? 'viewer' : 'editor');
    return null;
  }
  const a = await teamAccess(o.id, userId);
  if (!a.role) throw new HTTPException(404, { message: trK("Team nicht gefunden") });
  if (need === 'write' && !a.canEdit) throw new HTTPException(403, { message: trK("Die Team-Bibliothek ändern in diesem Team nur Admins.") });
  if (need === 'publish' && !a.canPublish) throw new HTTPException(403, { message: trK("Freigeben dürfen nur Admins des Teams.") });
  return a;
}

async function folderRows(q: Q, o: Owner) {
  return q.select().from(schema.libraryFolder).where(folderOwnerIs(o));
}
/** Pfad von oben bis zum Ordner (inklusive) */
function pathOf(all: FolderRow[], id: string | null): FolderRow[] {
  const byId = new Map(all.map((f) => [f.id, f]));
  const out: FolderRow[] = [];
  for (let cur = id ? byId.get(id) : undefined, i = 0; cur && i < 50; cur = cur.parentId ? byId.get(cur.parentId) : undefined, i++) out.unshift(cur);
  return out;
}
/** Tiefe des tiefsten Unterordners unter `id` (0 = keine Unterordner) */
function subtreeDepth(all: FolderRow[], id: string): number {
  const kids = all.filter((f) => f.parentId === id);
  return kids.length ? 1 + Math.max(...kids.map((k) => subtreeDepth(all, k.id))) : 0;
}

/* ---------- Freigaben der Team-Bibliothek (0.57) ---------- */

/** Ordner der obersten Ebene, die für dieses Board freigegeben sind (leer, wenn das Board nicht zum Team gehört) */
async function publishedRoots(q: Q, teamId: string, boardId: string): Promise<Set<string>> {
  const [b] = await q.select({ teamId: schema.board.teamId }).from(schema.board).where(eq(schema.board.id, boardId));
  if (b?.teamId !== teamId) return new Set();
  const f = schema.libraryFolder;
  const rows = await q
    .select({ id: f.id })
    .from(f)
    .where(
      and(
        eq(f.teamId, teamId),
        isNull(f.parentId),
        or(
          eq(f.publish, 'all'),
          and(eq(f.publish, 'boards'), dsql`exists (select 1 from ${schema.libraryFolderBoard} lfb where lfb.folder_id = ${f.id} and lfb.board_id = ${boardId})`),
        ),
      ),
    );
  return new Set(rows.map((r) => r.id));
}

/**
 * 0.89 (K1): Ist eine Bibliotheksdatei in diesem Board verfügbar? Board-Datei dieses Boards oder Team-Datei unter
 * einem für das Board freigegebenen obersten Ordner; nie im Papierkorb.
 */
export async function fileInBoard(q: Q, f: Pick<FileRow, 'boardId' | 'teamId' | 'folderId' | 'trashedAt'>, boardId: string): Promise<boolean> {
  if (f.trashedAt) return false;
  if (f.boardId) return f.boardId === boardId;
  if (!f.teamId || !f.folderId) return false;
  const roots = await publishedRoots(q, f.teamId, boardId);
  if (!roots.size) return false;
  const top = pathOf(await folderRows(q, { kind: 'team', id: f.teamId }), f.folderId)[0];
  return !!top && roots.has(top.id);
}

/** 0.89: Darstellung einer Bibliotheksdatei für Vorschau außerhalb der Bibliothek (ohne Verwendungszahl) */
export const libraryFilePreview = (f: FileRow): LibraryFile => fileDto(f, 0, null);

/** Boards des Teams, für die der Ordner `folderId` (über seinen obersten Ordner) freigegeben ist */
async function publishedBoards(q: Q, teamId: string, folderId: string | null): Promise<string[]> {
  if (!folderId) return [];
  const top = pathOf(await folderRows(q, { kind: 'team', id: teamId }), folderId)[0];
  if (!top || top.publish === 'none') return [];
  if (top.publish === 'all') return (await q.select({ id: schema.board.id }).from(schema.board).where(eq(schema.board.teamId, teamId))).map((b) => b.id);
  const rows = await q
    .select({ id: schema.board.id })
    .from(schema.libraryFolderBoard)
    .innerJoin(schema.board, eq(schema.board.id, schema.libraryFolderBoard.boardId))
    .where(and(eq(schema.libraryFolderBoard.folderId, top.id), eq(schema.board.teamId, teamId)));
  return rows.map((r) => r.id);
}

/** Lesen einer Datei: Board-Datei über das Board, Team-Datei als Mitglied oder über eine Freigabe an ein Board der Person */
async function assertFileRead(f: Pick<FileRow, 'boardId' | 'teamId' | 'folderId'>, userId: string): Promise<void> {
  const o = ownerOf(f);
  if (o.kind === 'board') {
    await assertBoard(o.id, userId, 'viewer');
    return;
  }
  if (await teamRole(db, o.id, userId)) return;
  const boards = await publishedBoards(db, o.id, f.folderId);
  if (boards.length) {
    const [hit] = await db
      .select({ id: schema.boardAccess.boardId })
      .from(schema.boardAccess)
      .where(and(inArray(schema.boardAccess.boardId, boards), eq(schema.boardAccess.userId, userId)))
      .limit(1);
    if (hit) return;
  }
  throw new HTTPException(404);
}

/* ---------- Darstellung ---------- */

function fileDto(f: FileRow, usage: number, uploaderName: string | null, path?: string): LibraryFile {
  const isImage = f.mime.startsWith('image/') && !!f.variants?.webp;
  const largest = Object.keys(f.variants?.webp ?? {})
    .map(Number)
    .sort((x, y) => y - x)[0];
  return {
    id: f.id,
    folderId: f.folderId,
    name: f.name,
    mime: f.mime,
    size: f.size,
    width: f.width,
    height: f.height,
    isImage,
    url: libUrl(f.id),
    thumbUrl: f.variants?.webp?.['640'] ? libUrl(f.id, '640') : null,
    previewUrl: isImage && largest ? libUrl(f.id, String(largest)) : null,
    previewWidth: isImage && largest ? Math.min(largest, f.width ?? largest) : null,
    placeholder: f.placeholder,
    uploaderName,
    createdAt: f.createdAt.toISOString(),
    updatedAt: f.updatedAt.toISOString(),
    trashedAt: f.trashedAt?.toISOString() ?? null,
    purgeAt: f.trashedAt ? new Date(f.trashedAt.getTime() + TRASH_MS).toISOString() : null,
    version: f.version,
    usage,
    ...(path !== undefined ? { path } : {}),
  };
}

async function loadFile(id: string, userId: string, need: 'read' | 'write') {
  const [f] = await db.select().from(schema.libraryFile).where(eq(schema.libraryFile.id, id));
  if (!f) throw new HTTPException(404);
  if (need === 'read') await assertFileRead(f, userId);
  else await assertOwner(ownerOf(f), userId, 'write');
  return f;
}
async function loadFolder(id: string, userId: string, need: 'write' | 'publish' = 'write') {
  const [f] = await db.select().from(schema.libraryFolder).where(eq(schema.libraryFolder.id, id));
  if (!f) throw new HTTPException(404);
  await assertOwner(ownerOf(f), userId, need);
  return f;
}
async function assertFolderIn(o: Owner, folderId: string | null) {
  if (!folderId) return;
  const [f] = await db.select().from(schema.libraryFolder).where(eq(schema.libraryFolder.id, folderId));
  if (!f || !sameOwner(ownerOf(f), o)) throw new HTTPException(400, { message: trK("Diesen Ordner gibt es nicht (mehr).") });
}

/**
 * Kartenanhänge je Bibliotheksdatei (keine Entwürfe): verknüpft über library_file_id (jede Fassung)
 * oder – für Anhänge vor 0.55 – über dieselbe Binärdatei.
 */
async function usageCounts(files: Pick<FileRow, 'id' | 'storageKey'>[]): Promise<Map<string, number>> {
  if (!files.length) return new Map();
  const a = schema.attachment;
  const rows = await db
    .select({ libraryFileId: a.libraryFileId, storageKey: a.storageKey })
    .from(a)
    .where(and(eq(a.draft, false), or(inArray(a.libraryFileId, files.map((f) => f.id)), inArray(a.storageKey, files.map((f) => f.storageKey)))));
  return new Map(files.map((f) => [f.id, rows.filter((r) => r.libraryFileId === f.id || r.storageKey === f.storageKey).length]));
}

async function versionRows(fileId: string): Promise<VersionRow[]> {
  return db.select().from(schema.libraryFileVersion).where(eq(schema.libraryFileVersion.fileId, fileId)).orderBy(desc(schema.libraryFileVersion.version));
}

/** Endung an die neue Fassung anpassen, den (evtl. umbenannten) Namen sonst behalten */
function nameForVersion(current: string, incoming: string): string {
  const ext = (n: string) => (/\.[a-z0-9]{1,8}$/i.exec(n)?.[0] ?? '').toLowerCase();
  const inc = ext(incoming);
  if (!inc || ext(current) === inc) return current;
  return cleanName(`${ext(current) ? current.slice(0, -ext(current).length) : current}${inc}`);
}

type Content = Pick<FileRow, 'name' | 'mime' | 'size' | 'width' | 'height' | 'placeholder' | 'variants' | 'storageKey'>;

/** Aktuelle Fassung ins Archiv schieben und `next` zur aktuellen machen (Datei ist gesperrt) */
async function replaceCurrent(tx: Tx, f: FileRow, next: Content, userId: string): Promise<FileRow> {
  await tx.insert(schema.libraryFileVersion).values({
    fileId: f.id,
    boardId: f.boardId,
    teamId: f.teamId,
    version: f.version,
    name: f.name,
    mime: f.mime,
    size: f.size,
    width: f.width,
    height: f.height,
    placeholder: f.placeholder,
    variants: f.variants,
    storageKey: f.storageKey,
    uploaderId: f.uploaderId,
    createdAt: f.updatedAt,
  });
  const [r] = await tx
    .update(schema.libraryFile)
    .set({ ...next, uploaderId: userId, version: f.version + 1, updatedAt: new Date() })
    .where(eq(schema.libraryFile.id, f.id))
    .returning();
  return r!;
}

async function lockFile(tx: Tx, id: string): Promise<FileRow> {
  const [f] = await tx.select().from(schema.libraryFile).where(eq(schema.libraryFile.id, id)).for('update');
  if (!f) throw new HTTPException(404);
  return f;
}

/** Binärdateien endgültig gelöschter Einträge freigeben (aktuelle und ältere Fassungen) */
async function releaseKeys(keys: string[]) {
  for (const dir of new Set(keys.map(dirOf))) await releaseStorage(dir);
}

/** Endgültig löschen (nur Papierkorb) – gibt die Schlüssel zum Freigeben zurück */
async function purgeFiles(tx: Tx, files: FileRow[]): Promise<string[]> {
  if (!files.length) return [];
  const ids = files.map((f) => f.id);
  const vers = await tx.select({ key: schema.libraryFileVersion.storageKey }).from(schema.libraryFileVersion).where(inArray(schema.libraryFileVersion.fileId, ids));
  await tx.delete(schema.libraryFile).where(inArray(schema.libraryFile.id, ids));
  return [...files.map((f) => f.storageKey), ...vers.map((v) => v.key)];
}

/**
 * Änderung melden: Board-Bibliothek an ihr Board; Team-Bibliothek an alle Boards des Teams
 * (dort hängt die Board-Ansicht der freigegebenen Ordner).
 */
async function changed(tx: Tx, o: Owner, actorId: string | null) {
  if (o.kind === 'board') {
    await emitEvent(tx, { boardId: o.id, type: 'library.changed', actorId });
    return;
  }
  const boards = await tx.select({ id: schema.board.id }).from(schema.board).where(eq(schema.board.teamId, o.id));
  for (const b of boards) await emitEvent(tx, { boardId: b.id, type: 'library.changed', actorId, payload: { teamId: o.id } });
}

/** Stündlich: Dateien, die länger als LIBRARY_TRASH_DAYS im Papierkorb liegen, endgültig löschen */
export async function purgeLibraryTrash(now = new Date()): Promise<number> {
  const due = await db
    .select()
    .from(schema.libraryFile)
    .where(and(isNotNull(schema.libraryFile.trashedAt), lt(schema.libraryFile.trashedAt, new Date(now.getTime() - TRASH_MS))))
    .limit(500);
  const byOwner = new Map<string, FileRow[]>();
  for (const f of due) {
    const k = `${f.boardId ? 'board' : 'team'}:${f.boardId ?? f.teamId}`;
    byOwner.set(k, [...(byOwner.get(k) ?? []), f]);
  }
  for (const files of byOwner.values()) {
    const keys = await db.transaction(async (tx) => {
      const k = await purgeFiles(tx, files);
      await changed(tx, ownerOf(files[0]!), null);
      return k;
    });
    await releaseKeys(keys);
  }
  return due.length;
}

/** Datei oder ältere Fassung ausliefern (0.91: mit Byte-Bereichen und Office-PDF) */
async function serve(f: Content, variant: string, req: Request, retry = false): Promise<Response> {
  if (variant === 'pdf') {
    if (!isOfficeFile({ mime: f.mime, filename: f.name })) throw new HTTPException(404);
    const key = await officePdf(f.storageKey, f.name, f.size, retry);
    return serveStored(req, { key, mime: 'application/pdf', filename: f.name.replace(/\.[^.]*$/, '') + '.pdf', download: false, cache: 'private, max-age=3600' });
  }
  let key = f.storageKey;
  let mime = f.mime;
  if (variant !== 'orig' && variant !== 'download') {
    const k = f.variants?.webp?.[variant];
    if (!k) throw new HTTPException(404);
    key = k;
    mime = 'image/webp';
  }
  return serveStored(req, { key, mime, filename: f.name, download: variant === 'download', cache: 'private, max-age=3600' });
}

function versionDto(v: Content & { id: string; version: number; createdAt: Date }, current: boolean, uploaderName: string | null, usage: number): LibraryVersion {
  const base = current ? libUrl(v.id) : `/api/library/versions/${v.id}/orig`;
  const at = (variant: string) => (current ? libUrl(v.id, variant) : `/api/library/versions/${v.id}/${variant}`);
  const isImage = v.mime.startsWith('image/') && !!v.variants?.webp;
  const largest = Object.keys(v.variants?.webp ?? {})
    .map(Number)
    .sort((x, y) => y - x)[0];
  return {
    id: v.id,
    version: v.version,
    current,
    name: v.name,
    mime: v.mime,
    size: v.size,
    isImage,
    url: base,
    thumbUrl: v.variants?.webp?.['640'] ? at('640') : null,
    previewUrl: isImage && largest ? at(String(largest)) : null,
    previewWidth: isImage && largest ? Math.min(largest, v.width ?? largest) : null,
    width: v.width,
    height: v.height,
    downloadUrl: at('download'),
    uploaderName,
    createdAt: v.createdAt.toISOString(),
    usage,
  };
}

async function loadVersion(id: string, userId: string, need: 'read' | 'write') {
  const [v] = await db.select().from(schema.libraryFileVersion).where(eq(schema.libraryFileVersion.id, id));
  if (!v) throw new HTTPException(404);
  const [f] = await db.select().from(schema.libraryFile).where(eq(schema.libraryFile.id, v.fileId));
  if (!f) throw new HTTPException(404);
  if (need === 'read') await assertFileRead(f, userId);
  else await assertOwner(ownerOf(f), userId, 'write');
  return v;
}

const kindCond = (kind: MediaKind): SQL | undefined => {
  const f = schema.libraryFile;
  return kind === 'image' ? like(f.mime, 'image/%') : kind === 'av' ? or(like(f.mime, 'video/%'), like(f.mime, 'audio/%')) : kind === 'pdf' ? eq(f.mime, 'application/pdf') : kind === 'doc' ? and(notLike(f.mime, 'image/%'), notLike(f.mime, 'video/%'), notLike(f.mime, 'audio/%'), dsql`${f.mime} <> 'application/pdf'`) : undefined;
};

/**
 * Inhalt eines Ordners; mit `q` Suche über alle Unterordner, `trash` zeigt den Papierkorb.
 * `roots` (Board-Ansicht der Team-Bibliothek): nur freigegebene Ordner der obersten Ebene samt Inhalt.
 */
async function buildListing(
  o: Owner,
  opts: { folderId: string | null; q: string; trash: boolean; kind: MediaKind; roots?: Set<string>; withPublish?: boolean },
): Promise<LibraryListing> {
  const { folderId, q, trash, kind, roots } = opts;
  const all = await folderRows(db, o);
  const inRoots = (id: string | null) => !roots || (!!id && roots.has(pathOf(all, id)[0]?.id ?? ''));
  if (folderId && (!all.some((f) => f.id === folderId) || !inRoots(folderId))) throw new HTTPException(404, { message: trK("Diesen Ordner gibt es nicht (mehr).") });
  const f = schema.libraryFile;
  const searching = !!q || trash;
  const allowed = roots ? all.filter((x) => inRoots(x.id)).map((x) => x.id) : null;
  const where = and(
    fileOwnerIs(o),
    trash ? isNotNull(f.trashedAt) : isNull(f.trashedAt),
    searching
      ? allowed
        ? allowed.length
          ? inArray(f.folderId, allowed)
          : dsql`false`
        : undefined
      : folderId
        ? eq(f.folderId, folderId)
        : roots
          ? dsql`false`
          : isNull(f.folderId),
    q ? ilike(f.name, `%${esc(q)}%`) : undefined,
    kindCond(kind),
  );
  const rows = await db
    .select({ f, uploaderName: schema.user.name })
    .from(f)
    .leftJoin(schema.user, eq(schema.user.id, f.uploaderId))
    .where(where)
    .orderBy(trash ? desc(f.trashedAt) : asc(dsql`lower(${f.name})`), asc(f.id))
    .limit(500);
  const usage = await usageCounts(rows.map((r) => r.f));
  // Zähler je Ordner (nur sichtbare Ebene)
  const level = searching ? [] : all.filter((x) => x.parentId === folderId && (folderId || !roots || roots.has(x.id)));
  const counts = level.length
    ? await db
        .select({ folderId: f.folderId, n: count() })
        .from(f)
        .where(and(inArray(f.folderId, level.map((x) => x.id)), isNull(f.trashedAt)))
        .groupBy(f.folderId)
    : [];
  const links =
    opts.withPublish && o.kind === 'team' && !folderId && level.length
      ? await db.select().from(schema.libraryFolderBoard).where(inArray(schema.libraryFolderBoard.folderId, level.map((x) => x.id)))
      : [];
  const folders: LibraryFolder[] = level
    .sort((a, b) => a.name.localeCompare(b.name, 'de'))
    .map((x) => ({
      id: x.id,
      parentId: x.parentId,
      name: x.name,
      files: counts.find((k) => k.folderId === x.id)?.n ?? 0,
      folders: all.filter((y) => y.parentId === x.id).length,
      ...(opts.withPublish && o.kind === 'team' && !x.parentId
        ? { publish: { mode: x.publish, boardIds: links.filter((l) => l.folderId === x.id).map((l) => l.boardId) } }
        : {}),
    }));
  const pathText = (id: string | null) =>
    pathOf(all, id)
      .map((p) => p.name)
      .join(' / ');
  return {
    path: pathOf(all, folderId).map((p) => ({ id: p.id, name: p.name })),
    folders,
    files: rows.map((r) => fileDto(r.f, usage.get(r.f.id) ?? 0, r.uploaderName, searching ? pathText(r.f.folderId) : undefined)),
    total: rows.length,
  };
}

function listingParams(c: Context<AppEnv>) {
  return {
    folderId: c.req.query('folder') ? uuidParam(c.req.query('folder')!) : null,
    q: (c.req.query('q') ?? '').trim().slice(0, 100),
    trash: c.req.query('trash') === '1',
    kind: (['all', 'image', 'av', 'pdf', 'doc'].includes(c.req.query('type') ?? '') ? c.req.query('type') : 'all') as MediaKind,
  };
}

const SCOPE = '/:scope{boards|teams}/:id/library';

export const library = new Hono<AppEnv>()
  .use(requireUser)

  /** Board- bzw. Team-Bibliothek: Ordnerinhalt, Suche, Papierkorb */
  .get(SCOPE, noGuests, async (c) => {
    const user = c.get('user');
    const o = ownerParam(c);
    const team = await assertOwner(o, user.id, 'read');
    const listing = await buildListing(o, { ...listingParams(c), withPublish: true });
    if (team) Object.assign(listing, { canEdit: team.canEdit, canPublish: team.canPublish, teamName: team.name, teamEdit: team.edit });
    c.header('Cache-Control', 'no-store');
    return c.json(listing);
  })

  /** 0.57: Team-Bibliothek im Board – nur die für dieses Board freigegebenen Ordner, nur lesen */
  .get('/boards/:id/team-library', noGuests, async (c) => {
    const user = c.get('user');
    const boardId = uuidParam(c.req.param('id'));
    await assertBoard(boardId, user.id, 'viewer');
    const [b] = await db.select({ teamId: schema.board.teamId }).from(schema.board).where(eq(schema.board.id, boardId));
    if (!b?.teamId) throw new HTTPException(404, { message: trK("Dieses Board gehört zu keinem Team.") });
    const p = listingParams(c);
    if (p.trash) throw new HTTPException(400);
    const roots = await publishedRoots(db, b.teamId, boardId);
    const listing = await buildListing({ kind: 'team', id: b.teamId }, { ...p, roots });
    const a = await teamAccess(b.teamId, user.id);
    Object.assign(listing, { canEdit: false, canPublish: false, teamName: a.role ? a.name : undefined, teamMember: !!a.role });
    c.header('Cache-Control', 'no-store');
    return c.json(listing);
  })

  /** Alle Ordner (für „Verschieben nach …“ und die Ordnerwahl) */
  .get(`${SCOPE}/folders`, noGuests, async (c) => {
    const user = c.get('user');
    const o = ownerParam(c);
    await assertOwner(o, user.id, 'read');
    const all = await folderRows(db, o);
    return c.json(all.map((f) => ({ id: f.id, parentId: f.parentId, name: f.name })));
  })

  .post(`${SCOPE}/folders`, noGuests, zValidator('json', libraryFolderSchema), async (c) => {
    const user = c.get('user');
    const o = ownerParam(c);
    await assertOwner(o, user.id, 'write');
    const body = c.req.valid('json');
    const row = await db.transaction(async (tx) => {
      const all = await folderRows(tx, o);
      if (body.parentId && !all.some((f) => f.id === body.parentId)) throw new HTTPException(400, { message: trK("Diesen Ordner gibt es nicht (mehr).") });
      if (pathOf(all, body.parentId).length >= LIBRARY_MAX_DEPTH) throw new HTTPException(400, { message: trK("Höchstens {0} Ordnerebenen.", LIBRARY_MAX_DEPTH) });
      const [r] = await tx
        .insert(schema.libraryFolder)
        .values({ ...ownerCols(o), parentId: body.parentId, name: body.name, createdBy: user.id })
        .returning();
      await changed(tx, o, user.id);
      return r!;
    });
    return c.json({ id: row.id, parentId: row.parentId, name: row.name }, 201);
  })

  .patch('/library/folders/:id', noGuests, zValidator('json', libraryFolderPatchSchema), async (c) => {
    const user = c.get('user');
    const folder = await loadFolder(uuidParam(c.req.param('id')), user.id);
    const o = ownerOf(folder);
    const body = c.req.valid('json');
    await db.transaction(async (tx) => {
      const all = await folderRows(tx, o);
      const patch: Partial<FolderRow> = {};
      if (body.name !== undefined) patch.name = body.name;
      if (body.parentId !== undefined && body.parentId !== folder.parentId) {
        if (body.parentId) {
          if (!all.some((f) => f.id === body.parentId)) throw new HTTPException(400, { message: trK("Diesen Ordner gibt es nicht (mehr).") });
          // Keine Zyklen: Ziel darf nicht der Ordner selbst oder einer seiner Unterordner sein
          if (pathOf(all, body.parentId).some((p) => p.id === folder.id)) throw new HTTPException(400, { message: trK("Ein Ordner kann nicht in sich selbst verschoben werden.") });
        }
        if (pathOf(all, body.parentId).length + 1 + subtreeDepth(all, folder.id) > LIBRARY_MAX_DEPTH)
          throw new HTTPException(400, { message: trK("Höchstens {0} Ordnerebenen.", LIBRARY_MAX_DEPTH) });
        patch.parentId = body.parentId;
        // Freigaben gelten für die oberste Ebene: wer verschoben wird, startet ohne eigene Freigabe
        patch.publish = 'none';
        await tx.delete(schema.libraryFolderBoard).where(eq(schema.libraryFolderBoard.folderId, folder.id));
      }
      if (Object.keys(patch).length) await tx.update(schema.libraryFolder).set(patch).where(eq(schema.libraryFolder.id, folder.id));
      await changed(tx, o, user.id);
    });
    return c.body(null, 204);
  })

  /** Nur leere Ordner (auch ohne Dateien im Papierkorb) – nichts verschwindet unbemerkt */
  .delete('/library/folders/:id', noGuests, async (c) => {
    const user = c.get('user');
    const folder = await loadFolder(uuidParam(c.req.param('id')), user.id);
    await db.transaction(async (tx) => {
      const [kids] = await tx.select({ n: count() }).from(schema.libraryFolder).where(eq(schema.libraryFolder.parentId, folder.id));
      const [files] = await tx.select({ n: count() }).from(schema.libraryFile).where(eq(schema.libraryFile.folderId, folder.id));
      if ((kids?.n ?? 0) + (files?.n ?? 0) > 0)
        throw new HTTPException(409, { message: trK("Der Ordner ist nicht leer. Verschiebe oder lösche zuerst seinen Inhalt (auch Dateien im Papierkorb).") });
      await tx.delete(schema.libraryFolder).where(eq(schema.libraryFolder.id, folder.id));
      await changed(tx, ownerOf(folder), user.id);
    });
    return c.body(null, 204);
  })

  /** 0.57: Team-Ordner (oberste Ebene) für Boards des Teams freigeben – nur Admins */
  .put('/library/folders/:id/publish', noGuests, zValidator('json', libraryPublishSchema), async (c) => {
    const user = c.get('user');
    const folder = await loadFolder(uuidParam(c.req.param('id')), user.id, 'publish');
    if (!folder.teamId) throw new HTTPException(400, { message: trK("Nur Ordner der Team-Bibliothek lassen sich freigeben.") });
    if (folder.parentId) throw new HTTPException(400, { message: trK("Freigeben lassen sich nur Ordner der obersten Ebene; Unterordner gehören dazu.") });
    const { mode, boardIds: raw } = c.req.valid('json');
    const boardIds = mode === 'boards' ? [...new Set(raw)] : [];
    if (mode === 'boards' && !boardIds.length) throw new HTTPException(400, { message: trK("Wähle mindestens ein Board.") });
    if (boardIds.length) {
      const ok = await db
        .select({ id: schema.board.id })
        .from(schema.board)
        .where(and(inArray(schema.board.id, boardIds), eq(schema.board.teamId, folder.teamId)));
      if (ok.length !== boardIds.length) throw new HTTPException(400, { message: trK("Freigeben lässt sich nur für Boards dieses Teams.") });
    }
    const teamId = folder.teamId;
    await db.transaction(async (tx) => {
      await tx.update(schema.libraryFolder).set({ publish: mode }).where(eq(schema.libraryFolder.id, folder.id));
      await tx.delete(schema.libraryFolderBoard).where(eq(schema.libraryFolderBoard.folderId, folder.id));
      if (boardIds.length) await tx.insert(schema.libraryFolderBoard).values(boardIds.map((boardId) => ({ folderId: folder.id, boardId })));
      await audit(tx, {
        teamId,
        actorId: user.id,
        action: 'library.publish',
        targetType: 'library_folder',
        targetId: folder.id,
        before: { name: folder.name, mode: folder.publish },
        after: { name: folder.name, mode, boards: boardIds.length },
      });
      await changed(tx, { kind: 'team', id: teamId }, user.id);
    });
    return c.body(null, 204);
  })

  /** 0.57: Boards des Teams für die Freigabe (nur Boards, die die Person selbst sieht) */
  .get('/teams/:id/library/boards', noGuests, async (c) => {
    const user = c.get('user');
    const teamId = uuidParam(c.req.param('id'));
    await assertTeam(teamId, user.id, 'member');
    const rows = await db
      .select({ id: schema.board.id, title: schema.board.title })
      .from(schema.board)
      .innerJoin(schema.boardAccess, and(eq(schema.boardAccess.boardId, schema.board.id), eq(schema.boardAccess.userId, user.id)))
      .where(and(eq(schema.board.teamId, teamId), isNull(schema.board.archivedAt)))
      .orderBy(asc(dsql`lower(${schema.board.title})`));
    const out: LibraryTeamBoard[] = rows;
    return c.json(out);
  })

  /** 0.57: Wer darf die Team-Bibliothek ändern (Admins oder alle Mitglieder) – nur Admins */
  .patch('/teams/:id/library/settings', noGuests, zValidator('json', libraryTeamSettingsSchema), async (c) => {
    const user = c.get('user');
    const teamId = uuidParam(c.req.param('id'));
    await assertTeam(teamId, user.id, 'admin');
    const { edit } = c.req.valid('json');
    await db.transaction(async (tx) => {
      const [t] = await tx.select({ edit: schema.team.libraryEdit }).from(schema.team).where(eq(schema.team.id, teamId)).for('update');
      if (t?.edit === edit) return;
      await tx.update(schema.team).set({ libraryEdit: edit }).where(eq(schema.team.id, teamId));
      await audit(tx, { teamId, actorId: user.id, action: 'library.settings', targetType: 'team', targetId: teamId, before: { edit: t?.edit }, after: { edit } });
    });
    return c.body(null, 204);
  })

  /** Hochladen (Multipart `file`, optional `folderId`) */
  .post(`${SCOPE}/files`, noGuests, async (c) => {
    const user = c.get('user');
    const o = ownerParam(c);
    await assertOwner(o, user.id, 'write');
    const { file, fields } = await readUpload(c);
    const folderId = typeof fields['folderId'] === 'string' && fields['folderId'] ? uuidParam(fields['folderId']) : null;
    await assertFolderIn(o, folderId);
    const id = crypto.randomUUID();
    const stored = await storeUpload(prefixOf(o), `lib/${id}`, file);
    const row = await db.transaction(async (tx) => {
      const [r] = await tx
        .insert(schema.libraryFile)
        .values({
          id,
          ...ownerCols(o),
          folderId,
          name: cleanName(file.name),
          mime: uploadMime(file.type, file.name || ''),
          size: file.size,
          width: stored.width,
          height: stored.height,
          placeholder: stored.placeholder,
          variants: stored.variants,
          storageKey: stored.storageKey,
          uploaderId: user.id,
        })
        .returning();
      await changed(tx, o, user.id);
      return r!;
    });
    return c.json(fileDto(row, 0, user.name ?? null), 201);
  })

  .patch('/library/files/:id', noGuests, zValidator('json', libraryFilePatchSchema), async (c) => {
    const user = c.get('user');
    const f = await loadFile(uuidParam(c.req.param('id')), user.id, 'write');
    const body = c.req.valid('json');
    if (body.folderId !== undefined) await assertFolderIn(ownerOf(f), body.folderId);
    await db.transaction(async (tx) => {
      await tx
        .update(schema.libraryFile)
        .set({ ...(body.name !== undefined ? { name: cleanName(body.name) } : {}), ...(body.folderId !== undefined ? { folderId: body.folderId } : {}), updatedAt: new Date() })
        .where(eq(schema.libraryFile.id, f.id));
      await changed(tx, ownerOf(f), user.id);
    });
    return c.body(null, 204);
  })

  .post('/library/files/:id/trash', noGuests, async (c) => {
    const user = c.get('user');
    const f = await loadFile(uuidParam(c.req.param('id')), user.id, 'write');
    await db.transaction(async (tx) => {
      await tx.update(schema.libraryFile).set({ trashedAt: f.trashedAt ?? new Date() }).where(eq(schema.libraryFile.id, f.id));
      await changed(tx, ownerOf(f), user.id);
    });
    return c.body(null, 204);
  })

  /** Wiederherstellen – ist der Ordner inzwischen weg, landet die Datei oben */
  .post('/library/files/:id/restore', noGuests, async (c) => {
    const user = c.get('user');
    const f = await loadFile(uuidParam(c.req.param('id')), user.id, 'write');
    await db.transaction(async (tx) => {
      await tx.update(schema.libraryFile).set({ trashedAt: null, updatedAt: new Date() }).where(eq(schema.libraryFile.id, f.id));
      await changed(tx, ownerOf(f), user.id);
    });
    return c.body(null, 204);
  })

  /** Endgültig löschen – nur aus dem Papierkorb. Kartenanhänge mit dieser Datei bleiben unverändert. */
  .delete('/library/files/:id', noGuests, async (c) => {
    const user = c.get('user');
    const f = await loadFile(uuidParam(c.req.param('id')), user.id, 'write');
    if (!f.trashedAt) throw new HTTPException(409, { message: trK("Lege die Datei zuerst in den Papierkorb.") });
    const keys = await db.transaction(async (tx) => {
      const k = await purgeFiles(tx, [f]);
      await changed(tx, ownerOf(f), user.id);
      return k;
    });
    await releaseKeys(keys);
    return c.body(null, 204);
  })

  /** Wo wird die Datei verwendet – nur Karten in Boards, die die Person sieht; mit Fassung je Anhang */
  .get('/library/files/:id/usage', noGuests, async (c) => {
    const user = c.get('user');
    const f = await loadFile(uuidParam(c.req.param('id')), user.id, 'read');
    const a = schema.attachment;
    const rows = await db
      .select({
        id: schema.card.id,
        title: schema.card.title,
        archivedAt: schema.card.archivedAt,
        attachmentId: a.id,
        storageKey: a.storageKey,
        boardId: schema.board.id,
        boardTitle: schema.board.title,
      })
      .from(a)
      .innerJoin(schema.card, eq(schema.card.id, a.cardId))
      .innerJoin(schema.board, eq(schema.board.id, schema.card.boardId))
      .innerJoin(schema.boardAccess, and(eq(schema.boardAccess.boardId, schema.board.id), eq(schema.boardAccess.userId, user.id)))
      .where(and(or(eq(a.libraryFileId, f.id), eq(a.storageKey, f.storageKey)), eq(a.draft, false)))
      .orderBy(asc(schema.board.title), asc(schema.card.title))
      .limit(200);
    const vers = await versionRows(f.id);
    const usage: LibraryUsage = {
      cards: rows.map((r) => ({
        id: r.id,
        title: r.title,
        archived: !!r.archivedAt,
        attachmentId: r.attachmentId,
        current: r.storageKey === f.storageKey,
        version: r.storageKey === f.storageKey ? f.version : (vers.find((v) => v.storageKey === r.storageKey)?.version ?? null),
        boardId: r.boardId,
        boardTitle: r.boardTitle,
      })),
    };
    return c.json(usage);
  })

  /** 0.55: Fassungen einer Datei, die aktuelle zuerst */
  .get('/library/files/:id/versions', noGuests, async (c) => {
    const user = c.get('user');
    const f = await loadFile(uuidParam(c.req.param('id')), user.id, 'read');
    const vers = await versionRows(f.id);
    const ids = [f.uploaderId, ...vers.map((v) => v.uploaderId)].filter((x): x is string => !!x);
    const names = new Map(
      ids.length ? (await db.select({ id: schema.user.id, name: schema.user.name }).from(schema.user).where(inArray(schema.user.id, ids))).map((u) => [u.id, u.name]) : [],
    );
    const a = schema.attachment;
    const att = await db
      .select({ storageKey: a.storageKey })
      .from(a)
      .where(and(eq(a.draft, false), inArray(a.storageKey, [f.storageKey, ...vers.map((v) => v.storageKey)])));
    const n = (key: string) => att.filter((x) => x.storageKey === key).length;
    const list: LibraryVersion[] = [
      versionDto({ ...f, createdAt: f.updatedAt }, true, f.uploaderId ? (names.get(f.uploaderId) ?? null) : null, n(f.storageKey)),
      ...vers.map((v) => versionDto(v, false, v.uploaderId ? (names.get(v.uploaderId) ?? null) : null, n(v.storageKey))),
    ];
    c.header('Cache-Control', 'no-store');
    return c.json(list);
  })

  /** 0.55: Neue Fassung hochladen (Multipart `file`). Die bisherige bleibt als ältere Fassung erhalten. */
  .post('/library/files/:id/versions', noGuests, async (c) => {
    const user = c.get('user');
    const f0 = await loadFile(uuidParam(c.req.param('id')), user.id, 'write');
    if (f0.trashedAt) throw new HTTPException(409, { message: trK("Die Datei liegt im Papierkorb. Stelle sie zuerst wieder her.") });
    const { file } = await readUpload(c);
    const stored = await storeUpload(prefixOf(ownerOf(f0)), `lib/${crypto.randomUUID()}`, file);
    try {
      const row = await db.transaction(async (tx) => {
        const f = await lockFile(tx, f0.id);
        if (f.trashedAt) throw new HTTPException(409, { message: trK("Die Datei liegt im Papierkorb. Stelle sie zuerst wieder her.") });
        const r = await replaceCurrent(
          tx,
          f,
          {
            name: nameForVersion(f.name, file.name),
            mime: uploadMime(file.type, file.name || ''),
            size: file.size,
            width: stored.width,
            height: stored.height,
            placeholder: stored.placeholder,
            variants: stored.variants,
            storageKey: stored.storageKey,
          },
          user.id,
        );
        await changed(tx, ownerOf(f), user.id);
        return r;
      });
      const usage = await usageCounts([row]);
      return c.json(fileDto(row, usage.get(row.id) ?? 0, user.name ?? null), 201);
    } catch (err) {
      await releaseStorage(dirOf(stored.storageKey));
      throw err;
    }
  })

  /** 0.55: Ältere Fassung wieder zur aktuellen machen (als neue Fassungsnummer; nichts geht verloren) */
  .post('/library/versions/:id/restore', noGuests, async (c) => {
    const user = c.get('user');
    const v = await loadVersion(uuidParam(c.req.param('id')), user.id, 'write');
    const row = await db.transaction(async (tx) => {
      const f = await lockFile(tx, v.fileId);
      if (f.trashedAt) throw new HTTPException(409, { message: trK("Die Datei liegt im Papierkorb. Stelle sie zuerst wieder her.") });
      const r = await replaceCurrent(
        tx,
        f,
        { name: nameForVersion(f.name, v.name), mime: v.mime, size: v.size, width: v.width, height: v.height, placeholder: v.placeholder, variants: v.variants, storageKey: v.storageKey },
        user.id,
      );
      await changed(tx, ownerOf(f), user.id);
      return r;
    });
    const usage = await usageCounts([row]);
    return c.json(fileDto(row, usage.get(row.id) ?? 0, user.name ?? null));
  })

  /** 0.55: Ältere Fassung löschen – Karten, die sie nutzen, behalten ihren Anhang */
  .delete('/library/versions/:id', noGuests, async (c) => {
    const user = c.get('user');
    const v = await loadVersion(uuidParam(c.req.param('id')), user.id, 'write');
    await db.transaction(async (tx) => {
      await tx.delete(schema.libraryFileVersion).where(eq(schema.libraryFileVersion.id, v.id));
      await changed(tx, ownerOf(v), user.id);
    });
    await releaseStorage(dirOf(v.storageKey));
    return c.body(null, 204);
  })

  .get('/library/versions/:id/:variant', noGuests, async (c) => {
    const user = c.get('user');
    const v = await loadVersion(uuidParam(c.req.param('id')), user.id, 'read');
    return serve(v, c.req.param('variant'), c.req.raw, c.req.query('neu') === '1');
  })

  /**
   * 0.55: Kartenanhänge mit einer älteren Fassung auf die aktuelle bringen (alle oder `attachmentIds`).
   * 0.57: nur in Boards, in denen die Person bearbeiten darf; die übrigen zählen als `skipped`.
   * 0.58: Lesen der Datei genügt (es ändern sich nur Karten, nicht die Bibliothek) – so geht
   * „Aktualisieren“ auch direkt in der Karte, ohne Bearbeitungsrecht an der Team-Bibliothek.
   * Titelbilder bleiben, solange die neue Fassung ein Bild ist; sonst wird das Titelbild entfernt.
   */
  .post('/library/files/:id/update-attachments', noGuests, zValidator('json', libraryUpdateAttachmentsSchema), async (c) => {
    const user = c.get('user');
    const f0 = await loadFile(uuidParam(c.req.param('id')), user.id, 'read');
    if (f0.trashedAt) throw new HTTPException(409, { message: trK("Die Datei liegt im Papierkorb. Stelle sie zuerst wieder her.") });
    const { attachmentIds } = c.req.valid('json');
    const a = schema.attachment;
    const result = await db.transaction(async (tx) => {
      const f = await lockFile(tx, f0.id);
      const candidates = await tx
        .select()
        .from(a)
        .where(
          and(
            eq(a.libraryFileId, f.id),
            eq(a.draft, false),
            ne(a.storageKey, f.storageKey),
            f.boardId ? eq(a.boardId, f.boardId) : undefined,
            attachmentIds ? inArray(a.id, attachmentIds.length ? attachmentIds : ['00000000-0000-0000-0000-000000000000']) : undefined,
          ),
        );
      const editable = new Set<string>();
      for (const boardId of new Set(candidates.map((x) => x.boardId))) {
        const role = await boardRole(boardId, user.id);
        if (role && roleAtLeast(role, 'editor')) editable.add(boardId);
      }
      const atts = candidates.filter((x) => editable.has(x.boardId));
      const oldKeys = atts.map((x) => x.storageKey);
      const cards = [...new Set(atts.map((x) => x.cardId))].sort();
      for (const cardId of cards) {
        const [card] = await tx.select({ cover: schema.card.cover }).from(schema.card).where(eq(schema.card.id, cardId)).for('update');
        const mine = atts.filter((x) => x.cardId === cardId);
        await tx
          .update(a)
          .set({ filename: f.name, mime: f.mime, size: f.size, width: f.width, height: f.height, placeholder: f.placeholder, variants: f.variants, storageKey: f.storageKey, status: 'ready' })
          .where(inArray(a.id, mine.map((x) => x.id)));
        const cover = card?.cover as Cover | null | undefined;
        if (cover?.type === 'image' && mine.some((x) => x.id === cover.attachmentId) && !f.variants?.webp)
          await tx.update(schema.card).set({ cover: null, updatedAt: new Date() }).where(eq(schema.card.id, cardId));
        await logActivity(tx, cardId, user.id, 'attachment', { filename: f.name });
        await emitCard(tx, cardId, user.id);
      }
      if (atts.length) await changed(tx, ownerOf(f), user.id);
      return { updated: atts.length, cards: cards.length, skipped: candidates.length - atts.length, oldKeys };
    });
    await releaseKeys(result.oldKeys);
    return c.json({ updated: result.updated, cards: result.cards, skipped: result.skipped });
  })

  /** Vorschau und Download (Rechte werden bei jedem Abruf geprüft) */
  .get('/library/files/:id/:variant', noGuests, async (c) => {
    const user = c.get('user');
    const f = await loadFile(uuidParam(c.req.param('id')), user.id, 'read');
    return serve(f, c.req.param('variant'), c.req.raw, c.req.query('neu') === '1');
  })

  /**
   * Kartenanhang in die Bibliothek übernehmen (gleiche Binärdatei, keine erneute Übertragung) – in die
   * Board-Bibliothek oder (0.58, `teamId`) in die Team-Bibliothek des Boards, mit Änderungsrecht dort.
   */
  .post('/attachments/:id/to-library', noGuests, zValidator('json', libraryToSchema), async (c) => {
    const user = c.get('user');
    const id = uuidParam(c.req.param('id'));
    const [att] = await db.select().from(schema.attachment).where(eq(schema.attachment.id, id));
    // Entwürfe unversendeter Kommentare bleiben privat
    if (!att || att.draft) throw new HTTPException(404);
    await assertBoard(att.boardId, user.id, 'editor');
    if (att.status !== 'ready') throw new HTTPException(409, { message: trK("Die Datei wird noch verarbeitet.") });
    const body = c.req.valid('json');
    let o: Owner = { kind: 'board', id: att.boardId };
    if (body.teamId) {
      const [b] = await db.select({ teamId: schema.board.teamId }).from(schema.board).where(eq(schema.board.id, att.boardId));
      if (b?.teamId !== body.teamId) throw new HTTPException(400, { message: trK("Dieses Board gehört nicht zu diesem Team.") });
      o = { kind: 'team', id: body.teamId };
      await assertOwner(o, user.id, 'write');
    }
    await assertFolderIn(o, body.folderId);
    const row = await db.transaction(async (tx) => {
      const [r] = await tx
        .insert(schema.libraryFile)
        .values({
          ...ownerCols(o),
          folderId: body.folderId,
          name: cleanName(body.name ?? att.filename),
          mime: att.mime,
          size: att.size,
          width: att.width,
          height: att.height,
          placeholder: att.placeholder,
          variants: att.variants,
          storageKey: att.storageKey,
          uploaderId: att.uploaderId,
        })
        .returning();
      // Verknüpfen, damit spätere Fassungen diesen Anhang finden (nur, wenn er noch frei ist)
      if (!att.libraryFileId) await tx.update(schema.attachment).set({ libraryFileId: r!.id }).where(eq(schema.attachment.id, att.id));
      await changed(tx, o, user.id);
      return r!;
    });
    return c.json(fileDto(row, 1, null), 201);
  })

  /**
   * Bibliotheksdatei an eine Karte hängen (optional als Titelbild). Board-Dateien nur im eigenen Board,
   * Team-Dateien (0.57) nur in Boards des Teams, für die ihr Ordner freigegeben ist.
   */
  .post('/cards/:id/attachments/from-library', noGuests, zValidator('json', libraryUseSchema), async (c) => {
    const user = c.get('user');
    const cardId = uuidParam(c.req.param('id'));
    const card = await assertCard(cardId, user.id, 'editor');
    const { fileId, asCover } = c.req.valid('json');
    const [f] = await db.select().from(schema.libraryFile).where(eq(schema.libraryFile.id, fileId));
    const missing = () => new HTTPException(404, { message: trK("Diese Datei gibt es in der Bibliothek dieses Boards nicht.") });
    if (!f) throw missing();
    if (f.boardId && f.boardId !== card.boardId) throw missing();
    if (f.teamId) {
      const roots = await publishedRoots(db, f.teamId, card.boardId);
      const top = f.folderId ? pathOf(await folderRows(db, { kind: 'team', id: f.teamId }), f.folderId)[0] : undefined;
      if (!top || !roots.has(top.id)) throw new HTTPException(404, { message: trK("Diese Datei ist für dieses Board nicht freigegeben.") });
    }
    if (f.trashedAt) throw new HTTPException(409, { message: trK("Die Datei liegt im Papierkorb. Stelle sie zuerst wieder her.") });
    if (asCover && !f.variants?.webp) throw new HTTPException(400, { message: trK("Diese Datei lässt sich nicht als Titelbild verwenden – bitte ein Bild (JPG, PNG, WebP …) wählen.") });
    const keepSize = (card.cover as Cover | null)?.size ?? 'half';
    // 0.74: Hängt die Datei schon an der Karte, wird sie nur zum Titelbild (keine doppelte Anlage)
    if (asCover) {
      const [had] = await db
        .select()
        .from(schema.attachment)
        .where(and(eq(schema.attachment.cardId, cardId), eq(schema.attachment.libraryFileId, f.id)))
        .limit(1);
      if (had) {
        await db.transaction(async (tx) => {
          const cover: Cover = { type: 'image', attachmentId: had.id, size: keepSize, focusX: 0.5, focusY: 0.5, alt: null };
          await tx.update(schema.card).set({ cover, updatedAt: new Date() }).where(eq(schema.card.id, cardId));
          await emitCard(tx, cardId, user.id);
        });
        return c.json(attachmentDto(had), 200);
      }
    }
    const row = await db.transaction(async (tx) => {
      const [r] = await tx
        .insert(schema.attachment)
        .values({
          cardId,
          boardId: card.boardId,
          uploaderId: user.id,
          filename: f.name,
          mime: f.mime,
          size: f.size,
          width: f.width,
          height: f.height,
          placeholder: f.placeholder,
          variants: f.variants,
          storageKey: f.storageKey,
          status: 'ready',
          libraryFileId: f.id,
        })
        .returning();
      await logActivity(tx, cardId, user.id, 'attachment', { filename: r!.filename });
      if (asCover && f.variants?.webp) {
        const cover: Cover = { type: 'image', attachmentId: r!.id, size: keepSize, focusX: 0.5, focusY: 0.5, alt: null };
        await tx.update(schema.card).set({ cover, updatedAt: new Date() }).where(eq(schema.card.id, cardId));
      }
      await emitCard(tx, cardId, user.id);
      await changed(tx, ownerOf(f), user.id);
      return r!;
    });
    return c.json(attachmentDto(row), 201);
  })

  /** 0.55: Sammelaktion für mehrere Dateien (Verschieben, Papierkorb, Wiederherstellen, endgültig löschen) */
  .post(`${SCOPE}/bulk`, noGuests, zValidator('json', libraryBulkSchema), async (c) => {
    const user = c.get('user');
    const o = ownerParam(c);
    await assertOwner(o, user.id, 'write');
    const { action, fileIds, folderId } = c.req.valid('json');
    if (action === 'move') {
      if (folderId === undefined) throw new HTTPException(400, { message: trK("Zielordner fehlt.") });
      await assertFolderIn(o, folderId);
    }
    const ids = [...new Set(fileIds)];
    const f = schema.libraryFile;
    const keys = await db.transaction(async (tx) => {
      const rows = await tx
        .select()
        .from(f)
        .where(and(inArray(f.id, ids), fileOwnerIs(o)))
        .for('update');
      if (rows.length !== ids.length) throw new HTTPException(404, { message: trK("Einige Dateien gibt es nicht (mehr). Lade die Ansicht neu.") });
      let k: string[] = [];
      if (action === 'move') {
        if (rows.some((r) => r.trashedAt)) throw new HTTPException(409, { message: trK("Dateien im Papierkorb lassen sich nicht verschieben.") });
        await tx
          .update(f)
          .set({ folderId: folderId ?? null, updatedAt: new Date() })
          .where(inArray(f.id, ids));
      } else if (action === 'trash') {
        await tx
          .update(f)
          .set({ trashedAt: new Date() })
          .where(and(inArray(f.id, ids), isNull(f.trashedAt)));
      } else if (action === 'restore') {
        await tx.update(f).set({ trashedAt: null, updatedAt: new Date() }).where(inArray(f.id, ids));
      } else {
        if (rows.some((r) => !r.trashedAt)) throw new HTTPException(409, { message: trK("Lege die Dateien zuerst in den Papierkorb.") });
        k = await purgeFiles(tx, rows);
      }
      await changed(tx, o, user.id);
      return k;
    });
    await releaseKeys(keys);
    return c.json({ done: ids.length });
  })

  /**
   * 0.55: Mehrere Dateien als ZIP. Absichtlich als Formular-POST (Feld `ids`, durch Komma getrennt),
   * damit der Browser direkt herunterlädt – auch bei 200 IDs ohne zu lange Adresse.
   */
  .post(`${SCOPE}/zip`, noGuests, async (c) => {
    const user = c.get('user');
    const o = ownerParam(c);
    await assertOwner(o, user.id, 'read');
    const [named] =
      o.kind === 'board'
        ? await db.select({ title: schema.board.title }).from(schema.board).where(eq(schema.board.id, o.id))
        : await db.select({ title: schema.team.name }).from(schema.team).where(eq(schema.team.id, o.id));
    const body = await c.req.parseBody();
    const raw = typeof body['ids'] === 'string' ? body['ids'] : '';
    const ids = [
      ...new Set(
        raw
          .split(',')
          .map((x) => x.trim())
          .filter(Boolean),
      ),
    ];
    if (!ids.length || ids.length > LIBRARY_BULK_MAX) throw new HTTPException(400, { message: trK("Wähle 1 bis {0} Dateien.", LIBRARY_BULK_MAX) });
    const files = await db
      .select()
      .from(schema.libraryFile)
      .where(and(inArray(schema.libraryFile.id, ids.map((x) => uuidParam(x))), fileOwnerIs(o)))
      .orderBy(asc(dsql`lower(${schema.libraryFile.name})`));
    if (!files.length) throw new HTTPException(404);
    const present: { f: FileRow; size: number }[] = [];
    for (const f of files) {
      const size = await fileSize(f.storageKey);
      if (size !== null) present.push({ f, size });
    }
    if (present.reduce((s, p) => s + p.size, 0) > ZIP_MAX_BYTES) throw new HTTPException(413, { message: trK("Zusammen zu groß für ein ZIP. Wähle weniger Dateien.") });
    const names = uniqueNames(present.map((p) => p.f.name));
    const title = cleanName(trK("{0} – Dateien", named?.title ?? trK("Bibliothek"))).replace(/[^\p{L}\p{N} ._()–-]/gu, '_');
    return new Response(zipStream(present.map((p, i) => ({ name: names[i]!, path: storagePath(p.f.storageKey), mtime: p.f.updatedAt }))), {
      headers: {
        'Content-Type': 'application/zip',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Disposition': `attachment; filename="dateien.zip"; filename*=UTF-8''${encodeURIComponent(title)}.zip`,
      },
    });
  });

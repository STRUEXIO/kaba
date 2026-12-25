import { trK } from './locale.js';
/*
 * Project export for the move to Werft (`kaba-project-export`, schema 1; contract in Werft
 * docs/product/kaba-import-vertrag.md). One board → one ZIP: manifest.json, board.json, files/<sha256>.
 * Read only: the board stays unchanged (no archiving, no sync). Archived cards, rules, gates, custom fields,
 * approvals, guests, share links, forms, time entries, series and participants without an account are not
 * exported and are listed in `excluded`. People appear only as name and e-mail (for matching in Werft).
 */
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { and, asc, eq, inArray, isNull, ne } from 'drizzle-orm';
import { flowStages, localClock } from '@kaba/shared';
import { config } from './config.js';
import { db, schema } from './db/index.js';
import { fileSize, storagePath } from './storage.js';
import type { ZipEntry } from './zip.js';

export const PROJECT_EXPORT_FORMAT = 'kaba-project-export';
export const PROJECT_EXPORT_VERSION = 1;

export interface ExportPerson {
  key: string;
  name: string;
  email: string;
}
export interface ExportCard {
  id: string;
  columnId: string;
  title: string;
  /** HTML from the KaBa editor (description), null if empty */
  descriptionHtml: string | null;
  startDate: string | null;
  dueDate: string | null;
  /** 0 none … 4 urgent */
  priority: number;
  completedAt: string | null;
  blockedReason: string | null;
  labelIds: string[];
  ownerKey: string | null;
  memberKeys: string[];
  checklist: { text: string; done: boolean }[];
  dependsOn: string[];
  relations: { cardId: string; kind: 'related' | 'basis' | 'delivers' }[];
  comments: { authorKey: string; createdAt: string; format: 'text' | 'html'; body: string }[];
  fileIds: string[];
}
export interface ExportBoard {
  board: { id: string; title: string; descriptionHtml: string | null };
  columns: { id: string; name: string; meaning: 'open' | 'active' }[];
  labels: { id: string; name: string; color: string }[];
  people: ExportPerson[];
  cards: ExportCard[];
}
export interface ExportManifest {
  format: typeof PROJECT_EXPORT_FORMAT;
  schemaVersion: typeof PROJECT_EXPORT_VERSION;
  exportId: string;
  source: { app: 'kaba'; version: string; boardId: string; exportedAt: string };
  counts: { columns: number; labels: number; cards: number; checklistItems: number; comments: number; files: number; dependencies: number; relations: number; archivedCards: number };
  excluded: string[];
  files: { id: string; cardId: string; name: string; sha256: string; bytes: number; mime: string }[];
}

/** Calendar day of a KaBa date: all-day dates are stored at midnight UTC, timed ones in the instance time zone */
function dayOf(at: Date | null, hasTime: boolean): string | null {
  if (!at) return null;
  return hasTime ? localClock(at, config.timeZone).date : at.toISOString().slice(0, 10);
}

async function sha256File(path: string): Promise<string> {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(path) as AsyncIterable<Buffer>) h.update(chunk);
  return h.digest('hex');
}

export async function buildProjectExport(boardId: string, appVersion: string): Promise<{ title: string; entries: ZipEntry[]; manifest: ExportManifest }> {
  const [b] = await db.select().from(schema.board).where(eq(schema.board.id, boardId));
  if (!b) throw new Error(trK("board not found"));
  const columns = await db.select().from(schema.column).where(eq(schema.column.boardId, boardId)).orderBy(asc(schema.column.position));
  const stages = flowStages(columns);
  const labels = await db.select().from(schema.label).where(eq(schema.label.boardId, boardId)).orderBy(asc(schema.label.name));
  const colOrder = new Map(columns.map((c, i) => [c.id, i]));
  const allCards = await db.select().from(schema.card).where(eq(schema.card.boardId, boardId)).orderBy(asc(schema.card.position));
  const cards = allCards.filter((c) => !c.archivedAt).sort((x, y) => (colOrder.get(x.columnId)! - colOrder.get(y.columnId)!) || (x.position < y.position ? -1 : x.position > y.position ? 1 : 0));
  const ids = cards.map((c) => c.id);
  const inBoard = new Set(ids);
  const none = ids.length === 0;

  const cardLabels = none ? [] : await db.select().from(schema.cardLabel).where(inArray(schema.cardLabel.cardId, ids));
  const assignees = none ? [] : await db.select().from(schema.cardAssignee).where(inArray(schema.cardAssignee.cardId, ids));
  const checklist = none ? [] : await db.select().from(schema.checklistItem).where(inArray(schema.checklistItem.cardId, ids)).orderBy(asc(schema.checklistItem.position));
  const deps = none ? [] : await db.select().from(schema.cardDependency).where(inArray(schema.cardDependency.cardId, ids));
  const rels = await db.select().from(schema.cardRelation).where(eq(schema.cardRelation.boardId, boardId));
  const comments = none
    ? []
    : await db.select().from(schema.comment).where(and(inArray(schema.comment.cardId, ids), isNull(schema.comment.deletedAt))).orderBy(asc(schema.comment.createdAt));
  const attachments = none
    ? []
    : await db
        .select()
        .from(schema.attachment)
        .where(and(inArray(schema.attachment.cardId, ids), eq(schema.attachment.draft, false), ne(schema.attachment.status, 'failed')))
        .orderBy(asc(schema.attachment.createdAt));

  // People: assignees, owners and comment authors – only name and e-mail
  const personIds = new Set<string>();
  for (const a of assignees) personIds.add(a.userId);
  for (const c of cards) if (c.ownerId) personIds.add(c.ownerId);
  for (const c of comments) if (c.authorId) personIds.add(c.authorId);
  const users = personIds.size
    ? await db.select({ id: schema.user.id, name: schema.user.name, email: schema.user.email, anon: schema.user.isAnonymous }).from(schema.user).where(inArray(schema.user.id, [...personIds]))
    : [];
  const keyOf = new Map<string, string>();
  const people: ExportPerson[] = [];
  for (const u of users) {
    const key = `p${people.length + 1}`;
    keyOf.set(u.id, key);
    people.push({ key, name: u.name, email: u.anon ? '' : u.email });
  }

  // Files: deduplicated by content; missing binaries are left out and counted
  const files: ExportManifest['files'] = [];
  const entries: ZipEntry[] = [];
  const seen = new Set<string>();
  const fileIdsByCard = new Map<string, string[]>();
  let missingFiles = 0;
  for (const a of attachments) {
    const path = storagePath(a.storageKey);
    if ((await fileSize(a.storageKey)) === null) {
      missingFiles++;
      continue;
    }
    const sha256 = await sha256File(path);
    const bytes = (await fileSize(a.storageKey)) ?? a.size;
    files.push({ id: a.id, cardId: a.cardId, name: a.filename, sha256, bytes, mime: a.mime });
    fileIdsByCard.set(a.cardId, [...(fileIdsByCard.get(a.cardId) ?? []), a.id]);
    if (!seen.has(sha256)) {
      seen.add(sha256);
      entries.push({ name: `files/${sha256}`, path, mtime: a.createdAt });
    }
  }

  const group = <T, K>(rows: T[], key: (r: T) => K) => {
    const m = new Map<K, T[]>();
    for (const r of rows) m.set(key(r), [...(m.get(key(r)) ?? []), r]);
    return m;
  };
  const labelsBy = group(cardLabels, (r) => r.cardId);
  const assigneesBy = group(assignees, (r) => r.cardId);
  const checklistBy = group(checklist, (r) => r.cardId);
  const depsBy = group(
    deps.filter((d) => inBoard.has(d.dependsOnId)),
    (r) => r.cardId,
  );
  const relsBy = group(
    rels.filter((r) => inBoard.has(r.fromCardId) && inBoard.has(r.toCardId)),
    (r) => r.fromCardId,
  );
  const commentsBy = group(
    comments.filter((c) => c.authorId && keyOf.has(c.authorId)),
    (r) => r.cardId,
  );
  const droppedComments = comments.length - comments.filter((c) => c.authorId && keyOf.has(c.authorId)).length;

  const out: ExportCard[] = cards.map((c) => {
    const members = (assigneesBy.get(c.id) ?? []).map((a) => keyOf.get(a.userId)!).filter(Boolean);
    const owner = c.ownerId ? (keyOf.get(c.ownerId) ?? null) : null;
    return {
      id: c.id,
      columnId: c.columnId,
      title: c.title,
      descriptionHtml: c.description?.trim() ? c.description : null,
      startDate: dayOf(c.startAt, c.startHasTime),
      dueDate: dayOf(c.dueAt, c.dueHasTime),
      priority: c.priority,
      completedAt: c.completedAt?.toISOString() ?? null,
      blockedReason: c.blocked ? (c.blockedReason?.trim() || '') : null,
      labelIds: (labelsBy.get(c.id) ?? []).map((l) => l.labelId),
      ownerKey: owner,
      memberKeys: [...new Set([...(owner ? [owner] : []), ...members])],
      checklist: (checklistBy.get(c.id) ?? []).map((i) => ({ text: i.text, done: i.done })),
      dependsOn: (depsBy.get(c.id) ?? []).map((d) => d.dependsOnId),
      relations: (relsBy.get(c.id) ?? []).map((r) => ({ cardId: r.toCardId, kind: r.kind })),
      comments: (commentsBy.get(c.id) ?? []).map((m) => ({ authorKey: keyOf.get(m.authorId!)!, createdAt: m.createdAt.toISOString(), format: m.format === 2 ? 'html' : 'text', body: m.body })),
      fileIds: fileIdsByCard.get(c.id) ?? [],
    };
  });

  const board: ExportBoard = {
    board: { id: b.id, title: b.title, descriptionHtml: b.description?.trim() ? b.description : null },
    columns: columns.map((c) => ({ id: c.id, name: c.title, meaning: stages.get(c.id) === 'backlog' ? 'open' : 'active' })),
    labels: labels.map((l) => ({ id: l.id, name: l.name, color: l.color })),
    people,
    cards: out,
  };

  const excluded = ['rules', 'gates', 'custom-fields', 'approvals', 'guests', 'share-links', 'forms', 'time-entries', 'series', 'participants', 'cover-images'];
  if (missingFiles) excluded.push(`missing-files:${missingFiles}`);
  if (droppedComments) excluded.push(`comments-of-deleted-users:${droppedComments}`);
  const manifest: ExportManifest = {
    format: PROJECT_EXPORT_FORMAT,
    schemaVersion: PROJECT_EXPORT_VERSION,
    exportId: randomUUID(),
    source: { app: 'kaba', version: appVersion, boardId: b.id, exportedAt: new Date().toISOString() },
    counts: {
      columns: columns.length,
      labels: labels.length,
      cards: out.length,
      checklistItems: out.reduce((s, c) => s + c.checklist.length, 0),
      comments: out.reduce((s, c) => s + c.comments.length, 0),
      files: files.length,
      dependencies: out.reduce((s, c) => s + c.dependsOn.length, 0),
      relations: out.reduce((s, c) => s + c.relations.length, 0),
      archivedCards: allCards.length - cards.length,
    },
    excluded,
    files,
  };
  const now = new Date();
  entries.unshift(
    { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2)), mtime: now },
    { name: 'board.json', data: Buffer.from(JSON.stringify(board)), mtime: now },
  );
  return { title: b.title, entries, manifest };
}

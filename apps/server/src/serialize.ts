import { and, count, eq, inArray, isNotNull, isNull, sql as dsql } from 'drizzle-orm';
import type {
  BoardPlacement,
  Attachment,
  Board,
  CardDetail,
  CardSummary,
  ChecklistItem,
  Column,
  Cover,
  Label,
  ResolvedCover,
  Role,
} from '@kaba/shared';
import { byPosition, submissionNumber } from '@kaba/shared';
import { db, schema, type DB, type Tx } from './db/index.js';

type Q = DB | Tx;
type CardRow = typeof schema.card.$inferSelect;
type AttachmentRow = typeof schema.attachment.$inferSelect;

/** Bildvarianten: Kacheln (320/640), Details (1280) und Vorschau im Großformat (2048) – das Original bleibt für den Download */
export const VARIANT_WIDTHS = [320, 640, 1280, 2048] as const;

export function fileUrl(id: string, variant: string = 'orig'): string {
  return `/api/files/${id}/${variant}`;
}

export function boardDto(b: typeof schema.board.$inferSelect, role?: Role, placement?: BoardPlacement): Board {
  return {
    id: b.id,
    title: b.title,
    description: b.description,
    background: b.background,
    createdAt: b.createdAt.toISOString(),
    updatedAt: b.updatedAt.toISOString(),
    role,
    teamId: b.teamId,
    ownerMissingSince: b.ownerMissingSince?.toISOString() ?? null,
    placementVersion: b.placementVersion,
    sourceTemplate: b.sourceTemplateId ? { id: b.sourceTemplateId, version: b.sourceTemplateVersion ?? 1 } : null,
    participantsEnabled: b.participantsEnabled,
    ...(placement ? { placement } : {}),
    ...(b.archivedAt ? { archivedAt: b.archivedAt.toISOString() } : {}),
  };
}

export function columnDto(c: typeof schema.column.$inferSelect): Column {
  return {
    id: c.id,
    boardId: c.boardId,
    title: c.title,
    position: c.position,
    wipLimit: c.wipLimit,
    entryRule: c.entryRule ?? null,
    exitRule: c.exitRule ?? null,
    flowStage: c.flowStage ?? null,
    color: c.color ?? null, icon: c.icon ?? null,
    entryGate: c.entryGate ?? null,
    exitGate: c.exitGate ?? null,
    entryAsk: c.entryAsk ?? null,
    locked: c.locked,
    sumLimit: c.sumLimit ?? null,
  };
}

export function labelDto(l: typeof schema.label.$inferSelect): Label {
  return { id: l.id, boardId: l.boardId, name: l.name, color: l.color };
}

export function attachmentDto(a: AttachmentRow): Attachment {
  const isImage = a.mime.startsWith('image/') && !!a.variants?.webp;
  const thumb = a.variants?.webp?.['640'] ? fileUrl(a.id, '640') : null;
  // Großansicht: größte Variante statt Original (ein 10-MB-Foto lädt sonst ewig)
  const largest = Object.keys(a.variants?.webp ?? {})
    .map(Number)
    .sort((x, y) => y - x)[0];
  return {
    id: a.id,
    cardId: a.cardId,
    filename: a.filename,
    mime: a.mime,
    size: a.size,
    width: a.width,
    height: a.height,
    status: a.status,
    isImage,
    url: fileUrl(a.id),
    thumbUrl: thumb,
    previewUrl: isImage && largest ? fileUrl(a.id, String(largest)) : null,
    previewWidth: isImage && largest ? Math.min(largest, a.width ?? largest) : null,
    placeholder: a.placeholder,
    uploaderId: a.uploaderId,
    commentId: a.commentId,
    createdAt: a.createdAt.toISOString(),
    ...(a.relevance ? { relevance: a.relevance } : {}),
  };
}

/**
 * 0.58: Anhänge aus der Bibliothek, deren Datei dort inzwischen eine neuere Fassung hat
 * (nicht im Papierkorb). Die Karte zeigt dann „Neuere Fassung“ mit „Aktualisieren“.
 */
async function withLibraryUpdates(list: Attachment[], rows: AttachmentRow[]): Promise<Attachment[]> {
  const ids = [...new Set(rows.map((r) => r.libraryFileId).filter((x): x is string => !!x))];
  if (!ids.length) return list;
  const files = await db
    .select({ id: schema.libraryFile.id, version: schema.libraryFile.version, storageKey: schema.libraryFile.storageKey, trashedAt: schema.libraryFile.trashedAt, teamId: schema.libraryFile.teamId })
    .from(schema.libraryFile)
    .where(inArray(schema.libraryFile.id, ids));
  return list.map((a) => {
    const row = rows.find((r) => r.id === a.id);
    const f = row?.libraryFileId ? files.find((x) => x.id === row.libraryFileId) : undefined;
    return f && !f.trashedAt && f.storageKey !== row!.storageKey ? { ...a, libraryUpdate: { fileId: f.id, version: f.version, team: !!f.teamId } } : a;
  });
}

export function resolveCover(cover: Cover | null, att: AttachmentRow | undefined): ResolvedCover | null {
  if (!cover) return null;
  if (cover.type === 'color') return { ...cover };
  if (!att || att.status !== 'ready' || !att.variants?.webp) return null;
  const widths = Object.keys(att.variants.webp).map(Number).sort((a, b) => a - b);
  const srcSet = widths.map((w) => `${fileUrl(att.id, String(w))} ${w}w`).join(', ');
  const mid = widths.includes(640) ? 640 : widths[widths.length - 1];
  return {
    ...cover,
    url: mid ? fileUrl(att.id, String(mid)) : fileUrl(att.id),
    srcSet,
    placeholder: att.placeholder,
    width: att.width,
    height: att.height,
  };
}

/** Lädt Kartenzusammenfassungen gesammelt (wenige Abfragen pro Board) */
export async function cardSummaries(q: Q, filter: { boardId: string } | { cardIds: string[] }): Promise<CardSummary[]> {
  const where =
    'boardId' in filter
      ? and(eq(schema.card.boardId, filter.boardId), isNull(schema.card.archivedAt))
      : filter.cardIds.length
        ? inArray(schema.card.id, filter.cardIds)
        : undefined;
  if (!where) return [];
  const cards = await q.select().from(schema.card).where(where);
  if (!cards.length) return [];
  const ids = cards.map((c) => c.id);

  const [labels, assignees, checklist, attachments, covers, comments, spent, running, deps] = await Promise.all([
    q.select().from(schema.cardLabel).where(inArray(schema.cardLabel.cardId, ids)),
    q.select().from(schema.cardAssignee).where(inArray(schema.cardAssignee.cardId, ids)),
    q
      .select({
        cardId: schema.checklistItem.cardId,
        total: count(),
        done: dsql<number>`count(*) filter (where ${schema.checklistItem.done})`.mapWith(Number),
      })
      .from(schema.checklistItem)
      .where(inArray(schema.checklistItem.cardId, ids))
      .groupBy(schema.checklistItem.cardId),
    q
      .select({ cardId: schema.attachment.cardId, n: count() })
      .from(schema.attachment)
      .where(and(inArray(schema.attachment.cardId, ids), eq(schema.attachment.draft, false)))
      .groupBy(schema.attachment.cardId),
    (async () => {
      const coverIds = cards
        .map((c) => (c.cover?.type === 'image' ? c.cover.attachmentId : null))
        .filter((x): x is string => !!x);
      if (!coverIds.length) return [] as AttachmentRow[];
      return q.select().from(schema.attachment).where(inArray(schema.attachment.id, coverIds));
    })(),
    q
      .select({ cardId: schema.comment.cardId, n: count() })
      .from(schema.comment)
      .where(and(inArray(schema.comment.cardId, ids), isNull(schema.comment.deletedAt)))
      .groupBy(schema.comment.cardId),
    q
      .select({ cardId: schema.timeEntry.cardId, minutes: dsql<number>`coalesce(sum(${schema.timeEntry.minutes}), 0)`.mapWith(Number) })
      .from(schema.timeEntry)
      .where(and(inArray(schema.timeEntry.cardId, ids), isNotNull(schema.timeEntry.endedAt)))
      .groupBy(schema.timeEntry.cardId),
    q
      .select({ cardId: schema.timeEntry.cardId, userId: schema.timeEntry.userId, startedAt: schema.timeEntry.startedAt })
      .from(schema.timeEntry)
      .where(and(inArray(schema.timeEntry.cardId, ids), isNull(schema.timeEntry.endedAt))),
    q
      .select({
        cardId: schema.cardDependency.cardId,
        dependsOnId: schema.cardDependency.dependsOnId,
        // archiviert, aber nicht erledigt: bleibt ein offener Vorgänger (A03 Erinnerungen)
        archivedOpen: dsql<boolean>`exists (select 1 from card x where x.id = ${schema.cardDependency.dependsOnId} and x.archived_at is not null and x.completed_at is null)`,
      })
      .from(schema.cardDependency)
      .where(inArray(schema.cardDependency.cardId, ids)),
  ]);

  const group = <T extends { cardId: string }>(rows: T[]) => {
    const m = new Map<string, T[]>();
    for (const r of rows) m.set(r.cardId, [...(m.get(r.cardId) ?? []), r]);
    return m;
  };
  const labelMap = group(labels);
  const assigneeMap = group(assignees);
  const checklistMap = new Map(checklist.map((c) => [c.cardId, c]));
  const attachMap = new Map(attachments.map((a) => [a.cardId, a.n]));
  const coverMap = new Map(covers.map((a) => [a.id, a]));
  const commentMap = new Map(comments.map((c) => [c.cardId, c.n]));
  const spentMap = new Map(spent.map((x) => [x.cardId, x.minutes]));
  const runningMap = group(running);
  const depMap = group(deps);

  return cards
    .map((c) => summaryFrom(c, {
      labelIds: (labelMap.get(c.id) ?? []).map((l) => l.labelId),
      assigneeIds: (assigneeMap.get(c.id) ?? []).map((a) => a.userId),
      checklistTotal: checklistMap.get(c.id)?.total ?? 0,
      checklistDone: checklistMap.get(c.id)?.done ?? 0,
      attachmentCount: attachMap.get(c.id) ?? 0,
      commentCount: commentMap.get(c.id) ?? 0,
      spentMinutes:
        (spentMap.get(c.id) ?? 0) +
        (runningMap.get(c.id) ?? []).reduce((sum, r) => sum + Math.floor((Date.now() - r.startedAt.getTime()) / 60_000), 0),
      timerUserIds: (runningMap.get(c.id) ?? []).map((r) => r.userId),
      coverAttachment: c.cover?.attachmentId ? coverMap.get(c.cover.attachmentId) : undefined,
      dependsOn: (depMap.get(c.id) ?? []).map((d) => d.dependsOnId),
      archivedBlockers: (depMap.get(c.id) ?? []).filter((d) => d.archivedOpen).length,
    }))
    .sort(byPosition);
}

function summaryFrom(
  c: CardRow,
  extra: {
    labelIds: string[];
    assigneeIds: string[];
    checklistTotal: number;
    checklistDone: number;
    attachmentCount: number;
    commentCount: number;
    spentMinutes: number;
    timerUserIds: string[];
    coverAttachment?: AttachmentRow;
    dependsOn: string[];
    archivedBlockers: number;
  },
): CardSummary {
  return {
    id: c.id,
    boardId: c.boardId,
    columnId: c.columnId,
    position: c.position,
    title: c.title,
    hasDescription: !!c.description && c.description.trim().length > 0,
    startAt: c.startAt?.toISOString() ?? null,
    startHasTime: c.startHasTime,
    dueAt: c.dueAt?.toISOString() ?? null,
    dueHasTime: c.dueHasTime,
    priority: c.priority,
    blocked: c.blocked,
    blockedReason: c.blockedReason,
    completedAt: c.completedAt?.toISOString() ?? null,
    cover: resolveCover(c.cover, extra.coverAttachment),
    labelIds: extra.labelIds,
    assigneeIds: extra.assigneeIds,
    ownerId: c.ownerId && extra.assigneeIds.includes(c.ownerId) ? c.ownerId : null,
    checklistTotal: extra.checklistTotal,
    checklistDone: extra.checklistDone,
    attachmentCount: extra.attachmentCount,
    commentCount: extra.commentCount,
    recurrence: c.recurrence ?? null,
    // 0.76: nach außen nur der Termin – Erledigungsserien hängen intern den Vorgänger an (`followKey`)
    ...(c.seriesId ? { seriesId: c.seriesId, occurrenceKey: c.occurrenceKey ? c.occurrenceKey.slice(0, 10) : null } : {}),
    estimateMinutes: c.estimateMinutes ?? null,
    spentMinutes: extra.spentMinutes,
    timerUserIds: extra.timerUserIds,
    custom: c.custom ?? {},
    dependsOn: extra.dependsOn,
    ...(extra.archivedBlockers ? { archivedBlockers: extra.archivedBlockers } : {}),
    version: c.version,
    descriptionRev: c.descriptionRev,
    updatedAt: c.updatedAt.toISOString(),
    archivedAt: c.archivedAt?.toISOString() ?? null,
  };
}

export async function cardSummary(q: Q, cardId: string): Promise<CardSummary | null> {
  const [s] = await cardSummaries(q, { cardIds: [cardId] });
  return s ?? null;
}

export async function cardDetail(cardId: string): Promise<CardDetail | null> {
  const summary = await cardSummary(db, cardId);
  if (!summary) return null;
  const [row] = await db.select().from(schema.card).where(eq(schema.card.id, cardId));
  const [items, atts, origin] = await Promise.all([
    db.select().from(schema.checklistItem).where(eq(schema.checklistItem.cardId, cardId)),
    db.select().from(schema.attachment).where(and(eq(schema.attachment.cardId, cardId), eq(schema.attachment.draft, false))),
    db
      .select({
        submissionId: schema.formSubmission.id,
        formId: schema.formSubmission.formId,
        formTitle: schema.boardForm.title,
        seq: schema.formSubmission.seq,
        at: schema.formSubmission.createdAt,
        contact: schema.formSubmission.contact,
        submitterName: schema.user.name,
      })
      .from(schema.formSubmission)
      .innerJoin(schema.boardForm, eq(schema.boardForm.id, schema.formSubmission.formId))
      .leftJoin(schema.user, eq(schema.user.id, schema.formSubmission.submitterId))
      .where(eq(schema.formSubmission.cardId, cardId)),
  ]);
  const checklist: ChecklistItem[] = items
    .map((i) => ({ id: i.id, cardId: i.cardId, text: i.text, done: i.done, position: i.position }))
    .sort(byPosition);
  return {
    ...summary,
    description: row?.description ?? null,
    checklist,
    attachments: await withLibraryUpdates(atts.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()).map(attachmentDto), atts),
    createdAt: row!.createdAt.toISOString(),
    createdBy: row!.createdBy,
    series: row?.seriesId ? await (await import('./series.js')).seriesForCard(db, row.seriesId) : null,
    formOrigin: origin[0]
      ? {
          submissionId: origin[0].submissionId,
          formId: origin[0].formId,
          formTitle: origin[0].formTitle,
          number: submissionNumber(origin[0].seq),
          at: origin[0].at.toISOString(),
          contact: origin[0].contact,
          submitterName: origin[0].submitterName,
        }
      : null,
  };
}

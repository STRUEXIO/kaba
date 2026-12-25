import { trK } from './locale.js';
/*
 * Karten-Export als CSV (Z01): ein berechtigter Datenabruf (cardQuery), konfigurierbare Spalten,
 * eindeutige Datumswerte, lesbare Auswahlwerte, stabile Karten-ID, Schutz vor Tabellenformeln.
 * Anhänge nur als Anzahl und Dateinamen, keine Zugangstoken.
 */
import { and, eq, inArray } from 'drizzle-orm';
import {
  byPosition,
  CARD_EXPORT_FIELDS,
  csvCell,
  formatFieldValue,
  isDone,
  localClock,
  PRIORITY_NAMES,
  approvalText,
  type CardSummary,
  type CustomField,
  type ExportScope,
} from '@kaba/shared';
import { config } from './config.js';
import { db, schema } from './db/index.js';
import { queryCards } from './cardQuery.js';
import { fieldDto } from './collab.js';

export interface ExportRequest {
  boardId: string;
  scope: ExportScope;
  filter?: import('@kaba/shared').BoardFilter;
  cardIds?: string[];
  includeArchived: boolean;
}

/** Trefferliste für einen Export – identisch für Vorschau (Anzahl) und Datei (E01) */
export async function exportCards(userId: string, r: ExportRequest): Promise<CardSummary[]> {
  const { cards } = await queryCards(userId, {
    boardIds: [r.boardId],
    includeArchived: r.includeArchived,
    // „Gesamtes Board“ übernimmt keine versteckten Filter der Oberfläche
    filter: r.scope === 'filtered' ? r.filter : undefined,
    cardIds: r.scope === 'selected' ? (r.cardIds ?? []) : undefined,
  });
  const cols = await db.select({ id: schema.column.id, position: schema.column.position }).from(schema.column).where(eq(schema.column.boardId, r.boardId));
  const colIndex = new Map(cols.sort(byPosition).map((c, i) => [c.id, i]));
  return cards.sort((a, b) => (colIndex.get(a.columnId) ?? 99) - (colIndex.get(b.columnId) ?? 99) || byPosition(a, b));
}

const pad = (n: number) => String(n).padStart(2, '0');
/** Zeitpunkt in der Zeitzone der Installation: JJJJ-MM-TT HH:MM (Zeitzone steht in der Kopfzeile) */
export function stamp(d: Date | string | null, tz = config.timeZone): string {
  if (!d) return '';
  const date = typeof d === 'string' ? new Date(d) : d;
  const c = localClock(date, tz);
  return `${c.date} ${pad(Math.floor(c.minutes / 60))}:${pad(c.minutes % 60)}`;
}
/** Start/Frist: ganztägig als Kalenderdatum, sonst Zeitpunkt */
export function dateOrStamp(iso: string | null, hasTime: boolean, tz = config.timeZone): string {
  if (!iso) return '';
  return hasTime ? stamp(iso, tz) : localClock(new Date(iso), 'UTC').date;
}
const decimal = (n: number) => String(Math.round(n * 100) / 100).replace('.', ',');

export function htmlToText(html: string | null): string {
  if (!html) return '';
  return html
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6]|blockquote|pre)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '• ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Angeforderte Felder prüfen: bekannte Standardfelder und eigene Felder dieses Boards (F02: über IDs) */
export function validFields(fields: string[], custom: CustomField[]): string[] {
  const std = new Set<string>(CARD_EXPORT_FIELDS.map(([k]) => k));
  const own = new Set(custom.map((f) => `f:${f.id}`));
  return fields.filter((f) => std.has(f) || own.has(f));
}

/** Tabelle der Karten mit lesbaren Werten – gemeinsam für CSV und PDF (E04) */
/**
 * `readable` (PDF, 0.53): Werte zum Lesen statt zum Weiterverarbeiten – z. B. Beträge mit zwei Nachkommastellen
 * und Währung („12,60 €“). CSV bleibt bei der importierbaren Zahl („12,6“).
 */
export async function cardTable(boardId: string, cards: CardSummary[], fields: string[], opts: { readable?: boolean } = {}): Promise<{ keys: string[]; header: string[]; rows: string[][] }> {
  const [board] = await db.select({ title: schema.board.title }).from(schema.board).where(eq(schema.board.id, boardId));
  const [columns, labels, custom] = await Promise.all([
    db.select().from(schema.column).where(eq(schema.column.boardId, boardId)),
    db.select().from(schema.label).where(eq(schema.label.boardId, boardId)),
    db.select().from(schema.customField).where(eq(schema.customField.boardId, boardId)),
  ]);
  const fieldDefs = custom.map(fieldDto);
  const use = validFields(fields, fieldDefs);
  const ids = cards.map((c) => c.id);
  const peopleIds = new Set<string>();
  for (const c of cards) {
    c.assigneeIds.forEach((x) => peopleIds.add(x));
    for (const f of fieldDefs) if (f.type === 'person' && typeof c.custom[f.id] === 'string') peopleIds.add(c.custom[f.id] as string);
  }
  const [people, details, files] = await Promise.all([
    peopleIds.size ? db.select({ id: schema.user.id, name: schema.user.name }).from(schema.user).where(inArray(schema.user.id, [...peopleIds])) : [],
    ids.length && (use.includes('description') || use.includes('createdAt'))
      ? db.select({ id: schema.card.id, description: schema.card.description, createdAt: schema.card.createdAt }).from(schema.card).where(inArray(schema.card.id, ids))
      : [],
    ids.length && use.includes('attachments')
      ? db
          .select({ cardId: schema.attachment.cardId, filename: schema.attachment.filename })
          .from(schema.attachment)
          // Keine Entwurfsdateien (E02)
          .where(and(inArray(schema.attachment.cardId, ids), eq(schema.attachment.draft, false)))
      : [],
  ]);
  const colName = new Map(columns.map((c) => [c.id, c.title]));
  const labelName = new Map(labels.map((l) => [l.id, l.name || l.color]));
  const person = new Map(people.map((p) => [p.id, p.name]));
  const detail = new Map(details.map((d) => [d.id, d]));
  const filesBy = new Map<string, string[]>();
  for (const f of files) filesBy.set(f.cardId, [...(filesBy.get(f.cardId) ?? []), f.filename]);
  const titleOf = new Map(cards.map((c) => [c.id, c.title]));
  const tz = config.timeZone;
  const label = new Map<string, string>(CARD_EXPORT_FIELDS.map(([k, l]) => [k, l]));
  const header = use.map((k) => {
    if (k.startsWith('f:')) return fieldDefs.find((f) => `f:${f.id}` === k)?.name ?? k;
    const l = label.get(k)!;
    return ['completedAt', 'createdAt', 'updatedAt', 'archivedAt'].includes(k) ? `${l} (${tz})` : ['start', 'due'].includes(k) ? trK("{0} (Datum bzw. {1})", l, tz) : l;
  });
  const value = (c: CardSummary, k: string): unknown => {
    switch (k) {
      case 'id':
        return c.id;
      case 'title':
        return c.title;
      case 'board':
        return board?.title ?? '';
      case 'column':
        return colName.get(c.columnId) ?? '';
      case 'status':
        return c.archivedAt ? trK("Archiviert") : isDone(c) ? trK("Erledigt") : trK("Offen");
      case 'completedAt':
        return stamp(c.completedAt, tz);
      case 'assignees':
        return c.assigneeIds.map((x) => person.get(x) ?? '').filter(Boolean).join(', ');
      case 'owner':
        return c.ownerId ? (person.get(c.ownerId) ?? '') : '';
      case 'labels':
        return c.labelIds.map((x) => labelName.get(x) ?? '').filter(Boolean).join(', ');
      case 'priority':
        return c.priority ? PRIORITY_NAMES[c.priority] : '';
      case 'start':
        return dateOrStamp(c.startAt, c.startHasTime, tz);
      case 'due':
        return dateOrStamp(c.dueAt, c.dueHasTime, tz);
      case 'blocked':
        return c.blocked ? (c.blockedReason ? `ja: ${c.blockedReason}` : 'ja') : '';
      case 'dependsOn':
        return c.dependsOn.map((x) => titleOf.get(x) ?? x).join(', ');
      case 'description':
        return htmlToText(detail.get(c.id)?.description ?? null);
      case 'checklist':
        return c.checklistTotal ? `${c.checklistDone}/${c.checklistTotal}` : '';
      case 'estimate':
        return c.estimateMinutes ? decimal(c.estimateMinutes / 60) : '';
      case 'spent':
        return c.spentMinutes ? decimal(c.spentMinutes / 60) : '';
      case 'attachments': {
        const f = filesBy.get(c.id) ?? [];
        return f.length ? `${f.length}: ${f.join(', ')}` : '';
      }
      case 'comments':
        return c.commentCount || '';
      case 'createdAt':
        return stamp(detail.get(c.id)?.createdAt ?? null, tz);
      case 'updatedAt':
        return stamp(c.updatedAt, tz);
      case 'archivedAt':
        return stamp(c.archivedAt, tz);
      case 'link':
        return `${config.publicUrl}/b/${boardId}?card=${c.id}`;
    }
    const f = fieldDefs.find((x) => `f:${x.id}` === k);
    if (!f) return '';
    const v = c.custom[f.id];
    if (v === null || v === undefined) return '';
    switch (f.type) {
      case 'number':
      case 'currency':
      case 'formula':
        if (opts.readable && Number.isFinite(Number(v))) return formatFieldValue(f, v) ?? '';
        return decimal(Number(v));
      case 'checkbox':
        return v ? 'ja' : '';
      case 'select':
        return f.options.find((o) => o.id === v)?.label ?? '';
      case 'multiselect':
        return (v as string[]).map((id) => f.options.find((o) => o.id === id)?.label).filter(Boolean).join(', ');
      case 'person':
        return person.get(String(v)) ?? '';
      case 'approval':
        return approvalText(v, new Map([...person].map(([id, name]) => [id, { name }])), { long: true }) ?? '';
      default:
        return String(v);
    }
  };
  const str = (v: unknown) => (v === null || v === undefined ? '' : String(v));
  return { keys: use, header, rows: cards.map((c) => use.map((k) => str(value(c, k)))) };
}

export async function cardsCsv(boardId: string, cards: CardSummary[], fields: string[]): Promise<string> {
  const t = await cardTable(boardId, cards, fields);
  const lines = [t.header.map((h) => csvCell(h)).join(';')];
  for (const r of t.rows) lines.push(r.map((v) => csvCell(v)).join(';'));
  return `﻿${lines.join('\r\n')}\r\n`;
}

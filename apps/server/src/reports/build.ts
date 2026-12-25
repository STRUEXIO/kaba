import { trK, uiRegion } from '../locale.js';
/*
 * Berichtsmodell (E04): ein berechtigter Datenabruf für Vorschau-Anzahl, CSV und PDF.
 * Kartenblatt und Boardbericht entstehen aus denselben Werten wie der CSV-Export (`cardTable`).
 */
import { readFile } from 'node:fs/promises';
import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import { aggregate, formatAggregate, byPosition, PRIORITY_NAMES, CARD_EXPORT_FIELDS, EXPORT_SCOPE_TEXT, isDone, dueBucket, type CardSheetOptions, type CardSummary, type ColumnColor, isLabelColor, type LabelColor, type ReportRequest } from '@kaba/shared';
import { config } from '../config.js';
import { db, schema } from '../db/index.js';
import { cardTable, dateOrStamp, exportCards, stamp } from '../cardExport.js';
import { queryCards, readableBoards } from '../cardQuery.js';
import { fieldDto } from '../collab.js';
import { resolveBoard } from '../branding.js';
import { storagePath } from '../storage.js';
import { commentHtml, esc, headerFooter, page, richHtml } from './html.js';
import { buildDashboardReport } from './dashboardReport.js';

export class ReportLimit extends Error {}

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const FACTS = ['board', 'column', 'status', 'completedAt', 'assignees', 'owner', 'priority', 'labels', 'start', 'due', 'blocked', 'estimate', 'spent', 'createdAt', 'updatedAt'];

export interface BuiltReport {
  html: string;
  title: string;
  fileName: string;
  landscape: boolean;
  compact?: boolean;
  header: { headerTemplate: string; footerTemplate: string };
  sources: { boardIds: string[]; cardIds: string[]; dashboardId?: string };
}

function sniff(buf: Buffer): string | null {
  if (buf.subarray(0, 4).toString('hex') === '89504e47') return 'image/png';
  if (buf.subarray(0, 3).toString('hex') === 'ffd8ff') return 'image/jpeg';
  if (buf.subarray(0, 4).toString() === 'RIFF' && buf.subarray(8, 12).toString() === 'WEBP') return 'image/webp';
  if (/^\s*<(\?xml|svg)/i.test(buf.subarray(0, 100).toString())) return 'image/svg+xml';
  return null;
}

/** Interne Datei als data:-URI (nur bereits berechtigte Dateien, nie Nutzer-URLs) */
async function dataUri(key: string, budget: { left: number }): Promise<string | null> {
  try {
    const buf = await readFile(storagePath(key));
    if (buf.length > budget.left) return null;
    const mime = sniff(buf);
    if (!mime) return null;
    budget.left -= buf.length;
    return `data:${mime};base64,${buf.toString('base64')}`;
  } catch {
    return null;
  }
}

/** Boardlogo und Farbe (Boardbericht und Kartenblatt nutzen das wirksame Boardbranding) */
export async function brandOf(boardId: string | null, budget: { left: number }, use = true): Promise<{ logo: string | null; accent: string }> {
  // Ohne Branding (oder mehrere Boards): KaBa-Standard
  if (!use || !boardId) return { logo: null, accent: '#3b5bdb' };
  const r = await resolveBoard(boardId);
  let logo: string | null = null;
  const m = r.logo?.main.match(/\/api\/branding\/assets\/([0-9a-f-]{36})\/([A-Za-z0-9]+)/);
  if (m) {
    const [a] = await db.select({ variants: schema.brandingAsset.variants }).from(schema.brandingAsset).where(eq(schema.brandingAsset.id, m[1]!));
    const key = a?.variants[m[2]!];
    if (key) logo = await dataUri(key, budget);
  }
  return { logo, accent: r.accent ?? '#3b5bdb' };
}

export const fileSafe = (s: string) => s.replace(/[^\p{L}\p{N}_-]+/gu, '_').replace(/^_+|_+$/g, '').slice(0, 80) || trK("Bericht");

/** Kartenblätter: Fakten aus `cardTable`, dazu Beschreibung, Checkliste, Abhängigkeiten, Anhänge, Kommentare */
async function sheets(userId: string, boardId: string, cards: CardSummary[], o: CardSheetOptions, budget: { left: number }, newPage: boolean): Promise<string> {
  if (!cards.length) return '';
  const ids = cards.map((c) => c.id);
  const customs = (await db.select().from(schema.customField).where(eq(schema.customField.boardId, boardId))).map(fieldDto);
  const factKeys = [...FACTS, ...customs.map((f) => `f:${f.id}`)];
  const [table, rows, checklist, deps, files, comments] = await Promise.all([
    cardTable(boardId, cards, factKeys, { readable: true }),
    db.select({ id: schema.card.id, description: schema.card.description, cover: schema.card.cover }).from(schema.card).where(inArray(schema.card.id, ids)),
    o.checklist ? db.select().from(schema.checklistItem).where(inArray(schema.checklistItem.cardId, ids)) : [],
    o.dependencies
      ? db
          .select({ cardId: schema.cardDependency.cardId, id: schema.card.id, title: schema.card.title, boardId: schema.card.boardId, completedAt: schema.card.completedAt })
          .from(schema.cardDependency)
          .innerJoin(schema.card, eq(schema.card.id, schema.cardDependency.dependsOnId))
          .where(inArray(schema.cardDependency.cardId, ids))
      : [],
    o.attachments || o.images
      ? db
          .select()
          .from(schema.attachment)
          // Keine Entwurfsdateien (E02)
          .where(and(inArray(schema.attachment.cardId, ids), eq(schema.attachment.draft, false)))
          .orderBy(asc(schema.attachment.createdAt))
      : [],
    o.comments
      ? db
          .select({ cardId: schema.comment.cardId, body: schema.comment.body, format: schema.comment.format, authorId: schema.comment.authorId, createdAt: schema.comment.createdAt })
          .from(schema.comment)
          .where(and(inArray(schema.comment.cardId, ids), isNull(schema.comment.deletedAt)))
          .orderBy(asc(schema.comment.createdAt))
      : [],
  ]);
  const visibleBoards = new Set(deps.length ? (await readableBoards(userId, { boardIds: [...new Set(deps.map((d) => d.boardId))] })).map((b) => b.id) : []);
  const authorIds = [...new Set(comments.map((c) => c.authorId).filter((x): x is string => !!x))];
  const authors = new Map(
    (authorIds.length ? await db.select({ id: schema.user.id, name: schema.user.name }).from(schema.user).where(inArray(schema.user.id, authorIds)) : []).map((a) => [a.id, a.name]),
  );
  const detail = new Map(rows.map((r) => [r.id, r]));
  const group = <T extends { cardId: string }>(list: T[]) => {
    const m = new Map<string, T[]>();
    for (const x of list) m.set(x.cardId, [...(m.get(x.cardId) ?? []), x]);
    return m;
  };
  const checks = group(checklist);
  const depsBy = group(deps);
  const filesBy = group(files);
  const commentsBy = group(comments);
  const tz = config.timeZone;
  const out: string[] = [];
  for (let i = 0; i < cards.length; i++) {
    const c = cards[i]!;
    const d = detail.get(c.id);
    const facts = table.keys
      .map((k, j) => [table.header[j]!, table.rows[i]![j]!] as const)
      .filter(([, v], j) => v !== '' && table.keys[j] !== 'board');
    const parts: string[] = [`<section class="sheet${newPage ? ' newpage' : ''}" aria-label="${esc(c.title)}">`];
    // Titelbild nur auf Wunsch
    if (o.images && d?.cover?.type === 'image' && d.cover.attachmentId) {
      const a = files.find((f) => f.id === d.cover!.attachmentId);
      const key = a && (a.variants.webp?.['1280'] ?? a.variants.webp?.['640']);
      const uri = key ? await dataUri(key, budget) : null;
      if (uri) parts.push(`<div class="cover"><img src="${uri}" alt="${esc(d.cover.alt ?? trK("Titelbild: {0}", a!.filename))}"></div>`);
    }
    parts.push(`<h2>${esc(c.title)}</h2>`);
    parts.push(`<dl class="facts">${facts.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl>`);
    const desc = richHtml(d?.description ?? null);
    if (desc.replace(/<[^>]+>/g, '').trim()) parts.push(`<h3>${trK("Beschreibung")}</h3><div class="prose">${desc}</div>`);
    const cl = (checks.get(c.id) ?? []).sort(byPosition);
    if (o.checklist && cl.length)
      parts.push(`<h3>${trK("Checkliste")} (${cl.filter((x) => x.done).length}/${cl.length})</h3><ul class="plain">${cl.map((x) => `<li>${x.done ? '☑' : '☐'} ${esc(x.text)}</li>`).join('')}</ul>`);
    const dp = depsBy.get(c.id) ?? [];
    if (o.dependencies && dp.length)
      parts.push(
        `<h3>${trK("Wartet auf")}</h3><ul class="plain">${dp
          .map((x) => `<li>${x.completedAt ? '☑' : '☐'} ${visibleBoards.has(x.boardId) ? esc(x.title) : trK("Karte in einem anderen Board")}${x.completedAt ? ' (erledigt)' : ''}</li>`)
          .join('')}</ul>`,
      );
    const fl = filesBy.get(c.id) ?? [];
    if (o.attachments && fl.length)
      parts.push(`<h3>${trK("Anhänge")} (${fl.length})</h3><ul class="plain">${fl.map((f) => `<li>${esc(f.filename)} · ${Math.max(1, Math.round(f.size / 1024)).toLocaleString(uiRegion())} KB</li>`).join('')}</ul>`);
    if (o.images) {
      const imgs: string[] = [];
      for (const f of fl.filter((x) => x.status === 'ready' && x.mime.startsWith('image/') && x.id !== d?.cover?.attachmentId)) {
        const key = f.variants.webp?.['640'] ?? f.variants.webp?.['320'];
        const uri = key ? await dataUri(key, budget) : null;
        if (uri) imgs.push(`<figure><img src="${uri}" alt="${esc(f.filename)}"><figcaption>${esc(f.filename)}</figcaption></figure>`);
      }
      if (imgs.length) parts.push(`<h3>${trK("Bilder")}</h3><div class="images">${imgs.join('')}</div>`);
    }
    const cm = commentsBy.get(c.id) ?? [];
    if (o.comments && cm.length)
      parts.push(
        `<h3>${trK("Kommentare")} (${cm.length})</h3>${cm
          .map((x) => `<div class="comment"><p class="meta">${esc(x.authorId ? (authors.get(x.authorId) ?? trK("Ehemaliges Mitglied")) : trK("Ehemaliges Mitglied"))} · ${esc(stamp(x.createdAt, tz))}</p><div class="prose">${commentHtml(x.body, x.format)}</div></div>`)
          .join('')}`,
      );
    parts.push(`<p class="meta">${trK("In KaBa:")} <a href="${esc(`${config.publicUrl}/b/${c.boardId}?card=${c.id}`)}">${esc(`${config.publicUrl}/b/${c.boardId}?card=${c.id}`)}</a> ${trK("(Anmeldung nötig)")}</p>`);
    parts.push('</section>');
    out.push(parts.join(''));
  }
  return out.join('');
}

export function intro(opts: { logo: string | null; title: string; lines: string[] }): string {
  return `<header class="brand">${opts.logo ? `<img src="${opts.logo}" alt="Logo">` : ''}<div><h1>${esc(opts.title)}</h1>${opts.lines.map((l) => `<p class="meta">${esc(l)}</p>`).join('')}</div></header>`;
}

/** Spaltenfarben im Druck (0.50): Streifen (Tailwind-500) und zarte Fläche (Tailwind-50) wie in der App */
const COLUMN_PRINT: Record<LabelColor, [string, string]> = {
  green: ['#10b981', '#ecfdf5'],
  yellow: ['#fbbf24', '#fffbeb'],
  orange: ['#f97316', '#fff7ed'],
  red: ['#f43f5e', '#fff1f2'],
  purple: ['#8b5cf6', '#f5f3ff'],
  blue: ['#3b82f6', '#eff6ff'],
  sky: ['#38bdf8', '#f0f9ff'],
  lime: ['#84cc16', '#f7fee7'],
  pink: ['#ec4899', '#fdf2f8'],
  gray: ['#94a3b8', '#f1f5f9'],
};
/** HEX-Farbe mit Weiß mischen (Anteil der Farbe 0..1) – zarte Fläche für eigene und Markenfarben */
function tintOf(hex: string, share = 0.12): string {
  const n = parseInt(hex.slice(1), 16);
  const ch = (v: number) => Math.round(v * share + 255 * (1 - share)).toString(16).padStart(2, '0');
  return `#${ch((n >> 16) & 255)}${ch((n >> 8) & 255)}${ch(n & 255)}`;
}
/** Streifen- und Flächenfarbe; `brand` = Akzent des Boards (wie in der App) */
function printColors(color: ColumnColor | null | undefined, accent: string): [string, string] | null {
  if (!color) return null;
  if (isLabelColor(color)) return COLUMN_PRINT[color];
  const hex = color === 'brand' ? accent : color;
  return /^#[0-9a-f]{6}$/i.test(hex) ? [hex, tintOf(hex)] : null;
}
const headStyle = (c: [string, string] | null) => (c ? ` style="border-top: 4px solid ${c[0]}; background: ${c[1]}"` : '');
const groupStyle = (c: [string, string] | null) => (c ? ` style="border-left: 6px solid ${c[0]}; padding-left: 8px"` : '');

/** Bericht zu einer Anforderung – Rechte werden hier (beim Erstellen) erneut über den Lesedienst angewandt */
export async function buildReport(userId: string, req: ReportRequest): Promise<BuiltReport> {
  const now = new Date();
  const tz = config.timeZone;
  const asOf = trK("Stand {0} ({1})", stamp(now, tz), tz);
  const budget = { left: MAX_IMAGE_BYTES };
  const own = trK("Eigenständige Datei: Ein späterer Entzug des Zugangs holt sie nicht zurück.");
  if (req.kind === 'card') {
    const [row] = await db.select({ boardId: schema.card.boardId }).from(schema.card).where(eq(schema.card.id, req.cardId));
    if (!row) throw new ReportLimit(trK("Diese Karte gibt es nicht mehr."));
    const { boards, cards } = await queryCards(userId, { boardIds: [row.boardId], cardIds: [req.cardId], includeArchived: true });
    const card = cards[0];
    if (!card) throw new ReportLimit(trK("Kein Zugriff mehr auf diese Karte."));
    const board = boards[0]!;
    const brand = await brandOf(board.id, budget, req.branding);
    const body = intro({ logo: brand.logo, title: card.title, lines: [trK("Kartenblatt · Board „{0}“", board.title), asOf] }) + (await sheets(userId, board.id, [card], req.options, budget, false)).replace(/<h2>[\s\S]*?<\/h2>/, '') + `<p class="note">${esc(own)}</p>`;
    return {
      html: page({ title: card.title, accent: brand.accent, landscape: false, body }),
      title: card.title,
      fileName: trK("Karte_{0}.pdf", fileSafe(card.title)),
      landscape: false,
      header: headerFooter(`${board.title} · ${card.title}`, asOf),
      sources: { boardIds: [board.id], cardIds: [card.id] },
    };
  }
  if (req.kind === 'dashboard') return buildDashboardReport(userId, req);
  const [board] = await readableBoards(userId, { boardIds: [req.boardId], includeArchivedBoards: true });
  if (!board) throw new ReportLimit(trK("Kein Zugriff mehr auf dieses Board."));
  const cards = await exportCards(userId, { boardId: board.id, scope: req.scope, filter: req.filter, cardIds: req.cardIds, includeArchived: req.includeArchived });
  if (cards.length > 1000) throw new ReportLimit(trK("Zu viele Karten ({0}). Bitte filtere auf höchstens 1000.", cards.length));
  const brand = await brandOf(board.id, budget, req.branding);
  const scopeText = trK("{0}{1} · {2} {3} · Archiv {4}", EXPORT_SCOPE_TEXT[req.scope], req.scope === 'selected' ? '' : '', cards.length, cards.length === 1 ? trK("Karte") : trK("Karten"), req.includeArchived ? 'eingeschlossen' : 'ausgeschlossen');
  const parts: string[] = [intro({ logo: brand.logo, title: board.title, lines: [trK("Boardbericht · {0}", scopeText), asOf, trK("Erledigt heißt: Haken gesetzt.")] })];
  // 0.82: Felder mit Auswertung (Summe, Durchschnitt …)
  const aggregated = (await db.select().from(schema.customField).where(eq(schema.customField.boardId, board.id)))
    .filter((f) => !!f.config?.aggregate)
    .map((f) => ({ ...f, config: f.config ?? null }));
  if (req.summary) {
    const open = cards.filter((c) => !isDone(c) && !c.archivedAt);
    const n = (label: string, v: number) => `<div><b>${v}</b>${esc(label)}</div>`;
    parts.push(
      `<section class="summary" aria-label="${trK("Zusammenfassung")}">${[
        n(trK("Offen"), open.length),
        n(trK("Erledigt"), cards.filter((c) => isDone(c)).length),
        n(trK("Überfällig"), open.filter((c) => dueBucket(c, now) === 'overdue').length),
        n(trK("Blockiert"), open.filter((c) => c.blocked).length),
        ...(req.includeArchived ? [n(trK("Archiviert"), cards.filter((c) => c.archivedAt).length)] : []),
        ...aggregated
          .map((f) => [f.name, formatAggregate(f, aggregate(f, cards.map((c) => c.custom[f.id])))] as const)
          .filter(([, v]) => !!v)
          .map(([name, v]) => `<div><b>${esc(v!)}</b>${esc(name)}</div>`),
      ].join('')}</section>`,
    );
  }
  const columns = (
    await db
      .select({ id: schema.column.id, title: schema.column.title, position: schema.column.position, color: schema.column.color })
      .from(schema.column)
      .where(eq(schema.column.boardId, board.id))
  ).sort(byPosition);
  const groups: { title: string | null; color?: ColumnColor | null; cards: CardSummary[] }[] =
    req.groupBy === 'column'
      ? columns.map((col) => ({ title: col.title, color: col.color, cards: cards.filter((c) => c.columnId === col.id) })).filter((g) => g.cards.length)
      : [{ title: null, cards }];
  if (!cards.length) parts.push(`<p>${trK("Keine passenden Karten.")}</p>`);
  if (req.layout === 'table') {
    const max = req.landscape ? 11 : 7;
    const fields = req.fields.filter((f) => f !== 'board');
    if (fields.length > max) throw new ReportLimit(trK("Zu viele Spalten für eine lesbare Tabelle ({0}). Höchstens {1}{2}.", fields.length, max, req.landscape ? '' : (" " + trK("im Hochformat – wähle Querformat, weniger Spalten oder Kartenblätter"))));
    for (const g of groups) {
      const t = await cardTable(board.id, g.cards, fields, { readable: true });
      if (g.title !== null) parts.push(`<h2${groupStyle(printColors(g.color, brand.accent))}>${esc(g.title)} <span class="meta">(${g.cards.length})</span></h2>`);
      // 0.82: Auswertung ausgewerteter Felder als Fußzeile (nur, wenn es etwas zu zeigen gibt)
      const foot = t.keys.map((k) => {
        const f = aggregated.find((x) => `f:${x.id}` === k);
        return f ? (formatAggregate(f, aggregate(f, g.cards.map((c) => c.custom[f.id]))) ?? '') : '';
      });
      if (foot.some(Boolean) && !foot[0]) foot[0] = trK("Auswertung");
      const tfoot = foot.some((x, i) => x && (i > 0 || x !== 'Auswertung')) ? `<tfoot><tr>${foot.map((v) => `<td><b>${esc(v)}</b></td>`).join('')}</tr></tfoot>` : '';
      parts.push(`<table><thead><tr>${t.header.map((h) => `<th scope="col">${esc(h)}</th>`).join('')}</tr></thead><tbody>${t.rows.map((r) => `<tr>${r.map((v) => `<td>${esc(v)}</td>`).join('')}</tr>`).join('')}</tbody>${tfoot}</table>`);
    }
  } else {
    for (const g of groups) {
      if (g.title !== null) parts.push(`<h2${groupStyle(printColors(g.color, brand.accent))}>${esc(g.title)} <span class="meta">(${g.cards.length})</span></h2>`);
      parts.push(await sheets(userId, board.id, g.cards, req.options, budget, false));
    }
  }
  if (req.kanban && cards.length) {
    // Kanban als Zusatzdarstellung: Spalten in Gruppen nebeneinander, jede Gruppe auf neuer Seite – nie verkleinert
    const per = req.landscape ? 5 : 3;
    const cols = columns.map((col) => ({ title: col.title, color: col.color, cards: cards.filter((c) => c.columnId === col.id) }));
    for (let g = 0; g < cols.length; g += per) {
      const chunk = cols.slice(g, g + per);
      const rows = Math.max(...chunk.map((c) => c.cards.length));
      const cell = (c?: CardSummary) =>
        c ? `<td><b>${esc(c.title)}</b>${c.dueAt ? `<br><span class="meta">${trK("Frist")} ${esc(dateOrStamp(c.dueAt, c.dueHasTime))}</span>` : ''}${c.priority >= 3 ? `<br><span class="meta">${esc(PRIORITY_NAMES[c.priority])}</span>` : ''}${c.blocked ? `<br><span class="meta">${trK("blockiert")}</span>` : ''}${isDone(c) ? `<br><span class="meta">${trK("erledigt")}</span>` : ''}</td>` : '<td></td>';
      parts.push(
        `<section class="kanban" style="break-before: page" aria-label="${trK("Kanban-Ansicht")}, ${trK("Spalten")} ${g + 1} ${trK("bis")} ${g + chunk.length} ${trK("von")} ${cols.length}"><h2>${trK("Kanban-Ansicht")} <span class="meta">(${trK("Spalten")} ${g + 1}–${g + chunk.length} ${trK("von")} ${cols.length})</span></h2><table style="table-layout: fixed"><thead><tr>${chunk.map((c) => `<th scope="col"${headStyle(printColors(c.color, brand.accent))}>${esc(c.title)} (${c.cards.length})</th>`).join('')}</tr></thead><tbody>${Array.from({ length: rows }, (_, r) => `<tr>${chunk.map((c) => cell(c.cards[r])).join('')}</tr>`).join('')}</tbody></table></section>`,
      );
    }
  }
  parts.push(`<p class="note">${esc(own)} Felder: ${esc(req.layout === 'table' ? req.fields.map((f) => CARD_EXPORT_FIELDS.find(([k]) => k === f)?.[1] ?? trK("eigenes Feld")).join(', ') : trK("Kartenblätter"))}.</p>`);
  return {
    html: page({ title: board.title, accent: brand.accent, landscape: req.landscape, body: parts.join(''), compact: req.compact }),
    compact: req.compact,
    title: board.title,
    fileName: trK("Bericht_{0}.pdf", fileSafe(board.title)),
    landscape: req.landscape,
    header: headerFooter(trK("{0} · Boardbericht", board.title), asOf, req.compact),
    sources: { boardIds: [board.id], cardIds: cards.map((c) => c.id) },
  };
}

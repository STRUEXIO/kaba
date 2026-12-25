import { trK } from './locale.js';
/*
 * Import fremder Boards. Der Plan (packages/shared/trello.ts) ist formatunabhängig;
 * hier wird er in einer Transaktion als neues Board angelegt – in Blöcken, damit auch
 * große Boards (tausende Karten) zügig durchlaufen. Beim Import gibt es keine Benachrichtigungen.
 */
import { randomUUID } from 'node:crypto';
import { grantUser } from './grants.js';
import { createDefaultRules } from './reminders.js';
import { assertPlacementTarget } from './routes/structure.js';
import { sql } from 'drizzle-orm';
import { Marked } from 'marked';
import { keysBetween, type ImportPlan } from '@kaba/shared';
import { db, schema, type Tx } from './db/index.js';
import { emitEvent } from './events.js';

const CHUNK = 500;

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// Rohes HTML im Markdown wird als Text gezeigt, nicht ausgeführt
const md = new Marked({ gfm: true, breaks: true, renderer: { html: ({ text }) => escapeHtml(text) } });

export function markdownToHtml(src: string): string {
  if (!src.trim()) return '';
  return (md.parse(src, { async: false }) as string).trim();
}

export function cardDescription(text: string, attachments: { name: string; url: string }[]): string | null {
  let html = markdownToHtml(text);
  if (attachments.length) {
    html +=
      `<p><strong>${trK("Anhänge aus Trello:")}</strong></p><ul>` +
      attachments.map((a) => `<li><p><a href="${escapeHtml(a.url)}">${escapeHtml(a.name)}</a></p></li>`).join('') +
      '</ul>';
  }
  return html || null;
}

/** Nicht zugeordnete Personen gehen nicht verloren: Name am Ende der Beschreibung */
export function withUnmapped(description: string, names: string[]): string {
  if (!names.length) return description;
  const line = trK("**Zuständig laut Import:** {0}", names.map((n) => n.replace(/[*_`[\]<>\\]/g, '')).join(', '));
  return description.trim() ? `${description.trimEnd()}\n\n${line}` : line;
}

async function insertChunked<T>(rows: T[], insert: (chunk: T[]) => Promise<unknown>) {
  for (let i = 0; i < rows.length; i += CHUNK) await insert(rows.slice(i, i + CHUNK));
}

export interface ImportResult {
  boardId: string;
  columns: number;
  cards: number;
  checklistItems: number;
  comments: number;
  labels: number;
}

/**
 * memberMap: Schlüssel des Fremdsystems → KaBa-Person (bereits geprüft).
 * Zugeordnete Personen werden Bearbeiter im neuen Board.
 */
export async function applyImport(
  plan: ImportPlan,
  opts: {
    userId: string;
    title: string;
    memberMap: Map<string, string>;
    teamId?: string | null;
    areaId?: string | null;
    folderId?: string | null;
    source?: string;
    /** 0.47: Namen nicht zugeordneter Zuständiger in die Beschreibung schreiben (Planner/Excel) */
    noteUnmapped?: boolean;
  },
): Promise<ImportResult> {
  return db.transaction(async (tx: Tx) => {
    const { userId } = opts;
    const now = new Date();
    await assertPlacementTarget(tx, opts.teamId ?? null, opts.areaId ?? null, opts.folderId ?? null, userId);
    const [board] = await tx
      .insert(schema.board)
      .values({
        title: opts.title,
        description: plan.description.trim() ? plan.description.slice(0, 5000) : null,
        createdBy: userId,
        teamId: opts.teamId ?? null,
        areaId: opts.areaId ?? null,
        folderId: opts.folderId ?? null,
      })
      .returning();
    const boardId = board!.id;
    await grantUser(tx, boardId, userId, 'owner', userId);
    await createDefaultRules(tx, boardId, userId);
    const others = [...new Set(opts.memberMap.values())].filter((id) => id !== userId);
    for (const id of others) await grantUser(tx, boardId, id, 'editor', userId);

    // Spalten (leeres Board bekommt wenigstens eine)
    const columns = plan.columns.length ? plan.columns : [{ key: '_', title: trK("Offen") }];
    const colKeys = keysBetween(null, null, columns.length);
    const colId = new Map<string, string>();
    const colTitle = new Map<string, string>();
    const colRows = columns.map((c, i) => {
      const id = randomUUID();
      colId.set(c.key, id);
      colTitle.set(id, c.title);
      return { id, boardId, title: c.title, position: colKeys[i]! };
    });
    await tx.insert(schema.column).values(colRows);

    const labelId = new Map<string, string>();
    const labelRows = plan.labels.map((l) => {
      const id = randomUUID();
      labelId.set(l.key, id);
      return { id, boardId, name: l.name, color: l.color };
    });
    if (labelRows.length) await tx.insert(schema.label).values(labelRows);

    // Karten: Positionen je Spalte in Plan-Reihenfolge
    const perCol = new Map<string, number>();
    for (const c of plan.cards) if (colId.has(c.columnKey)) perCol.set(c.columnKey, (perCol.get(c.columnKey) ?? 0) + 1);
    const keysByCol = new Map([...perCol].map(([k, n]) => [k, keysBetween(null, null, n)]));
    const used = new Map<string, number>();
    const memberName = new Map(plan.members.map((m) => [m.key, m.name]));

    const cardRows: (typeof schema.card.$inferInsert)[] = [];
    const history: (typeof schema.cardColumnHistory.$inferInsert)[] = [];
    const cardLabels: (typeof schema.cardLabel.$inferInsert)[] = [];
    const assignees: (typeof schema.cardAssignee.$inferInsert)[] = [];
    const items: (typeof schema.checklistItem.$inferInsert)[] = [];
    const comments: (typeof schema.comment.$inferInsert)[] = [];
    const activity: (typeof schema.cardActivity.$inferInsert)[] = [];
    const cardIdByKey = new Map<string, string>();

    for (const c of plan.cards) {
      const columnId = colId.get(c.columnKey);
      if (!columnId) continue;
      const i = used.get(c.columnKey) ?? 0;
      used.set(c.columnKey, i + 1);
      const id = randomUUID();
      cardIdByKey.set(c.key, id);
      const createdAt = c.createdAt ? new Date(c.createdAt) : now;
      const people = [...new Set(c.memberKeys.map((k) => opts.memberMap.get(k)).filter((x): x is string => !!x))];
      cardRows.push({
        id,
        boardId,
        columnId,
        position: keysByCol.get(c.columnKey)![i]!,
        title: c.title,
        description: cardDescription(withUnmapped(c.description, opts.noteUnmapped ? c.memberKeys.filter((k) => !opts.memberMap.has(k)).map((k) => memberName.get(k) ?? k) : []), c.attachments),
        dueAt: c.dueAt ? new Date(c.dueAt) : null,
        dueHasTime: !!c.dueAt && c.allDay !== true,
        startAt: c.startAt ? new Date(c.startAt) : null,
        priority: c.priority ?? 0,
        completedAt: c.completed ? now : null,
        archivedAt: c.archived ? now : null,
        ownerId: people.length === 1 ? people[0]! : null,
        createdBy: userId,
        createdAt,
        updatedAt: now,
      });
      history.push({ cardId: id, toColumnId: columnId, actorId: userId, at: createdAt });
      activity.push({ cardId: id, actorId: userId, type: 'created', data: { column: colTitle.get(columnId), source: opts.source ?? trK("Trello") } });
      for (const k of c.labelKeys) {
        const l = labelId.get(k);
        if (l) cardLabels.push({ cardId: id, labelId: l });
      }
      for (const p of people) assignees.push({ cardId: id, userId: p });
      const itemKeys = keysBetween(null, null, c.checklist.length);
      c.checklist.forEach((it, j) => items.push({ cardId: id, text: it.text.slice(0, 1000), done: it.done, position: itemKeys[j]! }));
      for (const m of c.comments) {
        const author = m.authorKey ? opts.memberMap.get(m.authorKey) : undefined;
        comments.push({
          cardId: id,
          boardId,
          authorId: author ?? userId,
          // Nicht zugeordnete Personen: Name bleibt im Text erhalten
          body: (author ? m.text : trK("{0} (aus Trello):\n{1}", m.authorName, m.text)).slice(0, 10_000),
          createdAt: m.at ? new Date(m.at) : now,
        });
      }
    }

    await insertChunked(cardRows, (r) => tx.insert(schema.card).values(r));
    await insertChunked(history, (r) => tx.insert(schema.cardColumnHistory).values(r));
    await insertChunked(activity, (r) => tx.insert(schema.cardActivity).values(r));
    await insertChunked(cardLabels, (r) => tx.insert(schema.cardLabel).values(r).onConflictDoNothing());
    await insertChunked(assignees, (r) => tx.insert(schema.cardAssignee).values(r).onConflictDoNothing());
    await insertChunked(items, (r) => tx.insert(schema.checklistItem).values(r));
    await insertChunked(comments, (r) => tx.insert(schema.comment).values(r));
    // 0.71: Abhängigkeiten aus Asana/Jira – nur zwischen importierten Karten, ohne Kreise
    const deps = dependencyRows(plan.cards, cardIdByKey, userId);
    await insertChunked(deps, (r) => tx.insert(schema.cardDependency).values(r).onConflictDoNothing());
    // 0.67: Ausgangsstand für spätere Regeln (sonst löst die erste Änderung nichts aus)
    const { baselineCardFacts } = await import('./automation.js');
    await baselineCardFacts(tx, boardId);

    await emitEvent(tx, { boardId, type: 'board.updated', actorId: userId });
    return {
      boardId,
      columns: colRows.length,
      cards: cardRows.length,
      checklistItems: items.length,
      comments: comments.length,
      labels: labelRows.length,
    };
  });
}

/** Personen, die man beim Import zuordnen darf: man selbst und wer schon ein Board mit einem teilt (keine Gäste) */
export async function importContacts(userId: string): Promise<{ id: string; name: string; email: string }[]> {
  const rows = await db.execute<{ id: string; name: string; email: string }>(
    sql`
      select distinct u.id, u.name, u.email from "user" u
      where not u.is_anonymous and (u.id = ${userId} or exists (
        select 1 from board_access a join board_access b on a.board_id = b.board_id
        where a.user_id = ${userId} and b.user_id = u.id))
      order by u.name`,
  );
  return [...rows];
}

/** Abhängigkeiten aus dem Plan als Zeilen: unbekannte Karten weglassen, Kanten, die einen Kreis schließen würden, auch */
export function dependencyRows(cards: { key: string; dependsOn?: string[] }[], idOf: Map<string, string>, userId: string) {
  const edges = new Map<string, Set<string>>();
  const reaches = (from: string, to: string): boolean => {
    const seen = new Set<string>();
    const stack = [from];
    while (stack.length) {
      const x = stack.pop()!;
      if (x === to) return true;
      if (seen.has(x)) continue;
      seen.add(x);
      for (const y of edges.get(x) ?? []) stack.push(y);
    }
    return false;
  };
  const rows: { cardId: string; dependsOnId: string; createdBy: string }[] = [];
  for (const c of cards) {
    for (const d of c.dependsOn ?? []) {
      if (d === c.key || !idOf.has(c.key) || !idOf.has(d)) continue;
      // c wartet auf d: Kreis, wenn d schon (indirekt) auf c wartet
      if (reaches(d, c.key)) continue;
      edges.set(c.key, (edges.get(c.key) ?? new Set()).add(d));
      rows.push({ cardId: idOf.get(c.key)!, dependsOnId: idOf.get(d)!, createdBy: userId });
    }
  }
  return rows;
}

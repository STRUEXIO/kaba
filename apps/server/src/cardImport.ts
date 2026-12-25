import { trK } from './locale.js';
/*
 * 0.88: Karten in ein bestehendes Board importieren. Anders als der Board-Import (import.ts)
 * läuft jede Karte wie von Hand angelegt: Verlauf, Beobachtende, Zuweisungs-Meldungen,
 * verbindliche Spaltenregeln, Automationen und Erinnerungen. Alles oder nichts in einer
 * Transaktion – scheitert eine Karte an einer Spaltenregel, wird nichts angelegt.
 */
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { HTTPException } from 'hono/http-exception';
import { keysBetween, matchImportTargets, startAfterDueAnyZone, type ImportPlan } from '@kaba/shared';
import { db, schema, type Tx } from './db/index.js';
import { emitEvent } from './events.js';
import { columnDto, labelDto } from './serialize.js';
import { addWatchers, logActivity, notify } from './collab.js';
import { finishCardCreate, insertCard } from './cardCreate.js';
import { assertGates, GateError } from './gates.js';
import { cardDescription, dependencyRows, withUnmapped } from './import.js';

export const CARD_IMPORT_SOURCE = {
  paste: trK("eingefügtem Text"),
  text: trK("einer Textliste"),
  csv: trK("einer CSV-Datei"),
  xlsx: trK("einer Excel-Datei"),
  planner: trK("Microsoft Planner"),
  asana: 'Asana',
  jira: 'Jira',
  todoist: 'Todoist',
  ticktick: 'TickTick',
} as const;

export interface CardImportResult {
  cards: number;
  cardIds: string[];
  columns: number;
  labels: number;
  /** Starttermine, die nach der Frist lagen und darum weggelassen wurden */
  droppedStarts: number;
}

/** Fehler je Karte (Spaltenregel) – die Oberfläche zeigt die ersten davon */
export interface CardImportGateFailure {
  title: string;
  column: string;
  message: string;
}

export async function importIntoBoard(
  plan: ImportPlan,
  opts: {
    boardId: string;
    userId: string;
    columnId: string;
    useSourceColumns: boolean;
    placement: 'top' | 'bottom';
    memberMap: Record<string, string | null>;
    source: keyof typeof CARD_IMPORT_SOURCE;
    opId?: string;
  },
): Promise<CardImportResult> {
  const { boardId, userId } = opts;
  return db.transaction(async (tx: Tx) => {
    const columns = await tx.select().from(schema.column).where(eq(schema.column.boardId, boardId)).orderBy(schema.column.position);
    if (!columns.some((c) => c.id === opts.columnId)) throw new HTTPException(400, { message: trK("Spalte gehört nicht zu diesem Board") });
    const labels = await tx.select().from(schema.label).where(eq(schema.label.boardId, boardId));
    const targets = matchImportTargets(plan, { columns, labels }, { columnId: opts.columnId, useSourceColumns: opts.useSourceColumns });

    // Personen: nur, wer schon Zugang zum Board hat (anders als beim neuen Board kommt niemand dazu)
    const wanted = [...new Set(Object.values(opts.memberMap).filter((x): x is string => !!x))];
    const allowed = new Set(
      wanted.length
        ? (
            await tx
              .select({ id: schema.boardAccess.userId })
              .from(schema.boardAccess)
              .where(and(eq(schema.boardAccess.boardId, boardId), inArray(schema.boardAccess.userId, wanted)))
          ).map((r) => r.id)
        : [],
    );
    const personOf = (key: string) => {
      const id = opts.memberMap[key];
      return id && allowed.has(id) ? id : null;
    };
    const memberName = new Map(plan.members.map((m) => [m.key, m.name]));

    // Neue Spalten hinten anhängen, neue Labels anlegen
    const colById = new Map(columns.map((c) => [c.id, c]));
    const newColId = new Map<string, string>();
    if (targets.newColumns.length) {
      const keys = keysBetween(columns.at(-1)?.position ?? null, null, targets.newColumns.length);
      const rows = await tx
        .insert(schema.column)
        .values(targets.newColumns.map((title, i) => ({ boardId, title, position: keys[i]! })))
        .returning();
      for (const r of rows) {
        newColId.set(r.title.toLowerCase(), r.id);
        colById.set(r.id, r);
        await emitEvent(tx, { boardId, type: 'column.upserted', actorId: userId, entityId: r.id, payload: columnDto(r) });
      }
    }
    const newLabelId = new Map<string, string>();
    if (targets.newLabels.length) {
      const rows = await tx
        .insert(schema.label)
        .values(targets.newLabels.map((l) => ({ boardId, name: l.name, color: l.color })))
        .returning();
      for (const r of rows) {
        newLabelId.set(r.name.toLowerCase(), r.id);
        await emitEvent(tx, { boardId, type: 'label.upserted', actorId: userId, entityId: r.id, payload: labelDto(r) });
      }
    }
    const columnIdOf = (key: string): string => {
      const t = targets.columnFor[key];
      if (!t) return opts.columnId;
      return 'id' in t ? t.id : (newColId.get(t.newTitle.toLowerCase()) ?? opts.columnId);
    };
    const labelIdOf = (key: string): string | null => {
      const t = targets.labelFor[key];
      if (!t) return null;
      return 'id' in t ? t.id : (newLabelId.get(t.newName.toLowerCase()) ?? null);
    };

    // 1) Karten mit allen Werten anlegen. „Oben einfügen“: rückwärts, damit die Reihenfolge bleibt.
    const order = opts.placement === 'top' ? [...plan.cards].reverse() : plan.cards;
    const idOf = new Map<string, string>();
    const created: { id: string; title: string; columnId: string }[] = [];
    let droppedStarts = 0;
    const now = new Date();
    for (const c of order) {
      const columnId = columnIdOf(c.columnKey);
      const col = colById.get(columnId)!;
      const cardId = await insertCard(tx, {
        boardId,
        columnId,
        columnTitle: col.title,
        title: c.title,
        placement: opts.placement,
        actorId: userId,
        activity: { source: CARD_IMPORT_SOURCE[opts.source] },
      });
      idOf.set(c.key, cardId);
      created.push({ id: cardId, title: c.title, columnId });

      const people = [...new Set(c.memberKeys.map(personOf).filter((x): x is string => !!x))];
      const unmapped = c.memberKeys.filter((k) => !personOf(k)).map((k) => memberName.get(k) ?? k);
      const dueAt = c.dueAt ? new Date(c.dueAt) : null;
      const dueHasTime = !!dueAt && c.allDay === false;
      let startAt = c.startAt ? new Date(c.startAt) : null;
      if (startAt && dueAt && startAfterDueAnyZone(startAt.toISOString(), false, dueAt.toISOString(), dueHasTime)) {
        startAt = null;
        droppedStarts++;
      }
      await tx
        .update(schema.card)
        .set({
          description: cardDescription(withUnmapped(c.description, unmapped), []),
          dueAt,
          dueHasTime,
          startAt,
          priority: c.priority ?? 0,
          completedAt: c.completed ? now : null,
          ownerId: people.length === 1 ? people[0]! : null,
        })
        .where(eq(schema.card.id, cardId));

      const labelIds = [...new Set(c.labelKeys.map(labelIdOf).filter((x): x is string => !!x))];
      if (labelIds.length) await tx.insert(schema.cardLabel).values(labelIds.map((labelId) => ({ cardId, labelId }))).onConflictDoNothing();
      if (people.length) {
        await tx.insert(schema.cardAssignee).values(people.map((p) => ({ cardId, userId: p }))).onConflictDoNothing();
        for (const p of people) await logActivity(tx, cardId, userId, 'assigned', { userId: p });
        await notify(tx, { userIds: people, type: 'assigned', boardId, cardId, actorId: userId });
      }
      await addWatchers(tx, cardId, [userId, ...people]);
      if (c.checklist.length) {
        const keys = keysBetween(null, null, c.checklist.length);
        await tx.insert(schema.checklistItem).values(c.checklist.map((it, j) => ({ cardId, text: it.text.slice(0, 1000), done: it.done, position: keys[j]! })));
      }
    }

    // 2) Abhängigkeiten nur zwischen den neuen Karten (Asana/Jira), ohne Kreise
    const deps = dependencyRows(plan.cards, idOf, userId);
    if (deps.length) await tx.insert(schema.cardDependency).values(deps).onConflictDoNothing();

    // 3) Verbindliche Spaltenregeln – alle prüfen, damit die Rückmeldung vollständig ist
    const failures: CardImportGateFailure[] = [];
    for (const c of created) {
      try {
        await assertGates(tx, { boardId, cardId: c.id, from: null, to: colById.get(c.columnId)!, actorId: userId });
      } catch (err) {
        if (!(err instanceof GateError)) throw err;
        failures.push({ title: c.title, column: err.details.columnTitle, message: err.message });
      }
    }
    if (failures.length) {
      throw new HTTPException(422, {
        message:
          failures.length === 1
            ? trK("„{0}“ erfüllt die Regel der Spalte „{1}“ nicht. Es wurde nichts importiert.", failures[0]!.title, failures[0]!.column)
            : trK("{0} Karten erfüllen die Spaltenregeln nicht. Es wurde nichts importiert.", failures.length),
        cause: { importGates: failures.slice(0, 20), total: failures.length },
      });
    }

    // 4) Wie von Hand angelegt: Automationen, Erinnerungen, Live-Ereignis (in Plan-Reihenfolge)
    const byKey = plan.cards.map((c) => created.find((x) => x.id === idOf.get(c.key))!);
    for (const [i, c] of byKey.entries()) {
      await finishCardCreate(tx, { boardId, cardId: c.id, columnId: c.columnId, actorId: userId, opId: i === 0 ? opts.opId : undefined });
    }
    await tx.update(schema.board).set({ updatedAt: new Date() }).where(eq(schema.board.id, boardId));
    return {
      cards: created.length,
      cardIds: byKey.map((c) => c.id),
      columns: targets.newColumns.length,
      labels: targets.newLabels.length,
      droppedStarts,
    };
  });
}

/** „Rückgängig“ nach dem Import: eigene, noch nicht archivierte Karten dieses Boards archivieren */
export async function undoCardImport(boardId: string, userId: string, cardIds: string[]): Promise<number> {
  return db.transaction(async (tx: Tx) => {
    const rows = await tx
      .select({ id: schema.card.id })
      .from(schema.card)
      .where(and(eq(schema.card.boardId, boardId), inArray(schema.card.id, cardIds), eq(schema.card.createdBy, userId), isNull(schema.card.archivedAt)))
      .for('update');
    const { stopTimersOnCard } = await import('./routes/time.js');
    for (const r of rows) {
      await tx.update(schema.card).set({ archivedAt: new Date() }).where(eq(schema.card.id, r.id));
      await stopTimersOnCard(tx, r.id);
      await logActivity(tx, r.id, userId, 'archived');
      await emitEvent(tx, { boardId, type: 'card.deleted', actorId: userId, entityId: r.id });
    }
    return rows.length;
  });
}


/** Reihenfolge und Nachbarn fürs Blättern (0.107) – ohne Abhängigkeiten, damit es sich einzeln testen lässt */
import { cardComparator, type CardSort, type CardSummary, type Column } from '@kaba/shared';

export interface CardSteps {
  /** 1 … total */
  position: number;
  total: number;
  prev: string | null;
  next: string | null;
}

/** Reihenfolge in Board und Liste: Spalte für Spalte, mit Zeilen zuerst Zeile für Zeile */
export function boardOrder(columns: Column[], cards: CardSummary[], sort: CardSort | undefined, lanes?: { list: { key: string }[]; keyOf: (c: CardSummary) => string } | null): string[] {
  const sorted = [...cards].sort(cardComparator(sort ?? 'manual'));
  const byColumn = (list: CardSummary[]) => columns.flatMap((col) => list.filter((c) => c.columnId === col.id).map((c) => c.id));
  return lanes ? lanes.list.flatMap((l) => byColumn(sorted.filter((c) => lanes.keyOf(c) === l.key))) : byColumn(sorted);
}

/** Nachbarn in der gemerkten Liste; inzwischen archivierte oder gelöschte Karten zählen nicht mehr mit */
export function stepsIn(ids: string[], openId: string, exists: (id: string) => boolean): CardSteps | null {
  const list = ids.filter((id) => id === openId || exists(id));
  const i = list.indexOf(openId);
  if (i < 0 || list.length < 2) return null;
  return { position: i + 1, total: list.length, prev: list[i - 1] ?? null, next: list[i + 1] ?? null };
}

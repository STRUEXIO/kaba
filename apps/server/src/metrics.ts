import { DAY_MS, flowStages, localClock, percentile, round1, type BoardMetrics, type DurationStats, type FlowStage } from '@kaba/shared';

export interface MetricsInput {
  now: Date;
  days: number;
  timeZone: string;
  /** Anlage des Boards: Wochen davor sind unbekannt, nicht 0 */
  boardCreatedAt: Date;
  columns: { id: string; title: string; wipLimit: number | null; flowStage?: FlowStage | null }[]; // in Board-Reihenfolge
  cards: {
    id: string;
    title: string;
    columnId: string;
    createdAt: Date;
    completedAt: Date | null;
    archivedAt: Date | null;
    blocked: boolean;
    blockedAt: Date | null;
    blockedReason: string | null;
  }[];
  history: { cardId: string; toColumnId: string; at: Date }[];
  blockEvents: { cardId: string; type: 'blocked' | 'unblocked'; at: Date }[];
  /** Erledigt-/Wieder-geöffnet-Ereignisse aus dem Verlauf */
  completionEvents: { cardId: string; type: 'completed' | 'reopened'; at: Date }[];
  /** Mehrere Boards (Übersicht): Stufen je Spalte vorab je Board bestimmt */
  stages?: Map<string, FlowStage>;
}

const stats = (values: number[]): DurationStats => ({
  count: values.length,
  median: values.length ? round1(percentile(values, 0.5)!) : null,
  p85: values.length ? round1(percentile(values, 0.85)!) : null,
});

/** Montag der Woche (Ortszeit) als JJJJ-MM-TT */
function weekStartOf(d: Date, tz: string): string {
  const c = localClock(d, tz);
  const [y, m, day] = c.date.split('-').map(Number);
  const back = (c.weekday + 6) % 7; // Mo = 0
  const dt = new Date(Date.UTC(y!, m! - 1, day! - back));
  return dt.toISOString().slice(0, 10);
}

/**
 * Flow-Kennzahlen (M01, M02).
 * Erledigt = Erledigt-Haken gesetzt (completedAt) – die letzte Spalte allein zählt nicht.
 * Arbeitsbeginn = erster belegter Eintritt in eine Spalte „in Arbeit“; ohne Beleg „nicht berechenbar“.
 * Durchsatz über den ganzen Zeitraum je Kalenderwoche; Wochen vor Anlage des Boards sind unbekannt.
 * Mediane werden immer aus den Einzelwerten berechnet.
 */
export function computeMetrics(input: MetricsInput): BoardMetrics {
  const { now, days, columns, timeZone } = input;
  const windowStart = now.getTime() - days * DAY_MS;
  const stage = input.stages ?? flowStages(columns);
  const stageOf = (colId: string): FlowStage => stage.get(colId) ?? 'active'; // gelöschte Spalten: in Arbeit
  const last = !input.stages && columns.length > 1 ? columns.at(-1)!.id : null;
  const colTitle = new Map(columns.map((c) => [c.id, c.title]));

  const histByCard = new Map<string, MetricsInput['history']>();
  for (const h of [...input.history].sort((a, b) => a.at.getTime() - b.at.getTime())) {
    histByCard.set(h.cardId, [...(histByCard.get(h.cardId) ?? []), h]);
  }

  const cycle: number[] = [];
  let cycleUnknown = 0;
  const lead: number[] = [];
  const weekCounts = new Map<string, number>();
  const colTime = new Map<string, { sum: number; cards: number }>();
  const oldestOpen: BoardMetrics['oldestOpen'] = [];
  let openNotStarted = 0;
  let openInLastColumn = 0;
  let completed = 0;
  const wipCount = new Map<string, number>();

  for (const card of input.cards) {
    const hist = histByCard.get(card.id) ?? [];
    const startEntry = hist.find((h) => stageOf(h.toColumnId) === 'active');
    const start = startEntry ? startEntry.at : null;
    const doneAt = card.completedAt;

    if (doneAt) {
      if (doneAt.getTime() >= windowStart && doneAt.getTime() <= now.getTime()) {
        completed++;
        if (start && start.getTime() <= doneAt.getTime()) cycle.push((doneAt.getTime() - start.getTime()) / DAY_MS);
        else cycleUnknown++;
        lead.push((doneAt.getTime() - card.createdAt.getTime()) / DAY_MS);
        const wk = weekStartOf(doneAt, timeZone);
        weekCounts.set(wk, (weekCounts.get(wk) ?? 0) + 1);
        // Verweildauer je Spalte bis zur Erledigung
        const seen = new Set<string>();
        for (let i = 0; i < hist.length; i++) {
          const h = hist[i]!;
          if (h.at.getTime() >= doneAt.getTime()) break;
          const end = Math.min((hist[i + 1]?.at ?? doneAt).getTime(), doneAt.getTime());
          const dur = end - h.at.getTime();
          if (dur <= 0) continue;
          const agg = colTime.get(h.toColumnId) ?? { sum: 0, cards: 0 };
          agg.sum += dur / DAY_MS;
          if (!seen.has(h.toColumnId)) agg.cards++;
          seen.add(h.toColumnId);
          colTime.set(h.toColumnId, agg);
        }
      }
      continue;
    }
    if (card.archivedAt) continue;
    wipCount.set(card.columnId, (wipCount.get(card.columnId) ?? 0) + 1);
    if (last && card.columnId === last) openInLastColumn++;
    if (stageOf(card.columnId) === 'active') {
      // Ohne Beleg des Arbeitsbeginns: ab Anlage (in einer Spalte „in Arbeit“ angelegt)
      const from = start ?? card.createdAt;
      oldestOpen.push({
        cardId: card.id,
        title: card.title,
        columnId: card.columnId,
        ageDays: round1((now.getTime() - from.getTime()) / DAY_MS),
        blocked: card.blocked,
      });
    } else openNotStarted++;
  }

  // Wieder geöffnet: Abschluss im Zeitraum belegt, jetzt offen (M02) – separat, nicht im Durchsatz
  const openIds = new Set(input.cards.filter((c) => !c.completedAt && !c.archivedAt).map((c) => c.id));
  const reopened = new Set(
    input.completionEvents.filter((e) => e.type === 'completed' && e.at.getTime() >= windowStart && openIds.has(e.cardId)).map((e) => e.cardId),
  ).size;

  // Durchsatz: alle Kalenderwochen, die der Zeitraum berührt; vor Anlage des Boards unbekannt
  const thisWeek = weekStartOf(now, timeZone);
  const firstWeek = weekStartOf(new Date(windowStart), timeZone);
  // Datenbasis: Anlage des Boards – oder früher, wenn importierte Karten ältere Belege mitbringen
  const basis = Math.min(
    input.boardCreatedAt.getTime(),
    ...input.cards.map((c) => c.createdAt.getTime()),
    ...input.history.map((h) => h.at.getTime()),
  );
  const boardWeek = weekStartOf(new Date(basis), timeZone);
  const throughput: BoardMetrics['throughput'] = [];
  for (let d = new Date(`${firstWeek}T00:00:00Z`); d.toISOString().slice(0, 10) <= thisWeek; d.setUTCDate(d.getUTCDate() + 7)) {
    const key = d.toISOString().slice(0, 10);
    const known = key >= boardWeek;
    throughput.push({
      weekStart: key,
      label: `${d.getUTCDate()}.${d.getUTCMonth() + 1}.`,
      count: known ? (weekCounts.get(key) ?? 0) : null,
      partial: key === firstWeek || key === thisWeek || key === boardWeek,
    });
  }

  // Blockadezeit im Zeitraum
  const blockedByCard = new Map<string, number>();
  const evByCard = new Map<string, MetricsInput['blockEvents']>();
  for (const e of [...input.blockEvents].sort((a, b) => a.at.getTime() - b.at.getTime())) evByCard.set(e.cardId, [...(evByCard.get(e.cardId) ?? []), e]);
  const addInterval = (cardId: string, from: number, to: number) => {
    const a = Math.max(from, windowStart);
    if (to > a) blockedByCard.set(cardId, (blockedByCard.get(cardId) ?? 0) + (to - a) / DAY_MS);
  };
  for (const card of input.cards) {
    const evs = evByCard.get(card.id) ?? [];
    let open: number | null = null;
    for (const e of evs) {
      if (e.type === 'blocked' && open === null) open = e.at.getTime();
      else if (e.type === 'unblocked' && open !== null) {
        addInterval(card.id, open, e.at.getTime());
        open = null;
      }
    }
    // Noch blockiert (oder Altdaten ohne Ereignis)
    if (card.blocked) addInterval(card.id, open ?? card.blockedAt?.getTime() ?? now.getTime(), now.getTime());
  }
  const current = input.cards
    .filter((c) => c.blocked && !c.archivedAt && !c.completedAt)
    .map((c) => ({
      cardId: c.id,
      title: c.title,
      sinceDays: round1((now.getTime() - (c.blockedAt ?? now).getTime()) / DAY_MS),
      reason: c.blockedReason,
    }))
    .sort((a, b) => b.sinceDays - a.sinceDays);

  return {
    days,
    generatedAt: now.toISOString(),
    from: new Date(windowStart).toISOString(),
    timeZone,
    cycleTime: { ...stats(cycle), unknown: cycleUnknown },
    leadTime: stats(lead),
    throughput,
    completed,
    reopened,
    openInLastColumn,
    oldestOpen: oldestOpen.sort((a, b) => b.ageDays - a.ageDays).slice(0, 10),
    openStarted: oldestOpen.length,
    openNotStarted,
    stages: Object.fromEntries(columns.map((c) => [c.id, stageOf(c.id)])),
    timeInColumn: columns
      .filter((c) => colTime.has(c.id))
      .map((c) => {
        const t = colTime.get(c.id)!;
        return { columnId: c.id, title: colTitle.get(c.id) ?? '', avgDays: round1(t.sum / Math.max(1, t.cards)), cards: t.cards };
      }),
    wip: columns.map((c) => ({ columnId: c.id, title: c.title, count: wipCount.get(c.id) ?? 0, limit: c.wipLimit })),
    blocked: {
      totalDays: round1([...blockedByCard.values()].reduce((a, b) => a + b, 0)),
      cards: [...blockedByCard.values()].filter((v) => v > 0).length,
      current,
    },
  };
}

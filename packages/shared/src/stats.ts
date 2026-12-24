/** Perzentil mit linearer Interpolation (wie Excel QUANTIL.INKL); leere Liste → null */
export function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const idx = (s.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return s[lo]! + (s[hi]! - s[lo]!) * (idx - lo);
}

export const DAY_MS = 86_400_000;
export const round1 = (n: number) => Math.round(n * 10) / 10;

/*
 * Gemeinsame fachliche Regeln (M01) für Kennzahlen, Übersichten und Exporte:
 * Erledigt heißt: der Erledigt-Haken ist gesetzt (completedAt). Eine letzte Spalte allein genügt nicht.
 * Arbeitsbeginn ist der erste belegte Eintritt in eine Spalte „in Arbeit“.
 */
export const isDone = (c: { completedAt: string | Date | null }) => !!c.completedAt;

export type FlowStage = 'backlog' | 'active';
/** Wirksame Auswertungsstufe je Spalte: ausdrücklich gesetzt, sonst Vorschlag (erste Spalte noch nicht begonnen) */
export function flowStages(columns: { id: string; flowStage?: FlowStage | null }[]): Map<string, FlowStage> {
  return new Map(columns.map((c, i) => [c.id, c.flowStage ?? (i === 0 && columns.length > 1 ? 'backlog' : 'active')]));
}

import { trK } from './locale.js';
/* ---------- Wiederkehrende Karten als Serie (0.66, Prüfbericht 0.63 Paket 3) ---------- */
/*
 * Eine Serie hat eine stabile ID, eine typisierte und versionierte Regel, eine Zeitzone und einen
 * Kalenderanker (`start`, entspricht DTSTART). Einzelkarten verweisen auf Serie und Vorkommen (Datum).
 * Alle Terminberechnungen – Vorschau im Browser und Erzeugung auf dem Server – laufen über diese Datei.
 *
 * Drei Erzeugungsarten:
 * - afterCompletion: „N Tage/Wochen/Monate nach Erledigung“, genau eine offene Folgeaufgabe.
 * - calendarAfterCompletion: nächster Termin nach dem Kalendermuster, entsteht beim Erledigen (bisheriger
 *   „fester Rhythmus“), höchstens eine offene Folgeaufgabe; verpasste Termine werden übersprungen.
 * - calendar: jedes Vorkommen entsteht nach Plan (Vorlauf vor der Frist), unabhängig vom Erledigen.
 *
 * Kalenderdaten sind „JJJJ-MM-TT“ ohne Zeitzone; eine Uhrzeit wird erst beim Umrechnen in einen Zeitpunkt mit
 * der Zeitzone der Serie verbunden (`zonedTime`: eine Uhrzeit in der Lücke der Sommerzeitumstellung rückt nach
 * vorn, 02:30 → 03:30; in der doppelten Stunde gilt die erste).
 */
import { allDayIso } from './dates.js';
import { HOLIDAY_REGION_NAME, isHolidayRegion, nearestWorkday, nonWorkingReason, type HolidayRegion } from './holidays.js';
import { addLocalDays, formatDateDe, zonedTime } from './reminders.js';
import type { Recurrence } from './types.js';

/** 1 = Montag … 7 = Sonntag (ISO) */
export type Weekday = 1 | 2 | 3 | 4 | 5 | 6 | 7;
export type SeriesMode = 'afterCompletion' | 'calendarAfterCompletion' | 'calendar';

export interface SeriesPattern {
  freq: 'daily' | 'weekly' | 'monthly' | 'yearly';
  /** alle N Tage/Wochen/Monate/Jahre */
  interval: number;
  /** wöchentlich: ein oder mehrere Wochentage */
  weekdays?: Weekday[];
  /** monatlich/jährlich: am Kalendertag oder am n-ten Wochentag */
  monthMode?: 'day' | 'weekday';
  /** Kalendertag 1–31, -1 = letzter Tag */
  day?: number;
  /** 1–5 = erster … fünfter, -1 = letzter */
  nth?: number;
  weekday?: Weekday;
  /** jährlich: Monat 1–12 */
  month?: number;
  /** Tag 29–31 fehlt im Monat: letzter Tag oder Monat auslassen */
  missingDay?: 'last' | 'skip';
}

export type SeriesEnd = { type: 'never' } | { type: 'until'; date: string } | { type: 'count'; count: number };

export interface SeriesCopy {
  description: boolean;
  labels: boolean;
  assignees: boolean;
  fields: boolean;
  estimate: boolean;
  /** Checkliste übernehmen (immer zurückgesetzt) */
  checklist: boolean;
}

export interface SeriesRule {
  v: 1;
  mode: SeriesMode;
  pattern: SeriesPattern;
  /** Kalenderanker (erstes mögliches Vorkommen), JJJJ-MM-TT */
  start: string;
  /** Uhrzeit der Frist (HH:MM) oder null = ganztägig */
  time: string | null;
  /** Start N Tage vor der Frist (null = kein Start) */
  startOffsetDays: number | null;
  /** Uhrzeit des Starts: wie die Frist, ganztägig oder eigene Uhrzeit (HH:MM) */
  startTime: 'due' | 'allDay' | string;
  end: SeriesEnd;
  /** ausgelassene Vorkommen (JJJJ-MM-TT) */
  skips: string[];
  /** Kalenderplan: Karte so viele Tage vor der Frist anlegen */
  leadDays: number;
  /** Kalenderplan nach einem Ausfall: verpasste auslassen, nur das letzte oder begrenzt (3) nachholen */
  catchUp: 'skip' | 'latest' | 'limited';
  /** Zielspalte (null = erste Spalte) */
  targetColumnId: string | null;
  copy: SeriesCopy;
  /**
   * 0.69: Fällt ein Termin auf ein Wochenende oder einen Feiertag: auf den Arbeitstag davor bzw. danach
   * verschieben oder auslassen. Fehlt = nie verschieben. Der Vorkommensschlüssel bleibt das Musterdatum.
   */
  adjust?: SeriesAdjust;
}

export interface SeriesAdjust {
  weekends: boolean;
  holidays: HolidayRegion | null;
  mode: 'before' | 'after' | 'skip';
}

export type SeriesStatus = 'active' | 'paused' | 'ended' | 'blocked';

/** Serie wie sie der Browser sieht */
export interface CardSeries {
  id: string;
  boardId: string;
  rule: SeriesRule;
  version: number;
  timeZone: string;
  status: SeriesStatus;
  statusReason: string | null;
  /** zuletzt erzeugtes Vorkommen (JJJJ-MM-TT) */
  lastKey: string | null;
  /** Zahl der erzeugten Vorkommen (einschließlich erster Serienkarte) */
  generated: number;
  /** offene Karten der Serie */
  openCards: number;
}

export const SERIES_MAX_LEAD_DAYS = 60;
export const SERIES_LIMITED_CATCH_UP = 3;
export const DEFAULT_SERIES_COPY: SeriesCopy = { description: true, labels: true, assignees: true, fields: true, estimate: true, checklist: true };

/* ---------- Kalenderrechnung (rein, ohne Zeitzone) ---------- */

const ymd = (y: number, m: number, d: number) => new Date(Date.UTC(y, m - 1, d)).toISOString().slice(0, 10);
const parts = (date: string) => date.split('-').map(Number) as [number, number, number];
const daysInMonth = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();
/** ISO-Wochentag eines Datums */
export const isoWeekday = (date: string): Weekday => {
  const [y, m, d] = parts(date);
  return ((((new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7) + 1) as Weekday);
};
const mondayOf = (date: string) => addLocalDays(date, 1 - isoWeekday(date));

/** Tag im Monat nach Muster – null, wenn es ihn nicht gibt (Monat auslassen) */
function dayInMonth(y: number, m: number, p: SeriesPattern, fallbackDay: number): number | null {
  const last = daysInMonth(y, m);
  if ((p.monthMode ?? 'day') === 'day') {
    const want = p.day ?? fallbackDay;
    if (want === -1) return last;
    if (want <= last) return want;
    return (p.missingDay ?? 'last') === 'last' ? last : null;
  }
  const wd = p.weekday ?? 1;
  const nth = p.nth ?? 1;
  if (nth === -1) {
    const lastWd = isoWeekday(ymd(y, m, last));
    return last - ((lastWd - wd + 7) % 7);
  }
  const firstWd = isoWeekday(ymd(y, m, 1));
  const d = 1 + ((wd - firstWd + 7) % 7) + (nth - 1) * 7;
  return d <= last ? d : null; // fünfter Wochentag fehlt → auslassen
}

/**
 * Alle Termine des Musters ab dem Anker in aufsteigender Folge (unendlicher Generator; der Aufrufer begrenzt).
 * Rechnet in Perioden (Woche/Monat/Jahr) ab dem Anker, nie aus dem zuletzt gekürzten Datum.
 */
export function* patternDates(p: SeriesPattern, start: string): Generator<string> {
  const n = Math.max(1, Math.floor(p.interval || 1));
  const [sy, sm, sd] = parts(start);
  if (p.freq === 'daily') {
    for (let k = 0; ; k++) yield addLocalDays(start, k * n);
  }
  if (p.freq === 'weekly') {
    const days = [...new Set(p.weekdays?.length ? p.weekdays : [isoWeekday(start)])].sort();
    const mon = mondayOf(start);
    for (let k = 0; ; k++) {
      for (const wd of days) {
        const d = addLocalDays(mon, k * 7 * n + (wd - 1));
        if (d >= start) yield d;
      }
    }
  }
  for (let k = 0; ; k++) {
    let y: number;
    let m: number;
    if (p.freq === 'monthly') {
      const idx = sm - 1 + k * n;
      y = sy + Math.floor(idx / 12);
      m = (idx % 12) + 1;
    } else {
      y = sy + k * n;
      m = p.month ?? sm;
    }
    const d = dayInMonth(y, m, p, sd);
    if (d === null) {
      if (k > 2400) return;
      continue;
    }
    const date = ymd(y, m, d);
    if (date >= start) yield date;
  }
}

/**
 * Vorkommen einer Serie: Muster ab Anker, begrenzt durch das Ende (Anzahl zählt jedes Vorkommen des Musters
 * einschließlich der ersten Serienkarte und ausgelassener Termine), ohne Ausnahmen.
 * `after`: nur Termine danach (exklusiv); `limit`: höchstens so viele.
 */
export function seriesDates(rule: Pick<SeriesRule, 'pattern' | 'start' | 'end' | 'skips' | 'adjust'>, opts: { after?: string | null; limit: number; includeSkipped?: boolean }): string[] {
  const out: string[] = [];
  let i = 0;
  for (const d of patternDates(rule.pattern, rule.start)) {
    i++;
    if (rule.end.type === 'count' && i > rule.end.count) break;
    if (rule.end.type === 'until' && d > rule.end.date) break;
    if (i > 20000) break;
    if (opts.after && d <= opts.after) continue;
    if (!opts.includeSkipped && rule.skips.includes(d)) continue;
    if (!opts.includeSkipped && adjustedDay(rule, d) === null) continue;
    out.push(d);
    if (out.length >= opts.limit) break;
  }
  return out;
}

/** „Nach Erledigung“: nächstes Datum = Erledigungstag + Abstand (Monate behalten den Tag, sonst Monatsletzter) */
export function afterCompletionDate(p: Pick<SeriesPattern, 'freq' | 'interval'>, doneDate: string): string {
  const n = Math.max(1, p.interval);
  if (p.freq === 'daily') return addLocalDays(doneDate, n);
  if (p.freq === 'weekly') return addLocalDays(doneDate, 7 * n);
  const [y, m, d] = parts(doneDate);
  const months = p.freq === 'monthly' ? n : 12 * n;
  const idx = m - 1 + months;
  const ny = y + Math.floor(idx / 12);
  const nm = (idx % 12) + 1;
  return ymd(ny, nm, Math.min(d, daysInMonth(ny, nm)));
}

/**
 * 0.69: Tag der Frist eines Vorkommens nach der Wochenend-/Feiertagsregel. null = Vorkommen entfällt
 * („auslassen“). Ohne Regel: das Musterdatum.
 */
export function adjustedDay(rule: Pick<SeriesRule, 'adjust'>, date: string): string | null {
  const a = rule.adjust;
  if (!a || (!a.weekends && !a.holidays)) return date;
  if (!nonWorkingReason(date, a)) return date;
  if (a.mode === 'skip') return null;
  return nearestWorkday(date, a, a.mode === 'before' ? -1 : 1);
}

/**
 * 0.76 (S02): Nächster Termin bei „Abstand nach Erledigung“ – genau wie die tatsächlich erzeugte Karte
 * (`occurrenceDates`): Musterdatum aus Erledigungstag + Abstand, dann Wochenende/Feiertag verschoben.
 * `doneDate` ist der Erledigungstag in der Zeitzone der Serie.
 */
export function afterCompletionNext(rule: Pick<SeriesRule, 'pattern' | 'adjust'>, doneDate: string): { key: string; day: string; reason: string | null } {
  const key = afterCompletionDate(rule.pattern, doneDate);
  const day = adjustedDay(rule, key) ?? key;
  return { key, day, reason: day !== key ? adjustReason(rule, key) : null };
}

/** Warum ein Termin verschoben wurde bzw. entfällt („Pfingstmontag“), sonst null */
export function adjustReason(rule: Pick<SeriesRule, 'adjust'>, date: string): string | null {
  return rule.adjust ? nonWorkingReason(date, rule.adjust) : null;
}

/** Frist (und Start) eines Vorkommens als gespeicherte Werte (Vorkommen = Musterdatum, ggf. verschoben) */
export function occurrenceDates(rule: Pick<SeriesRule, 'time' | 'startOffsetDays' | 'startTime' | 'adjust'>, occurrence: string, timeZone: string) {
  const date = adjustedDay(rule, occurrence) ?? occurrence;
  const due = rule.time ? { iso: zonedTime(date, rule.time, timeZone).toISOString(), hasTime: true } : { iso: allDayIso(date), hasTime: false };
  const startDate = rule.startOffsetDays === null ? null : addLocalDays(date, -Math.max(0, rule.startOffsetDays));
  const st = rule.startTime === 'due' || !rule.startTime ? rule.time : rule.startTime === 'allDay' ? null : rule.startTime;
  const start = startDate === null ? null : st ? { iso: zonedTime(startDate, st, timeZone).toISOString(), hasTime: true } : { iso: allDayIso(startDate), hasTime: false };
  return { due, start };
}

/** Kalenderplan: ab wann eine Karte für dieses Vorkommen angelegt wird (Tagesbeginn, Zeitzone der Serie) */
export const createFrom = (rule: Pick<SeriesRule, 'leadDays' | 'adjust'>, date: string, timeZone: string) =>
  zonedTime(addLocalDays(adjustedDay(rule, date) ?? date, -Math.max(0, Math.min(SERIES_MAX_LEAD_DAYS, rule.leadDays))), '00:00', timeZone);

/* ---------- Prüfen ---------- */

export function seriesProblems(rule: SeriesRule): string[] {
  const out: string[] = [];
  const p = rule.pattern;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(rule.start)) out.push(trK("Wähle den ersten Termin der Serie."));
  if (!(p.interval >= 1 && p.interval <= 99)) out.push(trK("Der Abstand muss zwischen 1 und 99 liegen."));
  if (rule.mode !== 'afterCompletion') {
    if (p.freq === 'weekly' && !p.weekdays?.length) out.push(trK("Wähle mindestens einen Wochentag."));
    if ((p.freq === 'monthly' || p.freq === 'yearly') && (p.monthMode ?? 'day') === 'day' && p.day !== undefined && !(p.day === -1 || (p.day >= 1 && p.day <= 31)))
      out.push(trK("Der Tag muss zwischen 1 und 31 liegen."));
    if ((p.freq === 'monthly' || p.freq === 'yearly') && p.monthMode === 'weekday' && (!p.weekday || !p.nth || !(p.nth === -1 || (p.nth >= 1 && p.nth <= 5))))
      out.push(trK("Wähle die Woche (erster … letzter) und den Wochentag."));
    if (p.freq === 'yearly' && p.month !== undefined && !(p.month >= 1 && p.month <= 12)) out.push(trK("Wähle einen Monat."));
    if (p.freq === 'yearly' && (p.monthMode ?? 'day') === 'day' && p.day && p.month && p.day > daysInMonth(2028, p.month)) out.push(trK("Diesen Tag gibt es in dem Monat nicht."));
  }
  if (rule.time !== null && !/^([01]\d|2[0-3]):[0-5]\d$/.test(rule.time)) out.push(trK("Die Uhrzeit ist ungültig."));
  if (rule.startOffsetDays !== null && !(rule.startOffsetDays >= 0 && rule.startOffsetDays <= 365)) out.push(trK("Der Start liegt 0 bis 365 Tage vor der Frist."));
  if (rule.startTime !== 'due' && rule.startTime !== 'allDay' && !/^([01]\d|2[0-3]):[0-5]\d$/.test(rule.startTime)) out.push(trK("Die Startzeit ist ungültig."));
  if (rule.startOffsetDays === 0 && rule.time && /^\d\d:\d\d$/.test(rule.startTime) && rule.startTime > rule.time) out.push(trK("Der Start läge nach der Frist."));
  if (rule.end.type === 'until' && rule.end.date < rule.start) out.push(trK("Das Ende liegt vor dem ersten Termin."));
  if (rule.end.type === 'count' && !(rule.end.count >= 1 && rule.end.count <= 1000)) out.push(trK("Die Anzahl liegt zwischen 1 und 1000."));
  if (rule.adjust && rule.adjust.holidays !== null && !isHolidayRegion(rule.adjust.holidays)) out.push(trK("Wähle ein Bundesland für die Feiertage."));
  if (rule.adjust?.mode === 'skip' && rule.mode === 'afterCompletion') out.push(trK("Bei „Abstand nach Erledigung“ lässt sich ein Termin nur verschieben, nicht auslassen."));
  if (!(rule.leadDays >= 0 && rule.leadDays <= SERIES_MAX_LEAD_DAYS)) out.push(trK("Der Vorlauf liegt zwischen 0 und {0} Tagen.", SERIES_MAX_LEAD_DAYS));
  if (rule.mode !== 'afterCompletion' && !out.length && !seriesDates(rule, { limit: 1, includeSkipped: true }).length) out.push(trK("Mit diesen Einstellungen gibt es keinen einzigen Termin."));
  return out;
}

/* ---------- Lesbare Sätze ---------- */

export const WEEKDAY_NAME: Record<Weekday, string> = { 1: trK("Montag"), 2: trK("Dienstag"), 3: trK("Mittwoch"), 4: trK("Donnerstag"), 5: trK("Freitag"), 6: trK("Samstag"), 7: trK("Sonntag") };
export const WEEKDAY_SHORT: Record<Weekday, string> = { 1: trK("Mo"), 2: trK("Di"), 3: trK("Mi"), 4: trK("Do"), 5: trK("Fr"), 6: trK("Sa"), 7: trK("So") };
export const NTH_NAME: Record<string, string> = { '1': 'ersten', '2': 'zweiten', '3': 'dritten', '4': 'vierten', '5': trK("fünften"), '-1': 'letzten' };
export const MONTH_NAME = [trK("Januar"), trK("Februar"), trK("März"), 'April', trK("Mai"), trK("Juni"), trK("Juli"), 'August', 'September', trK("Oktober"), 'November', trK("Dezember")];
const list = (xs: string[]) => (xs.length <= 1 ? (xs[0] ?? '') : trK("{0} und {1}", xs.slice(0, -1).join(', '), xs.at(-1)));

export function describePattern(p: SeriesPattern, start: string, mode: SeriesMode): string {
  const n = Math.max(1, p.interval);
  if (mode === 'afterCompletion') {
    const unit = { daily: [trK("1 Tag"), trK("{0} Tage", n)], weekly: [trK("1 Woche"), trK("{0} Wochen", n)], monthly: [trK("1 Monat"), trK("{0} Monate", n)], yearly: [trK("1 Jahr"), trK("{0} Jahre", n)] }[p.freq];
    return trK("{0} nach Erledigung", n === 1 ? unit[0] : unit[1]);
  }
  const [, sm, sd] = parts(start);
  const dayText = () => {
    if ((p.monthMode ?? 'day') === 'weekday') return trK("am {0} {1}", NTH_NAME[String(p.nth ?? 1)], WEEKDAY_NAME[p.weekday ?? 1]);
    const d = p.day ?? sd;
    if (d === -1) return trK("am letzten Tag");
    return `am ${d}.${d > 28 ? (p.missingDay === 'skip' ? (" " + trK("(Monate ohne diesen Tag entfallen)")) : (" " + trK("(sonst am Monatsletzten)"))) : ''}`;
  };
  switch (p.freq) {
    case 'daily':
      return n === 1 ? trK("Täglich") : trK("Alle {0} Tage", n);
    case 'weekly': {
      const days = list([...new Set(p.weekdays?.length ? p.weekdays : [isoWeekday(start)])].sort().map((d) => WEEKDAY_NAME[d]));
      return trK("{0} am {1}", n === 1 ? trK("Wöchentlich") : trK("Alle {0} Wochen", n), days);
    }
    case 'monthly':
      return `${n === 1 ? trK("Monatlich") : trK("Alle {0} Monate", n)} ${dayText()}`;
    case 'yearly': {
      const month = MONTH_NAME[(p.month ?? sm) - 1];
      if ((p.monthMode ?? 'day') === 'weekday') return trK("{0} {1} im {2}", n === 1 ? trK("Jährlich") : trK("Alle {0} Jahre", n), dayText(), month);
      const d = p.day ?? sd;
      return trK("{0} am {1} {2}{3}", n === 1 ? trK("Jährlich") : trK("Alle {0} Jahre", n), d === -1 ? trK("letzten Tag im") : `${d}.`, month, d === 29 && (p.month ?? sm) === 2 ? (p.missingDay === 'skip' ? (" " + trK("(nur in Schaltjahren)")) : (" " + trK("(sonst am 28.)"))) : '');
    }
  }
}

export function describeSeries(rule: SeriesRule): string {
  const base = describePattern(rule.pattern, rule.start, rule.mode);
  const time = rule.time ? trK(", {0} Uhr", rule.time) : '';
  const end = rule.end.type === 'until' ? trK(", bis {0}", formatDateDe(rule.end.date)) : rule.end.type === 'count' ? `, ${rule.end.count}-mal` : '';
  const mode = rule.mode === 'calendar' ? (" " + trK("· nach Kalenderplan")) : rule.mode === 'calendarAfterCompletion' ? (" " + trK("· nächste Karte beim Erledigen")) : '';
  return `${base}${time}${end}${describeAdjust(rule)}${mode}`;
}

/** „, an Wochenenden und Feiertagen (Baden-Württemberg) auf den Arbeitstag davor“ */
export function describeAdjust(rule: Pick<SeriesRule, 'adjust'>): string {
  const a = rule.adjust;
  if (!a || (!a.weekends && !a.holidays)) return '';
  const what = [a.weekends ? trK("Wochenenden") : null, a.holidays ? trK("Feiertagen ({0})", HOLIDAY_REGION_NAME[a.holidays]) : null].filter(Boolean).join(trK(" und "));
  const how = a.mode === 'before' ? trK("auf den Arbeitstag davor") : a.mode === 'after' ? trK("auf den Arbeitstag danach") : trK("entfällt der Termin");
  return trK(", an {0} {1}", what, how);
}

/* ---------- Austausch (begrenzter RFC-5545-Umfang) ---------- */

const RR_DAY: Record<Weekday, string> = { 1: 'MO', 2: 'TU', 3: 'WE', 4: 'TH', 5: 'FR', 6: 'SA', 7: 'SU' };

/**
 * RRULE für den Austausch (z. B. FREQ=MONTHLY;BYDAY=2MO). „Fehlender Tag → Monatsletzter“ ist eigene
 * KaBa-Bedeutung und in RRULE nicht genau abbildbar (dort entfallen solche Monate).
 */
export function toRRule(rule: SeriesRule): string {
  const p = rule.pattern;
  const f = { daily: 'DAILY', weekly: 'WEEKLY', monthly: 'MONTHLY', yearly: 'YEARLY' }[p.freq];
  const bits = [`FREQ=${f}`];
  if (p.interval > 1) bits.push(`INTERVAL=${p.interval}`);
  if (p.freq === 'weekly') bits.push(`BYDAY=${[...new Set(p.weekdays?.length ? p.weekdays : [isoWeekday(rule.start)])].sort().map((d) => RR_DAY[d]).join(',')}`);
  if (p.freq === 'monthly' || p.freq === 'yearly') {
    if (p.freq === 'yearly') bits.push(`BYMONTH=${p.month ?? parts(rule.start)[1]}`);
    if (p.monthMode === 'weekday') bits.push(`BYDAY=${p.nth ?? 1}${RR_DAY[p.weekday ?? 1]}`);
    else bits.push(`BYMONTHDAY=${p.day ?? parts(rule.start)[2]}`);
  }
  if (rule.end.type === 'count') bits.push(`COUNT=${rule.end.count}`);
  if (rule.end.type === 'until') bits.push(`UNTIL=${rule.end.date.replace(/-/g, '')}`);
  return `DTSTART;VALUE=DATE:${rule.start.replace(/-/g, '')}\nRRULE:${bits.join(';')}`;
}


/* ---------- Übergang aus der bisherigen Wiederholung ---------- */

/** Bisherige `Recurrence` als Serie (Erledigungsserie bleibt Erledigungsserie – nie ungefragt Kalenderplan) */
export function seriesFromRecurrence(
  r: Recurrence,
  dueDate: string | null,
  time: string | null,
  today: string,
  startInfo?: { date: string; time: string | null } | null,
): SeriesRule {
  const start = dueDate ?? today;
  const [, m, d] = parts(start);
  const calendar = r.basis === 'due' && !!dueDate;
  const pattern: SeriesPattern = calendar
    ? r.freq === 'weekly'
      ? { freq: 'weekly', interval: r.interval, weekdays: [isoWeekday(start)] }
      : r.freq === 'monthly'
        ? { freq: 'monthly', interval: r.interval, monthMode: 'day', day: r.anchorDay ?? d, missingDay: 'last' }
        : r.freq === 'yearly'
          ? { freq: 'yearly', interval: r.interval, monthMode: 'day', month: m, day: r.anchorDay ?? d, missingDay: 'last' }
          : { freq: 'daily', interval: r.interval }
    : { freq: r.freq, interval: r.interval };
  return {
    v: 1,
    mode: calendar ? 'calendarAfterCompletion' : 'afterCompletion',
    pattern,
    start,
    time,
    // Start rückt wie bisher um denselben Abstand mit; seine Uhrzeit bleibt eigene Ortszeit
    startOffsetDays: startInfo && dueDate ? Math.max(0, Math.round((Date.parse(dueDate) - Date.parse(startInfo.date)) / 86_400_000)) : null,
    startTime: startInfo ? (startInfo.time ?? 'allDay') : 'due',
    end: { type: 'never' },
    skips: [],
    leadDays: 7,
    catchUp: 'skip',
    targetColumnId: null,
    copy: DEFAULT_SERIES_COPY,
  };
}

/** Kurzform für ältere Clients (Symbol „wiederkehrend“, alte Bearbeitung) */
export function legacyRecurrence(rule: SeriesRule): Recurrence {
  const p = rule.pattern;
  const anchor = (p.freq === 'monthly' || p.freq === 'yearly') && (p.monthMode ?? 'day') === 'day' && p.day && p.day > 0 ? { anchorDay: p.day } : {};
  return { freq: p.freq, interval: p.interval, basis: rule.mode === 'afterCompletion' ? 'completion' : 'due', ...anchor };
}

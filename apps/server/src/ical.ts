/*
 * Minimaler iCalendar-Export (RFC 5545) für Fristen.
 * Ganztägige Fristen = DATE (ohne Zeitzone, bleibt überall derselbe Tag),
 * Fristen mit Uhrzeit = UTC-Zeitpunkt mit 30 Minuten Dauer.
 * 0.73: optional ein Ende (`endAt`) für Zeiträume von Start bis Frist.
 */

export interface IcalEvent {
  uid: string;
  title: string;
  description?: string;
  url?: string;
  /** Beginn des Termins (ganztägig: JJJJ-MM-TTT00:00Z) */
  dueAt: Date;
  /** 0.73: Ende – ganztägig der letzte Tag (einschließlich), sonst der Endzeitpunkt */
  endAt?: Date;
  allDay: boolean;
  completed: boolean;
  updatedAt: Date;
  categories?: string[];
}

const pad = (n: number) => String(n).padStart(2, '0');
const utcStamp = (d: Date) =>
  `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
/** Ganztägig gespeichert als JJJJ-MM-TTT00:00Z → Datumsteil */
const dateOnly = (d: Date) => d.toISOString().slice(0, 10).replace(/-/g, '');
const nextDay = (d: Date) => dateOnly(new Date(d.getTime() + 86_400_000));

export function escapeText(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
}

/** Zeilen über 75 Oktette falten (UTF-8, keine Zeichen zerteilen) */
export function fold(line: string): string {
  const enc = new TextEncoder();
  if (enc.encode(line).length <= 75) return line;
  const out: string[] = [];
  let cur = '';
  let curLen = 0;
  let limit = 75;
  for (const ch of line) {
    const len = enc.encode(ch).length;
    if (curLen + len > limit) {
      out.push(cur);
      cur = '';
      curLen = 0;
      limit = 74; // Folgezeilen beginnen mit einem Leerzeichen
    }
    cur += ch;
    curLen += len;
  }
  out.push(cur);
  return out.join('\r\n ');
}

export function buildCalendar(opts: { name: string; description?: string; events: IcalEvent[]; now?: Date }): string {
  const now = opts.now ?? new Date();
  const lines: string[] = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//KaBa//Kanban für Teams//DE',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${escapeText(opts.name)}`,
    ...(opts.description ? [`X-WR-CALDESC:${escapeText(opts.description)}`] : []),
    // Kalender-Apps fragen damit etwa stündlich nach
    'REFRESH-INTERVAL;VALUE=DURATION:PT1H',
    'X-PUBLISHED-TTL:PT1H',
  ];
  for (const e of opts.events) {
    lines.push('BEGIN:VEVENT', `UID:${e.uid}`, `DTSTAMP:${utcStamp(now)}`, `LAST-MODIFIED:${utcStamp(e.updatedAt)}`);
    if (e.allDay) lines.push(`DTSTART;VALUE=DATE:${dateOnly(e.dueAt)}`, `DTEND;VALUE=DATE:${nextDay(e.endAt && e.endAt > e.dueAt ? e.endAt : e.dueAt)}`);
    else lines.push(`DTSTART:${utcStamp(e.dueAt)}`, `DTEND:${utcStamp(e.endAt && e.endAt > e.dueAt ? e.endAt : new Date(e.dueAt.getTime() + 30 * 60_000))}`);
    lines.push(`SUMMARY:${escapeText((e.completed ? '✓ ' : '') + e.title)}`);
    if (e.description) lines.push(`DESCRIPTION:${escapeText(e.description)}`);
    if (e.url) lines.push(`URL:${e.url}`);
    if (e.categories?.length) lines.push(`CATEGORIES:${e.categories.map(escapeText).join(',')}`);
    lines.push('TRANSP:TRANSPARENT', 'STATUS:CONFIRMED', 'END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  return lines.map(fold).join('\r\n') + '\r\n';
}

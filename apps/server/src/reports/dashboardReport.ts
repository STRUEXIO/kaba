/*
 * Dashboardbericht (Paket C): gewählte Bausteine in Lesereihenfolge, für Papier neu gesetzt.
 * Daten aus `dashboardData` mit den Rechten der anfordernden Person – dieselben Zahlen wie in der App.
 * Diagramme mit Legende, Werten und Datentabelle; Datenstand, Zeitraum und Filterbasis stehen dabei.
 */
import {
  calendarDate,
  formatAggregate,
  formatNumberOf,
  formatDue,
  PRIORITY_NAMES,
  safeLink,
  WIDGET_INFO,
  widgetFilterChips,
  widgetTitle,
  effectiveFilter,
  calendarEvents,
  CAL_DATES_TEXT,
  CAL_RANGE_TEXT,
  DIST_BY_TEXT,
  type DashCard,
  type DashBoards,
  type ReportRequest,
  type Widget,
  type WidgetData,
} from '@kaba/shared';
import { config } from '../config.js';
import { db } from '../db/index.js';
import { stamp } from '../cardExport.js';
import { dashboardData } from '../dashboard.js';
import { loadDashboard, visibleConfig } from '../routes/dashboards.js';
import { esc, headerFooter, page } from './html.js';
import { brandOf, fileSafe, intro, ReportLimit, type BuiltReport } from './build.js';

type DashReq = Extract<ReportRequest, { kind: 'dashboard' }>;
const FULL_ROWS = 200;

const due = (c: Pick<DashCard, 'dueAt' | 'dueHasTime'>) => (c.dueAt ? formatDue(c.dueAt, c.dueHasTime) : '');
const table = (head: string[], rows: string[][]) =>
  rows.length
    ? `<table><thead><tr>${head.map((h) => `<th scope="col">${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((v) => `<td>${esc(v)}</td>`).join('')}</tr>`).join('')}</tbody></table>`
    : '<p class="meta">Keine passenden Einträge.</p>';
const cardRow = (c: DashCard) => [c.title, `${c.boardTitle} · ${c.columnTitle}`, due(c), c.priority ? PRIORITY_NAMES[c.priority]! : '', c.blocked ? 'blockiert' : ''];
const CARD_HEAD = ['Karte', 'Board · Spalte', 'Frist', 'Priorität', 'Hinweis'];
const more = (shown: number, total: number) => (total > shown ? `<p class="meta">${shown} von ${total} angezeigt.</p>` : '');
const kpis = (items: [string, string | number, string?][]) =>
  `<section class="summary">${items.map(([l, v, h]) => `<div><b>${esc(v)}</b>${esc(l)}${h ? `<br><span class="meta">${esc(h)}</span>` : ''}</div>`).join('')}</section>`;

/** Säulendiagramm als SVG mit Werten über den Säulen; unbekannte Wochen gestrichelt */
function weeksChart(weeks: Extract<WidgetData, { type: 'flow' }>['throughput']): string {
  const max = Math.max(1, ...weeks.map((w) => w.count ?? 0));
  const bw = 600 / Math.max(1, weeks.length);
  const H = 120;
  const bars = weeks
    .map((w, i) => {
      const x = i * bw + bw * 0.15;
      const width = bw * 0.7;
      if (w.count === null) return `<rect x="${x}" y="${H - 10}" width="${width}" height="10" fill="none" stroke="#8a91a0" stroke-dasharray="3 2"/>`;
      const h = Math.max(w.count ? 2 : 0, (w.count / max) * (H - 18));
      return `<rect x="${x}" y="${H - h}" width="${width}" height="${h}" rx="2" fill="#3b5bdb" ${w.partial ? 'fill-opacity="0.55"' : ''}/>${weeks.length <= 26 ? `<text x="${x + width / 2}" y="${H - h - 3}" font-size="9" text-anchor="middle" fill="#1d2128">${w.count}</text>` : ''}`;
    })
    .join('');
  return `<figure style="margin:0 0 3mm"><svg viewBox="0 0 600 ${H + 2}" width="100%" role="img" aria-label="Erledigte Karten je Woche"><line x1="0" x2="600" y1="${H + 1}" y2="${H + 1}" stroke="#c9ced8"/>${bars}</svg>
<figcaption class="meta">Legende: <span style="color:#3b5bdb">■</span> erledigte Karten je Woche (Haken gesetzt) · <span style="color:#3b5bdb;opacity:.55">■</span> angeschnittene Woche · ▭ gestrichelt: unbekannt (vor Beginn der Daten) · Höchstwert ${max}</figcaption></figure>`;
}

/** 0.87: Waagerechte Balken mit Wert am Ende – eine Reihe, eine Achse */
function hbars(rows: { label: string; value: number; text: string }[], aria: string): string {
  if (!rows.length) return '';
  const max = Math.max(1, ...rows.map((r) => r.value));
  const H = 16;
  const body = rows
    .map((r, i) => {
      const w = Math.max(r.value ? 2 : 0, (r.value / max) * 330);
      const y = i * (H + 4);
      return `<text x="0" y="${y + 12}" font-size="9" fill="#1d2128">${esc(r.label.length > 34 ? `${r.label.slice(0, 33)}…` : r.label)}</text><rect x="190" y="${y + 3}" width="${w}" height="${H - 6}" rx="2" fill="#3b5bdb"/><text x="${194 + w}" y="${y + 12}" font-size="9" fill="#1d2128">${esc(r.text)}</text>`;
    })
    .join('');
  return `<figure style="margin:0 0 3mm"><svg viewBox="0 0 600 ${rows.length * (H + 4)}" width="100%" role="img" aria-label="${esc(aria)}">${body}</svg></figure>`;
}
const pct = (a: number, n: number) => (n ? `${Math.round((a / n) * 100)} %` : '–');

const KIND_TEXT: Record<string, string> = {
  created: 'angelegt',
  moved: 'verschoben',
  completed: 'erledigt',
  reopened: 'wieder geöffnet',
  due: 'Termin',
  assigned: 'zugewiesen',
  unassigned: 'Zuständigkeit entfernt',
  attachment: 'Datei',
  blocked: 'blockiert',
  unblocked: 'Blockade gelöst',
  archived: 'archiviert',
  restored: 'wiederhergestellt',
  renamed: 'umbenannt',
  owner: 'Verantwortung',
  automation: 'Automation',
  dependency: 'Abhängigkeit',
  comment: 'Kommentar',
};
const hm = (min: number) => `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')} min`;

function widgetHtml(w: Widget, d: WidgetData): string {
  switch (d.type) {
    case 'deadlines':
      return (
        kpis([
          ['Überfällig', d.overdue],
          ['Heute fällig', d.today],
          ['Nächste 7 Tage', d.week],
          ['Ohne Frist', d.none],
        ]) + `<p class="meta">Offene Karten · Stichtag ${esc(stamp(d.asOf))} (${esc(d.timeZone)})</p>`
      );
    case 'tasks':
      return table(CARD_HEAD, d.items.map(cardRow)) + more(d.items.length, d.total);
    case 'blocked':
      return (
        `<h3>Manuell blockiert (${d.manualTotal})</h3>` +
        table(
          ['Karte', 'Board · Spalte', 'Grund', 'Seit'],
          d.manual.map((x) => [x.card.title, `${x.card.boardTitle} · ${x.card.columnTitle}`, x.reason ?? '', x.sinceDays === null ? '' : `${Math.floor(x.sinceDays)} Tagen`]),
        ) +
        more(d.manual.length, d.manualTotal) +
        `<h3>Warten auf Vorgänger (${d.waitingTotal})</h3>` +
        table(
          ['Karte', 'Board · Spalte', 'Wartet auf'],
          d.waiting.map((x) => [x.card.title, `${x.card.boardTitle} · ${x.card.columnTitle}`, x.open.map((p) => p.title).join(', ')]),
        ) +
        more(d.waiting.length, d.waitingTotal)
      );
    case 'ready':
      return (
        table(
          ['Karte', 'Board · Spalte', 'Frist', 'Übergabe'],
          d.items.map((x) => [x.card.title, `${x.card.boardTitle} · ${x.card.columnTitle}`, due(x.card), x.handoverAt ? `Vorgänger erledigt ${stamp(x.handoverAt)}` : '']),
        ) +
        more(d.items.length, d.total) +
        '<p class="meta">Startbereit: noch nicht begonnen, nicht blockiert, alle Vorgänger erledigt.</p>'
      );
    case 'agenda':
      return (
        table(
          ['Tag', 'Uhrzeit', 'Art', 'Karte', 'Board'],
          d.events.map((e) => [calendarDate(e.at, e.hasTime), e.hasTime ? stamp(e.at).slice(11) : 'ganztägig', e.kind === 'due' ? 'Frist' : 'Start', e.card.title, e.card.boardTitle]),
        ) + `<p class="meta">${d.cards} ${d.cards === 1 ? 'Karte' : 'Karten'}${d.more ? ` · ${d.more} weitere Termine` : ''}</p>`
      );
    case 'boards':
      return table(
        ['Board', 'Offen', 'Blockiert', 'Überfällig', 'Nächste Frist'],
        d.items.map((b) => [b.title, String(b.open), String(b.blocked), String(b.overdue), b.nextDue ? formatDue(b.nextDue.at, b.nextDue.hasTime) : '']),
      );
    case 'flow':
      return (
        kpis([
          ['Erledigt', d.completed, d.reopened ? `${d.reopened} wieder geöffnet` : 'Haken gesetzt'],
          ['Durchlaufzeit (Median)', d.cycle.median === null ? '–' : `${d.cycle.median.toLocaleString('de-DE')} Tage`, `${d.cycle.count} Karten${d.cycle.unknown ? `, ${d.cycle.unknown} nicht berechenbar` : ''}`],
          ['Alter in Arbeit (Median)', d.openAge.median === null ? '–' : `${d.openAge.median.toLocaleString('de-DE')} Tage`, `${d.openAge.count} Karten`],
          ['In Arbeit', d.wip, `aus ${d.boards} ${d.boards === 1 ? 'Board' : 'Boards'}`],
        ]) +
        weeksChart(d.throughput) +
        table(
          ['Woche ab', 'Erledigt', 'Hinweis'],
          d.throughput.map((w) => [w.weekStart, w.count === null ? 'unbekannt' : String(w.count), w.partial ? 'angeschnitten' : '']),
        )
      );
    case 'time':
      return (
        kpis([['Selbst gebucht', hm(d.minutes), `letzte ${d.days} Tage${d.running ? ' · Timer läuft (vorläufig)' : ''}`]]) +
        table(
          ['Board', 'Zeit'],
          d.byBoard.map((b) => [b.title, hm(b.minutes)]),
        )
      );
    case 'activity':
      return table(
        ['Karte', 'Board', 'Zuletzt', 'Änderungen', 'Von'],
        d.items.map((x) => [x.card.title, x.card.boardTitle, stamp(x.lastAt), `${x.count}: ${x.kinds.map((k) => KIND_TEXT[k] ?? k).join(', ')}`, x.actorIds.map((id) => d.people[id] ?? 'Ehemaliges Mitglied').join(', ')]),
      );
    case 'links': {
      const items = w.type === 'links' ? w.config.items : [];
      return items.length
        ? `<ul class="plain">${items
            .map((l) => {
              const s = safeLink(l.url);
              const href = s ? (s.external ? s.href : `${config.publicUrl}${s.href}`) : '';
              return `<li><b>${esc(l.title)}</b><br><span class="meta">${esc(href)}</span></li>`;
            })
            .join('')}</ul>`
        : '<p class="meta">Keine Verknüpfungen.</p>';
    }
    case 'calendar': {
      // 0.87: Kalender als Terminliste je Tag (Papier: keine Rasteransicht)
      const cfg = w.type === 'calendar' ? w.config : null;
      const evs = calendarEvents(d.cards, cfg?.dates ?? 'due', d.from, d.to);
      const time = (iso: string | null) => (iso ? stamp(iso).slice(11) : '');
      return (
        `<p class="meta">${esc(cfg ? `${CAL_RANGE_TEXT[cfg.range]} · ${CAL_DATES_TEXT[cfg.dates]}` : '')} · ${esc(d.from)} bis ${esc(d.to)}</p>` +
        table(
          ['Tag', 'Uhrzeit', 'Art', 'Karte', 'Board · Spalte'],
          evs.map((e) => [
            e.startDay === e.endDay ? e.startDay : `${e.startDay} – ${e.endDay}`,
            e.startTime ? `${time(e.startTime)}${e.endTime ? `–${time(e.endTime)}` : ''}` : 'ganztägig',
            e.kind === 'due' ? 'Frist' : e.kind === 'start' ? 'Start' : 'Zeitraum',
            `${e.card.title}${e.card.completedAt ? ' (erledigt)' : ''}`,
            `${e.card.boardTitle} · ${e.card.columnTitle}`,
          ]),
        ) +
        (d.more ? `<p class="meta">${d.more} weitere Karten im Zeitraum nicht aufgeführt.</p>` : '')
      );
    }
    case 'distribution':
      return (
        `<p class="meta">Aufteilung: ${esc(DIST_BY_TEXT[d.by])} · ${d.total} Karten</p>` +
        hbars(d.groups.map((g) => ({ label: g.label, value: g.count, text: `${g.count} · ${pct(g.count, d.total)}` })), 'Verteilung der Karten') +
        table(['Gruppe', 'Karten', 'Anteil'], [...d.groups.map((g) => [g.label, String(g.count), pct(g.count, d.total)]), ...(d.other ? [['Weitere', String(d.other), pct(d.other, d.total)]] : [])]) +
        (d.overlap ? '<p class="meta">Eine Karte kann in mehreren Gruppen stehen – die Gruppen ergeben zusammen mehr als die Gesamtzahl.</p>' : '')
      );
    case 'trend':
      return (
        kpis([
          ['Neu angelegt', d.created],
          ['Erledigt', d.completed],
          ['Bestand offen', d.buckets.at(-1)?.open ?? 0, 'zum Stichtag'],
        ]) + table([d.interval === 'week' ? 'Woche ab' : 'Monat', 'Neu', 'Erledigt', 'Offen am Ende', 'Hinweis'], d.buckets.map((b) => [b.label, String(b.created), String(b.completed), String(b.open), b.partial ? 'laufend' : '']))
      );
    case 'punctuality': {
      const n = d.onTime + d.late;
      return (
        kpis([
          ['Pünktlich', pct(d.onTime, n), `${d.onTime} von ${n} Karten mit Frist`],
          ['Verspätet', d.late, d.lateMedian === null ? '' : `im Median ${d.lateMedian.toLocaleString('de-DE')} Tage`],
          ['Jetzt überfällig', d.overdueOpen, 'offen'],
        ]) +
        table([d.interval === 'week' ? 'Woche ab' : 'Monat', 'Pünktlich', 'Verspätet', 'Quote'], d.buckets.map((b) => [b.label, String(b.onTime), String(b.late), pct(b.onTime, b.onTime + b.late)])) +
        (d.groups.length ? table(['Gruppe', 'Pünktlich', 'Verspätet', 'Quote'], d.groups.map((g) => [g.label, String(g.onTime), String(g.late), pct(g.onTime, g.onTime + g.late)])) : '') +
        (d.noDue ? `<p class="meta">${d.noDue} erledigte Karten ohne Frist zählen nicht mit.</p>` : '')
      );
    }
    case 'workload':
      return (
        hbars(
          d.people.map((p) => ({ label: p.label, value: d.measure === 'estimate' ? p.estimate : p.open, text: d.measure === 'estimate' ? hm(p.estimate) : `${p.open} offen` })),
          'Auslastung je Person',
        ) +
        table(
          ['Person', 'Offen', 'In Arbeit', 'Überfällig', 'Geschätzt', 'Ohne Schätzung'],
          d.people.map((p) => [p.label, String(p.open), String(p.started), String(p.overdue), hm(p.estimate), String(p.withoutEstimate)]),
        ) +
        (d.other ? `<p class="meta">${d.other} weitere Personen nicht aufgeführt.</p>` : '') +
        (d.overlap ? '<p class="meta">Karten mit mehreren Zuständigen zählen bei jeder Person.</p>' : '')
      );
    case 'timeStats':
      return (
        kpis([
          [d.people === 'me' ? 'Selbst gebucht' : 'Gebucht (alle)', hm(d.minutes), `letzte ${d.days} Tage${d.running ? ' · Timer läuft (vorläufig)' : ''}`],
          ...(d.estimate ? ([['Schätzung vs. Ist', `${hm(d.estimate.estimated)} / ${hm(d.estimate.spent)}`, `${d.estimate.cards} erledigte Karten mit Schätzung`]] as [string, string, string][]) : []),
        ]) +
        hbars(d.groups.map((g) => ({ label: g.label, value: g.minutes, text: hm(g.minutes) })), 'Gebuchte Zeit') +
        table([{ week: 'Woche ab', board: 'Board', person: 'Person', card: 'Karte' }[d.groupBy], 'Zeit'], d.groups.map((g) => [g.label, hm(g.minutes)]))
      );
    case 'metric': {
      // 0.82: Kennzahl – Zahl, Zielwert und Aufteilung
      if (!d.field) return '<p class="meta">Keinem Board ist ein Feld zugeordnet.</p>';
      const f = { id: '', name: d.field.name, type: d.field.type, options: [], config: d.field.config };
      const agg = w.type === 'metric' ? w.config.agg : 'sum';
      const fmt = (v: number | null, n = 0) => formatAggregate(f, v === null ? null : { kind: agg, value: v, n: n || 1 }) ?? '–';
      return (
        kpis([
          [d.field.name, fmt(d.value, d.n), `${d.cards !== undefined && d.cards > d.n && agg !== 'count' ? `${d.n} von ${d.cards} Karten mit Wert` : `${d.n} ${d.n === 1 ? 'Wert' : 'Werte'}`}${d.onlyLabels?.length ? ` · nur ${d.onlyLabels.join(', ')}` : ''}`],
          ...(d.target !== null ? ([[w.type === 'metric' && w.config.targetMode === 'limit' ? 'Obergrenze' : 'Ziel', formatNumberOf(f, d.target), d.value !== null && d.target ? `${Math.round((d.value / d.target) * 100)} %` : '']] as [string, string, string][]) : []),
        ]) + (d.groups.length ? table(['Gruppe', 'Wert'], d.groups.map((g) => [g.label, fmt(g.value, g.n)])) : '') + (d.overlap ? '<p class="meta">Eine Karte kann in mehreren Gruppen stehen – die Gruppen ergeben zusammen nicht die Summe.</p>' : '')
      );
    }
  }
}

export async function buildDashboardReport(userId: string, req: DashReq): Promise<BuiltReport> {
  const now = new Date();
  const tz = config.timeZone;
  let loaded: Awaited<ReturnType<typeof loadDashboard>>;
  try {
    loaded = await loadDashboard(db, req.dashboardId, userId, 'read');
  } catch {
    throw new ReportLimit('Diese Übersicht gibt es nicht mehr oder du hast keinen Zugriff.');
  }
  const d = loaded.d;
  const cfg = await visibleConfig(d, userId);
  const chosen = req.widgetIds.map((id) => cfg.widgets.find((w) => w.id === id)).filter((w): w is Widget => !!w);
  if (!chosen.length) throw new ReportLimit('Die gewählten Bausteine gibt es in dieser Übersicht nicht mehr.');
  // Vollständige Listen: mehr Zeilen, gleiche Rechnung
  const widgets = req.fullLists
    ? chosen.map((w) => ('rows' in w.config ? ({ ...w, config: { ...w.config, rows: FULL_ROWS } } as Widget) : w))
    : chosen;
  // Quellen im selben Datenstand wie die Zahlen erfassen – nie später neu bestimmen (F02)
  const usedBoards = new Set<string>();
  const data = await dashboardData(userId, cfg.filter, widgets, req.recentBoardIds, usedBoards);
  const asOf = `Stand ${stamp(now, tz)} (${tz})`;
  const scopeText = d.scope === 'personal' ? 'Persönliche Übersicht' : d.scope === 'team' ? 'Teamübersicht' : 'Boardübersicht';
  const boardsText = (b: DashBoards) =>
    d.scope === 'board' ? 'dieses Board' : b.mode === 'all' ? 'alle Boards mit Zugriff' : b.mode === 'team' ? 'Boards des Teams' : b.mode === 'area' ? 'Boards eines Bereichs' : `${b.ids.length} ausgewählte Boards`;
  const budget = { left: 5 * 1024 * 1024 };
  const brand = await brandOf(d.scope === 'board' ? d.boardId : null, budget, req.branding);
  const parts: string[] = [
    intro({
      logo: brand.logo,
      title: d.title,
      lines: [
        `${scopeText} · ${chosen.length} ${chosen.length === 1 ? 'Baustein' : 'Bausteine'} · Filterbasis: ${boardsText(cfg.filter.boards)}`,
        `${asOf} · Zeitraum für Kennzahlen: letzte ${cfg.filter.days} Tage`,
        `Daten aus den Boards, auf die ${d.scope === 'personal' ? 'du Zugriff hast' : 'die anfordernde Person Zugriff hat'}. Erledigt heißt: Haken gesetzt.`,
      ],
    }),
  ];
  const results = new Map(data.results.map((r) => [r.id, r]));
  const boardIds = new Set<string>();
  const cardIds = new Set<string>();
  for (const w of widgets) {
    const r = results.get(w.id);
    const chips = widgetFilterChips(cfg.filter, w, undefined, { boardScope: d.scope === 'board' });
    parts.push(
      `<section aria-label="${esc(widgetTitle(w))}"><h2>${esc(widgetTitle(w))}</h2><p class="meta">${esc(WIDGET_INFO[w.type].text)}${chips.length ? ` · ${esc(chips.map((c) => c.label + (c.own ? ' (abweichend)' : '')).join(' · '))}` : ''}</p>`,
    );
    if (!r || r.status === 'error') parts.push(`<p><b>Nicht verfügbar:</b> ${esc(r?.status === 'error' ? r.message : 'Keine Daten')}</p>`);
    else {
      parts.push(widgetHtml(w, r.data));
      // Quellen für die Rechteprüfung beim Download
      const collect = (c: DashCard) => (cardIds.add(c.id), boardIds.add(c.boardId));
      const dd = r.data;
      if (dd.type === 'tasks') dd.items.forEach(collect);
      if (dd.type === 'blocked') [...dd.manual, ...dd.waiting].forEach((x) => collect(x.card));
      if (dd.type === 'ready') dd.items.forEach((x) => collect(x.card));
      if (dd.type === 'agenda') dd.events.forEach((x) => collect(x.card));
      if (dd.type === 'activity') dd.items.forEach((x) => collect(x.card));
      if (dd.type === 'calendar') dd.cards.forEach(collect);
      if (dd.type === 'boards') dd.items.forEach((b) => boardIds.add(b.id));
    }
    parts.push('</section>');
  }
  // Boards hinter den Zahlen (auch ohne Liste): Zugriff wird vor der Bereitstellung und beim Download geprüft
  for (const id of usedBoards) boardIds.add(id);
  parts.push(`<p class="note">Eigenständige Datei: Ein späterer Entzug des Zugangs holt sie nicht zurück. Andere Personen sehen mit derselben Übersicht unter Umständen andere Zahlen.</p>`);
  return {
    html: page({ title: d.title, accent: brand.accent, landscape: false, body: parts.join(''), compact: req.compact }),
    compact: req.compact,
    title: d.title,
    fileName: `Uebersicht_${fileSafe(d.title)}.pdf`,
    landscape: false,
    header: headerFooter(`${d.title} · ${scopeText}`, asOf, req.compact),
    sources: { boardIds: [...boardIds], cardIds: [...cardIds], dashboardId: d.id },
  };
}

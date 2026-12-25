import { trK, uiRegion } from '../locale.js';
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
    : `<p class="meta">${trK("Keine passenden Einträge.")}</p>`;
const cardRow = (c: DashCard) => [c.title, `${c.boardTitle} · ${c.columnTitle}`, due(c), c.priority ? PRIORITY_NAMES[c.priority]! : '', c.blocked ? trK("blockiert") : ''];
const CARD_HEAD = [trK("Karte"), trK("Board · Spalte"), trK("Frist"), trK("Priorität"), trK("Hinweis")];
const more = (shown: number, total: number) => (total > shown ? `<p class="meta">${shown} ${trK("von")} ${total} ${trK("angezeigt.")}</p>` : '');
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
  return `<figure style="margin:0 0 3mm"><svg viewBox="0 0 600 ${H + 2}" width="100%" role="img" aria-label="${trK("Erledigte Karten je Woche")}"><line x1="0" x2="600" y1="${H + 1}" y2="${H + 1}" stroke="#c9ced8"/>${bars}</svg>
<figcaption class="meta">${trK("Legende:")} <span style="color:#3b5bdb">■</span> ${trK("erledigte Karten je Woche (Haken gesetzt)")} · <span style="color:#3b5bdb;opacity:.55">■</span> ${trK("angeschnittene Woche · ▭ gestrichelt: unbekannt (vor Beginn der Daten) · Höchstwert")} ${max}</figcaption></figure>`;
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
  completed: trK("erledigt"),
  reopened: trK("wieder geöffnet"),
  due: trK("Termin"),
  assigned: 'zugewiesen',
  unassigned: trK("Zuständigkeit entfernt"),
  attachment: trK("Datei"),
  blocked: trK("blockiert"),
  unblocked: trK("Blockade gelöst"),
  archived: 'archiviert',
  restored: 'wiederhergestellt',
  renamed: 'umbenannt',
  owner: trK("Verantwortung"),
  automation: 'Automation',
  dependency: trK("Abhängigkeit"),
  comment: trK("Kommentar"),
};
const hm = (min: number) => `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')} min`;

function widgetHtml(w: Widget, d: WidgetData): string {
  switch (d.type) {
    case 'deadlines':
      return (
        kpis([
          [trK("Überfällig"), d.overdue],
          [trK("Heute fällig"), d.today],
          [trK("Nächste 7 Tage"), d.week],
          [trK("Ohne Frist"), d.none],
        ]) + `<p class="meta">${trK("Offene Karten · Stichtag")} ${esc(stamp(d.asOf))} (${esc(d.timeZone)})</p>`
      );
    case 'tasks':
      return table(CARD_HEAD, d.items.map(cardRow)) + more(d.items.length, d.total);
    case 'blocked':
      return (
        `<h3>${trK("Manuell blockiert")} (${d.manualTotal})</h3>` +
        table(
          [trK("Karte"), trK("Board · Spalte"), trK("Grund"), trK("Seit")],
          d.manual.map((x) => [x.card.title, `${x.card.boardTitle} · ${x.card.columnTitle}`, x.reason ?? '', x.sinceDays === null ? '' : trK("{0} Tagen", Math.floor(x.sinceDays))]),
        ) +
        more(d.manual.length, d.manualTotal) +
        `<h3>${trK("Warten auf Vorgänger")} (${d.waitingTotal})</h3>` +
        table(
          [trK("Karte"), trK("Board · Spalte"), trK("Wartet auf")],
          d.waiting.map((x) => [x.card.title, `${x.card.boardTitle} · ${x.card.columnTitle}`, x.open.map((p) => p.title).join(', ')]),
        ) +
        more(d.waiting.length, d.waitingTotal)
      );
    case 'ready':
      return (
        table(
          [trK("Karte"), trK("Board · Spalte"), trK("Frist"), trK("Übergabe")],
          d.items.map((x) => [x.card.title, `${x.card.boardTitle} · ${x.card.columnTitle}`, due(x.card), x.handoverAt ? trK("Vorgänger erledigt {0}", stamp(x.handoverAt)) : '']),
        ) +
        more(d.items.length, d.total) +
        `<p class="meta">${trK("Startbereit: noch nicht begonnen, nicht blockiert, alle Vorgänger erledigt.")}</p>`
      );
    case 'agenda':
      return (
        table(
          [trK("Tag"), trK("Uhrzeit"), trK("Art"), trK("Karte"), 'Board'],
          d.events.map((e) => [calendarDate(e.at, e.hasTime), e.hasTime ? stamp(e.at).slice(11) : trK("ganztägig"), e.kind === 'due' ? trK("Frist") : 'Start', e.card.title, e.card.boardTitle]),
        ) + `<p class="meta">${d.cards} ${d.cards === 1 ? trK("Karte") : trK("Karten")}${d.more ? (" " + trK("· {0} weitere Termine", d.more)) : ''}</p>`
      );
    case 'boards':
      return table(
        ['Board', trK("Offen"), trK("Blockiert"), trK("Überfällig"), trK("Nächste Frist")],
        d.items.map((b) => [b.title, String(b.open), String(b.blocked), String(b.overdue), b.nextDue ? formatDue(b.nextDue.at, b.nextDue.hasTime) : '']),
      );
    case 'flow':
      return (
        kpis([
          [trK("Erledigt"), d.completed, d.reopened ? trK("{0} wieder geöffnet", d.reopened) : trK("Haken gesetzt")],
          [trK("Durchlaufzeit (Median)"), d.cycle.median === null ? '–' : trK("{0} Tage", d.cycle.median.toLocaleString(uiRegion())), trK("{0} Karten{1}", d.cycle.count, d.cycle.unknown ? trK(", {0} nicht berechenbar", d.cycle.unknown) : '')],
          [trK("Alter in Arbeit (Median)"), d.openAge.median === null ? '–' : trK("{0} Tage", d.openAge.median.toLocaleString(uiRegion())), trK("{0} Karten", d.openAge.count)],
          [trK("In Arbeit"), d.wip, trK("aus {0} {1}", d.boards, d.boards === 1 ? 'Board' : 'Boards')],
        ]) +
        weeksChart(d.throughput) +
        table(
          [trK("Woche ab"), trK("Erledigt"), trK("Hinweis")],
          d.throughput.map((w) => [w.weekStart, w.count === null ? trK("unbekannt") : String(w.count), w.partial ? trK("angeschnitten") : '']),
        )
      );
    case 'time':
      return (
        kpis([[trK("Selbst gebucht"), hm(d.minutes), trK("letzte {0} Tage{1}", d.days, d.running ? (" " + trK("· Timer läuft (vorläufig)")) : '')]]) +
        table(
          ['Board', trK("Zeit")],
          d.byBoard.map((b) => [b.title, hm(b.minutes)]),
        )
      );
    case 'activity':
      return table(
        [trK("Karte"), 'Board', trK("Zuletzt"), trK("Änderungen"), trK("Von")],
        d.items.map((x) => [x.card.title, x.card.boardTitle, stamp(x.lastAt), `${x.count}: ${x.kinds.map((k) => KIND_TEXT[k] ?? k).join(', ')}`, x.actorIds.map((id) => d.people[id] ?? trK("Ehemaliges Mitglied")).join(', ')]),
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
        : `<p class="meta">${trK("Keine Verknüpfungen.")}</p>`;
    }
    case 'calendar': {
      // 0.87: Kalender als Terminliste je Tag (Papier: keine Rasteransicht)
      const cfg = w.type === 'calendar' ? w.config : null;
      const evs = calendarEvents(d.cards, cfg?.dates ?? 'due', d.from, d.to);
      const time = (iso: string | null) => (iso ? stamp(iso).slice(11) : '');
      return (
        `<p class="meta">${esc(cfg ? `${CAL_RANGE_TEXT[cfg.range]} · ${CAL_DATES_TEXT[cfg.dates]}` : '')} · ${esc(d.from)} ${trK("bis")} ${esc(d.to)}</p>` +
        table(
          [trK("Tag"), trK("Uhrzeit"), trK("Art"), trK("Karte"), trK("Board · Spalte")],
          evs.map((e) => [
            e.startDay === e.endDay ? e.startDay : `${e.startDay} – ${e.endDay}`,
            e.startTime ? `${time(e.startTime)}${e.endTime ? `–${time(e.endTime)}` : ''}` : trK("ganztägig"),
            e.kind === 'due' ? trK("Frist") : e.kind === 'start' ? 'Start' : trK("Zeitraum"),
            `${e.card.title}${e.card.completedAt ? ' (erledigt)' : ''}`,
            `${e.card.boardTitle} · ${e.card.columnTitle}`,
          ]),
        ) +
        (d.more ? `<p class="meta">${d.more} ${trK("weitere Karten im Zeitraum nicht aufgeführt.")}</p>` : '')
      );
    }
    case 'distribution':
      return (
        `<p class="meta">${trK("Aufteilung:")} ${esc(DIST_BY_TEXT[d.by])} · ${d.total} ${trK("Karten")}</p>` +
        hbars(d.groups.map((g) => ({ label: g.label, value: g.count, text: `${g.count} · ${pct(g.count, d.total)}` })), trK("Verteilung der Karten")) +
        table([trK("Gruppe"), trK("Karten"), trK("Anteil")], [...d.groups.map((g) => [g.label, String(g.count), pct(g.count, d.total)]), ...(d.other ? [[trK("Weitere"), String(d.other), pct(d.other, d.total)]] : [])]) +
        (d.overlap ? `<p class="meta">${trK("Eine Karte kann in mehreren Gruppen stehen – die Gruppen ergeben zusammen mehr als die Gesamtzahl.")}</p>` : '')
      );
    case 'trend':
      return (
        kpis([
          [trK("Neu angelegt"), d.created],
          [trK("Erledigt"), d.completed],
          [trK("Bestand offen"), d.buckets.at(-1)?.open ?? 0, trK("zum Stichtag")],
        ]) + table([d.interval === 'week' ? trK("Woche ab") : trK("Monat"), trK("Neu"), trK("Erledigt"), trK("Offen am Ende"), trK("Hinweis")], d.buckets.map((b) => [b.label, String(b.created), String(b.completed), String(b.open), b.partial ? 'laufend' : '']))
      );
    case 'punctuality': {
      const n = d.onTime + d.late;
      return (
        kpis([
          [trK("Pünktlich"), pct(d.onTime, n), trK("{0} von {1} Karten mit Frist", d.onTime, n)],
          [trK("Verspätet"), d.late, d.lateMedian === null ? '' : trK("im Median {0} Tage", d.lateMedian.toLocaleString(uiRegion()))],
          [trK("Jetzt überfällig"), d.overdueOpen, 'offen'],
        ]) +
        table([d.interval === 'week' ? trK("Woche ab") : trK("Monat"), trK("Pünktlich"), trK("Verspätet"), trK("Quote")], d.buckets.map((b) => [b.label, String(b.onTime), String(b.late), pct(b.onTime, b.onTime + b.late)])) +
        (d.groups.length ? table([trK("Gruppe"), trK("Pünktlich"), trK("Verspätet"), trK("Quote")], d.groups.map((g) => [g.label, String(g.onTime), String(g.late), pct(g.onTime, g.onTime + g.late)])) : '') +
        (d.noDue ? `<p class="meta">${d.noDue} ${trK("erledigte Karten ohne Frist zählen nicht mit.")}</p>` : '')
      );
    }
    case 'workload':
      return (
        hbars(
          d.people.map((p) => ({ label: p.label, value: d.measure === 'estimate' ? p.estimate : p.open, text: d.measure === 'estimate' ? hm(p.estimate) : trK("{0} offen", p.open) })),
          trK("Auslastung je Person"),
        ) +
        table(
          ['Person', trK("Offen"), trK("In Arbeit"), trK("Überfällig"), trK("Geschätzt"), trK("Ohne Schätzung")],
          d.people.map((p) => [p.label, String(p.open), String(p.started), String(p.overdue), hm(p.estimate), String(p.withoutEstimate)]),
        ) +
        (d.other ? `<p class="meta">${d.other} ${trK("weitere Personen nicht aufgeführt.")}</p>` : '') +
        (d.overlap ? `<p class="meta">${trK("Karten mit mehreren Zuständigen zählen bei jeder Person.")}</p>` : '')
      );
    case 'timeStats':
      return (
        kpis([
          [d.people === 'me' ? trK("Selbst gebucht") : trK("Gebucht (alle)"), hm(d.minutes), trK("letzte {0} Tage{1}", d.days, d.running ? (" " + trK("· Timer läuft (vorläufig)")) : '')],
          ...(d.estimate ? ([[trK("Schätzung vs. Ist"), `${hm(d.estimate.estimated)} / ${hm(d.estimate.spent)}`, trK("{0} erledigte Karten mit Schätzung", d.estimate.cards)]] as [string, string, string][]) : []),
        ]) +
        hbars(d.groups.map((g) => ({ label: g.label, value: g.minutes, text: hm(g.minutes) })), trK("Gebuchte Zeit")) +
        table([{ week: trK("Woche ab"), board: 'Board', person: 'Person', card: trK("Karte") }[d.groupBy], trK("Zeit")], d.groups.map((g) => [g.label, hm(g.minutes)]))
      );
    case 'metric': {
      // 0.82: Kennzahl – Zahl, Zielwert und Aufteilung
      if (!d.field) return `<p class="meta">${trK("Keinem Board ist ein Feld zugeordnet.")}</p>`;
      const f = { id: '', name: d.field.name, type: d.field.type, options: [], config: d.field.config };
      const agg = w.type === 'metric' ? w.config.agg : 'sum';
      const fmt = (v: number | null, n = 0) => formatAggregate(f, v === null ? null : { kind: agg, value: v, n: n || 1 }) ?? '–';
      return (
        kpis([
          [d.field.name, fmt(d.value, d.n), `${d.cards !== undefined && d.cards > d.n && agg !== 'count' ? trK("{0} von {1} Karten mit Wert", d.n, d.cards) : `${d.n} ${d.n === 1 ? trK("Wert") : trK("Werte")}`}${d.onlyLabels?.length ? trK(" · nur {0}", d.onlyLabels.join(', ')) : ''}`],
          ...(d.target !== null ? ([[w.type === 'metric' && w.config.targetMode === 'limit' ? trK("Obergrenze") : trK("Ziel"), formatNumberOf(f, d.target), d.value !== null && d.target ? `${Math.round((d.value / d.target) * 100)} %` : '']] as [string, string, string][]) : []),
        ]) + (d.groups.length ? table([trK("Gruppe"), trK("Wert")], d.groups.map((g) => [g.label, fmt(g.value, g.n)])) : '') + (d.overlap ? `<p class="meta">${trK("Eine Karte kann in mehreren Gruppen stehen – die Gruppen ergeben zusammen nicht die Summe.")}</p>` : '')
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
    throw new ReportLimit(trK("Diese Übersicht gibt es nicht mehr oder du hast keinen Zugriff."));
  }
  const d = loaded.d;
  const cfg = await visibleConfig(d, userId);
  const chosen = req.widgetIds.map((id) => cfg.widgets.find((w) => w.id === id)).filter((w): w is Widget => !!w);
  if (!chosen.length) throw new ReportLimit(trK("Die gewählten Bausteine gibt es in dieser Übersicht nicht mehr."));
  // Vollständige Listen: mehr Zeilen, gleiche Rechnung
  const widgets = req.fullLists
    ? chosen.map((w) => ('rows' in w.config ? ({ ...w, config: { ...w.config, rows: FULL_ROWS } } as Widget) : w))
    : chosen;
  // Quellen im selben Datenstand wie die Zahlen erfassen – nie später neu bestimmen (F02)
  const usedBoards = new Set<string>();
  const data = await dashboardData(userId, cfg.filter, widgets, req.recentBoardIds, usedBoards);
  const asOf = trK("Stand {0} ({1})", stamp(now, tz), tz);
  const scopeText = d.scope === 'personal' ? trK("Persönliche Übersicht") : d.scope === 'team' ? trK("Teamübersicht") : trK("Boardübersicht");
  const boardsText = (b: DashBoards) =>
    d.scope === 'board' ? trK("dieses Board") : b.mode === 'all' ? trK("alle Boards mit Zugriff") : b.mode === 'team' ? trK("Boards des Teams") : b.mode === 'area' ? trK("Boards eines Bereichs") : trK("{0} ausgewählte Boards", b.ids.length);
  const budget = { left: 5 * 1024 * 1024 };
  const brand = await brandOf(d.scope === 'board' ? d.boardId : null, budget, req.branding);
  const parts: string[] = [
    intro({
      logo: brand.logo,
      title: d.title,
      lines: [
        trK("{0} · {1} {2} · Filterbasis: {3}", scopeText, chosen.length, chosen.length === 1 ? trK("Baustein") : trK("Bausteine"), boardsText(cfg.filter.boards)),
        trK("{0} · Zeitraum für Kennzahlen: letzte {1} Tage", asOf, cfg.filter.days),
        trK("Daten aus den Boards, auf die {0}. Erledigt heißt: Haken gesetzt.", d.scope === 'personal' ? trK("du Zugriff hast") : trK("die anfordernde Person Zugriff hat")),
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
    if (!r || r.status === 'error') parts.push(`<p><b>${trK("Nicht verfügbar:")}</b> ${esc(r?.status === 'error' ? r.message : trK("Keine Daten"))}</p>`);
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
  parts.push(`<p class="note">${trK("Eigenständige Datei: Ein späterer Entzug des Zugangs holt sie nicht zurück. Andere Personen sehen mit derselben Übersicht unter Umständen andere Zahlen.")}</p>`);
  return {
    html: page({ title: d.title, accent: brand.accent, landscape: false, body: parts.join(''), compact: req.compact }),
    compact: req.compact,
    title: d.title,
    fileName: trK("Uebersicht_{0}.pdf", fileSafe(d.title)),
    landscape: false,
    header: headerFooter(`${d.title} · ${scopeText}`, asOf, req.compact),
    sources: { boardIds: [...boardIds], cardIds: [...cardIds], dashboardId: d.id },
  };
}

import { trK } from '../../locale';
/*
 * 0.66: Wiederholung als Serie (Prüfbericht 0.63, Paket 3).
 * In der Karte nur eine kompakte Zusammenfassung mit „Ändern“; die Einstellungen öffnen sich in einem Dialog
 * (Handy: Vollbild mit festem Speichern-/Abbrechenbereich). Vorschau und Server rechnen mit derselben Funktion.
 */
import { useMemo, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronDown, Pause, Play, Repeat, X } from 'lucide-react';
import {
  addLocalDays,
  calendarDate,
  DEFAULT_SERIES_COPY,
  describeRecurrence,
  describeSeries,
  formatDateDe,
  isoWeekday,
  localTimeZone,
  MONTH_NAME,
  NTH_NAME,
  seriesDates,
  seriesFromRecurrence,
  seriesProblems,
  timeOf,
  WEEKDAY_NAME,
  WEEKDAY_SHORT,
  adjustedDay,
  afterCompletionNext,
  localDateOf,
  adjustReason,
  HOLIDAY_REGIONS,
  type HolidayRegion,
  type SeriesAdjust,
  type BoardSnapshot,
  type CardDetail,
  type CardSeries,
  type SeriesMode,
  type SeriesPattern,
  type SeriesRule,
  type Weekday,
} from '@kaba/shared';
import { api, ApiError } from '../../lib/api';
import { cardKey } from '../../lib/board';
import { accountPref, setAccountPref } from '../../lib/boardNav';
import { toast } from '../../lib/toast';
import { Button, cx, IconButton, Sheet } from '../ui/ui';

const input =
  'min-h-11 rounded-lg border border-[var(--line)] bg-[var(--panel)] px-2.5 text-base outline-none focus:border-accent sm:min-h-10 sm:text-sm';
const WEEKDAYS: Weekday[] = [1, 2, 3, 4, 5, 6, 7];
const FREQ_LABEL: Record<SeriesPattern['freq'], string> = { daily: trK("Täglich"), weekly: trK("Wöchentlich"), monthly: trK("Monatlich"), yearly: trK("Jährlich") };
const UNIT: Record<SeriesPattern['freq'], [string, string]> = { daily: [trK("Tag"), trK("Tage")], weekly: [trK("Woche"), trK("Wochen")], monthly: [trK("Monat"), trK("Monate")], yearly: [trK("Jahr"), trK("Jahre")] };
const MODE_TEXT: Record<SeriesMode, [string, string]> = {
  calendarAfterCompletion: [trK("Nächster Termin beim Erledigen"), trK("Fester Rhythmus. Erst wenn die Karte erledigt ist, entsteht die nächste – verpasste Termine entfallen.")],
  afterCompletion: [trK("Abstand nach Erledigung"), trK("Die nächste Karte ist fällig, wenn der Abstand nach dem Erledigen um ist (z. B. 14 Tage danach).")],
  calendar: [trK("Nach Kalenderplan"), trK("Jeder Termin bekommt eine eigene Karte – auch wenn die vorherige noch offen ist (z. B. Monatsberichte).")],
};

/** Grund einer Verschiebung kurz: Samstag/Sonntag → „Wochenende“, sonst der Feiertag */
const whyText = (reason: string) => (reason === 'Samstag' || reason === 'Sonntag' ? trK("Wochenende") : reason);

const today = () => calendarDate(new Date().toISOString(), true);

/** Regelvorschlag aus der Karte: Frist als Anker, Wochentag der Frist */
function draftFromCard(card: CardDetail): SeriesRule {
  const due = card.dueAt ? calendarDate(card.dueAt, card.dueHasTime) : null;
  const time = card.dueAt && card.dueHasTime ? timeOf(card.dueAt) : null;
  if (card.recurrence) {
    const start = card.startAt ? { date: calendarDate(card.startAt, card.startHasTime), time: card.startHasTime ? timeOf(card.startAt) : null } : null;
    return seriesFromRecurrence(card.recurrence, due, time, today(), start);
  }
  const start = due ?? today();
  return {
    v: 1,
    mode: 'calendarAfterCompletion',
    pattern: { freq: 'weekly', interval: 1, weekdays: [isoWeekday(start)] },
    start,
    time,
    startOffsetDays: null,
    startTime: 'due',
    end: { type: 'never' },
    skips: [],
    leadDays: 7,
    catchUp: 'skip',
    targetColumnId: null,
    copy: DEFAULT_SERIES_COPY,
  };
}

/** Nächster Termin nach dieser Karte (Kalenderarten) */
function nextDate(s: CardSeries, card: CardDetail): string | null {
  if (s.rule.mode === 'afterCompletion') return null;
  const after = [s.lastKey, card.occurrenceKey].filter((x): x is string => !!x).sort().at(-1) ?? null;
  const next = seriesDates(s.rule, { after, limit: 1 })[0];
  return next ? (adjustedDay(s.rule, next) ?? next) : null;
}

/** Kompakte Zusammenfassung in der Planung */
export function SeriesSection({ card, snapshot, canEdit }: { card: CardDetail; snapshot: BoardSnapshot; canEdit: boolean }) {
  const [open, setOpen] = useState(false);
  const s = card.series && card.series.status !== 'ended' ? card.series : null;
  const ended = card.series?.status === 'ended' ? card.series : null;
  const next = s ? nextDate(s, card) : null;
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  // 0.76 (S01): aktive Erledigungsserie ohne offene Karte – nie still stehen lassen
  const stalled = !!s && s.status === 'active' && s.rule.mode !== 'calendar' && s.openCards === 0;
  const continueNow = async () => {
    setBusy(true);
    try {
      const r = await api.post<{ nextCardId: string | null }>(`/api/series/${s!.id}/continue`, {});
      toast.info(r.nextCardId ? trK("Nächste Karte angelegt.") : trK("Alle Termine der Serie sind erzeugt – die Serie ist beendet."));
      void qc.invalidateQueries({ queryKey: cardKey(card.id) });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : trK("Fehlgeschlagen"));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-xs font-semibold tracking-wide text-[var(--ink-soft)] uppercase">{trK("Wiederholung")}</span>
      <div className="flex flex-wrap items-center gap-2">
        <p className="flex min-w-0 flex-1 items-start gap-1.5 text-sm" data-testid="series-summary">
          <Repeat size={15} className="mt-0.5 shrink-0 text-[var(--ink-soft)]" aria-hidden />
          <span className="min-w-0">
            {s ? (
              <>
                {describeSeries(s.rule)}
                {next && <> {trK("· nächster Termin")} {formatDateDe(next)}</>}
                {s.status === 'paused' && <span className="ml-1.5 rounded bg-amber-100 px-1.5 text-xs font-medium text-amber-900 dark:bg-amber-900/40 dark:text-amber-100">{trK("pausiert")}</span>}
                {s.status === 'blocked' && (
                  <span className="mt-0.5 block text-xs font-medium text-rose-700 dark:text-rose-300" role="status">
                    {trK("Angehalten:")} {s.statusReason}
                  </span>
                )}
              </>
            ) : card.recurrence ? (
              describeRecurrence(card.recurrence)
            ) : ended && !card.completedAt ? (
              <>{trK("Keine – Serie beendet")}{ended.statusReason ? ` (${ended.statusReason})` : ''}</>
            ) : (
              trK("Keine")
            )}
          </span>
        </p>
        {canEdit && !card.completedAt && !card.archivedAt && (
          <Button size="sm" onClick={() => setOpen(true)}>
            {s || card.recurrence ? trK("Ändern") : trK("Einrichten")}
          </Button>
        )}
        {/* 0.76: Serie auch von erledigten Vorkommen aus verwalten – ohne die Karte wieder zu öffnen */}
        {canEdit && s && (card.completedAt || card.archivedAt) && (
          <Button size="sm" onClick={() => setOpen(true)}>
            {trK("Serie verwalten")}
          </Button>
        )}
      </div>
      {stalled && canEdit && (
        <div role="status" className="flex flex-wrap items-center gap-2 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:bg-amber-950/40 dark:text-amber-100">
          <span className="min-w-0 flex-1">{trK("Die Serie läuft, hat aber keine offene Karte – es entsteht gerade keine weitere.")}</span>
          <Button size="sm" disabled={busy} onClick={() => void continueNow()}>
            {trK("Nächste Karte anlegen")}
          </Button>
        </div>
      )}
      {open && <SeriesDialog card={card} snapshot={snapshot} series={s} onClose={() => setOpen(false)} />}
    </div>
  );
}

function SeriesDialog({ card, snapshot, series, onClose }: { card: CardDetail; snapshot: BoardSnapshot; series: CardSeries | null; onClose: () => void }) {
  const qc = useQueryClient();
  const [rule, setRule] = useState<SeriesRule>(() => series?.rule ?? draftFromCard(card));
  const [busy, setBusy] = useState(false);
  const { data: defaults } = useQuery({ queryKey: ['series-defaults'], queryFn: () => api.get<{ timeZone: string }>('/api/series-defaults'), staleTime: Infinity });
  const timeZone = series?.timeZone ?? defaults?.timeZone ?? localTimeZone();
  const set = (patch: Partial<SeriesRule>) => setRule((r) => ({ ...r, ...patch }));
  const setPattern = (patch: Partial<SeriesPattern>) => setRule((r) => ({ ...r, pattern: { ...r.pattern, ...patch } }));
  const p = rule.pattern;
  const problems = seriesProblems(rule);
  const calendarMode = rule.mode !== 'afterCompletion';
  const preview = useMemo(() => (calendarMode && !problems.length ? seriesDates(rule, { limit: 5, includeSkipped: true }) : []), [rule, calendarMode, problems.length]);
  const columns = snapshot.columns;

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: cardKey(card.id) });
  };
  const run = async (fn: () => Promise<unknown>, done?: string) => {
    setBusy(true);
    try {
      await fn();
      refresh();
      if (done) toast.info(done);
      onClose();
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) toast.error(trK("Die Serie wurde inzwischen geändert. Bitte öffne sie erneut."));
      else toast.error(e instanceof Error ? e.message : trK("Speichern fehlgeschlagen"));
      refresh();
    } finally {
      setBusy(false);
    }
  };
  const save = () =>
    run(() => (series ? api.patch(`/api/series/${series.id}`, { expectedVersion: series.version, rule }) : api.post(`/api/cards/${card.id}/series`, { rule })), trK("Wiederholung gespeichert"));
  const setStatus = (status: 'active' | 'paused' | 'ended', done: string) => run(() => api.patch(`/api/series/${series!.id}`, { expectedVersion: series!.version, status }), done);

  const changeFreq = (freq: SeriesPattern['freq']) => {
    const [, m, d] = rule.start.split('-').map(Number);
    if (freq === 'weekly') setPattern({ freq, weekdays: [isoWeekday(rule.start)], monthMode: undefined });
    else if (freq === 'monthly') setPattern({ freq, monthMode: 'day', day: d, missingDay: 'last', weekdays: undefined });
    else if (freq === 'yearly') setPattern({ freq, monthMode: 'day', month: m, day: d, missingDay: 'last', weekdays: undefined });
    else setPattern({ freq, weekdays: undefined, monthMode: undefined });
  };
  const toggleWeekday = (wd: Weekday) => {
    const cur = p.weekdays ?? [];
    setPattern({ weekdays: cur.includes(wd) ? cur.filter((x) => x !== wd) : [...cur, wd].sort() });
  };
  const toggleSkip = (d: string) => set({ skips: rule.skips.includes(d) ? rule.skips.filter((x) => x !== d) : [...rule.skips, d].sort() });

  const dayPicker = (p.freq === 'monthly' || p.freq === 'yearly') && (
    <fieldset className="flex min-w-0 flex-col gap-2">
      <legend className="mb-1 text-sm font-medium">{p.freq === 'monthly' ? trK("Im Monat") : trK("Tag im Jahr")}</legend>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
        <label className="flex min-h-11 items-center gap-2 sm:min-h-0">
          <input type="radio" name="monthMode" checked={(p.monthMode ?? 'day') === 'day'} onChange={() => setPattern({ monthMode: 'day', day: p.day ?? Number(rule.start.slice(8, 10)) })} /> {trK("am Kalendertag")}
        </label>
        <label className="flex min-h-11 items-center gap-2 sm:min-h-0">
          <input type="radio" name="monthMode" checked={p.monthMode === 'weekday'} onChange={() => setPattern({ monthMode: 'weekday', nth: p.nth ?? 1, weekday: p.weekday ?? isoWeekday(rule.start) })} /> {trK("am Wochentag")}
        </label>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {(p.monthMode ?? 'day') === 'day' ? (
          <select aria-label={trK("Tag")} className={cx(input, 'max-w-full')} value={p.day ?? 1} onChange={(e) => setPattern({ day: Number(e.target.value) })}>
            {Array.from({ length: 31 }, (_, i) => i + 1).map((d) => (
              <option key={d} value={d}>
                {d}.
              </option>
            ))}
            <option value={-1}>{trK("letzter Tag")}</option>
          </select>
        ) : (
          <>
            <select aria-label={trK("Woche im Monat")} className={cx(input, 'max-w-full')} value={p.nth ?? 1} onChange={(e) => setPattern({ nth: Number(e.target.value) })}>
              {['1', '2', '3', '4', '5', '-1'].map((n) => (
                <option key={n} value={n}>
                  {NTH_NAME[n]!.replace(/en$/, 'er')}
                </option>
              ))}
            </select>
            <select aria-label={trK("Wochentag")} className={cx(input, 'max-w-full')} value={p.weekday ?? 1} onChange={(e) => setPattern({ weekday: Number(e.target.value) as Weekday })}>
              {WEEKDAYS.map((d) => (
                <option key={d} value={d}>
                  {WEEKDAY_NAME[d]}
                </option>
              ))}
            </select>
          </>
        )}
        {p.freq === 'yearly' && (
          <select aria-label={trK("Monat")} className={cx(input, 'max-w-full')} value={p.month ?? 1} onChange={(e) => setPattern({ month: Number(e.target.value) })}>
            {MONTH_NAME.map((m, i) => (
              <option key={m} value={i + 1}>
                {p.monthMode === 'weekday' ? trK("im {0}", m) : m}
              </option>
            ))}
          </select>
        )}
      </div>
      {(p.monthMode ?? 'day') === 'day' && (p.day ?? 0) > 28 && (
        <label className="flex flex-wrap items-center gap-2 text-sm">
          {trK("Wenn der Tag fehlt:")}
          <select className={cx(input, 'max-w-full')} value={p.missingDay ?? 'last'} onChange={(e) => setPattern({ missingDay: e.target.value as 'last' | 'skip' })}>
            <option value="last">{trK("letzter Monatstag")}</option>
            <option value="skip">{trK("Monat auslassen")}</option>
          </select>
        </label>
      )}
      {p.monthMode === 'weekday' && p.nth === 5 && <p className="text-xs text-[var(--ink-soft)]">{trK("Monate ohne fünften")} {WEEKDAY_NAME[p.weekday ?? 1]} {trK("entfallen. „Letzter“ ist eine eigene Auswahl.")}</p>}
    </fieldset>
  );

  return (
    <Sheet open onOpenChange={(o) => !o && onClose()} title={trK("Wiederholung")} side="right" bare>
      <div className="pt-safe flex items-center gap-2 border-b border-[var(--line)] px-3 py-2">
        <h2 className="flex-1 truncate px-1 text-base font-semibold">{trK("Wiederholung")}</h2>
        <Dialog.Close asChild>
          <IconButton label={trK("Schließen")}>
            <X size={20} />
          </IconButton>
        </Dialog.Close>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="flex flex-col gap-5 p-4">
          {/* 0.76: Art der Wiederholung zuerst – sie bestimmt alles Weitere */}
          <fieldset className="flex min-w-0 flex-col gap-1.5" aria-describedby="series-mode-hint">
            <legend className="mb-1 text-sm font-medium">{trK("Wie soll es weitergehen?")}</legend>
            <p id="series-mode-hint" className="-mt-1 mb-1 text-xs text-[var(--ink-soft)]">
              {trK("Das bestimmt, wann die nächste Karte entsteht und wann sie fällig ist.")}
            </p>
            {(Object.keys(MODE_TEXT) as SeriesMode[]).map((m) => (
              <label key={m} className="flex min-h-11 items-start gap-2 py-1 text-sm sm:min-h-0">
                <input type="radio" name="mode" className="mt-1" checked={rule.mode === m} onChange={() => set({ mode: m, ...(m === 'afterCompletion' && rule.adjust?.mode === 'skip' ? { adjust: { ...rule.adjust, mode: 'after' as const } } : {}) })} />
                <span>
                  <b className="font-medium">{MODE_TEXT[m][0]}</b>
                  <span className="block text-xs text-[var(--ink-soft)]">{MODE_TEXT[m][1]}</span>
                </span>
              </label>
            ))}
          </fieldset>

          {/* Rhythmus */}
          <fieldset className="flex min-w-0 flex-col gap-2">
            <legend className="mb-1 text-sm font-medium">{trK("Rhythmus")}</legend>
            <div className="flex flex-wrap items-center gap-2">
              <select aria-label={trK("Rhythmus")} className={cx(input, 'max-w-full')} value={p.freq} onChange={(e) => changeFreq(e.target.value as SeriesPattern['freq'])}>
                {(Object.keys(FREQ_LABEL) as SeriesPattern['freq'][]).map((f) => (
                  <option key={f} value={f}>
                    {FREQ_LABEL[f]}
                  </option>
                ))}
              </select>
              <label className="flex items-center gap-1.5 text-sm">
                {trK("alle")}
                <input
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={99}
                  aria-label={trK("Abstand")}
                  className={cx(input, 'w-20')}
                  value={p.interval}
                  onChange={(e) => setPattern({ interval: Math.max(1, Math.min(99, Number(e.target.value) || 1)) })}
                />
                {p.interval === 1 ? UNIT[p.freq][0] : UNIT[p.freq][1]}
              </label>
            </div>
          </fieldset>

          {calendarMode && p.freq === 'weekly' && (
            <fieldset className="flex min-w-0 flex-col gap-2">
              <legend className="mb-1 text-sm font-medium">{trK("An diesen Tagen")}</legend>
              <div className="flex flex-wrap gap-1.5" role="group" aria-label={trK("Wochentage")}>
                {WEEKDAYS.map((d) => {
                  const on = (p.weekdays ?? []).includes(d);
                  return (
                    <button
                      key={d}
                      type="button"
                      aria-pressed={on}
                      aria-label={WEEKDAY_NAME[d]}
                      onClick={() => toggleWeekday(d)}
                      className={cx('min-h-11 min-w-11 rounded-lg border text-sm font-medium sm:min-h-10 sm:min-w-10', on ? 'border-accent bg-accent text-on-accent' : 'border-[var(--line)] hover:bg-black/5 dark:hover:bg-white/10')}
                    >
                      {WEEKDAY_SHORT[d]}
                    </button>
                  );
                })}
              </div>
              <p className="text-xs text-[var(--ink-soft)]">{trK("Die Woche beginnt am Montag.")}</p>
            </fieldset>
          )}

          {calendarMode && dayPicker}

          {/* Termine */}
          <fieldset className="flex min-w-0 flex-col gap-2">
            <legend className="mb-1 text-sm font-medium">{trK("Termine")}</legend>
            <div className="flex flex-wrap items-center gap-2">
              {calendarMode && (
                <label className="flex flex-col gap-1 text-sm">
                  {trK("Erster möglicher Termin")}
                  <input type="date" className={input} value={rule.start} onChange={(e) => e.target.value && set({ start: e.target.value })} />
                </label>
              )}
              <label className="flex flex-col gap-1 text-sm">
                {trK("Frist")}
                <span className="flex items-center gap-2">
                  <select aria-label={trK("Frist ganztägig oder mit Uhrzeit")} className={cx(input, 'max-w-full')} value={rule.time === null ? 'allDay' : 'time'} onChange={(e) => set({ time: e.target.value === 'allDay' ? null : '09:00' })}>
                    <option value="allDay">{trK("ganztägig")}</option>
                    <option value="time">{trK("mit Uhrzeit")}</option>
                  </select>
                  {rule.time !== null && <input type="time" aria-label={trK("Uhrzeit der Frist")} className={input} value={rule.time} onChange={(e) => e.target.value && set({ time: e.target.value })} />}
                </span>
              </label>
            </div>
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <label className="flex items-center gap-2">
                Start
                <select
                  className={cx(input, 'max-w-full')}
                  value={rule.startOffsetDays === null ? 'none' : 'offset'}
                  onChange={(e) => set({ startOffsetDays: e.target.value === 'none' ? null : 1 })}
                >
                  <option value="none">{trK("kein Start")}</option>
                  <option value="offset">{trK("vor der Frist")}</option>
                </select>
              </label>
              {rule.startOffsetDays !== null && (
                <>
                  <label className="flex items-center gap-1.5">
                    <input
                      type="number"
                      inputMode="numeric"
                      min={0}
                      max={365}
                      aria-label={trK("Tage vor der Frist")}
                      className={cx(input, 'w-20')}
                      value={rule.startOffsetDays}
                      onChange={(e) => set({ startOffsetDays: Math.max(0, Math.min(365, Number(e.target.value) || 0)) })}
                    />
                    {rule.startOffsetDays === 1 ? trK("Tag") : trK("Tage")} {trK("vorher")}
                  </label>
                  <select
                    aria-label={trK("Uhrzeit des Starts")}
                    className={cx(input, 'max-w-full')}
                    value={rule.startTime === 'due' || rule.startTime === 'allDay' ? rule.startTime : 'own'}
                    onChange={(e) => set({ startTime: e.target.value === 'own' ? '08:00' : (e.target.value as 'due' | 'allDay') })}
                  >
                    <option value="due">{trK("Uhrzeit wie die Frist")}</option>
                    <option value="allDay">{trK("ganztägig")}</option>
                    <option value="own">{trK("eigene Uhrzeit")}</option>
                  </select>
                  {rule.startTime !== 'due' && rule.startTime !== 'allDay' && (
                    <input type="time" aria-label={trK("Startzeit")} className={input} value={rule.startTime} onChange={(e) => e.target.value && set({ startTime: e.target.value })} />
                  )}
                </>
              )}
            </div>
            <p className="text-xs text-[var(--ink-soft)]">{trK("Zeitzone der Serie:")} {timeZone}</p>
          </fieldset>

          {/* 0.69: Wochenende und Feiertage */}
          <fieldset className="flex min-w-0 flex-col gap-2">
            <legend className="mb-1 text-sm font-medium">{trK("Wochenende und Feiertage")}</legend>
            <label className="flex flex-wrap items-center gap-2 text-sm">
              {trK("Fällt ein Termin darauf:")}
              <select
                aria-label={trK("Termin am Wochenende oder Feiertag")}
                className={cx(input, 'max-w-full')}
                value={rule.adjust && (rule.adjust.weekends || rule.adjust.holidays) ? rule.adjust.mode : 'none'}
                onChange={(e) => {
                  const v = e.target.value;
                  if (v === 'none') return set({ adjust: undefined });
                  const cur: SeriesAdjust = rule.adjust ?? { weekends: true, holidays: accountPref<HolidayRegion | null>('holidayRegion', 'DE'), mode: 'after' };
                  set({ adjust: { ...cur, mode: v as SeriesAdjust['mode'] } });
                }}
              >
                <option value="none">{trK("nicht verschieben")}</option>
                <option value="before">{trK("auf den Arbeitstag davor")}</option>
                <option value="after">{trK("auf den Arbeitstag danach")}</option>
                {calendarMode && <option value="skip">{trK("Termin auslassen")}</option>}
              </select>
            </label>
            {rule.adjust && (rule.adjust.weekends || rule.adjust.holidays) && (
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
                <label className="flex min-h-11 items-center gap-2 sm:min-h-0">
                  <input type="checkbox" checked={rule.adjust.weekends} onChange={(e) => set({ adjust: { ...rule.adjust!, weekends: e.target.checked } })} /> {trK("Samstag und Sonntag")}
                </label>
                <label className="flex min-w-0 max-w-full items-center gap-2">
                  {trK("Feiertage")}
                  <select
                    className={cx(input, 'min-w-0 max-w-full flex-1')}
                    value={rule.adjust.holidays ?? ''}
                    onChange={(e) => {
                      const r = (e.target.value || null) as HolidayRegion | null;
                      if (r) setAccountPref('holidayRegion', r);
                      set({ adjust: { ...rule.adjust!, holidays: r } });
                    }}
                  >
                    <option value="">{trK("keine")}</option>
                    {HOLIDAY_REGIONS.map(([k, name]) => (
                      <option key={k} value={k}>
                        {name}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
            )}
          </fieldset>

          {/* Ende */}
          <fieldset className="flex min-w-0 flex-col gap-2">
            <legend className="mb-1 text-sm font-medium">{trK("Ende")}</legend>
            <label className="flex min-h-11 items-center gap-2 text-sm sm:min-h-0">
              <input type="radio" name="end" checked={rule.end.type === 'never'} onChange={() => set({ end: { type: 'never' } })} /> {trK("ohne Ende")}
            </label>
            <label className="flex min-h-11 flex-wrap items-center gap-2 text-sm sm:min-h-0">
              <input type="radio" name="end" checked={rule.end.type === 'until'} onChange={() => set({ end: { type: 'until', date: addLocalDays(rule.start, 365) } })} /> {trK("bis einschließlich")}
              {rule.end.type === 'until' && (
                <input type="date" aria-label={trK("Letzter Termin")} className={input} value={rule.end.date} onChange={(e) => e.target.value && set({ end: { type: 'until', date: e.target.value } })} />
              )}
            </label>
            <label className="flex min-h-11 flex-wrap items-center gap-2 text-sm sm:min-h-0">
              <input type="radio" name="end" checked={rule.end.type === 'count'} onChange={() => set({ end: { type: 'count', count: 10 } })} /> {trK("nach")}{' '}
              {rule.end.type === 'count' && (
                <input
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={1000}
                  aria-label={trK("Anzahl der Vorkommen")}
                  className={cx(input, 'w-24')}
                  value={rule.end.count}
                  onChange={(e) => set({ end: { type: 'count', count: Math.max(1, Math.min(1000, Number(e.target.value) || 1)) } })}
                />
              )}
              {rule.end.type === 'count' ? trK("Vorkommen") : trK("N Vorkommen")}
            </label>
            {rule.end.type === 'count' && <p className="text-xs text-[var(--ink-soft)]">{trK("Die erste Serienkarte zählt mit")}{calendarMode ? trK(", ausgelassene Termine ebenfalls") : ''}.</p>}
          </fieldset>

          {/* Vorschau */}
          <section aria-label={trK("Vorschau")} className="flex flex-col gap-2 rounded-xl border border-[var(--line)] p-3">
            <p className="text-sm font-medium" data-testid="series-sentence">
              {describeSeries(rule)}
            </p>
            {problems.length > 0 ? (
              <ul role="alert" className="list-disc pl-5 text-sm text-rose-700 dark:text-rose-300">
                {problems.map((x) => (
                  <li key={x}>{x}</li>
                ))}
              </ul>
            ) : calendarMode ? (
              <ol className="flex flex-col gap-1 text-sm" aria-label={trK("Nächste Termine")}>
                {preview.map((d) => {
                  const skipped = rule.skips.includes(d);
                  const day = adjustedDay(rule, d);
                  const why = day !== d ? adjustReason(rule, d) : null;
                  const gone = skipped || day === null;
                  const shown = day ?? d;
                  return (
                    <li key={d} className="flex items-center gap-2">
                      <span className={cx('flex-1', gone && 'text-[var(--ink-soft)]')}>
                        <span className={cx(gone && 'line-through')}>
                          {WEEKDAY_SHORT[isoWeekday(shown)]}, {formatDateDe(shown)}
                          {rule.time ? trK(", {0} Uhr", rule.time) : ''}
                        </span>
                        {skipped && <span className="sr-only"> {trK("(ausgelassen)")}</span>}
                        {why && (
                          <span className="block text-xs text-[var(--ink-soft)]">
                            {day === null ? trK("entfällt ({0})", whyText(why)) : trK("statt {0}, {1} ({2})", WEEKDAY_SHORT[isoWeekday(d)], formatDateDe(d), whyText(why))}
                          </span>
                        )}
                      </span>
                      <Button size="sm" variant="ghost" onClick={() => toggleSkip(d)} aria-label={`${formatDateDe(d)} ${skipped ? trK("wieder aufnehmen") : trK("auslassen")}`}>
                        {skipped ? trK("Wieder aufnehmen") : trK("Auslassen")}
                      </Button>
                    </li>
                  );
                })}
                {!preview.length && <li className="text-[var(--ink-soft)]">{trK("Keine weiteren Termine.")}</li>}
              </ol>
            ) : (
              <AfterCompletionPreview rule={rule} timeZone={timeZone} />
            )}
          </section>

          {/* Weitere Optionen */}
          <details className="group rounded-xl border border-[var(--line)]">
            <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 px-3 text-sm font-medium">
              <ChevronDown size={16} className="transition-transform group-open:rotate-180" aria-hidden /> {trK("Weitere Optionen")}
            </summary>
            <div className="flex flex-col gap-4 px-3 pb-3">
              {rule.mode === 'calendar' && (
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <label className="flex items-center gap-1.5">
                    {trK("Karte")}
                    <input
                      type="number"
                      inputMode="numeric"
                      min={0}
                      max={60}
                      aria-label={trK("Vorlauf in Tagen")}
                      className={cx(input, 'w-20')}
                      value={rule.leadDays}
                      onChange={(e) => set({ leadDays: Math.max(0, Math.min(60, Number(e.target.value) || 0)) })}
                    />
                    {trK("Tage vor der Frist anlegen")}
                  </label>
                  <label className="flex items-center gap-1.5">
                    {trK("Nach einem Ausfall")}
                    <select className={cx(input, 'max-w-full')} value={rule.catchUp} onChange={(e) => set({ catchUp: e.target.value as SeriesRule['catchUp'] })}>
                      <option value="skip">{trK("verpasste Termine auslassen")}</option>
                      <option value="latest">{trK("nur den letzten nachholen")}</option>
                      <option value="limited">{trK("bis zu 3 nachholen")}</option>
                    </select>
                  </label>
                </div>
              )}
              <label className="flex flex-wrap items-center gap-2 text-sm">
                {trK("Neue Karten in")}
                <select className={cx(input, 'max-w-full')} value={rule.targetColumnId ?? ''} onChange={(e) => set({ targetColumnId: e.target.value || null })}>
                  <option value="">{trK("der ersten Spalte")}</option>
                  {columns.map((c) => (
                    <option key={c.id} value={c.id}>
                      „{c.title}“
                    </option>
                  ))}
                </select>
              </label>
              <fieldset className="flex min-w-0 flex-col gap-1">
                <legend className="mb-1 text-sm font-medium">{trK("Übernehmen")}</legend>
                {(
                  [
                    ['description', trK("Beschreibung")],
                    ['labels', 'Labels'],
                    ['assignees', trK("Zuständige")],
                    ['fields', trK("Eigene Felder")],
                    ['estimate', trK("Schätzung")],
                    ['checklist', trK("Checkliste (zurückgesetzt)")],
                  ] as const
                ).map(([k, label]) => (
                  <label key={k} className="flex min-h-11 items-center gap-2 text-sm sm:min-h-0">
                    <input type="checkbox" checked={rule.copy[k]} onChange={(e) => set({ copy: { ...rule.copy, [k]: e.target.checked } })} /> {label}
                  </label>
                ))}
                <p className="text-xs text-[var(--ink-soft)]">{trK("Titel immer; Kommentare, gebuchte Zeiten, Anhänge und Abhängigkeiten nie.")}</p>
              </fieldset>
            </div>
          </details>

          {series && (
            <section aria-label={trK("Diese Serie")} className="flex flex-col gap-2 border-t border-[var(--line)] pt-4">
              <div className="flex flex-wrap gap-2">
                <Button size="sm" disabled={busy} onClick={() => run(() => api.post(`/api/series/${series.id}/template-from-card`, { cardId: card.id }), trK("Inhalt gilt jetzt für künftige Karten"))}>
                  {trK("Inhalt dieser Karte für künftige übernehmen")}
                </Button>
                {card.occurrenceKey && !card.completedAt && !card.archivedAt && (
                  <Button size="sm" disabled={busy} onClick={() => run(() => api.post(`/api/series/${series.id}/skip-card`, { cardId: card.id }), trK("Vorkommen ausgelassen"))}>
                    {trK("Dieses Vorkommen auslassen")}
                  </Button>
                )}
                {series.status === 'active' ? (
                  <Button size="sm" disabled={busy} onClick={() => setStatus('paused', trK("Serie pausiert"))}>
                    <Pause size={14} aria-hidden /> {trK("Pausieren")}
                  </Button>
                ) : (
                  <Button size="sm" disabled={busy} onClick={() => setStatus('active', trK("Serie läuft wieder"))}>
                    <Play size={14} aria-hidden /> {trK("Fortsetzen")}
                  </Button>
                )}
                <Button size="sm" variant="ghost" className="text-rose-700 dark:text-rose-300" disabled={busy} onClick={() => setStatus('ended', trK("Serie beendet"))}>
                  {trK("Serie beenden")}
                </Button>
              </div>
              <p className="text-xs text-[var(--ink-soft)]">
                {trK("Änderungen an der Regel gelten für diese und künftige Karten; erledigte Karten bleiben unverändert. Was du nur an dieser Karte änderst, bleibt bei dieser Karte.")}
              </p>
            </section>
          )}
        </div>
      </div>
      <div className="pb-safe flex items-center justify-end gap-2 border-t border-[var(--line)] px-4 py-3">
        <Dialog.Close asChild>
          <Button variant="ghost">{trK("Abbrechen")}</Button>
        </Dialog.Close>
        <Button variant="primary" disabled={busy || problems.length > 0} onClick={save}>
          {trK("Speichern")}
        </Button>
      </div>
    </Sheet>
  );
}

/** 0.76 (S02): Vorschau „Abstand nach Erledigung“ – dieselbe Rechnung wie die erzeugte Karte, mit Verschiebung */
function AfterCompletionPreview({ rule, timeZone }: { rule: SeriesRule; timeZone: string }) {
  const done = localDateOf(new Date(), timeZone);
  const n = afterCompletionNext(rule, done);
  return (
    <p className="text-sm text-[var(--ink-soft)]" data-testid="after-completion-preview">
      {trK("Bei Erledigung heute wäre die nächste Karte am")}{' '}
      <b className="font-medium text-[var(--ink)]">
        {WEEKDAY_SHORT[isoWeekday(n.day)]}, {formatDateDe(n.day)}
      </b>
      {rule.time ? trK(", {0} Uhr", rule.time) : ''} {trK("fällig")}
      {n.reason ? trK(" – statt {0}, {1} ({2})", WEEKDAY_SHORT[isoWeekday(n.key)], formatDateDe(n.key), whyText(n.reason)) : ''}.
    </p>
  );
}

import { trK, uiRegion } from '../../locale';
import { useEffect, useState } from 'react';
import { CalendarClock } from 'lucide-react';
import { holidayName, splitDueSuffix, type HolidayRegion } from '@kaba/shared';
import { accountPref } from '../../lib/boardNav';

const dayFmt = new Intl.DateTimeFormat(uiRegion(), { weekday: 'short', day: '2-digit', month: '2-digit', year: 'numeric' });
const timeFmt = new Intl.DateTimeFormat(uiRegion(), { hour: '2-digit', minute: '2-digit' });

/**
 * 0.106: „Angebot schicken bis Freitag“ → Titel „Angebot schicken“, Frist Freitag. Das Ergebnis steht vor dem Anlegen
 * unter dem Feld (`DueInTitle`); wer das Datum im Titel behalten will, tippt darauf. Das gilt, bis das Feld leer ist.
 */
export function useDueInTitle(title: string) {
  const [keep, setKeep] = useState(false);
  const empty = !title.trim();
  useEffect(() => {
    if (empty) setKeep(false);
  }, [empty]);
  const region = accountPref<HolidayRegion | null>('holidayRegion', null) ?? 'DE';
  const hit = empty || keep || title.trim().includes('\n') ? null : splitDueSuffix(title, new Date(), (day) => !!holidayName(day, region));
  return {
    hit,
    keepText: () => setKeep(true),
    /** Für die Anlage: ersetzt den Titel und setzt die Frist */
    input: hit ? { title: hit.title, dueAt: hit.dueAt, dueHasTime: hit.dueHasTime } : {},
  };
}

export function DueInTitle({ due }: { due: ReturnType<typeof useDueInTitle> }) {
  const { hit } = due;
  // Immer da, damit Screenreader die Änderung ansagen
  return (
    <div role="status" className="empty:hidden">
      {hit && (
        <div className="flex flex-wrap items-center gap-x-1 rounded-lg bg-accent-soft/60 pl-2.5 text-sm">
          <CalendarClock size={15} className="shrink-0" aria-hidden />
          <span>
            {trK("Frist:")} <b>{dayFmt.format(new Date(`${hit.day}T12:00:00`))}</b>
            {hit.dueHasTime && <b>, {timeFmt.format(new Date(hit.dueAt))} {trK("Uhr")}</b>}
          </span>
          <button
            type="button"
            // Fokus bleibt im Titelfeld
            onMouseDown={(e) => e.preventDefault()}
            onClick={due.keepText}
            className="min-h-11 rounded-lg px-2 text-[var(--ink-soft)] underline underline-offset-2 hover:text-[var(--ink)] sm:min-h-9"
          >
            {trK("Im Titel lassen")}
          </button>
        </div>
      )}
    </div>
  );
}

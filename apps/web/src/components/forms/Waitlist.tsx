import { trK, uiRegion } from '../../locale';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ArrowUpRight, Hourglass, Mail } from 'lucide-react';
import type { FormWaitlistEntry } from '@kaba/shared';
import { api } from '../../lib/api';
import { navigate } from '../../lib/router';
import { toast } from '../../lib/toast';
import { Button } from '../ui/ui';

/** Vor dem Ausfüllen: Diese Einsendung kommt auf die Warteliste (0.108) */
export function WaitlistNotice() {
  return (
    <p role="status" className="flex items-start gap-2 rounded-lg bg-amber-50 p-3 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-100">
      <Hourglass size={16} className="mt-0.5 shrink-0" aria-hidden />
      <span>{trK("Alle Plätze sind vergeben. Du kannst das Formular trotzdem absenden – du kommst dann auf die Warteliste.")}</span>
    </p>
  );
}

/** Nach dem Absenden */
export function WaitlistPlace({ place }: { place: number | null }) {
  if (place === null) return null;
  return (
    <p className="flex items-center gap-2 text-sm font-medium">
      <Hourglass size={16} aria-hidden /> {trK("Du stehst auf der Warteliste, Platz")} {place}.
    </p>
  );
}

const isMail = (s: string | null): s is string => !!s && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);

/** Nachrücken lassen; meldet nichts von selbst – Bescheid gibt die Leitung */
export async function promote(formId: string, submissionId: string): Promise<boolean> {
  try {
    await api.post(`/api/forms/${formId}/waitlist/${submissionId}/promote`);
    toast.info(trK("Nachgerückt. KaBa schreibt nicht automatisch – bitte gib der Person Bescheid."));
    return true;
  } catch (e) {
    toast.error((e as Error).message);
    return false;
  }
}

/** Liste im Formulareditor: wer wartet, in der Reihenfolge des Eingangs */
export function WaitlistTable({ formId, boardId, title, onChange }: { formId: string; boardId: string; title: string; onChange: () => void }) {
  const { data, refetch } = useQuery({ queryKey: ['form-waitlist', formId], queryFn: () => api.get<FormWaitlistEntry[]>(`/api/forms/${formId}/waitlist`) });
  const [busy, setBusy] = useState<string | null>(null);
  if (!data) return null;
  if (!data.length) return <p className="text-xs text-[var(--ink-soft)]">{trK("Gerade wartet niemand.")}</p>;
  return (
    <ol className="flex max-h-96 flex-col divide-y divide-[var(--line)] overflow-y-auto text-sm" aria-label={trK("Warteliste")}>
      {data.map((w, i) => (
        <li key={w.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2">
          <span className="w-6 text-right text-[var(--ink-soft)] tabular-nums" aria-label={trK("Platz {0}", i + 1)}>
            {i + 1}.
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate font-medium">{w.title}</span>
            <span className="block truncate text-xs text-[var(--ink-soft)]">
              {w.who && w.who !== w.title ? `${w.who} · ` : ''}
              {w.number} · {new Date(w.at).toLocaleString(uiRegion(), { dateStyle: 'medium', timeStyle: 'short' })}
            </span>
          </span>
          <span className="flex flex-wrap items-center gap-1">
            {isMail(w.contact) && (
              <a
                className="inline-flex min-h-11 items-center gap-1 rounded-lg px-2.5 font-medium hover:bg-black/5 sm:min-h-9 dark:hover:bg-white/5"
                href={`mailto:${encodeURIComponent(w.contact)}?subject=${encodeURIComponent(`${title} – ${w.number}`)}`}
              >
                <Mail size={14} aria-hidden /> {trK("Schreiben")}
              </a>
            )}
            <Button size="sm" variant="ghost" onClick={() => navigate(`/b/${boardId}?card=${w.cardId}`)}>
              <ArrowUpRight size={14} /> {trK("Karte")}
            </Button>
            <Button
              size="sm"
              disabled={busy !== null}
              onClick={async () => {
                setBusy(w.id);
                if (await promote(formId, w.id)) {
                  await refetch();
                  onChange();
                }
                setBusy(null);
              }}
            >
              {trK("Nachrücken lassen")}
            </Button>
          </span>
        </li>
      ))}
    </ol>
  );
}

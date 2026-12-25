import { trK, uiRegion } from '../../locale';
import { useMemo, useState, type ReactNode } from 'react';
import { Section, SectionAction } from './Section';
import { AlertTriangle, CheckCircle2, Link2, Plus, X } from 'lucide-react';
import { dependencyConflicts, formatDue, openBlockers, waitingFor, type BoardSnapshot, type CardSummary } from '@kaba/shared';
import { api } from '../../lib/api';
import { upsertCards } from '../../lib/board';
import { useQueryClient } from '@tanstack/react-query';
import { openCard } from '../../lib/cardNav';
import { toast } from '../../lib/toast';
import { cx } from '../ui/ui';

const fmtDay = (d: string) => new Intl.DateTimeFormat(uiRegion(), { day: 'numeric', month: 'short' }).format(new Date(`${d}T12:00:00`));

function CardChip({ c, onRemove, conflict }: { c: CardSummary; onRemove?: () => void; conflict?: string }) {
  return (
    <li className={cx('flex min-h-11 items-center gap-2 rounded-lg border px-2.5 text-sm', conflict ? 'border-amber-400 bg-amber-50 dark:bg-amber-950/40' : 'border-[var(--line)]')}>
      {c.completedAt ? <CheckCircle2 size={16} className="shrink-0 text-emerald-600" aria-label={trK("erledigt")} /> : <Link2 size={16} className="shrink-0 text-[var(--ink-soft)]" aria-hidden />}
      <button type="button" className={cx('min-w-0 flex-1 truncate text-left hover:underline', c.completedAt && 'text-[var(--ink-soft)] line-through')} onClick={() => openCard(c.id)}>
        {c.title}
      </button>
      {c.dueAt && <span className="shrink-0 text-xs text-[var(--ink-soft)]">{formatDue(c.dueAt, c.dueHasTime)}</span>}
      {conflict && <AlertTriangle size={15} className="shrink-0 text-amber-600" aria-label={conflict} />}
      {onRemove && (
        <button type="button" aria-label={trK("Abhängigkeit zu „{0}“ entfernen", c.title)} onClick={onRemove} className="inline-flex size-9 shrink-0 items-center justify-center rounded-md text-[var(--ink-soft)] hover:text-rose-600">
          <X size={15} />
        </button>
      )}
    </li>
  );
}

/**
 * Abschnitt „Abhängigkeiten und Blockierung“: „Wartet auf …“ und „Darauf warten …“; `children`
 * (die manuelle Blockierung) steht darunter – fachlich getrennt, im selben Abschnitt.
 */
export function Dependencies({
  cardId,
  snapshot,
  canEdit,
  id,
  children,
}: {
  cardId: string;
  snapshot: BoardSnapshot;
  canEdit: boolean;
  id?: string;
  children?: ReactNode;
}) {
  const qc = useQueryClient();
  const [adding, setAdding] = useState(false);
  const [q, setQ] = useState('');
  const byId = useMemo(() => new Map(snapshot.cards.map((c) => [c.id, c])), [snapshot.cards]);
  const card = byId.get(cardId);
  const conflicts = useMemo(() => dependencyConflicts(snapshot.cards).filter((x) => x.cardId === cardId), [snapshot.cards, cardId]);
  if (!card) return null;
  const blockers = card.dependsOn.map((id) => byId.get(id)).filter((c): c is CardSummary => !!c);
  const dependents = waitingFor(cardId, snapshot.cards);
  const open = openBlockers(card, byId);

  const save = async (ids: string[]) => {
    try {
      const r = await api.put<CardSummary>(`/api/cards/${cardId}/dependencies`, { ids });
      upsertCards(qc, snapshot.board.id, [r]);
    } catch (err) {
      toast.error((err as Error).message);
    }
  };
  const candidates = snapshot.cards
    .filter((c) => c.id !== cardId && !card.dependsOn.includes(c.id) && (!q.trim() || c.title.toLowerCase().includes(q.trim().toLowerCase())))
    .slice(0, 8);

  const empty = !blockers.length && !dependents.length;
  return (
    <Section
      id={id}
      title={trK("Abhängigkeiten und Blockierung")}
      aside={
        canEdit && !adding ? (
          <SectionAction onClick={() => setAdding(true)}>
            <Plus size={15} aria-hidden /> {trK("Wartet auf …")}
          </SectionAction>
        ) : undefined
      }
    >
      {empty && !adding && <p className="text-sm text-[var(--ink-soft)]">{trK("Diese Karte wartet auf keine andere Karte.")}</p>}
      {open.length > 0 && (
        <p className="text-xs text-[var(--ink-soft)]">{trK("Wartet noch auf")} {open.length === 1 ? trK("1 offene Karte") : trK("{0} offene Karten", open.length)}.</p>
      )}
      {!!card.archivedBlockers && (
        <p role="status" className="rounded-lg bg-amber-50 p-2.5 text-sm text-amber-900 dark:bg-amber-950/50 dark:text-amber-100">
          {card.archivedBlockers === 1 ? trK("Ein Vorgänger ist archiviert, aber nicht erledigt.") : trK("{0} Vorgänger sind archiviert, aber nicht erledigt.", card.archivedBlockers)} {trK("Die Abhängigkeit bleibt offen, bis er erledigt oder die Abhängigkeit aufgehoben wird.")}
          {canEdit && (
            <button
              type="button"
              className="ml-1 font-semibold underline"
              onClick={() => {
                if (!window.confirm(trK("Abhängigkeit zu archivierten Vorgängern aufheben? Sind danach alle Vorgänger erledigt, gilt die Karte als startbereit und eine Übergabe kann gemeldet werden."))) return;
                void save(card.dependsOn.filter((x) => byId.has(x)));
              }}
            >
              {trK("Aufheben")}
            </button>
          )}
        </p>
      )}
      {conflicts.map((x) => (
        <p key={x.blockerId} role="status" className="flex items-start gap-2 rounded-lg bg-amber-50 p-2.5 text-sm text-amber-900 dark:bg-amber-950/50 dark:text-amber-100">
          <AlertTriangle size={16} className="mt-0.5 shrink-0" />
          {trK("Terminkonflikt: „")}{byId.get(x.blockerId)?.title}{trK("“ soll erst am")} {fmtDay(x.blockerEnd)} {trK("fertig sein, diese Karte beginnt schon am")} {fmtDay(x.start)}.
        </p>
      ))}
      {blockers.length > 0 && (
        <ul className="flex flex-col gap-1.5" aria-label={trK("Wartet auf")}>
          {blockers.map((b) => (
            <CardChip
              key={b.id}
              c={b}
              conflict={conflicts.some((x) => x.blockerId === b.id) ? trK("Terminkonflikt") : undefined}
              onRemove={canEdit ? () => void save(card.dependsOn.filter((x) => x !== b.id)) : undefined}
            />
          ))}
        </ul>
      )}
      {adding && (
        <div className="flex flex-col gap-1.5 rounded-xl border border-[var(--line)] p-2">
          <input
            autoFocus
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => e.key === 'Escape' && setAdding(false)}
            placeholder={trK("Karte suchen …")}
            aria-label={trK("Karte suchen, auf die diese Karte wartet")}
            className="min-h-11 rounded-lg border border-[var(--line)] bg-[var(--panel)] px-3 text-base sm:min-h-10 sm:text-sm"
          />
          <ul className="flex flex-col">
            {candidates.map((c) => (
              <li key={c.id}>
                <button
                  type="button"
                  onClick={async () => {
                    await save([...card.dependsOn, c.id]);
                    setQ('');
                    setAdding(false);
                  }}
                  className="flex min-h-11 w-full items-center gap-2 rounded-md px-2 text-left text-sm hover:bg-black/5 dark:hover:bg-white/5"
                >
                  <span className="min-w-0 flex-1 truncate">{c.title}</span>
                  <span className="shrink-0 text-xs text-[var(--ink-soft)]">{snapshot.columns.find((col) => col.id === c.columnId)?.title}</span>
                </button>
              </li>
            ))}
            {!candidates.length && <li className="px-2 py-2 text-sm text-[var(--ink-soft)]">{trK("Keine passende Karte.")}</li>}
          </ul>
          <button type="button" onClick={() => setAdding(false)} className="min-h-9 self-end px-2 text-sm text-[var(--ink-soft)]">
            {trK("Fertig")}
          </button>
        </div>
      )}
      {dependents.length > 0 && (
        <>
          <p className="mt-1 text-xs font-medium text-[var(--ink-soft)]">{trK("Darauf warten:")}</p>
          <ul className="flex flex-col gap-1.5" aria-label={trK("Darauf warten")}>
            {dependents.map((d) => (
              <CardChip key={d.id} c={d} />
            ))}
          </ul>
        </>
      )}
      {children && <div className="flex flex-col gap-2 border-t border-[var(--line)] pt-3">{children}</div>}
    </Section>
  );
}

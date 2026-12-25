import { trK } from '../../locale';
/*
 * 0.89 (K2): Abschnitt „Zusammenhänge“ – beschreibende Beziehungen zu anderen Karten dieses Boards.
 * Gehört zusammen mit / Ist Grundlage für / Liefert Ergebnis für (und die Rückrichtungen). Keine Sperre, kein
 * Statuswechsel; echte Voraussetzungen bleiben „Wartet auf …“ unter Abhängigkeiten. Nur mit Verbindung.
 */
import { useCallback, useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Plus, Shapes, X } from 'lucide-react';
import { relationFromView, relationView, RELATION_VIEW_HELP, RELATION_VIEW_TEXT, RELATION_VIEWS, type BoardSnapshot, type CardRelation, type RelationView } from '@kaba/shared';
import { api } from '../../lib/api';
import { boardKey } from '../../lib/board';
import { openCard } from '../../lib/cardNav';
import { toast } from '../../lib/toast';
import { inputCls } from '../ui/FormField';
import { Button, cx } from '../ui/ui';
import { Section, SectionAction } from './Section';

/** Beziehungen einer Karte aus dem Board-Stand, nach Sicht gruppiert */
export function useCardRelations(snapshot: BoardSnapshot, cardId: string) {
  return useMemo(() => {
    const live = new Map(snapshot.cards.map((c) => [c.id, c]));
    const archived = new Map((snapshot.relationCards ?? []).map((c) => [c.id, c.title]));
    return (snapshot.relations ?? []).flatMap((r) => {
      const v = relationView(r, cardId);
      if (!v) return [];
      const other = live.get(v.otherId);
      return [{ rel: r, view: v.view, otherId: v.otherId, title: other?.title ?? archived.get(v.otherId) ?? trK("Karte"), archived: !other, done: !!other?.completedAt }];
    });
  }, [snapshot.relations, snapshot.relationCards, snapshot.cards, cardId]);
}

export function Relations({ id, cardId, snapshot, canEdit }: { id?: string; cardId: string; snapshot: BoardSnapshot; canEdit: boolean }) {
  const qc = useQueryClient();
  const items = useCardRelations(snapshot, cardId);
  const [adding, setAdding] = useState(false);
  const [view, setView] = useState<RelationView>('related');
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState(false);
  const boardId = snapshot.board.id;
  // Escape in der Auswahl schließt nur die Auswahl (die Kartendetails melden es über „kaba-escape“)
  const escRef = useCallback((el: HTMLDivElement | null) => el?.addEventListener('kaba-escape', () => setAdding(false)), []);
  const taken = new Set(items.map((x) => x.otherId));
  const hits = snapshot.cards.filter((c) => c.id !== cardId && !taken.has(c.id) && (!q.trim() || c.title.toLowerCase().includes(q.trim().toLowerCase()))).slice(0, 8);
  const patchSnap = (fn: (rels: CardRelation[]) => CardRelation[]) => qc.setQueryData<BoardSnapshot>(boardKey(boardId), (s) => (s ? { ...s, relations: fn(s.relations ?? []) } : s));
  const online = () => {
    if (navigator.onLine) return true;
    toast.error(trK("Zusammenhänge lassen sich nur mit Verbindung ändern."));
    return false;
  };
  const add = async (otherId: string) => {
    if (!online()) return;
    setBusy(true);
    try {
      const r = await api.post<CardRelation>(`/api/boards/${boardId}/relations`, relationFromView(view, cardId, otherId));
      patchSnap((rels) => [...rels.filter((x) => x.id !== r.id), r]);
      setAdding(false);
      setQ('');
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const remove = async (r: CardRelation, title: string) => {
    if (!online()) return;
    try {
      await api.del(`/api/relations/${r.id}`);
      patchSnap((rels) => rels.filter((x) => x.id !== r.id));
      toast.info(trK("Zusammenhang mit „{0}“ gelöst – beide Karten bleiben.", title));
    } catch (e) {
      toast.error((e as Error).message);
    }
  };
  if (!items.length && !canEdit) return null;
  return (
    <Section
      id={id}
      title={trK("Zusammenhänge")}
      aside={
        canEdit && !adding ? (
          <SectionAction onClick={() => setAdding(true)}>
            <Plus size={15} aria-hidden /> {trK("Zusammenhang …")}
          </SectionAction>
        ) : undefined
      }
    >
      {!items.length && !adding && <p className="text-sm text-[var(--ink-soft)]">{trK("Keine beschreibenden Bezüge zu anderen Karten. Sie sperren nichts – echte Voraussetzungen stehen unter „Wartet auf …“.")}</p>}
      {RELATION_VIEWS.filter((v) => items.some((x) => x.view === v)).map((v) => (
        <div key={v}>
          <h4 className="text-xs font-semibold text-[var(--ink-soft)]">{RELATION_VIEW_TEXT[v]}</h4>
          <ul className="mt-1 flex flex-col gap-1.5">
            {items
              .filter((x) => x.view === v)
              .map((x) => (
                <li key={x.rel.id} className="flex min-h-11 items-center gap-2 rounded-lg border border-[var(--line)] px-2.5 text-sm">
                  {x.done ? <CheckCircle2 size={16} className="shrink-0 text-emerald-600" aria-label={trK("erledigt")} /> : <Shapes size={16} className="shrink-0 text-[var(--ink-soft)]" aria-hidden />}
                  {x.archived ? (
                    <span className="min-w-0 flex-1 truncate text-[var(--ink-soft)]">
                      {x.title} <span className="rounded bg-black/5 px-1 text-xs dark:bg-white/10">{trK("archiviert")}</span>
                    </span>
                  ) : (
                    <button type="button" className={cx('min-w-0 flex-1 truncate text-left hover:underline', x.done && 'text-[var(--ink-soft)]')} onClick={() => openCard(x.otherId)}>
                      {x.title}
                    </button>
                  )}
                  {canEdit && (
                    <button
                      type="button"
                      aria-label={trK("Zusammenhang „{0} {1}“ lösen", RELATION_VIEW_TEXT[v], x.title)}
                      onClick={() => void remove(x.rel, x.title)}
                      className="inline-flex size-9 shrink-0 items-center justify-center rounded-md text-[var(--ink-soft)] hover:text-rose-600"
                    >
                      <X size={15} />
                    </button>
                  )}
                </li>
              ))}
          </ul>
        </div>
      ))}
      {adding && (
        <div className="flex flex-col gap-2 rounded-lg bg-[var(--column)] p-2" data-keep-escape ref={escRef}>
          <label className="flex flex-col gap-1 text-sm" htmlFor={`rel-view-${cardId}`}>
            <span className="font-medium">{trK("Diese Karte …")}</span>
            <select id={`rel-view-${cardId}`} className={inputCls} value={view} onChange={(e) => setView(e.target.value as RelationView)}>
              {RELATION_VIEWS.map((v) => (
                <option key={v} value={v}>
                  {RELATION_VIEW_TEXT[v].toLowerCase()} …
                </option>
              ))}
            </select>
          </label>
          <p className="text-xs text-[var(--ink-soft)]">{RELATION_VIEW_HELP[view]}</p>
          <input autoFocus aria-label={trK("Karte suchen")} className={inputCls} placeholder={trK("Karte suchen …")} value={q} onChange={(e) => setQ(e.target.value)} />
          <ul className="flex flex-col">
            {hits.map((c) => (
              <li key={c.id}>
                <button type="button" disabled={busy} className="min-h-11 w-full rounded-md px-2 text-left text-sm hover:bg-black/5 sm:min-h-9 dark:hover:bg-white/10" onClick={() => void add(c.id)}>
                  {c.title}
                </button>
              </li>
            ))}
            {!hits.length && <li className="px-2 py-1 text-sm text-[var(--ink-soft)]">{trK("Keine passende Karte (eine Karte kann nur einen Zusammenhang mit dieser haben).")}</li>}
          </ul>
          <Button type="button" size="sm" variant="ghost" className="self-start" onClick={() => setAdding(false)}>
            {trK("Abbrechen")}
          </Button>
        </div>
      )}
    </Section>
  );
}

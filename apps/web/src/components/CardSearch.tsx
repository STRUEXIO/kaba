import { trK } from '../locale';
import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Archive, RotateCcw, Search } from 'lucide-react';
import { formatDue, type CardSearchItem, type CardSearchResult, type CardSummary } from '@kaba/shared';
import { api } from '../lib/api';
import { boardKey, cardKey, queryClient, upsertCards } from '../lib/board';
import { navigate, setQuery, useLocation } from '../lib/router';
import { toast } from '../lib/toast';
import { Button } from './ui/ui';

const PAGE = 30;

/** One result list for the global search and the board/global card archive. */
export function CardSearch({ archive = false, boardId, onOpen }: { archive?: boolean; boardId?: string; onOpen?: (item: CardSearchItem) => void }) {
  const { query } = useLocation();
  const [localTerm, setLocalTerm] = useState('');
  const term = boardId ? localTerm : query.get('q') ?? '';
  const [readyTerm, setReadyTerm] = useState(term.trim());
  const includeArchived = !archive && query.get('mitArchiv') === '1';
  const [offset, setOffset] = useState(0);
  const [restoring, setRestoring] = useState<string | null>(null);
  useEffect(() => {
    const timer = setTimeout(() => { setReadyTerm(term.trim()); setOffset(0); }, 250);
    return () => clearTimeout(timer);
  }, [term]);
  const state = archive ? 'archived' : includeArchived ? 'all' : 'active';
  const params = new URLSearchParams({ q: readyTerm, state, offset: String(offset), limit: String(PAGE), ...(boardId ? { boardId } : {}) });
  const results = useQuery({
    queryKey: ['card-search', boardId ?? null, state, readyTerm, offset],
    queryFn: () => api.get<CardSearchResult>(`/api/search/cards?${params}`),
    enabled: archive || !!readyTerm,
    staleTime: 0,
  });
  useEffect(() => {
    if (results.data && offset > 0 && offset >= results.data.total) {
      setOffset(Math.max(0, Math.ceil(results.data.total / PAGE) - 1) * PAGE);
    }
  }, [results.data, offset]);
  const open = (item: CardSearchItem) => onOpen ? onOpen(item) : navigate(`/b/${item.boardId}?card=${item.id}`);
  const restore = async (item: CardSearchItem) => {
    setRestoring(item.id);
    try {
      const restored = await api.post<CardSummary>(`/api/cards/${item.id}/restore`);
      upsertCards(queryClient, item.boardId, [restored]);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['card-search'] }),
        queryClient.invalidateQueries({ queryKey: boardKey(item.boardId) }),
        queryClient.invalidateQueries({ queryKey: cardKey(item.id) }),
        queryClient.invalidateQueries({ queryKey: ['my-cards'] }),
      ]);
      if (archive && results.data?.items.length === 1 && offset > 0) setOffset(Math.max(0, offset - PAGE));
      toast.info(`„${item.title}“ wiederhergestellt.`, { label: trK("Öffnen"), run: () => open(item) });
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setRestoring(null);
    }
  };

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <label className="relative block">
        <span className="sr-only">{archive ? trK("Archivierte Karten suchen") : trK("Karten durchsuchen")}</span>
        <Search size={18} aria-hidden className="pointer-events-none absolute top-3.5 left-3 text-[var(--ink-soft)]" />
        <input type="search" value={term} maxLength={200}
          onChange={(e) => boardId ? setLocalTerm(e.target.value) : setQuery({ q: e.target.value || null }, { replace: true })}
          placeholder={archive ? trK("Archivierte Karten suchen …") : trK("Karten in allen Boards suchen …")}
          className="min-h-11 w-full rounded-xl border border-[var(--line)] bg-[var(--panel)] pr-3 pl-10 text-base outline-none focus:border-accent" />
      </label>
      <p className="text-sm text-[var(--ink-soft)]">{trK("Durchsucht Titel, Labels, Beschreibungen, Kommentare und Checklisten. Mehrere Wörter müssen alle vorkommen.")}</p>
      {!archive && (
        <label className="flex min-h-11 items-center gap-2 text-sm">
          <input type="checkbox" checked={includeArchived} className="size-5 accent-[var(--color-accent)]"
            onChange={(e) => { setOffset(0); setQuery({ mitArchiv: e.target.checked ? '1' : null }, { replace: true }); }} />
          {trK("Archivierte Karten und Boards einbeziehen")}
        </label>
      )}
      <div role="status" aria-live="polite" className="text-sm text-[var(--ink-soft)]">
        {!archive && !term.trim() ? trK("Gib einen Suchbegriff ein.") : results.isPending || term.trim() !== readyTerm ? trK("Suche …") : results.data ? trK("{0} {1} gefunden", results.data.total, results.data.total === 1 ? trK("Karte") : trK("Karten")) : null}
      </div>
      {results.isError && <div role="alert" className="flex flex-wrap items-center gap-2 text-sm"><p>{trK("Die Karten konnten nicht geladen werden:")} {results.error.message}</p><Button onClick={() => void results.refetch()}>{trK("Erneut versuchen")}</Button></div>}
      {(archive || !!readyTerm) && term.trim() === readyTerm && results.data && (
        <>
          {results.data.items.length === 0 && <p className="rounded-xl border border-dashed border-[var(--line)] p-6 text-sm">{archive ? trK("Keine archivierten Karten gefunden.") : trK("Keine passenden Karten gefunden.")}</p>}
          <ul className="flex flex-col divide-y divide-[var(--line)] rounded-xl border border-[var(--line)] bg-[var(--panel)]">
            {results.data.items.map((item) => (
              <li key={item.id} className="flex min-w-0 flex-wrap items-center gap-2 p-3">
                <a href={`/b/${item.boardId}?card=${item.id}`} onClick={(e) => { if (!e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) { e.preventDefault(); open(item); } }}
                  className="min-w-0 flex-1 basis-40 rounded-md p-1 hover:bg-black/5 dark:hover:bg-white/5">
                  <span className="block break-words font-medium">{item.title}</span>
                  <span className="block break-words text-xs text-[var(--ink-soft)]">{item.boardTitle} · {item.columnTitle}</span>
                  <span className="mt-1 flex flex-wrap items-center gap-2 text-xs text-[var(--ink-soft)]">
                    {item.archivedAt && <span className="inline-flex items-center gap-1"><Archive size={12} aria-hidden />{trK("Archiviert")}</span>}
                    {item.boardArchived && <span>{trK("Board archiviert")}</span>}
                    {item.completedAt && <span>{trK("Erledigt")}</span>}
                    {item.dueAt && <span>{trK("Frist:")} {formatDue(item.dueAt, item.dueHasTime)}</span>}
                  </span>
                </a>
                {item.archivedAt && (
                  <div className="flex flex-col items-start gap-1">
                    {item.canRestore ? <Button disabled={restoring !== null} onClick={() => void restore(item)} aria-label={trK("„{0}“ wiederherstellen", item.title)}><RotateCcw size={15} aria-hidden />{restoring === item.id ? trK("Wird wiederhergestellt …") : trK("Wiederherstellen")}</Button>
                      : <span className="max-w-56 text-xs text-[var(--ink-soft)]">{item.boardArchived ? trK("Zuerst das Board im Archiv wiederherstellen.") : trK("Zum Wiederherstellen fehlen dir die Bearbeitungsrechte für diese Karte.")}</span>}
                  </div>
                )}
              </li>
            ))}
          </ul>
          {(offset > 0 || results.data.hasMore) && <div className="flex flex-wrap items-center justify-between gap-2">
            <Button disabled={offset === 0 || results.isFetching} onClick={() => setOffset(Math.max(0, offset - PAGE))}>{trK("Zurück")}</Button>
            <span className="text-sm">{offset + 1}–{offset + results.data.items.length} {trK("von")} {results.data.total}</span>
            <Button disabled={!results.data.hasMore || results.isFetching} onClick={() => setOffset(offset + PAGE)}>{trK("Weiter")}</Button>
          </div>}
        </>
      )}
    </div>
  );
}

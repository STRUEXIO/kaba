import { trK, uiRegion } from '../../locale';
import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { planLocal, type PlanTask } from '@kaba/shared';
import { api, usePlannerUser, usePlannerDrafts } from '../planning/bridge';
import { BlockEditor, type Editor } from '../planning/PlanningView';
import { p } from '../planning/labels';
import { Section, SectionAction } from './Section';

export default function PersonalPlanning({ cardId, version }: { cardId: string; version: number }) {
  const userId = usePlannerUser(), cache = useQueryClient();
  const [editor, setEditor] = useState<Editor | null>(null);
  const [history, setHistory] = useState(false);
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const drafts = usePlannerDrafts().filter(d => d.body.taskId === cardId);
  const query = useQuery({
    queryKey: ['planning', userId, 'task', cardId],
    queryFn: () => api.get<PlanTask>(`/api/me/planning/tasks/${cardId}?${new URLSearchParams({ zone })}`),
    enabled: !!userId, refetchInterval: 30000, gcTime: 0, staleTime: 0,
  });
  useEffect(() => {
    if (userId) void cache.invalidateQueries({ queryKey: ['planning', userId, 'task', cardId] });
  }, [cache, userId, cardId, version]);
  const data = query.data;
  const blocks = data?.blocks.filter(b => history || (b.state === 'planned' && Date.parse(b.end) > Date.now())) ?? [];
  const label = (iso: string) => new Date(iso).toLocaleString(uiRegion(), {
    timeZone: data?.zone ?? zone, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit',
  });
  return <Section title={trK("Meine eingeplante Zeit")} aside={data?.task.active && !editor
    ? <SectionAction onClick={() => setEditor({ task: data.task })}>{trK("+ Einplanen")}</SectionAction> : undefined}>
    <p className="text-xs text-[var(--ink-soft)]">{trK("Nur für dich sichtbar. Dieselbe Arbeitszeit wie im Tagesplan; Start und Frist der Aufgabe bleiben unverändert.")}</p>
    {query.isPending && <p role="status">{trK("Arbeitszeit wird geladen …")}</p>}
    {query.isError && <p role="alert">{trK("Die Arbeitszeit konnte nicht aktualisiert werden.")} <button type="button" className="underline" onClick={() => void query.refetch()}>{trK("Erneut versuchen")}</button></p>}
    {!!drafts.length && <p role="status">{drafts.length} {trK("Änderung(en) noch nicht bestätigt. Du findest sie in der Tagesplanung unter den Entwürfen.")}</p>}
    {data && !blocks.length && <p>{history ? trK("Noch keine Arbeitszeit eingeplant.") : trK("Keine bevorstehende Arbeitszeit eingeplant.")}</p>}
    {!!blocks.length && <ul className="space-y-2">
      {blocks.map(b => <li key={b.id}>
        <button type="button" disabled={!!editor} onClick={() => setEditor({ block: b, task: data!.task })}
          className="w-full min-w-0 rounded-lg border border-[var(--line)] p-3 text-left hover:bg-black/5 dark:hover:bg-white/5 disabled:opacity-50">
          <span className="block break-words">{label(b.start)} – {planLocal(b.start, data!.zone).day === planLocal(b.end, data!.zone).day ? planLocal(b.end, data!.zone).time : label(b.end)}</span>
          <span className="text-xs text-[var(--ink-soft)]">{p(b.state)} · {Math.round((Date.parse(b.end) - Date.parse(b.start)) / 60000)} {trK("Min. · Bearbeiten")}</span>
          {b.reason && <span className="block text-xs">{b.reason}</span>}
        </button>
      </li>)}
    </ul>}
    {data && <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--ink-soft)]">
      <span>{trK("Zeiten in")} {data.zone}</span>
      {(history || blocks.length < data.blocks.length) && <button type="button" className="min-h-11 px-2 underline" onClick={() => setHistory(!history)}>{history ? trK("Nur bevorstehende Arbeitszeit") : trK("Auch vergangene und entfallene anzeigen")}</button>}
      {data.hasMore && <span>{trK("Die ersten 100 Blöcke werden angezeigt. Weitere findest du im Tagesplan.")}</span>}
    </div>}
    {data && editor && <BlockEditor embedded key={editor.block?.id ?? 'new'}
      data={{ zone: data.zone, candidates: [data.task] }} initial={editor}
      day={planLocal(Date.now(), data.zone).day} onClose={() => setEditor(null)}
      onSaved={() => void cache.invalidateQueries({ queryKey: ['planning', userId] })} />}
  </Section>;
}

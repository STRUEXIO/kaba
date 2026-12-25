import { trK } from '../../locale';
import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, Check, MoreHorizontal, Pencil, Plus, Trash2, X } from 'lucide-react';
import { byPosition, keysBetween, type CardDetail, type CardSummary } from '@kaba/shared';
import { api } from '../../lib/api';
import { boardKey, cardKey, newUuid, sendOrQueue, upsertCards, useCardAction } from '../../lib/board';
import { Button, cx, DropdownContent, DropdownItem, DropdownMenu, DropdownTrigger, IconButton } from '../ui/ui';
import { Section } from './Section';

const inputCls = 'min-h-11 w-full rounded-lg border border-[var(--line)] bg-[var(--panel)] px-2.5 text-base outline-none focus:border-accent sm:text-sm';

export function Checklist({ card, canEdit, boardId, onChange }: { card: CardDetail; canEdit: boolean; boardId: string; onChange: () => void }) {
  const action = useCardAction(boardId, card.id);
  const qc = useQueryClient();
  const [text, setText] = useState('');
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<{ id: string; text: string; expectedText: string } | null>(null);
  const editForm = useRef<HTMLFormElement>(null);
  useEffect(() => {
    const form = editForm.current;
    const cancel = () => setEditing(null);
    form?.addEventListener('kaba-escape', cancel);
    return () => form?.removeEventListener('kaba-escape', cancel);
  }, [editing?.id]);
  const items = [...card.checklist].sort(byPosition);
  const done = items.filter((i) => i.done).length;
  const total = items.length;
  const setItems = (fn: (items: CardDetail['checklist']) => CardDetail['checklist']) => {
    qc.setQueryData<CardDetail>(cardKey(card.id), (d) => d ? { ...d, checklist: fn(d.checklist) } : d);
    const detail = qc.getQueryData<CardDetail>(cardKey(card.id));
    const summary = qc.getQueryData<{ cards: CardSummary[] }>(boardKey(boardId))?.cards.find((c) => c.id === card.id);
    if (detail && summary) upsertCards(qc, boardId, [{ ...summary, checklistTotal: detail.checklist.length, checklistDone: detail.checklist.filter((i) => i.done).length }]);
  };
  const run = async (fn: () => Promise<unknown>, op: Parameters<typeof sendOrQueue>[2], what: string): Promise<boolean> => {
    try {
      await action.mutateAsync(async () => {
        if (!(await sendOrQueue(card.id, fn, op, what))) onChange();
      });
      return true;
    } catch {
      // Reload the actual checklist too, so a failed optimistic edit never looks saved.
      void qc.invalidateQueries({ queryKey: cardKey(card.id) });
      return false;
    }
  };
  const move = (itemId: string, direction: -1 | 1) => {
    const index = items.findIndex((i) => i.id === itemId);
    const to = index + direction;
    if (index < 0 || to < 0 || to >= items.length) return;
    const next = [...items];
    const [item] = next.splice(index, 1);
    next.splice(to, 0, item!);
    const beforeId = next[to - 1]?.id ?? null;
    const afterId = next[to + 1]?.id ?? null;
    const positions = keysBetween(null, null, next.length);
    setItems(() => next.map((i, n) => ({ ...i, position: positions[n]! })));
    void run(() => api.post(`/api/checklist/${itemId}/move`, { beforeId, afterId }),
      { kind: 'checkMove', boardId, cardId: card.id, itemId, beforeId, afterId }, trK("„{0}“ verschoben", item!.text));
  };
  const saveEdit = async () => {
    if (!editing || !editing.text.trim()) return;
    const value = editing.text.trim();
    if (value === editing.expectedText) { setEditing(null); return; }
    setItems((list) => list.map((i) => i.id === editing.id ? { ...i, text: value } : i));
    const ok = await run(() => api.patch(`/api/checklist/${editing.id}`, { text: value, expectedText: editing.expectedText }),
      { kind: 'checkEdit', boardId, cardId: card.id, itemId: editing.id, text: value, expectedText: editing.expectedText }, trK("Checklistenpunkt in „{0}“ umbenannt", value));
    if (ok) setEditing(null);
  };

  if (!canEdit && total === 0) return null;
  return (
    <Section id="kd-checkliste" title={trK("Checkliste")} aside={total > 0 ? <span className="px-2 text-sm text-[var(--ink-soft)] tabular-nums" aria-label={trK("{0} von {1} erledigt", done, total)}>{done}/{total}</span> : undefined}>
      {total > 0 && <div className="h-1 overflow-hidden rounded-full bg-black/5 dark:bg-white/10" aria-hidden><div className="h-full rounded-full bg-emerald-500/80 transition-all" style={{ width: `${done / total * 100}%` }} /></div>}
      {canEdit && total === 0 && !adding && <Button variant="ghost" onClick={() => setAdding(true)}><Plus size={16} aria-hidden />{trK("Ersten Punkt hinzufügen")}</Button>}
      <ul className="flex flex-col">
        {items.map((item, index) => (
          <li key={item.id} className="flex min-h-11 min-w-0 items-center gap-2.5">
            <input type="checkbox" checked={item.done} disabled={!canEdit || action.isPending} aria-label={item.text}
              onChange={(e) => {
                const next = e.target.checked;
                setItems((list) => list.map((i) => i.id === item.id ? { ...i, done: next } : i));
                void run(() => api.patch(`/api/checklist/${item.id}`, { done: next }), { kind: 'checkSet', boardId, cardId: card.id, itemId: item.id, done: next }, `„${item.text}“ ${next ? trK("abgehakt") : trK("wieder offen")}`);
              }} className="size-5 shrink-0 accent-[var(--color-accent)]" />
            {canEdit && editing?.id === item.id ? (
              <form ref={editForm} data-keep-escape className="flex min-w-0 flex-1 flex-wrap items-center gap-1 py-1"
                onSubmit={(e) => { e.preventDefault(); void saveEdit(); }}
                onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setEditing(null); } }}>
                <input autoFocus aria-label={trK("Checklistenpunkt bearbeiten")} value={editing.text} maxLength={500} disabled={action.isPending}
                  onChange={(e) => setEditing({ ...editing, text: e.target.value })} className={cx(inputCls, 'min-w-24 flex-1')} />
                <IconButton type="submit" label={trK("Änderung speichern")} disabled={action.isPending || !editing.text.trim()}><Check size={17} /></IconButton>
                <IconButton type="button" label={trK("Bearbeiten abbrechen")} disabled={action.isPending} onClick={() => setEditing(null)}><X size={17} /></IconButton>
              </form>
            ) : <span className={cx('min-w-0 flex-1 break-words text-sm', item.done && 'text-[var(--ink-soft)] line-through')}>{item.text}</span>}
            {canEdit && editing?.id !== item.id && <DropdownMenu>
              <DropdownTrigger asChild><IconButton label={trK("Aktionen für „{0}“", item.text)} disabled={action.isPending}><MoreHorizontal size={17} /></IconButton></DropdownTrigger>
              <DropdownContent>
                <DropdownItem icon={<Pencil size={16} />} onSelect={() => setEditing({ id: item.id, text: item.text, expectedText: item.text })}>{trK("Bearbeiten")}</DropdownItem>
                <DropdownItem disabled={index === 0} icon={<ArrowUp size={16} />} onSelect={() => move(item.id, -1)}>{trK("Nach oben")}</DropdownItem>
                <DropdownItem disabled={index === total - 1} icon={<ArrowDown size={16} />} onSelect={() => move(item.id, 1)}>{trK("Nach unten")}</DropdownItem>
                <DropdownItem icon={<Trash2 size={16} />} onSelect={() => {
                  setItems((list) => list.filter((i) => i.id !== item.id));
                  void run(() => api.del(`/api/checklist/${item.id}`), { kind: 'checkDel', boardId, cardId: card.id, itemId: item.id }, trK("„{0}“ gelöscht", item.text));
                }}>{trK("Entfernen")}</DropdownItem>
              </DropdownContent>
            </DropdownMenu>}
          </li>
        ))}
      </ul>
      {canEdit && (total > 0 || adding) && <form className="flex gap-2" onSubmit={async (e) => {
        e.preventDefault();
        const value = text.trim();
        if (!value) return;
        const itemId = newUuid();
        const positions = keysBetween(null, null, items.length + 1);
        setItems((list) => [...[...list].sort(byPosition), { id: itemId, cardId: card.id, text: value, done: false, position: '' }].map((i, n) => ({ ...i, position: positions[n]! })));
        if (await run(() => api.post(`/api/cards/${card.id}/checklist`, { id: itemId, text: value }), { kind: 'checkAdd', boardId, cardId: card.id, itemId, text: value }, trK("Punkt „{0}“ hinzugefügt", value))) setText('');
      }}>
        <input className={inputCls} placeholder={trK("Neuer Punkt …")} aria-label={trK("Neuer Punkt")} maxLength={500} autoFocus={adding && total === 0} value={text} disabled={action.isPending}
          onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === 'Escape' && total === 0 && !text) { e.stopPropagation(); setAdding(false); } }} />
        <Button type="submit" aria-label={trK("Punkt hinzufügen")} disabled={action.isPending || !text.trim()}><Plus size={16} /></Button>
      </form>}
    </Section>
  );
}

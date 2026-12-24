/*
 * 0.107: Durch die geöffneten Karten blättern. Die Reihenfolge ist die der Ansicht dahinter (Spalten, Filter, Sortierung,
 * Zeilen, Tabelle) und bleibt stehen, solange die Kartendetails offen sind: Wer Karten abhakt oder verschiebt, kommt mit
 * „weiter“ trotzdem zur nächsten der begonnenen Liste – und springt nicht der verschobenen Karte hinterher.
 */
import { useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { cardQuery } from './board';
import { stepCard } from './cardNav';
import { stepsIn, type CardSteps } from './cardOrder';

/** `order` wird nur beim Öffnen gelesen; leer = diese Ansicht hat keine Reihenfolge (z. B. Kennzahlen) */
export function useCardSteps(openId: string | null, order: () => string[], exists: (id: string) => boolean): CardSteps | null {
  const frozen = useRef<string[] | null>(null);
  if (!openId) frozen.current = null;
  else if (!frozen.current?.includes(openId)) frozen.current = order();
  const steps = openId && frozen.current ? stepsIn(frozen.current, openId, exists) : null;

  // Die Nachbarn schon laden – dann erscheinen sie ohne Wartezeit
  const qc = useQueryClient();
  const { prev = null, next = null } = steps ?? {};
  useEffect(() => {
    for (const id of [next, prev]) if (id && navigator.onLine !== false) void qc.prefetchQuery(cardQuery(id));
  }, [qc, prev, next]);
  return steps;
}

/** Hier haben Pfeiltasten oder Buchstaben eine eigene Bedeutung */
const OWN_KEYS = 'input:not([type="checkbox"]), textarea, select, [contenteditable="true"], [role="tablist"], [role="radiogroup"], [role="slider"], [role="toolbar"], video, audio, pre';
const LAYERS = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]';

/** j/→ weiter, k/← zurück – nur wenn die Kartendetails das oberste Fenster sind und gerade nichts eingegeben wird */
export function useCardStepKeys(steps: CardSteps | null) {
  const cur = useRef(steps);
  cur.current = steps;
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      const s = cur.current;
      if (!s || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || e.isComposing) return;
      const dir = e.key === 'j' || e.key === 'ArrowRight' ? 'next' : e.key === 'k' || e.key === 'ArrowLeft' ? 'prev' : null;
      if (!dir || (e.target as Element | null)?.closest?.(OWN_KEYS)) return;
      if (document.querySelectorAll(LAYERS).length > 1) return;
      const id = s[dir];
      if (!id) return;
      e.preventDefault();
      stepCard(id);
    };
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  }, []);
}

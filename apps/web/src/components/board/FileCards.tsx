import { trK } from '../../locale';
import { useEffect, useState, type DragEvent } from 'react';
import { AlertCircle, FilePlus2, LoaderCircle } from 'lucide-react';
import { cancelFileCards, dismissFileCards, retryFileCards, useFileCards } from '../../lib/fileCards';
import { toast } from '../../lib/toast';
import { Button } from '../ui/ui';

const hasFiles = (e: { dataTransfer: DataTransfer | null }) => !!e.dataTransfer?.types.includes('Files');

/**
 * 0.105: Dateien vom Rechner in eine Spalte ziehen. Reagiert nur auf Dateien – Karten zieht dnd-kit über
 * Zeigerereignisse. `over` ist die Anzahl der Dateien (0 = Browser verrät sie noch nicht) oder null.
 */
export function useFileDrop(enabled: boolean, onFiles: (files: File[]) => void) {
  const [over, setOver] = useState<number | null>(null);
  // React reicht Ereignisse aus Portalen (Dialoge der Spalte) weiter – nur das eigene DOM zählt
  const mine = (e: DragEvent<HTMLElement>) => enabled && hasFiles(e) && e.currentTarget.contains(e.target as Node);
  const props = {
    onDragOver: (e: DragEvent<HTMLElement>) => {
      if (!mine(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      setOver(e.dataTransfer.items.length);
    },
    onDragLeave: (e: DragEvent<HTMLElement>) => {
      if (!(e.relatedTarget instanceof Node) || !e.currentTarget.contains(e.relatedTarget)) setOver(null);
    },
    onDrop: (e: DragEvent<HTMLElement>) => {
      setOver(null);
      if (!mine(e)) return;
      e.preventDefault();
      // Ordner kommen als „Datei“ ohne Inhalt an; erkennen lässt sich das nur hier, synchron
      const items = Array.from(e.dataTransfer.items).filter((i) => i.kind === 'file');
      const all = items.length ? items.map((i) => ({ file: i.getAsFile(), folder: !!i.webkitGetAsEntry?.()?.isDirectory })) : Array.from(e.dataTransfer.files, (file) => ({ file, folder: false }));
      const files = all.flatMap((x) => (x.file && !x.folder ? [x.file] : []));
      if (all.some((x) => x.folder)) toast.error(trK("Ordner werden nicht übernommen. Öffne den Ordner und ziehe die Dateien daraus hierher."));
      onFiles(files);
    },
  };
  return { over: enabled ? over : null, props };
}

/** Hinweis über der Spalte, solange Dateien darüber schweben (das Elternelement ist `relative`) */
export function FileDropHint({ count }: { count: number | null }) {
  if (count === null) return null;
  return (
    <div
      data-testid="file-drop-hint"
      aria-hidden
      className="pointer-events-none absolute inset-0 z-20 flex items-start justify-center rounded-2xl border-2 border-dashed border-accent bg-accent/10 px-2 pt-11"
    >
      <span className="sticky top-2 flex items-center gap-1.5 rounded-lg bg-[var(--panel)] px-3 py-2 text-sm font-medium shadow-lg">
        <FilePlus2 size={16} className="shrink-0" /> {count > 1 ? trK("{0} Dateien → {1} Karten", count, count) : count === 1 ? trK("Karte aus Datei anlegen") : trK("Je Datei eine Karte")}
      </span>
    </div>
  );
}

/** Knapp daneben abgelegt würde der Browser die Datei öffnen und das Board verlassen */
export function useFileDropGuard() {
  useEffect(() => {
    const guard = (e: globalThis.DragEvent) => {
      if (e.defaultPrevented || !hasFiles(e) || (e.target as Element | null)?.closest?.('input[type=file]')) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'none';
    };
    window.addEventListener('dragover', guard);
    window.addEventListener('drop', guard);
    return () => {
      window.removeEventListener('dragover', guard);
      window.removeEventListener('drop', guard);
    };
  }, []);
}

/** Fortschritt und Fehlschläge; Fehler bleiben stehen, bis man sie schließt oder es noch einmal versucht */
export function FileCardsStatus() {
  const s = useFileCards();
  if (!s.running && !s.failures.length) return null;
  return (
    <section
      aria-label={trK("Karten aus Dateien")}
      className="fixed bottom-36 left-4 z-50 flex w-[min(20rem,calc(100vw-2rem))] flex-col gap-2 rounded-xl border border-[var(--line)] bg-[var(--panel)] p-3 text-sm shadow-xl sm:bottom-6"
    >
      {s.running && (
        <div className="flex items-center gap-2">
          <LoaderCircle size={16} className="shrink-0 animate-spin motion-reduce:animate-none" aria-hidden />
          <div className="min-w-0 flex-1">
            <p role="status" className="font-medium tabular-nums">
              {trK("Datei")} {Math.min(s.done + 1, s.total)} {trK("von")} {s.total} …
            </p>
            <p className="truncate text-xs text-[var(--ink-soft)]">{s.current}</p>
          </div>
          {s.total - s.done > 1 && (
            <Button type="button" variant="ghost" onClick={cancelFileCards} title={trK("Die laufende Datei wird noch fertig, der Rest nicht mehr hochgeladen")}>
              {trK("Rest abbrechen")}
            </Button>
          )}
        </div>
      )}
      {s.failures.length > 0 && (
        <div role="alert" className="flex flex-col gap-1">
          <p className="flex items-center gap-1.5 font-medium text-rose-700 dark:text-rose-300">
            <AlertCircle size={16} className="shrink-0" aria-hidden /> {s.failures.length === 1 ? trK("Eine Datei wurde nicht übernommen") : trK("{0} Dateien wurden nicht übernommen", s.failures.length)}
          </p>
          <ul className="flex max-h-40 flex-col gap-1 overflow-y-auto">
            {s.failures.map((f, i) => (
              <li key={i} className="text-xs">
                <span className="block truncate font-medium">{f.name}</span>
                <span className="text-[var(--ink-soft)]">{f.message}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {!s.running && s.failures.length > 0 && (
        <div className="flex gap-2">
          <Button type="button" variant="primary" onClick={retryFileCards}>
            {trK("Erneut versuchen")}
          </Button>
          <Button type="button" variant="ghost" onClick={dismissFileCards}>
            {trK("Schließen")}
          </Button>
        </div>
      )}
    </section>
  );
}

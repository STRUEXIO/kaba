import { trK, uiRegion } from '../locale';
/*
 * 0.105: Karten aus Dateien. Dateien in eine Spalte ziehen (oder auswählen) → je Datei eine Karte mit Anhang.
 * Eine Warteschlange lädt nacheinander hoch, damit die Reihenfolge stimmt und der Server nicht viele große Dateien
 * gleichzeitig hält. Fortschritt und Fehlschläge zeigt `FileCardsStatus` – auch nach einem Boardwechsel.
 */
import { useSyncExternalStore } from 'react';
import { FILE_CARDS_MAX, type CardSummary } from '@kaba/shared';
import { api, ApiError, newOpId } from './api';
import type { PublicConfig } from './auth';
import { boardKey, newUuid, queryClient, upsertCards } from './board';
import { toast } from './toast';

interface Job {
  boardId: string;
  columnId: string;
  placement: 'top' | 'bottom';
  file: File;
  /** bleiben bei „Erneut versuchen“ gleich – so entsteht nie eine zweite Karte */
  id: string;
  opId: string;
  onCreated?: (card: CardSummary) => void;
}
export interface FileCardFailure {
  name: string;
  message: string;
}
export interface FileCardsState {
  running: boolean;
  total: number;
  /** abgearbeitet (angelegt oder gescheitert) */
  done: number;
  current: string | null;
  failures: FileCardFailure[];
}

const IDLE: FileCardsState = { running: false, total: 0, done: 0, current: null, failures: [] };
let state = IDLE;
let queue: Job[] = [];
let failed: Job[] = [];
const listeners = new Set<() => void>();
const set = (patch: Partial<FileCardsState>) => {
  state = { ...state, ...patch };
  listeners.forEach((l) => l());
};
const n = (x: number, one: string, many: string) => `${x.toLocaleString(uiRegion())} ${x === 1 ? one : many}`;

export function addFileCards(input: { boardId: string; columnId: string; files: File[]; placement?: 'top' | 'bottom'; onCreated?: (card: CardSummary) => void }) {
  const { boardId, columnId, files, placement = 'bottom', onCreated } = input;
  if (!files.length) return;
  if (files.length > FILE_CARDS_MAX) return void toast.error(trK("Höchstens {0} Dateien auf einmal – das waren {1}. Es wurde nichts angelegt.", FILE_CARDS_MAX, files.length.toLocaleString(uiRegion())));
  if (navigator.onLine === false) return void toast.error(trK("Ohne Verbindung lassen sich keine Dateien hochladen. Es wurde nichts angelegt."));
  const jobs = files.map((file): Job => ({ boardId, columnId, placement, file, id: newUuid(), opId: newOpId(), onCreated }));
  // „oben“ legt jede Karte ganz nach vorn – rückwärts hochladen erhält die Reihenfolge
  if (placement === 'top') jobs.reverse();
  start(jobs);
}

function start(jobs: Job[]) {
  queue.push(...jobs);
  if (state.running) return set({ total: state.total + jobs.length });
  set({ running: true, total: jobs.length, done: 0, current: null });
  void run();
}

async function run() {
  const created: { boardId: string; id: string }[] = [];
  const maxMb = queryClient.getQueryData<PublicConfig>(['config'])?.maxUploadMb;
  for (let job = queue.shift(); job; job = queue.shift()) {
    set({ current: job.file.name });
    try {
      // Vorab prüfen: spart den vergeblichen Upload
      if (maxMb && job.file.size > maxMb * 1048576) throw new ApiError(413, trK("Datei zu groß (max. {0} MB)", maxMb));
      const form = new FormData();
      form.append('columnId', job.columnId);
      form.append('placement', job.placement);
      form.append('id', job.id);
      form.append('opId', job.opId);
      form.append('file', job.file);
      const card = await api.upload<CardSummary>(`/api/boards/${job.boardId}/cards/from-file`, form);
      created.push({ boardId: job.boardId, id: card.id });
      upsertCards(queryClient, job.boardId, [card]);
      // Eigene neue Karte immer einhängen, auch am Ende langer Spalten (BoardDnd)
      window.dispatchEvent(new CustomEvent('kaba-card-created', { detail: card.id }));
      job.onCreated?.(card);
    } catch (err) {
      failed.push(job);
      set({ failures: [...state.failures, { name: job.file.name, message: (err as Error).message }] });
    }
    set({ done: state.done + 1 });
  }
  set({ running: false, current: null });
  if (created.length) announce(created);
}

function announce(created: { boardId: string; id: string }[]) {
  toast.info(created.length === 1 ? trK("1 Karte aus einer Datei angelegt.") : trK("{0} Karten aus Dateien angelegt.", created.length.toLocaleString(uiRegion())), {
    label: trK("Rückgängig"),
    run: () => {
      const boards = [...new Set(created.map((c) => c.boardId))];
      void Promise.all(
        boards.map(async (b) => {
          const r = await api.post<{ archived: number }>(`/api/boards/${b}/import/undo`, { cardIds: created.filter((c) => c.boardId === b).map((c) => c.id) });
          void queryClient.invalidateQueries({ queryKey: boardKey(b) });
          return r.archived;
        }),
      )
        .then((r) => toast.info(trK("{0} archiviert.", n(r.reduce((a, x) => a + x, 0), trK("Karte"), trK("Karten")))))
        .catch((err: Error) => toast.error(err.message));
    },
  });
}

/** Rest nicht mehr hochladen; die laufende Datei wird noch fertig */
export function cancelFileCards() {
  const dropped = queue.length;
  queue = [];
  set({ total: state.total - dropped });
}
export function retryFileCards() {
  const jobs = failed;
  dismissFileCards();
  if (jobs.length) start(jobs);
}
export function dismissFileCards() {
  failed = [];
  set({ failures: [] });
}

export function useFileCards(): FileCardsState {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => state,
  );
}

window.addEventListener('beforeunload', (e) => {
  if (state.running) e.preventDefault();
});

/**
 * Dateiauswahl öffnen (Weg ohne Ziehen, auch am Handy). Das Feld hängt am Dokument statt am Formular: Das Kartenfeld
 * schließt sich, sobald der Auswahldialog den Fokus nimmt – ein Feld darin wäre dann weg.
 */
export function pickFiles(onFiles: (files: File[]) => void) {
  document.querySelector('[data-file-cards-input]')?.remove();
  const input = document.createElement('input');
  input.type = 'file';
  input.multiple = true;
  input.hidden = true;
  input.dataset.fileCardsInput = '';
  input.setAttribute('aria-label', trK("Dateien für neue Karten"));
  input.addEventListener('change', () => {
    const files = Array.from(input.files ?? []);
    input.remove();
    onFiles(files);
  });
  input.addEventListener('cancel', () => input.remove());
  document.body.append(input);
  input.click();
}

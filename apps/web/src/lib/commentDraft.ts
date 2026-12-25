import { trK } from '../locale';
import { useSyncExternalStore } from 'react';
import { isEmptyCommentBody, type Attachment } from '@kaba/shared';
import { api, newOpId } from './api';
import { draftKey, getDraft, setDraft, useDraft } from './drafts';

/**
 * Kommentarentwurf je Karte: Text (HTML) und Dateien. Liegt im Entwurfsspeicher (sessionStorage)
 * und übersteht Reiterwechsel, Schließen und Neuladen. Hochgeladene Dateien sind Entwürfe am
 * Server und werden genau einmal hochgeladen; beim Senden gehen nur ihre IDs mit.
 *
 * Laufende Uploads gehören diesem Modul, nicht der Eingabe: Sie laufen weiter, auch wenn die
 * Karte geschlossen wird, und tragen ihr Ergebnis selbst in den Entwurf ein.
 */

export type DraftFile = {
  key: string;
  name: string;
  size: number;
  mime: string;
  status: 'uploading' | 'failed' | 'done';
  error?: string;
  attachment?: Attachment;
};

export type CommentDraft = { html: string; files: DraftFile[]; clientId: string };

const EMPTY = (): CommentDraft => ({ html: '', files: [], clientId: newOpId() });

function parse(raw: string | undefined): CommentDraft {
  if (!raw) return EMPTY();
  try {
    const d = JSON.parse(raw) as Partial<CommentDraft>;
    if (d && typeof d === 'object' && typeof d.html === 'string') {
      // Nach dem Neuladen gibt es laufende Uploads nicht mehr – als fehlgeschlagen zeigen
      const files = (Array.isArray(d.files) ? d.files : []).map((f) =>
        f.status === 'uploading' && !live.has(f.key) ? { ...f, status: 'failed' as const, error: trK("Upload unterbrochen – bitte Datei erneut hinzufügen") } : f,
      );
      return { html: d.html, files, clientId: d.clientId || newOpId() };
    }
  } catch {
    /* alter Entwurf als reiner Text */
  }
  const esc = raw.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return { html: esc.split(/\n{2,}/).map((p) => `<p>${p.replace(/\n/g, '<br>')}</p>`).join(''), files: [], clientId: newOpId() };
}

/** Leer = weder Text noch Dateien – dann wird gar nichts gespeichert */
function isBlank(d: CommentDraft) {
  return isEmptyCommentBody(d.html, 2) && d.files.length === 0;
}

export function readCommentDraft(cardId: string): CommentDraft {
  return parse(getDraft(draftKey(cardId, 'comment')));
}

function write(cardId: string, next: CommentDraft) {
  setDraft(draftKey(cardId, 'comment'), isBlank(next) ? undefined : JSON.stringify(next));
}

function update(cardId: string, fn: (d: CommentDraft) => CommentDraft) {
  write(cardId, fn(readCommentDraft(cardId)));
}

export function setCommentHtml(cardId: string, html: string) {
  update(cardId, (d) => ({ ...d, html }));
}

export function clearCommentDraft(cardId: string) {
  setDraft(draftKey(cardId, 'comment'), undefined);
}

/** Entwurf als Objekt; die Referenz bleibt stabil, solange sich der gespeicherte Text nicht ändert */
const cache = new Map<string, { raw: string | undefined; value: CommentDraft }>();
export function useCommentDraft(cardId: string): CommentDraft {
  const [raw] = useDraft(draftKey(cardId, 'comment'));
  const hit = cache.get(cardId);
  if (hit && hit.raw === raw) return hit.value;
  const value = parse(raw);
  cache.set(cardId, { raw, value });
  return value;
}

/* ---------- Uploads ---------- */

const live = new Map<string, { file: File; xhr: XMLHttpRequest | null }>();
const progress = new Map<string, number>();
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

export function useUploadProgress(key: string): number | undefined {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => progress.get(key),
  );
}

/** Kann dieser Upload wiederholt werden? (Nach dem Neuladen ist die Datei selbst nicht mehr da.) */
export function canRetry(key: string) {
  return live.has(key);
}

function patchFile(cardId: string, key: string, patch: Partial<DraftFile>) {
  update(cardId, (d) => ({ ...d, files: d.files.map((f) => (f.key === key ? { ...f, ...patch } : f)) }));
}

function start(cardId: string, key: string) {
  const entry = live.get(key);
  if (!entry) return;
  const xhr = new XMLHttpRequest();
  entry.xhr = xhr;
  progress.set(key, 0);
  emit();
  xhr.open('POST', `/api/cards/${cardId}/comment-files`);
  xhr.withCredentials = true;
  xhr.upload.onprogress = (e) => {
    if (!e.lengthComputable) return;
    progress.set(key, Math.min(0.99, e.loaded / e.total));
    emit();
  };
  const fail = (msg: string) => {
    entry.xhr = null;
    progress.delete(key);
    emit();
    patchFile(cardId, key, { status: 'failed', error: msg });
  };
  xhr.onerror = () => fail(trK("Keine Verbindung"));
  xhr.onabort = () => {
    progress.delete(key);
    emit();
  };
  xhr.onload = () => {
    let data: unknown = null;
    try {
      data = JSON.parse(xhr.responseText);
    } catch {
      /* kein JSON */
    }
    if (xhr.status !== 201) {
      const m = data && typeof data === 'object' && 'error' in data ? String((data as { error: unknown }).error) : trK("Fehler {0}", xhr.status);
      return fail(m);
    }
    entry.xhr = null;
    live.delete(key);
    progress.delete(key);
    emit();
    // Inzwischen entfernt? Dann den Entwurf am Server gleich wieder löschen
    if (!readCommentDraft(cardId).files.some((f) => f.key === key)) {
      void api.del(`/api/attachments/${(data as Attachment).id}`).catch(() => undefined);
      return;
    }
    patchFile(cardId, key, { status: 'done', error: undefined, attachment: data as Attachment });
  };
  const form = new FormData();
  form.append('file', entry.file);
  xhr.send(form);
}

export function addCommentFiles(cardId: string, files: FileList | File[]) {
  const list = Array.from(files);
  if (!list.length) return;
  const added: DraftFile[] = list.map((f) => ({ key: newOpId(), name: f.name || 'datei', size: f.size, mime: f.type || 'application/octet-stream', status: 'uploading' }));
  update(cardId, (d) => ({ ...d, files: [...d.files, ...added] }));
  added.forEach((a, i) => {
    live.set(a.key, { file: list[i]!, xhr: null });
    start(cardId, a.key);
  });
}

export function retryCommentFile(cardId: string, key: string) {
  if (!live.has(key)) return;
  patchFile(cardId, key, { status: 'uploading', error: undefined });
  start(cardId, key);
}

export function removeCommentFile(cardId: string, key: string) {
  const d = readCommentDraft(cardId);
  const f = d.files.find((x) => x.key === key);
  const entry = live.get(key);
  entry?.xhr?.abort();
  live.delete(key);
  progress.delete(key);
  emit();
  write(cardId, { ...d, files: d.files.filter((x) => x.key !== key) });
  if (f?.attachment) void api.del(`/api/attachments/${f.attachment.id}`).catch(() => undefined);
}

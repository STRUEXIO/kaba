import { useEffect, useMemo, useRef, useState } from 'react';
import { FileIcon } from './FileIcon';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Bell, BellOff, ClipboardList, Download, FileText, Image as ImageIcon, Loader2, Pencil, RotateCcw, RotateCw, Send, Trash2, X, Zap } from 'lucide-react';
import { formatDateDe, formatFieldValue, formatDue, isEmptyCommentBody, type Activity, type Attachment, type BoardSnapshot, type CardDetail, type Comment, type Member } from '@kaba/shared';
import { api } from '../../lib/api';
import { useMe } from '../../lib/auth';
import { cardKey, sendOrQueue } from '../../lib/board';
import { useOutbox } from '../../lib/outbox';
import { addCommentFiles, canRetry, clearCommentDraft, readCommentDraft, removeCommentFile, retryCommentFile, setCommentHtml, useCommentDraft, useUploadProgress, type DraftFile } from '../../lib/commentDraft';
import { AttachmentPreview } from './AttachmentPreview';
import { CommentEditor, CommentHtml, linkTypedMentions, type CommentEditorHandle } from './CommentEditor';
import { toHtml } from './RichText';
import { Section } from './Section';
import { toast } from '../../lib/toast';
import { PersonName } from '../PersonDialog';
import { Avatar, Button, cx, IconButton } from '../ui/ui';

type CommentsData = { comments: Comment[]; watching: boolean };
/** Offline gesendet, noch nicht auf dem Server (0.45) */
const pendingComment = (c: Comment) => !!(c as Comment & { pending?: boolean }).pending;

function when(iso: string) {
  const d = new Date(iso);
  const sameDay = d.toDateString() === new Date().toDateString();
  return sameDay
    ? d.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleString('de-DE', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

/** Kommentartext mit hervorgehobenen @Erwähnungen und klickbaren Links */
function CommentBody({ body, members }: { body: string; members: Member[] }) {
  const names = members.map((m) => m.name).sort((a, b) => b.length - a.length);
  const escaped = names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const re = new RegExp(`(https?://[^\\s]+${escaped.length ? `|@(?:${escaped.join('|')})` : ''})`, 'g');
  const parts = body.split(re);
  return (
    <p className="text-sm leading-relaxed break-words whitespace-pre-wrap">
      {parts.map((p, i) =>
        p.startsWith('http') ? (
          <a key={i} href={p} target="_blank" rel="noopener noreferrer nofollow" className="text-accent-fg underline">
            {p}
          </a>
        ) : p.startsWith('@') && names.includes(p.slice(1)) ? (
          <span key={i} className="rounded bg-accent-soft px-1 font-medium text-accent-fg">
            {p}
          </span>
        ) : (
          p
        ),
      )}
    </p>
  );
}

/** Reiter „Kommentare“: Eingabe (Entwurf bleibt erhalten), Beobachten, Liste. `highlightId` hebt einen verlinkten Kommentar hervor. */
export function CommentsPanel({
  cardId,
  snapshot,
  canComment,
  highlightId,
}: {
  cardId: string;
  snapshot: BoardSnapshot;
  canComment: boolean;
  highlightId?: string | null;
}) {
  const { data } = useCommentsQuery(cardId);
  const qc = useQueryClient();
  const members = snapshot.members;
  const watching = data?.watching ?? false;
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['comments', cardId] });
    void qc.invalidateQueries({ queryKey: cardKey(cardId) });
  };

  return (
    <Section
      title="Kommentare"
      aside={
        <button
          type="button"
          className="inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-sm text-[var(--ink-soft)] hover:bg-black/5 hover:text-[var(--ink)] sm:min-h-9 dark:hover:bg-white/5"
          aria-pressed={watching}
          title={watching ? 'Du bekommst eine Benachrichtigung bei neuen Kommentaren zu dieser Karte' : 'Bei neuen Kommentaren zu dieser Karte benachrichtigen'}
          onClick={async () => {
            await api.put(`/api/cards/${cardId}/watch`, { watching: !watching });
            qc.setQueryData<CommentsData>(['comments', cardId], (d) => (d ? { ...d, watching: !watching } : d));
          }}
        >
          {watching ? <Bell size={15} /> : <BellOff size={15} />}
          {watching ? 'Benachrichtigungen an' : 'Benachrichtigungen aus'}
        </button>
      }
    >
      {canComment && <Composer cardId={cardId} members={members} onSent={refresh} />}
      <Comments cardId={cardId} comments={data?.comments ?? []} members={members} highlightId={highlightId} />
    </Section>
  );
}

/** Reiter „Verlauf“: wer hat wann was geändert (auch Automationen) */
export function HistoryPanel({ cardId, snapshot }: { cardId: string; snapshot: BoardSnapshot }) {
  return (
    <Section title="Verlauf">
      <ActivityList cardId={cardId} snapshot={snapshot} />
    </Section>
  );
}

export function useCommentsQuery(cardId: string | null) {
  return useQuery({
    queryKey: ['comments', cardId],
    queryFn: () => api.get<CommentsData>(`/api/cards/${cardId}/comments`),
    enabled: !!cardId,
  });
}

function Comments({
  cardId,
  comments: all,
  members,
  highlightId,
}: {
  cardId: string;
  comments: Comment[];
  members: Member[];
  highlightId?: string | null;
}) {
  const { data: me } = useMe();
  const qc = useQueryClient();
  // Wartende Kommentare nur zeigen, solange sie wirklich noch ausstehen (Stand vom Gerät kann älter sein)
  const queued = useOutbox();
  const comments = all.filter((c) => !pendingComment(c) || queued.some((o) => o.kind === 'comment' && `wartet-${o.clientId}` === c.id));
  const byId = useMemo(() => new Map(members.map((m) => [m.id, m])), [members]);
  const [editing, setEditing] = useState<string | null>(null);
  const [editHtml, setEditHtml] = useState('');
  const [preview, setPreview] = useState<{ commentId: string; attId: string } | null>(null);
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['comments', cardId] });
    void qc.invalidateQueries({ queryKey: cardKey(cardId) });
  };
  const previewItems = preview ? (comments.find((c) => c.id === preview.commentId)?.attachments ?? []) : [];
  const previewIndex = preview ? previewItems.findIndex((a) => a.id === preview.attId) : -1;

  // Verlinkten Kommentar einmal in den Blick holen
  const scrolled = useRef<string | null>(null);
  useEffect(() => {
    if (!highlightId || scrolled.current === highlightId || !comments.some((c) => c.id === highlightId)) return;
    scrolled.current = highlightId;
    requestAnimationFrame(() => document.getElementById(`comment-${highlightId}`)?.scrollIntoView({ block: 'center' }));
  }, [highlightId, comments]);

  const saveEdit = async (c: Comment) => {
    try {
      await api.patch(`/api/comments/${c.id}`, { body: linkTypedMentions(editHtml, members, me?.id), format: 2 });
      setEditing(null);
      refresh();
    } catch (err) {
      toast.error((err as Error).message);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      {comments.length === 0 && <p className="text-sm text-[var(--ink-soft)]">Noch keine Kommentare.</p>}
      <ul className="flex flex-col gap-4">
        {[...comments].reverse().map((c) => {
          const author = c.authorId ? byId.get(c.authorId) : undefined;
          const own = c.authorId === me?.id;
          const hasText = !isEmptyCommentBody(c.body, c.format);
          return (
            <li
              key={c.id}
              id={`comment-${c.id}`}
              className={cx('flex scroll-mt-32 gap-2.5 rounded-xl', c.id === highlightId && 'bg-accent-soft/60 p-2 ring-2 ring-accent/40')}
            >
              <Avatar user={author ?? { name: 'Ehemaliges Mitglied' }} size={30} />
              <div className="min-w-0 flex-1">
                <div className="flex items-baseline gap-2">
                  {author ? <PersonName id={author.id} name={author.name} className="text-sm font-semibold" /> : <span className="text-sm font-semibold">Ehemaliges Mitglied</span>}
                  <span className="text-xs text-[var(--ink-soft)]">
                    {when(c.createdAt)}
                    {c.editedAt && ' · bearbeitet'}
                  </span>
                  {pendingComment(c) && <span className="text-xs font-medium text-amber-700 dark:text-amber-400">Wartet auf Verbindung</span>}
                </div>
                {editing === c.id ? (
                  <div className="mt-1">
                    <CommentEditor
                      initial={c.format === 2 ? c.body : toHtml(c.body)}
                      members={members}
                      meId={me?.id}
                      label="Kommentar bearbeiten"
                      autoFocus
                      onChange={setEditHtml}
                      onSubmit={() => void saveEdit(c)}
                      onEscape={() => setEditing(null)}
                      footer={
                        <>
                          <Button size="sm" variant="ghost" type="button" onClick={() => setEditing(null)}>
                            Abbrechen
                          </Button>
                          <Button size="sm" variant="primary" type="button" onClick={() => void saveEdit(c)} disabled={isEmptyCommentBody(editHtml, 2) && !c.attachments.length}>
                            Speichern
                          </Button>
                        </>
                      }
                    />
                  </div>
                ) : (
                  (hasText || c.attachments.length > 0) && (
                    <div className="mt-0.5 flex flex-col gap-2 rounded-xl bg-black/[0.035] px-3 py-2 dark:bg-white/5">
                      {hasText && (c.format === 2 ? <CommentHtml html={c.body} members={members} /> : <CommentBody body={c.body} members={members} />)}
                      {c.attachments.length > 0 && <CommentFiles files={c.attachments} onOpen={(attId) => setPreview({ commentId: c.id, attId })} />}
                    </div>
                  )
                )}
                {own && editing !== c.id && !pendingComment(c) && (
                  <div className="mt-1 flex gap-3 text-xs text-[var(--ink-soft)]">
                    <button
                      className="inline-flex min-h-8 items-center gap-1 hover:text-[var(--ink)]"
                      onClick={() => {
                        setEditing(c.id);
                        setEditHtml(c.format === 2 ? c.body : toHtml(c.body));
                      }}
                    >
                      <Pencil size={12} /> Bearbeiten
                    </button>
                    <button
                      className="inline-flex min-h-8 items-center gap-1 hover:text-rose-600"
                      onClick={async () => {
                        const n = c.attachments.length;
                        const msg = n ? `Kommentar löschen? ${n === 1 ? 'Die angehängte Datei wird' : `Die ${n} angehängten Dateien werden`} ebenfalls gelöscht.` : 'Kommentar löschen?';
                        if (!window.confirm(msg)) return;
                        await api.del(`/api/comments/${c.id}`);
                        refresh();
                      }}
                    >
                      <Trash2 size={12} /> Löschen
                    </button>
                  </div>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      <AttachmentPreview
        items={previewItems}
        index={previewIndex >= 0 ? previewIndex : null}
        onIndex={(i) => preview && setPreview({ commentId: preview.commentId, attId: previewItems[i]!.id })}
        onClose={() => setPreview(null)}
      />
    </div>
  );
}

/** Bilder als Vorschaubilder im Kommentar, andere Dateien als Liste darunter */
function CommentFiles({ files, onOpen }: { files: Attachment[]; onOpen: (id: string) => void }) {
  const images = files.filter((a) => a.isImage);
  const others = files.filter((a) => !a.isImage);
  return (
    <>
      {images.length > 0 && (
        <ul className="flex flex-wrap gap-2" aria-label="Bilder">
          {images.map((a) => (
            <li key={a.id}>
              <button
                type="button"
                onClick={() => onOpen(a.id)}
                aria-label={`Bild ansehen: ${a.filename}`}
                className="block cursor-zoom-in overflow-hidden rounded-lg border border-[var(--line)] bg-[var(--panel)]"
              >
                <img
                  src={a.thumbUrl ?? a.url}
                  alt=""
                  loading="lazy"
                  className={cx('object-cover', images.length === 1 ? 'max-h-60 w-auto max-w-full' : 'size-24 sm:size-28')}
                  style={{ backgroundImage: a.placeholder ? `url(${a.placeholder})` : undefined, backgroundSize: 'cover' }}
                />
              </button>
            </li>
          ))}
        </ul>
      )}
      {others.length > 0 && (
        <ul className="flex flex-col gap-1" aria-label="Dateien">
          {others.map((a) => (
            <li key={a.id} className="flex items-center gap-2 rounded-lg bg-[var(--panel)] py-1 pr-1 pl-2 ring-1 ring-[var(--line)]">
              <FileText size={18} className="shrink-0 text-[var(--ink-soft)]" aria-hidden />
              <button type="button" onClick={() => onOpen(a.id)} className="min-w-0 flex-1 truncate text-left text-sm font-medium hover:underline">
                {a.filename}
              </button>
              <span className="shrink-0 text-xs text-[var(--ink-soft)]">{formatSize(a.size)}</span>
              <a
                href={`/api/files/${a.id}/download`}
                className="inline-flex size-9 shrink-0 items-center justify-center rounded-md text-[var(--ink-soft)] hover:bg-black/5 hover:text-[var(--ink)] dark:hover:bg-white/10"
                aria-label={`${a.filename} herunterladen`}
                title="Herunterladen"
              >
                <Download size={16} />
              </a>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

export function formatSize(n: number) {
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${Math.round(n / 1024)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}

/**
 * Neuer Kommentar: formatiert, mit Erwähnungen und Dateien. Der Entwurf (Text und hochgeladene
 * Dateien) bleibt je Karte erhalten. Gesendet wird erst, wenn alle Dateien oben sind – Text und
 * Dateien erscheinen gemeinsam oder gar nicht.
 */
function Composer({ cardId, members, onSent }: { cardId: string; members: Member[]; onSent: () => void }) {
  const qc = useQueryClient();
  const draft = useCommentDraft(cardId);
  const { data: me } = useMe();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ed = useRef<CommentEditorHandle>(null);
  const initial = useRef(draft.html);
  const mac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);

  const uploading = draft.files.filter((f) => f.status === 'uploading').length;
  const failed = draft.files.filter((f) => f.status === 'failed').length;
  const ready = draft.files.filter((f) => f.status === 'done' && f.attachment);
  const hasText = !isEmptyCommentBody(draft.html, 2);
  const canSend = (hasText || ready.length > 0) && !uploading && !failed && !busy;

  const submit = async () => {
    const d = readCommentDraft(cardId);
    const files = d.files.filter((f) => f.status === 'done' && f.attachment);
    if (d.files.some((f) => f.status === 'uploading')) return setError('Bitte warte, bis alle Dateien hochgeladen sind.');
    if (d.files.some((f) => f.status === 'failed')) return setError('Eine Datei fehlt noch. Versuche sie erneut oder entferne sie.');
    const text = !isEmptyCommentBody(d.html, 2);
    if ((!text && !files.length) || busy) return;
    setBusy(true);
    setError(null);
    const body = text ? linkTypedMentions(d.html, members, me?.id) : '';
    const send = () => api.post(`/api/cards/${cardId}/comments`, { body, format: 2, attachmentIds: files.map((f) => f.attachment!.id), clientId: d.clientId });
    const boardId = qc.getQueryData<CardDetail>(cardKey(cardId))?.boardId;
    try {
      // Nur Text geht auch ohne Verbindung (0.45): wird gesendet, sobald KaBa wieder online ist
      if (!files.length && boardId) {
        const queued = await sendOrQueue(cardId, send, { kind: 'comment', boardId, cardId, clientId: d.clientId, body }, 'Kommentar');
        if (queued) {
          const pending = { id: `wartet-${d.clientId}`, cardId, authorId: me?.id ?? null, body, format: 2, mentionIds: [], attachments: [], createdAt: new Date().toISOString(), editedAt: null, pending: true } as Comment;
          qc.setQueryData<CommentsData>(['comments', cardId], (x) => (x ? { ...x, comments: [...x.comments, pending] } : x));
        }
      } else await send();
      clearCommentDraft(cardId);
      ed.current?.clear();
      onSent();
    } catch (err) {
      setError(`Kommentar nicht gesendet: ${(err as Error).message}. Dein Entwurf bleibt erhalten.`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-2">
      <CommentEditor
        handle={ed}
        initial={initial.current}
        members={members}
        meId={me?.id}
        label="Kommentar"
        onChange={(html) => setCommentHtml(cardId, html)}
        onSubmit={() => void submit()}
        onFiles={(files) => {
          setError(null);
          addCommentFiles(cardId, files);
        }}
        footer={
          <>
            <span className="hidden text-xs text-[var(--ink-soft)] sm:inline @max-xl:hidden">{mac ? '⌘' : 'Strg'}+Enter</span>
            <Button variant="primary" size="sm" onClick={() => void submit()} disabled={!canSend} aria-label="Kommentar senden" className="h-9 sm:h-8">
              {busy ? <Loader2 size={15} className="animate-spin" aria-hidden /> : <Send size={15} aria-hidden />}
              Senden
            </Button>
          </>
        }
      />
      {draft.files.length > 0 && <DraftFiles cardId={cardId} files={draft.files} />}
      <p className="sr-only" role="status">
        {uploading ? `${uploading} ${uploading === 1 ? 'Datei wird' : 'Dateien werden'} hochgeladen` : ''}
      </p>
      {error && (
        <p className="text-sm text-rose-600" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

/** Dateien im Entwurf: Fortschritt, Fehler mit „Erneut versuchen“, Entfernen */
function DraftFiles({ cardId, files }: { cardId: string; files: DraftFile[] }) {
  return (
    <ul className="flex flex-col gap-1.5" aria-label="Anhänge des Kommentars">
      {files.map((f) => (
        <DraftFileRow key={f.key} cardId={cardId} f={f} />
      ))}
    </ul>
  );
}

function DraftFileRow({ cardId, f }: { cardId: string; f: DraftFile }) {
  const p = useUploadProgress(f.key);
  const thumb = f.attachment?.isImage ? f.attachment.thumbUrl : null;
  return (
    <li className={cx('flex items-center gap-2 rounded-lg border py-1 pr-1 pl-1.5', f.status === 'failed' ? 'border-rose-300 bg-rose-50 dark:border-rose-900 dark:bg-rose-950/40' : 'border-[var(--line)]')}>
      {thumb ? (
        <img src={thumb} alt="" className="size-9 shrink-0 rounded-md object-cover" />
      ) : (
        <span className="flex size-9 shrink-0 items-center justify-center rounded-md bg-black/5 dark:bg-white/10">
          {f.mime.startsWith('image/') ? <ImageIcon size={17} aria-hidden /> : <FileIcon mime={f.mime} filename={f.name} size={17} />}
        </span>
      )}
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium">{f.name}</p>
        {f.status === 'uploading' && (
          <div className="flex items-center gap-2">
            <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-black/10 dark:bg-white/10" role="progressbar" aria-label={`${f.name} wird hochgeladen`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round((p ?? 0) * 100)}>
              <div className="h-full bg-accent transition-[width]" style={{ width: `${Math.round((p ?? 0) * 100)}%` }} />
            </div>
            <span className="text-xs text-[var(--ink-soft)] tabular-nums">{Math.round((p ?? 0) * 100)} %</span>
          </div>
        )}
        {f.status === 'failed' && <p className="text-xs text-rose-700 dark:text-rose-300">{f.error ?? 'Hochladen fehlgeschlagen'}</p>}
        {f.status === 'done' && <p className="text-xs text-[var(--ink-soft)]">{formatSize(f.size)}</p>}
      </div>
      {f.status === 'failed' && canRetry(f.key) && (
        <Button size="sm" variant="ghost" onClick={() => retryCommentFile(cardId, f.key)}>
          <RotateCw size={14} aria-hidden /> Erneut versuchen
        </Button>
      )}
      <IconButton label={f.status === 'uploading' ? `Hochladen von ${f.name} abbrechen` : `${f.name} entfernen`} onClick={() => removeCommentFile(cardId, f.key)} className="size-9">
        <X size={16} />
      </IconButton>
    </li>
  );
}

function ActivityList({ cardId, snapshot }: { cardId: string; snapshot: BoardSnapshot }) {
  const { data } = useQuery({
    queryKey: ['activity', cardId],
    queryFn: () => api.get<Activity[]>(`/api/cards/${cardId}/activity`),
  });
  const byId = new Map(snapshot.members.map((m) => [m.id, m]));
  const name = (id: unknown) => (typeof id === 'string' ? (byId.get(id)?.name ?? 'jemanden') : 'jemanden');
  const text = (a: Activity): string => {
    const d = a.data;
    switch (a.type) {
      case 'created':
        if (d.form) return `Über Formular „${d.form}“ eingegangen (${d.number}) – in „${d.column}“`;
        if (d.recurring) return `hat das nächste Vorkommen der Serie in „${d.column}“ angelegt${typeof d.occurrence === 'string' ? ` (${formatDateDe(d.occurrence)})` : ''}`;
        if (d.from) return `hat die Karte als Folgekarte von „${d.from}“${d.fromBoard ? ` (Board „${d.fromBoard}“)` : ''} in „${d.column}“ angelegt`;
        return d.source ? `hat die Karte aus ${d.source} übernommen („${d.column}“)` : `hat die Karte in „${d.column}“ angelegt`;
      case 'moved':
        return `hat die Karte von „${d.from}“ nach „${d.to}“ verschoben`;
      case 'completed':
        return 'hat die Karte als erledigt markiert';
      case 'reopened':
        return 'hat die Karte wieder geöffnet';
      case 'due':
        return d.dueAt ? `hat die Frist auf ${formatDue(String(d.dueAt), !!d.hasTime)} gesetzt` : 'hat die Frist entfernt';
      case 'assigned':
        return `hat ${name(d.userId)} zugewiesen`;
      case 'unassigned':
        return `hat ${name(d.userId)} entfernt`;
      case 'attachment':
        return `hat „${d.filename}“ angehängt`;
      case 'blocked':
        return `hat die Karte als blockiert markiert${d.reason ? `: ${d.reason}` : ''}`;
      case 'unblocked':
        return 'hat die Blockade aufgehoben';
      case 'archived':
        return d.reason ? `hat die Karte archiviert (${d.reason})` : 'hat die Karte archiviert';
      case 'restored':
        return 'hat die Karte wiederhergestellt';
      case 'renamed':
        return `hat den Titel geändert (vorher „${d.from}“)`;
      case 'owner':
        return d.userId ? `hat ${name(d.userId)} als hauptverantwortlich festgelegt` : 'hat die Hauptverantwortung aufgehoben';
      case 'automation':
        return `wurde ausgeführt${Array.isArray(d.actions) && d.actions.length ? `: ${(d.actions as string[]).join(', ')}` : ''}`;
      case 'dependency': {
        const q = (x: unknown) => (Array.isArray(x) ? (x as string[]).map((t) => `„${t}“`).join(', ') : '');
        const parts = [q(d.added) && `wartet jetzt auf ${q(d.added)}`, q(d.removed) && `wartet nicht mehr auf ${q(d.removed)}`].filter(Boolean);
        return `hat Abhängigkeiten geändert: ${parts.join('; ')}`;
      }
      case 'series':
        return d.action === 'created' ? 'hat eine Wiederholung eingerichtet' : 'hat die Wiederholung geändert';
      case 'field': {
        // 0.79: Feldänderung mit Wert (Feld kann inzwischen umbenannt oder gelöscht sein)
        const f = snapshot.fields.find((x) => x.id === d.fieldId);
        if (d.type === 'approval') {
          // 0.80: Freigabe – Entscheidung, Grund, Verfall
          const n = `„${f?.name ?? String(d.name ?? 'Freigabe')}“`;
          const to = d.to as { status?: string; by?: unknown[]; need?: number } | null;
          switch (d.decision) {
            case 'approve':
              return to?.status === 'partial' ? `hat ${n} freigegeben (${to.by?.length ?? 1} von ${to.need ?? 2})` : `hat ${n} freigegeben`;
            case 'reject':
              return `hat ${n} abgelehnt${d.reason ? `: ${d.reason}` : ''}`;
            case 'withdraw':
              return `hat die eigene Entscheidung bei ${n} zurückgezogen`;
            case 'reset':
              return `hat ${n} zurückgesetzt`;
            case 'expired':
              return `${n} ist verfallen, weil ${d.reason}`;
          }
        }
        const shown = (v: unknown) => (v === null || v === undefined || v === '' ? null : f ? formatFieldValue(f, v, byId) : String(v));
        const to = shown(d.to);
        const name = f?.name ?? String(d.name ?? 'Feld');
        return to ? `hat „${name}“ auf ${to} gesetzt` : `hat „${name}“ geleert`;
      }
      case 'gateOverride':
        return `hat die verbindliche Regel von „${d.column}“ übergangen – Begründung: ${d.reason}`;
      case 'relation':
        return d.added ? `hat einen Zusammenhang angelegt: ${d.added}` : `hat einen Zusammenhang gelöst: ${d.removed}`;
      case 'relevance':
        return d.relevance ? `hat „${d.filename}“ als ${d.relevance} eingeordnet` : `hat die Einordnung von „${d.filename}“ entfernt`;
      case 'participation': {
        // 0.90 (K3): Name live aus dem Board – gelöschte Personen erscheinen ohne Namen
        const p = typeof d.participantId === 'string' ? snapshot.participants?.find((x) => x.id === d.participantId) : undefined;
        const who = p ? `„${p.organization ? `${p.name} (${p.organization})` : p.name}“` : d.participantId ? 'eine nicht mehr vorhandene Person' : null;
        const role = `„${d.role}“`;
        switch (d.action) {
          case 'added':
            return who ? `hat ${who} als ${role} beteiligt` : `hat den offenen Rollenplatz ${role} angelegt`;
          case 'assigned':
            return `hat ${who ?? 'jemanden'} dem Rollenplatz ${role} zugeordnet`;
          case 'changed':
            return `hat die Beteiligung ${role}${who ? ` (${who})` : ''} geändert`;
          default:
            return d.person ? `hat die Beteiligung ${role} entfernt (Person gelöscht)` : `hat die Beteiligung ${role}${who ? ` (${who})` : ''} entfernt`;
        }
      }
      default:
        return 'hat die Karte geändert';
    }
  };
  if (!data) return null;
  if (!data.length) return <p className="text-sm text-[var(--ink-soft)]">Noch keine Änderungen.</p>;
  return (
    <ol className="flex flex-col gap-3">
      {data.map((a) => {
        const actor = a.actorId ? byId.get(a.actorId) : undefined;
        // Änderungen durch Automationen tragen deren Namen statt einer Person
        const fromForm = (a.type === 'created' && !!a.data.form) || (a.type === 'automation' && String(a.data.name ?? '').startsWith('Formular'));
        const via = fromForm ? null : typeof a.data.via === 'string' ? a.data.via : a.type === 'automation' ? String(a.data.name ?? '') : null;
        const expired = a.type === 'field' && a.data.decision === 'expired';
        const who = fromForm || expired ? '' : via !== null ? `Automation „${via}“` : (actor?.name ?? 'Jemand');
        return (
          <li key={a.id} className="flex gap-2.5 text-sm">
            {fromForm ? (
              <span className="inline-flex size-6 shrink-0 items-center justify-center rounded-full bg-sky-600 text-white" aria-hidden>
                <ClipboardList size={13} />
              </span>
            ) : expired ? (
              <span className="inline-flex size-6 shrink-0 items-center justify-center rounded-full bg-amber-500 text-white" aria-hidden>
                <RotateCcw size={13} />
              </span>
            ) : via !== null ? (
              <span className="inline-flex size-6 shrink-0 items-center justify-center rounded-full bg-violet-600 text-white" aria-hidden>
                <Zap size={13} />
              </span>
            ) : (
              <Avatar user={actor ?? { name: '?' }} size={24} />
            )}
            <p className="flex-1">
              {fromForm && a.type === 'automation' ? (
                <>
                  <b>{String(a.data.name)}</b>: {String(a.data.text ?? '')}
                </>
              ) : (
                <>
                  {who && <b>{who}</b>} {text(a)}
                </>
              )}
              <span className="block text-xs text-[var(--ink-soft)]">{when(a.createdAt)}</span>
            </p>
          </li>
        );
      })}
    </ol>
  );
}

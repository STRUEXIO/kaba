import { trK, uiRegion } from '../../locale';
import { accountPref, setAccountPref } from '../../lib/boardNav';
import type { CardSteps } from '../../lib/cardOrder';
import { useCardStepKeys } from '../../lib/cardStep';
import { useMedia } from '../../lib/useMedia';
import { lazy, Suspense, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { FileIcon } from './FileIcon';
import {
  AlertTriangle,
  Archive,
  ArrowRightLeft,
  Ban,
  Camera,
  CalendarDays,
  Check,
  ChevronDown,
  Clock,
  Download,
  Library,
  FileDown,
  FileText,
  ImageIcon,
  Link2,
  Loader2,
  History,
  MessageSquare,
  MoreHorizontal,
  Paperclip,
  Pencil,
  SlidersHorizontal,
  X,
  Plus,
  Star,
  Timer,
  Trash2,
  Upload,
  BellRing,
  Lock,
  ListChecks,
  Shapes,
  Contact,
  ChevronLeft,
  ChevronRight,
  Maximize2,
  Minimize2,
} from 'lucide-react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  byPosition,
  calendarDate,
  dueState,
  formatDue,
  cardPath,
  parseCardTab,
  dependencyConflicts,
  fromDateInputs,
  localTimeZone,
  startAfterDue,
  timeOf,
  LABEL_COLORS,
  openBlockers,
  PRIORITIES,
  roleAtLeast,
  type Attachment,
  type BoardSnapshot,
  type CardDetail as CardDetailT,
  type CardTab,
  type Cover,
  type LabelColor,
  type UpdateCardInput,
  type CardHint,
  type HintTarget,
  ATTACHMENT_RELEVANCE,
  RELEVANCE_TEXT,
  type AttachmentRelevance,
} from '@kaba/shared';
import { Relations, useCardRelations } from './Relations';
import { CardParticipants, useCardParticipationCount } from '../board/Participants';
import { api } from '../../lib/api';
import { realtime, usePresence } from '../../lib/realtime';
import { useMe } from '../../lib/auth';
import { archiveCard, boardKey, cardKey, cardMustQueue, neighborsAt, newUuid, restoreCard, sendOrQueue, upsertCards, useCard, useCardAction, useMoveCard, useUpdateCard } from '../../lib/board';
import { openCard, setCardTab, stepCard } from '../../lib/cardNav';
import { draftKey, getDraft, setDraft, useCardUnsaved, useDraft } from '../../lib/drafts';
import { useLocation } from '../../lib/router';
import { clearSaveError, useSaveError } from '../../lib/saveState';
import { toast } from '../../lib/toast';
import { Avatar, Button, cx, DropdownCheckItem, DropdownContent, DropdownItem, DropdownLabel, DropdownMenu, DropdownSeparator, DropdownTrigger, IconButton, LABEL_BG, LABEL_NAMES, Sheet, SheetClose, SyncStatus, Tip } from '../ui/ui';
import { useKeyboardOpen } from '../../lib/useKeyboardOpen';
import { CommentsPanel, HistoryPanel, useCommentsQuery } from './Discussion';
import { CustomFields } from './Fields';
import { Dependencies } from './Dependencies';
import { isEmptyHtml, RichTextEditor, RichTextView, toHtml } from './RichText';
import { CollabDescription, collabBlocked, collabCards } from './CollabDescription';
import { LabelsDialog } from '../board/LabelsDialog';
import { LibraryPickDialog } from '../library/LibraryPickDialog';
import { FolderPicker } from '../library/FolderPicker';
import { refreshLibrary, type LibraryScope } from '../../lib/library';
import { SeriesSection } from './SeriesSection';
import { TimeSection, useRunningTimer } from './TimeSection';
import { Section, SectionAction } from './Section';
import { CardButtons } from './CardButtons';
import { applyIdChange, queueIdChange } from '../../lib/cardIdOps';
import { CardReminders } from './Reminders';
import { formatWhen, useCardReminders } from '../../lib/reminders';
import { AttachmentPreview } from './AttachmentPreview';
import { SubmissionDialog } from '../forms/SubmissionDialog';
import { CardPdfDialog } from '../reports/CardPdfDialog';
import { usePdfAvailable } from '../reports/ReportJob';
import { DateTimeField } from './DateTimeField';
import { Checklist } from './Checklist';
import { writeClipboard } from '../../lib/clipboard';

const PersonalPlanning = lazy(() => import('./PersonalPlanning'));
const inputCls =
  'min-h-11 w-full rounded-lg border border-[var(--line)] bg-[var(--panel)] px-2.5 text-base outline-none focus:border-accent sm:min-h-10 sm:text-sm';

/** Seitenleiste · Vollbild (Übersicht + ein Bereich) · breites Vollbild (Übersicht + Details + ein Bereich) */
type DetailMode = 'side' | 'full' | 'wide';

const TAB_LABEL: Record<CardTab, string> = { uebersicht: trK("Übersicht"), details: 'Details', dateien: trK("Dateien"), kommentare: trK("Kommentare"), verlauf: trK("Verlauf") };

function toTimeInput(iso: string | null) {
  if (!iso) return '';
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function formatSize(n: number) {
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${Math.round(n / 1024)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}

/**
 * Kartendetails: kompakter Kopf (Titel, Menü, Schließen), darunter der Arbeitsstand (Spalte,
 * erledigt, hauptverantwortlich, Frist, Speicherstatus, Warnungen) und vier Reiter.
 * Reiter werden beim ersten Öffnen eingehängt und danach nur verborgen (`hidden` + `inert`),
 * damit Entwürfe und Eingaben erhalten bleiben.
 */
export function CardDetailSheet({
  snapshot,
  cardId,
  canEdit,
  onClose,
  onMove,
  steps = null,
}: {
  snapshot: BoardSnapshot;
  /** 0.107: Position in der Ansicht dahinter; null = kein Blättern */
  steps?: CardSteps | null;
  cardId: string | null;
  canEdit: boolean;
  onClose: () => void;
  onMove: (id: string) => void;
}) {
  const { data: card, isLoading, error } = useCard(cardId);
  const summary = snapshot.cards.find((c) => c.id === cardId);
  // 0.81: schreibgeschützte Spalte – nur Besitzer*innen ändern, alle anderen lesen und kommentieren
  const lockedIn = snapshot.columns.find((c) => c.id === (summary?.columnId ?? card?.columnId));
  const locked = !!lockedIn?.locked && snapshot.board.role !== 'owner';
  const edit = canEdit && !locked && !card?.archivedAt && !snapshot.board.archivedAt;
  const { data: me } = useMe();
  const presence = usePresence(snapshot.board.id);
  const others = presence
    .filter((p) => p.userId !== me?.id && cardId && p.cardIds.includes(cardId))
    .map((p) => snapshot.members.find((m) => m.id === p.userId))
    .filter((m): m is NonNullable<typeof m> => !!m);
  const { query } = useLocation();
  const rawTab = query.get('cardTab');
  const tab: CardTab = parseCardTab(rawTab);
  const commentId = query.get('comment');
  // Für die Fokus-Rückgabe nach dem Schließen (die Adresse ist dann schon ohne Karte)
  const lastId = useRef(cardId);
  if (cardId) lastId.current = cardId;
  // Wovon aus geöffnet wurde (Karte im Board, Tabellenzeile …) – dorthin kehrt der Fokus zurück
  const opener = useRef<HTMLElement | null>(document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null);

  const title = summary?.title ?? card?.title ?? trK("Karte");
  // 0.107: Vollbild – Übersicht und Details nebeneinander, ab 1600 px dazu Kommentare. Merkt sich das Gerät je Konto.
  const roomy = useMedia('(min-width: 1024px)');
  const wide = useMedia('(min-width: 1600px)');
  const [fullPref, setFullPref] = useState(() => accountPref('cardFull', false));
  const mode: DetailMode = !fullPref || !roomy ? 'side' : wide ? 'wide' : 'full';
  const full = mode !== 'side';
  useCardStepKeys(steps);
  const firstId = useRef(cardId);
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Klammern nötig: `scrollTo` liefert in neuen Browsern ein Promise, React hielte es für die Aufräumfunktion
    scroller.current?.scrollTo(0, 0);
  }, [cardId]);
  const { data: comments } = useCommentsQuery(cardId);
  const tabs: TabItem[] = [
    { id: 'uebersicht', label: TAB_LABEL.uebersicht, icon: FileText },
    { id: 'details', label: TAB_LABEL.details, icon: SlidersHorizontal },
    { id: 'dateien', label: TAB_LABEL.dateien, icon: Paperclip, count: card?.attachments.length },
    { id: 'kommentare', label: TAB_LABEL.kommentare, icon: MessageSquare, count: comments?.comments.length },
    { id: 'verlauf', label: TAB_LABEL.verlauf, icon: History },
  ];
  const keyboardOpen = useKeyboardOpen();
  return (
    <Sheet
      open={!!cardId}
      onOpenChange={(o) => !o && onClose()}
      title={title}
      description={trK("Kartendetails")}
      focusContainer
      bare
      widthClass={full ? 'sm:left-0 sm:border-l-0' : 'sm:w-[640px]'}
      onEscapeKeyDown={(e) => {
        // Escape in der Beschreibung beendet nur das Bearbeiten (der Bereich bekommt ein eigenes Ereignis,
        // denn nach preventDefault reicht der Editor die Taste nicht mehr weiter)
        const zone = (e.target as HTMLElement | null)?.closest?.('[data-keep-escape]');
        if (zone) {
          e.preventDefault();
          zone.dispatchEvent(new CustomEvent('kaba-escape'));
        }
      }}
      onCloseAutoFocus={(e) => {
        // Fokus zurück auf die Karte im Board, ohne die Ansicht zu verschieben
        const tile = lastId.current ? document.querySelector<HTMLElement>(`[data-card-id="${CSS.escape(lastId.current)}"]`) : null;
        const from = opener.current?.isConnected ? opener.current : null;
        // Weitergeblättert: zur zuletzt gezeigten Karte, sonst dorthin, wo geöffnet wurde
        const stepped = lastId.current !== firstId.current;
        const el = stepped ? (tile ?? from) : (from ?? tile);
        if (el) {
          e.preventDefault();
          el.focus({ preventScroll: true });
          if (stepped) el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        }
      }}
    >
      <div className="flex min-h-0 flex-1">
        {/* Desktop: Bereichsleiste links – nur die Inhaltsbereiche, mit kurzer Beschriftung */}
        <nav aria-label={trK("Kartenbereiche")} className="pt-safe flex w-20 shrink-0 flex-col items-center border-r border-[var(--line)] bg-[var(--surface)] py-3 max-sm:hidden" hidden={full}>
          {!full && <CardTabs tabs={tabs} tab={tab} orientation="vertical" />}
        </nav>

        <div className="flex min-w-0 flex-1 flex-col">
          {/* Kopf: Titel links; rechts Sync, Menü, Schließen (Schließen immer ganz rechts). Bleibt beim Scrollen stehen. */}
          <div className="pt-safe flex items-start justify-end gap-x-0.5 border-b border-[var(--line)] py-1 pr-1.5 pl-2 sm:gap-x-1 sm:py-1.5 sm:pr-2 sm:pl-4">
            {card ? (
              <CardHeader key={card.id} card={card} snapshot={snapshot} canEdit={edit} onMove={onMove} onClose={onClose} steps={steps} />
            ) : (
              <p className="min-h-11 min-w-0 flex-1 truncate py-2.5 text-lg font-semibold" aria-hidden>
                {title}
              </p>
            )}
            {steps && <StepButtons steps={steps} title={title} />}
            {roomy && (
              <IconButton
                label={full ? trK("Als Seitenleiste zeigen") : trK("Im Vollbild zeigen")}
                aria-pressed={full}
                onClick={() => {
                  setAccountPref('cardFull', !full);
                  setFullPref(!full);
                }}
              >
                {full ? <Minimize2 size={18} /> : <Maximize2 size={18} />}
              </IconButton>
            )}
            <SheetClose asChild>
              <IconButton label={trK("Schließen (Esc)")} className="size-11 sm:size-10">
                <X size={20} />
              </IconButton>
            </SheetClose>
          </div>
          <div ref={scroller} className={cx('min-h-0 flex-1 bg-[var(--surface)] outline-none', full ? 'flex flex-col overflow-hidden' : 'overflow-y-auto')}>
      {others.length > 0 && (
        <div role="status" className="flex items-center gap-2 border-b border-[var(--line)] bg-emerald-50 px-4 py-1.5 text-sm text-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-200">
          <span className="flex -space-x-1.5">
            {others.slice(0, 4).map((m) => (
              <Avatar key={m.id} user={m} size={22} online />
            ))}
          </span>
          <span>
            {others.length === 1 ? trK("{0} hat diese Karte auch gerade offen.", others[0]!.name) : trK("{0} Personen haben diese Karte auch offen.", others.length)}
          </span>
        </div>
      )}
      {isLoading && (
        <div className="flex justify-center p-10 text-[var(--ink-soft)]">
          <Loader2 className="animate-spin" />
        </div>
      )}
      {error && !card && (
        <p className="p-6 text-sm text-rose-700 dark:text-rose-300">
          {(error as { status?: number }).status === 0
            ? trK("Diese Karte ist offline nicht verfügbar – sie wurde auf diesem Gerät noch nicht geöffnet. Mit Verbindung lädt sie wie gewohnt.")
            : trK("Die Karte konnte nicht geladen werden.")}
        </p>
      )}
      {card && locked && (
            <p role="status" className="flex items-center gap-2 border-b border-[var(--line)] bg-amber-50 px-4 py-2 text-sm text-amber-900 dark:bg-amber-950/40 dark:text-amber-100">
              <Lock size={14} aria-hidden /> {trK("In „")}{lockedIn!.title}{trK("“ ist die Karte schreibgeschützt – du kannst sie lesen und kommentieren.")}
            </p>
          )}
      {card?.archivedAt && <p role="status" className="border-b border-[var(--line)] px-4 py-2 text-sm">{trK("Diese Karte ist archiviert. Du kannst sie unter „Archivierte Karten“ im Board-Menü wiederherstellen.")}</p>}
      {card && <CardDetailBody key={card.id} card={card} snapshot={snapshot} canEdit={edit} tab={tab} commentId={commentId} mode={mode} tabs={tabs} />}
          </div>
          {/* Handy: Bereiche als Leiste unten (weicht der Bildschirmtastatur aus) */}
          {!keyboardOpen && (
            <nav aria-label={trK("Kartenbereiche")} className="pb-safe border-t border-[var(--line)] bg-[var(--surface)] sm:hidden">
              <CardTabs tabs={tabs} tab={tab} orientation="horizontal" />
            </nav>
          )}
        </div>
      </div>
    </Sheet>
  );
}

/**
 * Blättern (0.107): vorherige und nächste Karte der Ansicht dahinter. Am Handy stehen beide im Menü ⋯ – der Kopf bleibt
 * dort einzeilig. Am Rand bleiben die Knöpfe fokussierbar (`aria-disabled`), sonst ginge der Fokus verloren.
 */
function StepButtons({ steps, title }: { steps: CardSteps; title: string }) {
  const btn = (id: string | null, label: string, icon: ReactNode) => (
    <IconButton label={label} aria-disabled={!id} onClick={() => id && stepCard(id)} className={cx(!id && 'cursor-default opacity-35 hover:bg-transparent')}>
      {icon}
    </IconButton>
  );
  return (
    <div role="group" aria-label={trK("Durch die Karten blättern")} className="flex shrink-0 items-center max-sm:hidden">
      {btn(steps.prev, trK("Vorherige Karte (k oder ←)"), <ChevronLeft size={20} />)}
      <span className="text-xs whitespace-nowrap text-[var(--ink-soft)] tabular-nums" aria-hidden>
        {steps.position} / {steps.total}
      </span>
      {btn(steps.next, trK("Nächste Karte (j oder →)"), <ChevronRight size={20} />)}
      <span role="status" className="sr-only">
        {trK("Karte")} {steps.position} {trK("von")} {steps.total}: {title}
      </span>
    </div>
  );
}

/* ---------- Bereiche: Leiste links (Desktop) bzw. unten (Handy) ---------- */

interface TabItem {
  id: CardTab;
  label: string;
  icon: typeof FileText;
  count?: number;
}

const railBtn = (active: boolean) =>
  cx(
    'group relative flex w-[74px] shrink-0 flex-col items-center justify-center gap-1 rounded-xl py-2 text-[11px] font-medium outline-none focus-visible:ring-2 focus-visible:ring-accent',
    active ? 'bg-accent-soft text-accent-fg' : 'text-[var(--ink-soft)] hover:bg-black/5 hover:text-[var(--ink)] dark:hover:bg-white/10',
  );

/**
 * Bereiche als Reiter (WAI-ARIA tablist): Symbol mit kurzer Beschriftung darunter. Senkrecht am
 * Desktop (aktiver Bereich: ruhige Farbfläche + Markierung links), waagerecht unten am Handy.
 */
function CardTabs({ tabs, tab, orientation }: { tabs: TabItem[]; tab: CardTab; orientation: 'vertical' | 'horizontal' }) {
  const refs = useRef<Record<string, HTMLButtonElement | null>>({});
  const vertical = orientation === 'vertical';
  const onKey = (e: ReactKeyboardEvent) => {
    const i = tabs.findIndex((t) => t.id === tab);
    const fwd = vertical ? 'ArrowDown' : 'ArrowRight';
    const back = vertical ? 'ArrowUp' : 'ArrowLeft';
    const next = e.key === fwd ? (i + 1) % tabs.length : e.key === back ? (i - 1 + tabs.length) % tabs.length : e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : -1;
    if (next < 0) return;
    e.preventDefault();
    const id = tabs[next]!.id;
    setCardTab(id);
    refs.current[id]?.focus();
  };
  return (
    <div role="tablist" aria-label={trK("Kartenbereiche")} aria-orientation={orientation} onKeyDown={onKey} className={vertical ? 'flex flex-col items-center gap-1' : 'grid auto-cols-fr grid-flow-col'}>
      {tabs.map((t) => {
        const active = t.id === tab;
        const name = t.count ? `${t.label} (${t.count})` : t.label;
        return (
          <button
            key={t.id}
            ref={(el) => {
              refs.current[t.id] = el;
            }}
            type="button"
            role="tab"
            aria-selected={active}
            aria-controls={`kt-panel-${t.id}`}
            aria-label={name}
            tabIndex={active ? 0 : -1}
            onClick={() => setCardTab(t.id)}
            className={
              vertical
                ? railBtn(active)
                : cx(
                    'relative flex min-h-14 flex-col items-center justify-center gap-0.5 text-[11px] font-medium outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset',
                    active ? 'text-accent-fg' : 'text-[var(--ink-soft)]',
                  )
            }
          >
            {!vertical && active && <span className="absolute inset-x-6 top-0 h-0.5 rounded-full bg-accent" aria-hidden />}
            {vertical && active && <span className="absolute top-2.5 -left-1.5 h-[calc(100%-1.25rem)] w-1 rounded-full bg-accent" aria-hidden />}
            <span className="relative">
              <t.icon size={vertical ? 20 : 21} aria-hidden />
              {!!t.count && (
                <span
                  className="absolute -top-1.5 -right-2.5 inline-flex min-w-4 items-center justify-center rounded-full bg-[var(--ink-soft)] px-1 text-[10px] leading-4 font-semibold text-[var(--panel)]"
                  aria-hidden
                >
                  {t.count > 99 ? '99+' : t.count}
                </span>
              )}
            </span>
            <span aria-hidden className="max-w-full truncate px-0.5 tracking-tight max-[359px]:px-0 max-[359px]:text-[10px] max-[359px]:tracking-tight">
              {t.label}
            </span>
            {vertical && !!t.count && <Tip text={name} />}
          </button>
        );
      })}
    </div>
  );
}

/* ---------- Kopf: Titel, Menü ---------- */

function CardHeader({
  card,
  snapshot,
  canEdit,
  onMove,
  onClose,
  steps,
}: {
  steps: CardSteps | null;
  card: CardDetailT;
  snapshot: BoardSnapshot;
  canEdit: boolean;
  onMove: (id: string) => void;
  onClose: () => void;
}) {
  const boardId = snapshot.board.id;
  const update = useUpdateCard(boardId);
  const action = useCardAction(boardId, card.id);
  const qc = useQueryClient();
  const [title, setTitle] = useState(card.title);
  const unsaved = useCardUnsaved(card.id);
  const [pdfOpen, setPdfOpen] = useState(false);
  const pdf = usePdfAvailable();
  const { data: meH } = useMe();
  const focused = useRef(false);
  const baseVersion = useRef(card.version);
  useEffect(() => {
    if (focused.current) return;
    setTitle(card.title);
    baseVersion.current = card.version;
  }, [card.title, card.version]);

  const commit = () => {
    focused.current = false;
    const t = title.trim();
    if (!t) return setTitle(card.title);
    if (t !== card.title) update.mutate({ id: card.id, patch: { title: t, expectedVersion: baseVersion.current } });
  };

  const archive = () => {
    action.mutate(async () => {
      // Auch ohne Verbindung (0.46): wird später übertragen
      const before = await archiveCard(qc, boardId, card.id);
      toast.info(trK("Karte archiviert."), {
        label: trK("Rückgängig"),
        run: () => action.mutate(() => restoreCard(qc, boardId, before, card.id)),
      });
    });
    onClose();
  };

  return (
    <>
      <textarea
        aria-label={trK("Titel")}
        value={title}
        readOnly={!canEdit}
        rows={1}
        onFocus={() => {
          focused.current = true;
          baseVersion.current = card.version;
        }}
        onChange={(e) => setTitle(e.target.value.replace(/\n/g, ' '))}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            (e.target as HTMLTextAreaElement).blur();
          }
        }}
        className="field-sizing-content max-h-[5.5rem] min-h-11 min-w-0 flex-1 resize-none rounded-lg border border-transparent bg-transparent px-1.5 py-2.5 text-[17px] leading-snug font-semibold outline-none hover:border-[var(--line)] focus:border-accent sm:max-h-32 sm:min-h-10 sm:py-1.5 sm:text-lg"
      />
      {unsaved && (
        <span className="inline-flex min-h-11 shrink-0 items-center gap-1.5 px-1 text-xs font-medium text-amber-700 sm:min-h-9 dark:text-amber-300" title={trK("Ein Entwurf (Beschreibung oder Kommentar) ist noch nicht gespeichert.")}>
          <span className="size-2 rounded-full bg-amber-500" aria-hidden />
          <span className="max-sm:sr-only">{trK("Ungespeicherte Änderungen")}</span>
        </span>
      )}
      <SyncStatus cardId={card.id} />
      <DropdownMenu>
        <DropdownTrigger asChild>
          <IconButton data-card-detail-actions="" label={trK("Weitere Aktionen")} className="size-11 sm:size-10">
            <MoreHorizontal size={20} />
          </IconButton>
        </DropdownTrigger>
        <DropdownContent>
          {steps && (
            <div className="sm:hidden">
              {steps.next && (
                <DropdownItem icon={<ChevronRight size={16} />} onSelect={() => stepCard(steps.next!)}>
                  {trK("Nächste Karte (")}{steps.position + 1} {trK("von")} {steps.total})
                </DropdownItem>
              )}
              {steps.prev && (
                <DropdownItem icon={<ChevronLeft size={16} />} onSelect={() => stepCard(steps.prev!)}>
                  {trK("Vorherige Karte")}
                </DropdownItem>
              )}
              <DropdownSeparator />
            </div>
          )}
          {canEdit && (
            <DropdownItem icon={<ArrowRightLeft size={16} />} onSelect={() => onMove(card.id)}>
              {trK("Verschieben nach …")}
            </DropdownItem>
          )}
          <DropdownItem
            icon={<Link2 size={16} />}
            onSelect={() => {
              const url = location.origin + cardPath(boardId, card.id);
              writeClipboard(url).then(
                () => toast.info(trK("Link kopiert.")),
                () => toast.error(trK("Kopieren nicht möglich.")),
              );
            }}
          >
            {trK("Link kopieren")}
          </DropdownItem>
          {pdf && !meH?.isGuest && (
            <DropdownItem icon={<FileDown size={16} />} onSelect={() => setPdfOpen(true)}>
              {trK("Als PDF …")}
            </DropdownItem>
          )}
          {canEdit && (
            <DropdownItem icon={<ImageIcon size={16} />} onSelect={() => window.dispatchEvent(new CustomEvent('kaba-cover-edit', { detail: card.id }))}>
              {card.cover ? trK("Titelbild bearbeiten") : trK("Titelbild hinzufügen")}
            </DropdownItem>
          )}
          {canEdit && (
            <>
              <DropdownSeparator />
              <DropdownItem icon={<Archive size={16} />} onSelect={archive}>
                {trK("Archivieren")}
              </DropdownItem>
            </>
          )}
        </DropdownContent>
      </DropdownMenu>
      {pdfOpen && <CardPdfDialog cardId={card.id} open={pdfOpen} onClose={() => setPdfOpen(false)} />}
    </>
  );
}

/* ---------- Körper: Arbeitsstand, Warnungen, Reiter ---------- */

function CardDetailBody({
  card,
  snapshot,
  canEdit,
  tab: urlTab,
  commentId,
  mode,
  tabs,
}: {
  mode: DetailMode;
  tabs: TabItem[];
  card: CardDetailT;
  snapshot: BoardSnapshot;
  canEdit: boolean;
  tab: CardTab;
  commentId: string | null;
}) {
  const boardId = snapshot.board.id;
  const update = useUpdateCard(boardId);
  const move = useMoveCard(boardId);
  const qc = useQueryClient();
  const columns = useMemo(() => [...snapshot.columns].sort(byPosition), [snapshot.columns]);
  const save = (patch: UpdateCardInput) => update.mutate({ id: card.id, patch });
  const refresh = () => qc.invalidateQueries({ queryKey: cardKey(card.id) });

  // 0.107: Im Vollbild steht die Übersicht (ab 1600 px auch „Details“) immer da; rechts wechseln die übrigen Bereiche
  const full = mode !== 'side';
  const fixed: CardTab[] = mode === 'wide' ? ['uebersicht', 'details'] : full ? ['uebersicht'] : [];
  const tab: CardTab = fixed.includes(urlTab) ? (mode === 'wide' ? 'kommentare' : 'details') : urlTab;
  const shown = (id: CardTab) => id === tab || fixed.includes(id);

  // Reiter erst beim ersten Öffnen einhängen, danach nur verbergen
  const [visited, setVisited] = useState<Set<CardTab>>(() => new Set([tab]));
  useEffect(() => {
    setVisited((v) => (v.has(tab) ? v : new Set(v).add(tab)));
  }, [tab]);
  const [coverOpen, setCoverOpen] = useState(false);
  // Gemeinsame Dateivorschau (Dateien, Übersicht, Titelbild); gemerkt wird die Datei, nicht die Position
  const [previewId, setPreviewId] = useState<string | null>(null);
  const previewIndex = previewId ? card.attachments.findIndex((a) => a.id === previewId) : -1;
  // „⋯ → Titelbild hinzufügen“ im Kopf öffnet den Titelbild-Bereich hier in der Übersicht
  useEffect(() => {
    const on = (e: Event) => {
      if ((e as CustomEvent<string>).detail !== card.id) return;
      setCardTab('uebersicht');
      setCoverOpen(true);
    };
    window.addEventListener('kaba-cover-edit', on);
    return () => window.removeEventListener('kaba-cover-edit', on);
  }, [card.id]);

  /* ---------- Uploads (Einfügen und Ablegen funktionieren in jedem Reiter) ---------- */
  const [uploading, setUploading] = useState<string[]>([]);
  const setCover = (cover: Cover | null) => save({ cover });
  const upload = async (files: FileList | File[], asCover = false) => {
    for (const file of Array.from(files)) {
      setUploading((u) => [...u, file.name]);
      try {
        const form = new FormData();
        form.append('file', file);
        if (asCover) form.append('asCover', '1');
        await api.upload<Attachment>(`/api/cards/${card.id}/attachments`, form);
        const fresh = await api.get<CardDetailT>(`/api/cards/${card.id}`);
        qc.setQueryData(cardKey(card.id), fresh);
        upsertCards(qc, boardId, [fresh]);
        if (!asCover && file.type.startsWith('image/') && !fresh.cover) {
          const att = fresh.attachments[fresh.attachments.length - 1];
          if (att?.isImage)
            toast.info(trK("Bild hochgeladen."), {
              label: trK("Als Titelbild verwenden"),
              run: () => setCover({ type: 'image', attachmentId: att.id, size: 'half', focusX: 0.5, focusY: 0.5 }),
            });
        }
      } catch (err) {
        toast.error(trK("Upload fehlgeschlagen: {0}", (err as Error).message));
      } finally {
        setUploading((u) => u.filter((n) => n !== file.name));
      }
    }
  };
  useEffect(() => {
    if (!canEdit) return;
    const onPaste = (e: ClipboardEvent) => {
      // Eingabeflächen mit eigener Einfüge-Behandlung (z. B. Kommentar-Editor) nicht doppelt verarbeiten
      if ((e.target as HTMLElement | null)?.closest?.('[data-own-paste]')) return;
      const files = e.clipboardData?.files;
      if (files && files.length) {
        e.preventDefault();
        void upload(files);
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [card.id, canEdit]);
  const [dropActive, setDropActive] = useState(false);
  // Zu einem Abschnitt unter „Details“ springen und dort den Fokus setzen (nur für Angaben, die dort bearbeitet werden)
  const goTo = (to: CardTab | null, anchor: string) => {
    if (to && !shown(to)) setCardTab(to);
    window.setTimeout(() => {
      // Fallback: Feld nicht (mehr) da → Abschnitt „Eigene Felder“
      const el = document.getElementById(anchor) ?? (anchor.startsWith('kd-feld-') ? document.getElementById('kd-felder') : null);
      el?.scrollIntoView({ block: 'center' });
      el?.focus({ preventScroll: true });
    }, 60);
  };
  const goDetails = (anchor: string) => goTo('details', anchor);

  const panel = (id: CardTab, children: ReactNode) =>
    visited.has(id) || shown(id) ? (
      <div
        role={fixed.includes(id) ? 'region' : 'tabpanel'}
        id={`kt-panel-${id}`}
        aria-label={TAB_LABEL[id]}
        hidden={!shown(id)}
        inert={!shown(id)}
        tabIndex={0}
        className={cx(
          'flex flex-col gap-4 p-3 outline-none focus-visible:ring-2 focus-visible:ring-accent/40 focus-visible:ring-inset sm:p-4',
          // Jede Spalte scrollt für sich; lange Texte bleiben in lesbarer Breite
          full && 'overflow-y-auto overscroll-contain *:shrink-0',
          full && id === 'uebersicht' && 'col-start-1 row-span-2 row-start-1 px-[max(1rem,calc((100%-54rem)/2))]!',
          full && id !== 'uebersicht' && 'border-l border-[var(--line)]',
          mode === 'wide' && id === 'details' && 'col-start-2 row-span-2 row-start-1',
          mode === 'wide' && id !== 'uebersicht' && id !== 'details' && 'col-start-3 row-start-2',
          mode === 'full' && id !== 'uebersicht' && 'col-start-2 row-start-2',
        )}
      >
        {children}
      </div>
    ) : null;

  return (
    <div
      className={cx('flex flex-col', full ? 'min-h-0 flex-1' : 'min-h-full', dropActive && 'ring-4 ring-accent/40 ring-inset')}
      onDragOver={(e) => {
        if (!canEdit || !e.dataTransfer.types.includes('Files')) return;
        // Der Kommentar-Editor nimmt Dateien selbst an (als Kommentar-Anhang)
        if ((e.target as HTMLElement).closest?.('[data-own-paste]')) return setDropActive(false);
        e.preventDefault();
        setDropActive(true);
      }}
      onDragLeave={() => setDropActive(false)}
      onDrop={(e) => {
        if ((e.target as HTMLElement).closest?.('[data-own-paste]')) return setDropActive(false);
        if (!canEdit || !e.dataTransfer.files.length) return;
        e.preventDefault();
        setDropActive(false);
        void upload(e.dataTransfer.files);
      }}
    >
      {/* ---------- Arbeitsstand: kompakte Zusammenfassung, scrollt mit (fest bleibt nur der Kopf) ---------- */}
      <div className={full ? 'max-h-[40vh] shrink-0 overflow-y-auto' : 'contents'}>
        <Summary card={card} snapshot={snapshot} canEdit={canEdit} columns={columns} save={save} move={move} onDetails={goDetails} onGo={goTo} />
      </div>

      {/* Gleicher Aufbau in beiden Darstellungen – beim Umschalten bleiben Eingaben und Reiter erhalten */}
      <div
        data-card-mode={mode}
        className={
          mode === 'wide'
            ? 'grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_26rem_clamp(32rem,30vw,36rem)] grid-rows-[auto_minmax(0,1fr)]'
            : full
              ? 'grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_clamp(23rem,36vw,32rem)] grid-rows-[auto_minmax(0,1fr)]'
              : 'contents'
        }
      >
      {full && (
        <nav aria-label={trK("Kartenbereiche")} className={cx('row-start-1 border-b border-l border-[var(--line)] bg-[var(--panel)]', mode === 'wide' ? 'col-start-3' : 'col-start-2')}>
          <CardTabs tabs={tabs.filter((t) => !fixed.includes(t.id))} tab={tab} orientation="horizontal" />
        </nav>
      )}
      {panel(
        'uebersicht',
        <>
          {coverOpen && canEdit ? (
            <CoverEditor card={card} upload={upload} setCover={setCover} onDone={() => setCoverOpen(false)} />
          ) : (
            <CompactCover card={card} canEdit={canEdit} onEdit={() => setCoverOpen(true)} onPreview={setPreviewId} />
          )}
          <MetaLine card={card} snapshot={snapshot} canEdit={canEdit} />
          <CardButtons boardId={snapshot.board.id} cardId={card.id} canEdit={canEdit} />
          <Description card={card} snapshot={snapshot} canEdit={canEdit} />
          <CustomFields card={card} snapshot={snapshot} canEdit={canEdit} pinnedOnly onShowAll={() => goDetails('kd-felder')} />
          <Checklist card={card} canEdit={canEdit} boardId={boardId} onChange={refresh} />
          <FilesShort card={card} canEdit={canEdit} upload={upload} uploading={uploading} onAll={() => setCardTab('dateien')} onPreview={setPreviewId} />
        </>,
      )}
      {panel(
        'details',
        <DetailsTab card={card} snapshot={snapshot} canEdit={canEdit} save={save} />,
      )}
      {panel(
        'dateien',
        <FilesTab
          card={card}
          canEdit={canEdit}
          boardId={boardId}
          uploading={uploading}
          upload={upload}
          setCover={setCover}
          refresh={refresh}
          onPreview={setPreviewId}
          members={snapshot.members}
        />,
      )}
      {panel('kommentare', <CommentsPanel cardId={card.id} snapshot={snapshot} canComment={roleAtLeast(snapshot.board.role, 'commenter')} highlightId={commentId} />)}
      {panel('verlauf', <HistoryPanel cardId={card.id} snapshot={snapshot} />)}
      </div>
      <AttachmentPreview
        items={card.attachments}
        index={previewIndex >= 0 ? previewIndex : null}
        onIndex={(i) => setPreviewId(card.attachments[i]?.id ?? null)}
        onClose={() => setPreviewId(null)}
      />
    </div>
  );
}

/* ---------- Arbeitsstand ---------- */

/**
 * Eine Zeile Zusammenfassung: Spalte · Zuständig · Frist · (Hinweise) · Erledigt. Spalte und Zuständige
 * ändert man direkt per Auswahlmenü; die Frist ist eine Zusammenfassung – bearbeitet wird sie unter
 * „Details / Planung“ (dorthin führt der Klick). Breite Hinweise nur für Fehler und Konflikte.
 */
function Summary({
  card,
  snapshot,
  canEdit,
  columns,
  save,
  move,
  onDetails,
  onGo,
}: {
  card: CardDetailT;
  snapshot: BoardSnapshot;
  canEdit: boolean;
  columns: BoardSnapshot['columns'];
  save: (p: UpdateCardInput) => void;
  move: ReturnType<typeof useMoveCard>;
  onDetails: (anchor: string) => void;
  onGo: (tab: CardTab | null, anchor: string) => void;
}) {
  const relations = useCardRelations(snapshot, card.id);
  const participations = useCardParticipationCount(snapshot, card.id);
  const [hintOpen, setHintOpen] = useState(false);
  const saveError = useSaveError(card.id);
  const { data: running } = useRunningTimer();
  const byId = useMemo(() => new Map(snapshot.cards.map((c) => [c.id, c])), [snapshot.cards]);
  const conflicts = useMemo(() => dependencyConflicts(snapshot.cards).filter((x) => x.cardId === card.id), [snapshot.cards, card.id]);
  const self = byId.get(card.id);
  const waiting = self && !card.completedAt ? openBlockers(self, byId) : [];
  // archivierte, aber unerledigte Vorgänger zählen weiter (A03 Erinnerungen)
  const waitingCount = waiting.length + (self && !card.completedAt ? (self.archivedBlockers ?? 0) : 0);
  const { data: reminderRules } = useCardReminders(card.id);
  const nextReminder = (reminderRules ?? [])
    .map((r) => r.next)
    .filter((x): x is string => !!x)
    .sort()[0];
  const column = columns.find((c) => c.id === card.columnId);
  const people = snapshot.members
    .filter((m) => card.assigneeIds.includes(m.id))
    .sort((a, b) => Number(b.id === card.ownerId) - Number(a.id === card.ownerId));
  const owner = people.find((m) => m.id === card.ownerId);
  const done = !!card.completedAt;
  const dueTone = card.dueAt ? dueState(card.dueAt, card.dueHasTime, card.completedAt) : 'none';
  const item =
    'inline-flex min-h-11 min-w-0 items-center gap-1.5 rounded-lg px-1.5 text-left hover:bg-black/5 disabled:hover:bg-transparent sm:min-h-9 dark:hover:bg-white/10';
  const peopleText = owner
    ? owner.name + (people.length > 1 ? ` +${people.length - 1}` : '')
    : people.length
      ? people.map((p) => p.name.split(/\s+/)[0]).join(', ')
      : null;
  const peopleLabel = people.length
    ? trK("Zuständig: {0}", people.map((p) => (p.id === card.ownerId ? `${p.name} (hauptverantwortlich)` : p.name)).join(', '))
    : trK("Niemand zuständig");

  const banners: { tone: 'danger' | 'warn'; text: string; action?: ReactNode }[] = [];
  if (saveError)
    banners.push({
      tone: 'danger',
      text: saveError.message,
      action: (
        <button type="button" className="min-h-8 shrink-0 font-semibold underline" onClick={() => clearSaveError()}>
          {trK("Ausblenden")}
        </button>
      ),
    });
  if (startAfterDue(card.startAt, card.startHasTime, card.dueAt, card.dueHasTime)) banners.push({ tone: 'warn', text: trK("Der Start liegt nach der Frist.") });
  for (const c of conflicts) {
    const b = byId.get(c.blockerId);
    if (b) banners.push({ tone: 'warn', text: trK("Terminkonflikt: startet, bevor „{0}“ fertig sein soll.", b.title) });
  }

  return (
    <div className="flex flex-col gap-1 border-b border-[var(--line)] bg-[var(--panel)] px-2 py-1 sm:gap-2 sm:px-4 sm:py-2">
      <div role="group" aria-label={trK("Arbeitsstand")} className="flex flex-wrap items-center gap-x-1 gap-y-0 text-sm sm:gap-x-2.5 sm:gap-y-0.5">
        <label className={cx('inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-lg px-1.5 font-medium sm:min-h-9', done && 'text-emerald-700 dark:text-emerald-400')}>
          <input
            id="kd-done"
            type="checkbox"
            checked={done}
            disabled={!canEdit}
            onChange={() => save({ completed: !done, expectedVersion: card.version })}
            className="size-[18px] accent-emerald-600"
          />
          {trK("Erledigt")}
        </label>
        <DropdownMenu>
          <DropdownTrigger asChild>
            <button type="button" disabled={!canEdit} className={cx(item, 'font-medium')} aria-label={trK("Spalte: {0} – ändern", column?.title ?? '–')}>
              <span className="truncate">{column?.title ?? '–'}</span>
              {canEdit && <ChevronDown size={14} className="shrink-0 text-[var(--ink-soft)]" aria-hidden />}
            </button>
          </DropdownTrigger>
          <DropdownContent align="start">
            <DropdownLabel>{trK("Spalte")}</DropdownLabel>
            {columns.map((c) => (
              <DropdownCheckItem
                key={c.id}
                checked={c.id === card.columnId}
                keepOpen={false}
                onChange={() => {
                  if (c.id === card.columnId) return;
                  const n = neighborsAt(snapshot.cards, c.id, card.id, Number.MAX_SAFE_INTEGER);
                  move.mutate({ cardId: card.id, columnId: c.id, beforeId: n.beforeId ?? lastId(snapshot, c.id, card.id), afterId: null });
                }}
              >
                {c.title}
              </DropdownCheckItem>
            ))}
          </DropdownContent>
        </DropdownMenu>
        <PeoplePicker card={card} snapshot={snapshot}>
          <button id="kd-people" type="button" disabled={!canEdit} className={item} aria-label={trK("{0} – ändern", peopleLabel)}>
            {people.length > 0 ? (
              <>
                <span className="flex shrink-0 -space-x-1.5">
                  {people.slice(0, 3).map((m) => (
                    <Avatar key={m.id} user={m} size={22} />
                  ))}
                </span>
                <span className="max-w-44 truncate">{peopleText}</span>
              </>
            ) : (
              <span className="text-[var(--ink-soft)]">{trK("Niemand zuständig")}</span>
            )}
          </button>
        </PeoplePicker>
        {/* Am Handy zweite, kurze Zeile: Frist und Hinweise; am Desktop in derselben Zeile */}
        <div className="flex basis-full flex-wrap items-center gap-x-1 sm:contents">
        <button
          type="button"
          className={cx(item, dueTone === 'overdue' && 'font-medium text-rose-700 dark:text-rose-300', dueTone === 'soon' && 'font-medium text-amber-700 dark:text-amber-300')}
          onClick={() => onDetails('kd-due')}
          aria-label={card.dueAt ? trK("Fällig {0} – unter Details bearbeiten", formatDue(card.dueAt, card.dueHasTime)) : trK("Keine Frist – unter Details festlegen")}
        >
          <CalendarDays size={15} className="shrink-0" aria-hidden />
          {card.dueAt ? formatDue(card.dueAt, card.dueHasTime) : <span className="text-[var(--ink-soft)]">{trK("Keine Frist")}</span>}
        </button>
        {nextReminder && (
          <button type="button" className={item} onClick={() => onDetails('kd-erinnerungen')} aria-label={trK("Nächste Erinnerung: {0} – Regeln ansehen", formatWhen(nextReminder))}>
            <BellRing size={15} className="shrink-0 text-[var(--ink-soft)]" aria-hidden /> <span className="sm:hidden">{trK("Erinnerung")}</span><span className="max-sm:hidden">{trK("Nächste Erinnerung:")}</span> {formatWhen(nextReminder)}
          </button>
        )}
        {card.blocked && (
          <>
                <button type="button" className={cx(item, 'font-medium text-rose-700 dark:text-rose-300')} onClick={() => onDetails('kd-block')}>
              <Ban size={15} aria-hidden /> {trK("Blockiert")}
            </button>
          </>
        )}
        {waitingCount > 0 && (
          <>
                <button type="button" className={item} onClick={() => onDetails('kd-deps')} title={waiting.map((w) => w.title).join(', ')}>
              <Clock size={15} className="text-[var(--ink-soft)]" aria-hidden /> {trK("Wartet auf")} {waitingCount === 1 ? trK("1 Karte") : trK("{0} Karten", waitingCount)}
            </button>
          </>
        )}
        {relations.length > 0 && (
          <button type="button" className={item} onClick={() => onDetails('kd-bezuege')} title={relations.map((r) => r.title).join(', ')}>
            <Shapes size={15} className="text-[var(--ink-soft)]" aria-hidden /> {relations.length === 1 ? trK("1 Zusammenhang") : trK("{0} Zusammenhänge", relations.length)}
          </button>
        )}
        {participations.length > 0 && (
          <button type="button" className={item} onClick={() => onDetails('kd-beteiligte')} title={participations.map((p) => p.role).join(', ')}>
            <Contact size={15} className="text-[var(--ink-soft)]" aria-hidden /> {participations.length === 1 ? trK("1 Beteiligung") : trK("{0} Beteiligungen", participations.length)}
            {participations.some((p) => !p.participantId) && <span className="text-[var(--ink-soft)]"> {trK("· offen")}</span>}
          </button>
        )}
        {running?.cardId === card.id && (
          <>
                <button type="button" className={cx(item, 'text-emerald-700 dark:text-emerald-400')} onClick={() => onDetails('kd-aufwand')}>
              <Timer size={15} aria-hidden /> {trK("Timer läuft")}
            </button>
          </>
        )}
        </div>
      </div>
      <NextStepHints card={card} columns={columns} open={hintOpen} onToggle={() => setHintOpen((x) => !x)} onGo={(t) => { const [tab, anchor] = hintTarget(t); onGo(tab, anchor); }} />
      {banners.length > 0 && (
        <ul className="flex flex-col gap-1" aria-label={trK("Hinweise zur Karte")}>
          {banners.map((w, i) => (
            <li
              key={i}
              className={cx(
                'flex items-start gap-2 rounded-lg px-2.5 py-1.5 text-sm',
                w.tone === 'danger' ? 'bg-rose-50 text-rose-800 dark:bg-rose-950/50 dark:text-rose-200' : 'bg-amber-50 text-amber-900 dark:bg-amber-950/40 dark:text-amber-200',
              )}
            >
              <AlertTriangle size={15} className="mt-0.5 shrink-0" aria-hidden />
              <span className="flex-1">{w.text}</span>
              {w.action}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function RelevanceBadge({ r }: { r: AttachmentRelevance }) {
  return <span className="mt-0.5 inline-flex w-fit rounded bg-accent-soft px-1.5 text-xs font-medium">{RELEVANCE_TEXT[r]}</span>;
}

/* ---------- 0.89 (K4): Handlungshinweis ---------- */

/** Bearbeitungsort eines Hinweisziels: Reiter und Sprungmarke */
function hintTarget(t: HintTarget): [CardTab | null, string] {
  switch (t.kind) {
    case 'field':
      return ['details', `kd-feld-${t.fieldId}`];
    case 'due':
      return ['details', 'kd-due'];
    case 'start':
      return ['details', 'kd-start'];
    case 'estimate':
      return ['details', 'kd-aufwand'];
    case 'deps':
      return ['details', 'kd-deps'];
    case 'block':
      return ['details', 'kd-block'];
    case 'checklist':
      return ['uebersicht', 'kd-checkliste'];
    case 'labels':
    case 'priority':
      return ['uebersicht', 'kd-meta'];
    case 'files':
      return ['dateien', 'kt-panel-dateien'];
    case 'assignees':
      return [null, 'kd-people'];
    case 'done':
      return [null, 'kd-done'];
  }
}

/**
 * K-R02 (Nachprüfung 01.11.2026): Der nächste Schritt wird nicht aus der Spaltenreihenfolge geraten. Ohne Auswahl
 * zeigt der Arbeitsstand nur allgemeingültige Voraussetzungen (Weitergaberegel der eigenen Spalte); wer ein Ziel
 * wählt, sieht genau die Prüfung dieses Wechsels – dieselbe Auswertung wie beim Verschieben.
 */
function NextStepHints({ card, columns, open, onToggle, onGo }: { card: CardDetailT; columns: BoardSnapshot['columns']; open: boolean; onToggle: () => void; onGo: (t: HintTarget) => void }) {
  const [target, setTarget] = useState('');
  // Ziele: andere Spalten desselben Boards in Boardreihenfolge (alle sind zulässige Wege – es gibt keine feste Abfolge)
  const targets = useMemo(() => columns.filter((c) => c.id !== card.columnId), [columns, card.columnId]);
  const anyRules = !card.completedAt && (columns.some((c) => c.id !== card.columnId && c.entryGate) || columns.some((c) => c.id === card.columnId && c.exitGate));
  const valid = !!target && targets.some((c) => c.id === target);
  const q = useQuery({
    queryKey: ['card-hints', card.id, target, card.version, card.columnId],
    queryFn: () => api.get<{ hints: CardHint[] }>(`/api/cards/${card.id}/hints?to=${target}`),
    enabled: valid,
  });
  const hints = valid ? (q.data?.hints ?? []) : (card.hints ?? []);
  if (!anyRules && !hints.length) return null;
  return (
    <div className="flex flex-col gap-1" data-next-step="">
      {targets.length > 0 && anyRules && (
        <label className="flex min-h-11 items-center gap-2 text-sm sm:min-h-9">
          <span className="shrink-0 text-[var(--ink-soft)]">{trK("Nächster Schritt")}</span>
          <select
            className="min-h-11 min-w-0 flex-1 rounded-lg border border-[var(--line)] bg-transparent px-2 sm:min-h-9"
            value={valid ? target : ''}
            onChange={(e) => setTarget(e.target.value)}
            aria-label={trK("Nächster Schritt: Zielspalte wählen")}
            data-next-step-target=""
          >
            <option value="">{trK("Noch offen – nur allgemeine Voraussetzungen")}</option>
            {targets.map((c) => (
              <option key={c.id} value={c.id}>
                {trK("Nach „")}{c.title}“
              </option>
            ))}
          </select>
        </label>
      )}
      {hints.length > 0 ? (
        <NextStepHint hints={hints} open={open} onToggle={onToggle} onGo={onGo} />
      ) : (
        valid && q.isSuccess && <p className="px-1 text-sm text-[var(--ink-soft)]" data-next-step-free="">{trK("Für diesen Schritt fehlt nichts.")}</p>
      )}
    </div>
  );
}

/**
 * Ein knapper Grund im Arbeitsstand („Für „Erledigt“ fehlt: …“); Öffnen zeigt alle Voraussetzungen mit Sprung
 * zum Bearbeitungsort. Kommt aus derselben Auswertung wie das Verschieben – verschwindet, wenn der Grund entfällt.
 */
function NextStepHint({ hints, open, onToggle, onGo }: { hints: CardHint[]; open: boolean; onToggle: () => void; onGo: (t: HintTarget) => void }) {
  const first = hints[0]!;
  return (
    <div className="rounded-lg bg-sky-50 text-sm text-sky-950 dark:bg-sky-950/40 dark:text-sky-100">
      <button type="button" onClick={onToggle} aria-expanded={open} className="flex min-h-11 w-full items-center gap-2 px-2.5 text-left sm:min-h-9">
        <ListChecks size={15} className="shrink-0" aria-hidden />
        <span className="min-w-0 flex-1 truncate">{first.text}</span>
        <ChevronDown size={15} className={cx('shrink-0 transition-transform', open && 'rotate-180')} aria-hidden />
      </button>
      {open && (
        <div className="flex flex-col gap-2 px-2.5 pb-2.5">
          {hints.map((h, i) => (
            <div key={i} className="flex flex-col gap-1">
              {hints.length > 1 && <p className="font-medium">{h.kind === 'exitGate' ? trK("Weitergeben aus „{0}“", h.columnTitle) : trK("Für „{0}“", h.columnTitle)}</p>}
              {h.message && <p>{h.message}</p>}
              <ul className="flex flex-col gap-1">
                {h.items.map((it, j) => (
                  <li key={j} className="flex flex-wrap items-center gap-x-2">
                    <span className="min-w-0 flex-1">
                      {it.text}
                      {it.note && <span className="block text-xs opacity-80">{it.note}</span>}
                    </span>
                    {it.target && (
                      <button type="button" className="min-h-11 shrink-0 font-semibold underline sm:min-h-8" onClick={() => onGo(it.target!)}>
                        {trK("Eintragen")}
                      </button>
                    )}
                  </li>
                ))}
              </ul>
              {h.canOverride && <p className="text-xs opacity-80">{trK("Als Besitzer*in kannst du die Regel beim Verschieben mit Begründung übergehen.")}</p>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/* ---------- Übersicht ---------- */

function CompactCover({ card, canEdit, onEdit, onPreview }: { card: CardDetailT; canEdit: boolean; onEdit: () => void; onPreview: (id: string) => void }) {
  const cover = card.cover;
  if (!cover) return null;
  const att = cover.type === 'image' ? card.attachments.find((a) => a.id === cover.attachmentId) : undefined;
  return (
    <div className="relative overflow-hidden rounded-xl border border-[var(--line)]">
      {cover.type === 'image' && att ? (
        <button type="button" onClick={() => onPreview(att.id)} aria-label={trK("Titelbild ansehen: {0}", att.filename)} className="block w-full cursor-zoom-in">
          <img
            src={att.thumbUrl ?? att.url}
            alt={cover.alt ?? ''}
            className="h-28 w-full object-cover"
            style={{ objectPosition: `${cover.focusX * 100}% ${cover.focusY * 100}%` }}
          />
        </button>
      ) : (
        <div className={cx('h-10', LABEL_BG[cover.color ?? 'gray'])} />
      )}
      {canEdit && (
        <button
          type="button"
          onClick={onEdit}
          className="absolute top-1.5 right-1.5 inline-flex min-h-11 items-center gap-1.5 rounded-lg px-2 text-xs font-medium text-slate-700 sm:min-h-8"
        >
          {/* Sekundäre Aktion: dezente helle Fläche, große Trefferfläche */}
          <span className="inline-flex items-center gap-1.5 rounded-md bg-white/85 px-2 py-1 shadow-sm backdrop-blur-sm hover:bg-white">
            <ImageIcon size={13} aria-hidden /> {trK("Titelbild bearbeiten")}
          </span>
        </button>
      )}
    </div>
  );
}

/**
 * Labels und Priorität – direkt hier ändern, über kleine Auswahlmenüs. (Zuständige stehen
 * im Arbeitsstand oben, nicht doppelt.)
 */
function MetaLine({ card, snapshot, canEdit }: { card: CardDetailT; snapshot: BoardSnapshot; canEdit: boolean }) {
  const [creating, setCreating] = useState(false);
  const [managing, setManaging] = useState(false);
  const labels = snapshot.labels.filter((l) => card.labelIds.includes(l.id));
  const people = snapshot.members.filter((m) => card.assigneeIds.includes(m.id));
  const prio = PRIORITIES.find((p) => p.value === card.priority);
  if (!canEdit && !labels.length && !card.priority) return null;
  const add = 'inline-flex min-h-9 items-center gap-1 rounded-lg border border-dashed border-[var(--line)] px-2.5 text-sm text-[var(--ink-soft)] hover:border-[var(--ink-soft)] hover:text-[var(--ink)] sm:min-h-8';
  const trig = 'inline-flex min-h-9 max-w-full flex-wrap items-center gap-1 rounded-lg p-0.5 text-left hover:bg-black/5 sm:min-h-8 dark:hover:bg-white/10';
  const labelChips = labels.map((l) => (
    <span key={l.id} className={cx('inline-flex min-h-7 items-center rounded-md px-2 text-xs font-medium text-white', LABEL_BG[l.color])}>
      {l.name || LABEL_NAMES[l.color]}
    </span>
  ));
  const avatars = (
    <span className="inline-flex items-center -space-x-1.5 px-0.5">
      {people.slice(0, 5).map((m) => (
        <Avatar key={m.id} user={m} size={26} />
      ))}
      {people.length > 5 && <span className="pl-2.5 text-xs text-[var(--ink-soft)]">+{people.length - 5}</span>}
    </span>
  );
  const prioText = card.priority ? trK("Priorität: {0}", prio?.label) : null;
  if (!canEdit)
    return (
      <div className="flex flex-wrap items-center gap-1.5 text-sm">
        {labelChips}
        {prioText && <span className="inline-flex min-h-7 items-center rounded-md bg-black/5 px-2 text-xs dark:bg-white/10">{prioText}</span>}
      </div>
    );
  return (
    <div className="flex flex-col gap-2">
      <div id="kd-meta" tabIndex={-1} className="flex flex-wrap items-center gap-1.5 rounded-lg text-sm outline-none focus-visible:ring-2 focus-visible:ring-accent/40">
        <LabelPicker card={card} snapshot={snapshot} onCreate={() => setCreating(true)} onManage={() => setManaging(true)}>
          {labels.length ? (
            <button type="button" className={trig} aria-label={trK("Labels: {0} – ändern", labels.map((l) => l.name || LABEL_NAMES[l.color]).join(', '))}>
              {labelChips}
            </button>
          ) : (
            <button type="button" className={add}>
              <Plus size={14} aria-hidden /> {trK("Label")}
            </button>
          )}
        </LabelPicker>
        <PriorityPicker card={card} snapshot={snapshot}>
          {prioText ? (
            <button type="button" className={cx(trig, 'bg-black/5 px-2 text-xs dark:bg-white/10')} aria-label={trK("{0} – ändern", prioText)}>
              {prioText}
            </button>
          ) : (
            <button type="button" className={add}>
              <Plus size={14} aria-hidden /> {trK("Priorität")}
            </button>
          )}
        </PriorityPicker>
      </div>
      {creating && <LabelManager boardId={snapshot.board.id} startOpen onDone={() => setCreating(false)} />}
      <LabelsDialog open={managing} snapshot={snapshot} onClose={() => setManaging(false)} />
    </div>
  );
}

function LabelPicker({ card, snapshot, onCreate, onManage, children }: { card: CardDetailT; snapshot: BoardSnapshot; onCreate: () => void; onManage: () => void; children: ReactNode }) {
  const action = useCardAction(snapshot.board.id, card.id);
  const qc = useQueryClient();
  const boardId = snapshot.board.id;
  const toggle = (id: string, on: boolean) => {
    const change = { add: on ? [id] : [], remove: on ? [] : [id] };
    // Vom aktuellen Stand im Speicher ausgehen (nicht von der vielleicht älteren Darstellung), dann geordnet senden (L01)
    const curIds = qc.getQueryData<CardDetailT>(cardKey(card.id))?.labelIds ?? card.labelIds;
    const ids = applyIdChange(curIds, change);
    qc.setQueryData<CardDetailT>(cardKey(card.id), (d) => (d ? { ...d, labelIds: ids } : d));
    const sum = qc.getQueryData<BoardSnapshot>(boardKey(boardId))?.cards.find((c) => c.id === card.id);
    if (sum) upsertCards(qc, boardId, [{ ...sum, labelIds: applyIdChange(sum.labelIds, change) }]);
    const l = snapshot.labels.find((x) => x.id === id);
    action.mutate(() =>
      queueIdChange(card.id, 'labels', change, async () => {
        let res: unknown;
        await sendOrQueue(card.id, async () => (res = await api.patch(`/api/cards/${card.id}/labels`, change)), { kind: 'labels', boardId, cardId: card.id, ...change }, trK("Label „{0}“ {1}", l?.name || (l ? LABEL_NAMES[l.color] : ''), on ? trK("hinzugefügt") : trK("entfernt")));
        return res;
      }),
    );
  };
  return (
    <DropdownMenu>
      <DropdownTrigger asChild>{children}</DropdownTrigger>
      <DropdownContent align="start">
        <DropdownLabel>Labels</DropdownLabel>
        {snapshot.labels.map((l) => (
          <DropdownCheckItem key={l.id} checked={card.labelIds.includes(l.id)} onChange={(on) => toggle(l.id, on)}>
            <span className={cx('h-3 w-6 shrink-0 rounded-full', LABEL_BG[l.color])} aria-hidden />
            {l.name || LABEL_NAMES[l.color]}
          </DropdownCheckItem>
        ))}
        {snapshot.labels.length > 0 && <DropdownSeparator />}
        <DropdownItem icon={<Plus size={16} />} onSelect={onCreate}>
          {trK("Neues Label …")}
        </DropdownItem>
        {snapshot.labels.length > 0 && (
          <DropdownItem icon={<Pencil size={16} />} onSelect={onManage}>
            {trK("Labels bearbeiten …")}
          </DropdownItem>
        )}
      </DropdownContent>
    </DropdownMenu>
  );
}

function PeoplePicker({ card, snapshot, children }: { card: CardDetailT; snapshot: BoardSnapshot; children: ReactNode }) {
  const action = useCardAction(snapshot.board.id, card.id);
  const update = useUpdateCard(snapshot.board.id);
  const qc = useQueryClient();
  const boardId = snapshot.board.id;
  const toggle = (id: string, on: boolean) => {
    const curIds = qc.getQueryData<CardDetailT>(cardKey(card.id))?.assigneeIds ?? card.assigneeIds;
    const ids = applyIdChange(curIds, { add: on ? [id] : [], remove: on ? [] : [id] });
    qc.setQueryData<CardDetailT>(cardKey(card.id), (d) => (d ? { ...d, assigneeIds: ids, ownerId: d.ownerId && !ids.includes(d.ownerId) ? null : d.ownerId } : d));
    const sum = qc.getQueryData<BoardSnapshot>(boardKey(boardId))?.cards.find((c) => c.id === card.id);
    if (sum) upsertCards(qc, boardId, [{ ...sum, assigneeIds: ids, ownerId: sum.ownerId && !ids.includes(sum.ownerId) ? null : sum.ownerId }]);
    const change = { add: on ? [id] : [], remove: on ? [] : [id] };
    const m = snapshot.members.find((x) => x.id === id);
    action.mutate(() =>
      queueIdChange(card.id, 'assignees', change, async () => {
        let res: unknown;
        await sendOrQueue(card.id, async () => (res = await api.patch(`/api/cards/${card.id}/assignees`, change)), { kind: 'assignees', boardId, cardId: card.id, ...change }, `${m?.name ?? 'Person'} ${on ? trK("zuständig") : trK("nicht mehr zuständig")}`);
        return res;
      }),
    );
  };
  const assigned = snapshot.members.filter((m) => card.assigneeIds.includes(m.id));
  return (
    <DropdownMenu>
      <DropdownTrigger asChild>{children}</DropdownTrigger>
      <DropdownContent align="start">
        <DropdownLabel>{trK("Zuständig")}</DropdownLabel>
        {snapshot.members.map((m) => (
          <DropdownCheckItem key={m.id} checked={card.assigneeIds.includes(m.id)} onChange={(on) => toggle(m.id, on)}>
            <Avatar user={m} size={22} /> {m.name}
          </DropdownCheckItem>
        ))}
        {assigned.length > 0 && (
          <>
            <DropdownSeparator />
            <DropdownLabel>{trK("Hauptverantwortlich")}</DropdownLabel>
            {assigned.map((m) => (
              <DropdownCheckItem
                key={m.id}
                checked={card.ownerId === m.id}
                keepOpen={false}
                onChange={(on) => update.mutate({ id: card.id, patch: { ownerId: on ? m.id : null } })}
              >
                <Star size={15} className={card.ownerId === m.id ? 'fill-amber-400 text-amber-500' : 'text-[var(--ink-soft)]'} aria-hidden /> {m.name}
              </DropdownCheckItem>
            ))}
          </>
        )}
      </DropdownContent>
    </DropdownMenu>
  );
}

function PriorityPicker({ card, snapshot, children }: { card: CardDetailT; snapshot: BoardSnapshot; children: ReactNode }) {
  const update = useUpdateCard(snapshot.board.id);
  return (
    <DropdownMenu>
      <DropdownTrigger asChild>{children}</DropdownTrigger>
      <DropdownContent align="start">
        <DropdownLabel>{trK("Priorität")}</DropdownLabel>
        {[...PRIORITIES].reverse().map((p) => (
          <DropdownCheckItem key={p.value} checked={card.priority === p.value} keepOpen={false} onChange={() => update.mutate({ id: card.id, patch: { priority: p.value } })}>
            {p.label}
          </DropdownCheckItem>
        ))}
      </DropdownContent>
    </DropdownMenu>
  );
}

/**
 * Beschreibung: lesen, ausdrücklich bearbeiten, speichern. Der Entwurf liegt je Karte im Speicher
 * der Seite (überlebt Reiterwechsel und Schließen). Änderungen anderer überschreiben ihn nie;
 * bei einem Konflikt bleibt der eigene Text stehen und man entscheidet.
 */
function Description({ card, snapshot, canEdit }: { card: CardDetailT; snapshot: BoardSnapshot; canEdit: boolean }) {
  const update = useUpdateCard(snapshot.board.id);
  const { data: me } = useMe();
  // 0.48: mit Verbindung gemeinsam bearbeiten; ohne (oder mit Ausstehendem) klassisch mit Entwurf und „Speichern“
  const [collabOn, setCollabOn] = useState(() => canEdit && collabCards.has(card.id));
  const presence = usePresence(snapshot.board.id);
  const writers = presence
    .filter((p) => p.userId !== me?.id && p.editing?.includes(card.id))
    .map((p) => snapshot.members.find((m) => m.id === p.userId)?.name)
    .filter((n): n is string => !!n);
  const key = draftKey(card.id, 'description');
  const baseKey = `${card.id}:descriptionBase`;
  const [draft, setDraftValue] = useDraft(key);
  const editing = draft !== undefined;
  const base = useMemo(() => {
    const raw = getDraft(baseKey);
    return raw ? (JSON.parse(raw) as { version: number; html: string }) : null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing, baseKey]);
  const [busy, setBusy] = useState(false);
  const [conflict, setConflict] = useState(false);
  const current = toHtml(card.description);
  // Nach Speichern/Abbrechen den Fokus nicht im Nichts lassen
  const editBtn = useRef<HTMLButtonElement>(null);
  const wasEditing = useRef(editing);
  useEffect(() => {
    if (wasEditing.current && !editing && (!document.activeElement || document.activeElement === document.body)) editBtn.current?.focus();
    wasEditing.current = editing;
  }, [editing]);
  const escZone = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<() => void>(() => {});
  useEffect(() => {
    const el = escZone.current;
    if (!el) return;
    const on = () => cancelRef.current();
    el.addEventListener('kaba-escape', on);
    return () => el.removeEventListener('kaba-escape', on);
  }, [editing]);
  const changedElsewhere = editing && !!base && current !== base.html;

  const start = () => {
    if (realtime.isOpen() && !cardMustQueue(card.id) && card.descriptionRev >= 0 && !collabBlocked.has(card.id)) {
      collabCards.add(card.id);
      setCollabOn(true);
      return;
    }
    setDraft(baseKey, JSON.stringify({ version: card.version, html: current }));
    setDraftValue(current);
    setConflict(false);
  };
  const finish = () => {
    setDraft(baseKey, undefined);
    setDraftValue(undefined);
    setConflict(false);
  };
  const cancel = () => {
    const dirty = (draft ?? '') !== (base?.html ?? current);
    if (dirty && !window.confirm(trK("Änderungen an der Beschreibung verwerfen?"))) return;
    finish();
  };
  cancelRef.current = cancel;
  const submit = async (force = false) => {
    if (busy || draft === undefined) return;
    const next = isEmptyHtml(draft) ? null : draft;
    if ((next ?? '') === (isEmptyHtml(current) ? '' : current)) return finish();
    // Hat jemand anderes die Beschreibung inzwischen geändert? Dann nicht still überschreiben.
    if (changedElsewhere && !force) return setConflict(true);
    setBusy(true);
    try {
      await update.mutateAsync({
        id: card.id,
        patch: { description: next, expectedVersion: card.version, ...(card.descriptionRev >= 0 ? { expectedDescriptionRev: card.descriptionRev } : {}) },
        inlineConflict: true,
      });
      finish();
    } catch (err) {
      if ((err as { inline?: boolean }).inline) setConflict(true);
      else toast.error(trK("Beschreibung nicht gespeichert: {0}", (err as Error).message));
    } finally {
      setBusy(false);
    }
  };

  const dirty = editing && (draft ?? '') !== (base?.html ?? current);
  const empty = isEmptyHtml(card.description);
  // Klick auf den Text öffnet den Editor – aber nicht bei Links oder wenn gerade Text markiert wurde
  const onReadClick = (e: React.MouseEvent) => {
    if (!canEdit) return;
    if ((e.target as HTMLElement).closest('a')) return;
    if (window.getSelection()?.toString()) return;
    start();
  };

  if (collabOn && !editing)
    return (
      <Section title={trK("Beschreibung")}>
        <CollabDescription card={card} onExit={() => setCollabOn(false)} />
      </Section>
    );

  return (
    <Section
      title={trK("Beschreibung")}
      aside={
        dirty ? (
          <span className="inline-flex items-center gap-1.5 px-2 text-xs font-medium text-amber-700 dark:text-amber-300" role="status">
            <span className="size-2 rounded-full bg-amber-500" aria-hidden /> {trK("Ungespeicherte Änderungen")}
          </span>
        ) : canEdit && !editing && !empty ? (
          <Button ref={editBtn} size="sm" variant="ghost" onClick={start} className="min-h-11 sm:min-h-9">
            <Pencil size={14} /> {trK("Bearbeiten")}
          </Button>
        ) : undefined
      }
    >
      {editing ? (
        <div className="flex flex-col gap-2" data-keep-escape ref={escZone}>
          {(changedElsewhere || conflict) && (
            <div role="alert" className="flex flex-col gap-2 rounded-lg bg-amber-50 p-2.5 text-sm text-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
              <p>
                {conflict
                  ? trK("Jemand anderes hat die Beschreibung inzwischen geändert. Dein Text ist noch da – wie soll es weitergehen?")
                  : trK("Jemand anderes hat die Beschreibung geändert, während du schreibst. Dein Entwurf bleibt erhalten.")}
              </p>
              <details className="text-xs">
                <summary className="cursor-pointer font-medium">{trK("Aktuelle Fassung ansehen")}</summary>
                <div className="mt-1 rounded border border-amber-200 bg-white/60 p-1 dark:border-amber-900 dark:bg-black/20">
                  <RichTextView value={card.description} />
                </div>
              </details>
              {conflict && (
                <div className="flex flex-wrap gap-2">
                  <Button size="sm" variant="primary" onClick={() => void submit(true)}>
                    {trK("Meine Fassung speichern")}
                  </Button>
                  <Button size="sm" onClick={finish}>
                    {trK("Meine verwerfen")}
                  </Button>
                </div>
              )}
            </div>
          )}
          <RichTextEditor initial={draft} onChange={(html) => setDraftValue(html)} onSubmit={() => void submit()} autoFocus />
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="primary" onClick={() => void submit()} disabled={busy}>
              {busy ? <Loader2 size={15} className="animate-spin" /> : <Check size={15} />} {trK("Speichern")}
            </Button>
            <Button variant="ghost" onClick={cancel}>
              {trK("Abbrechen")}
            </Button>
            <span className="text-xs text-[var(--ink-soft)]">{trK("Strg/⌘ + Enter speichert, Escape bricht ab")}</span>
          </div>
        </div>
      ) : empty ? (
        canEdit ? (
          // Leere Beschreibung: große, ganz anklickbare Fläche als Einstieg
          <button
            ref={editBtn}
            type="button"
            onClick={start}
            className="flex min-h-28 w-full flex-col items-start justify-center gap-1 rounded-lg border border-dashed border-[var(--line)] px-4 py-3 text-left hover:border-accent hover:bg-accent-soft/40 focus-visible:border-accent"
          >
            <span className="inline-flex items-center gap-1.5 font-medium text-accent-fg">
              <Plus size={16} aria-hidden /> {trK("Beschreibung hinzufügen")}
            </span>
            <span className="text-sm text-[var(--ink-soft)]">{trK("Ziel, Kontext oder Anforderungen festhalten. Klicken oder tippen, um direkt zu schreiben.")}</span>
          </button>
        ) : (
          <p className="text-sm text-[var(--ink-soft)]">{trK("Keine Beschreibung.")}</p>
        )
      ) : (
        // Vorhandener Text: Klick auf den Text bearbeitet; Links öffnen weiter, Markieren bleibt möglich
        <>
        {writers.length > 0 && (
          <p className="mb-1 flex items-center gap-1.5 text-xs text-[var(--ink-soft)]" aria-live="polite">
            <span className="size-2 animate-pulse rounded-full bg-accent" aria-hidden />
            {writers.join(', ')} {writers.length === 1 ? trK("schreibt gerade –") : trK("schreiben gerade –")} {canEdit ? trK("klick zum Mitschreiben") : trK("Änderungen erscheinen gleich")}
          </p>
        )}
        <div
          onClick={onReadClick}
          title={canEdit ? trK("Zum Bearbeiten klicken") : undefined}
          className={cx('-m-1.5 rounded-lg p-1.5', canEdit && 'cursor-text hover:bg-black/[0.03] dark:hover:bg-white/5')}
        >
          <RichTextView value={card.description} />
        </div>
        </>
      )}
    </Section>
  );
}

/* ---------- Details ---------- */

function DetailsTab({ card, snapshot, canEdit, save }: { card: CardDetailT; snapshot: BoardSnapshot; canEdit: boolean; save: (p: UpdateCardInput) => void }) {
  const { data: me } = useMe();
  return (
    <>
      <Section id="kd-planung" title={trK("Planung")}>
        <div className="grid grid-cols-1 gap-3 min-[420px]:grid-cols-2">
          <DateTimeField
            id="kd-start"
            label="Start"
            date={card.startAt ? calendarDate(card.startAt, card.startHasTime) : ''}
            time={card.startAt && card.startHasTime ? timeOf(card.startAt) : null}
            disabled={!canEdit}
            error={startAfterDue(card.startAt, card.startHasTime, card.dueAt, card.dueHasTime) ? trK("Der Start liegt nach der Frist.") : null}
            onCommit={(date, time) => {
              const iso = fromDateInputs(date, time);
              if (iso && card.dueAt && startAfterDue(iso, !!time, card.dueAt, card.dueHasTime))
                return trK("Der Start liegt nach der Frist ({0}). Wähle einen früheren Start oder ändere zuerst die Frist.", formatDue(card.dueAt, card.dueHasTime));
              save({ startAt: iso, startHasTime: !!iso && !!time, expectedVersion: card.version });
              return null;
            }}
          />
          <DateTimeField
            id="kd-due"
            label={trK("Frist")}
            date={card.dueAt ? calendarDate(card.dueAt, card.dueHasTime) : ''}
            time={card.dueAt && card.dueHasTime ? timeOf(card.dueAt) : null}
            disabled={!canEdit}
            onCommit={(date, time) => {
              const iso = fromDateInputs(date, time);
              if (iso && card.startAt && startAfterDue(card.startAt, card.startHasTime, iso, !!time))
                return trK("Die Frist liegt vor dem Start ({0}). Wähle eine spätere Frist oder ändere zuerst den Start.", formatDue(card.startAt, card.startHasTime));
              save({ dueAt: iso, dueHasTime: !!iso && !!time, expectedVersion: card.version });
              return null;
            }}
          />
        </div>
        <p className="-mt-1 text-xs text-[var(--ink-soft)]">{trK("Zeiten in")} {localTimeZone()} {trK("· 24-Stunden-Format")}</p>
        {me && !me.isGuest && <p className="text-xs text-[var(--ink-soft)]">{trK("Start und Frist erscheinen als Hinweise in deiner Tagesplanung, wenn du zuständig bist oder die Aufgabe selbst eingeplant hast. Arbeitszeit planst du darunter ein.")}</p>}
        <SeriesSection card={card} snapshot={snapshot} canEdit={canEdit} />
      </Section>

      {me && !me.isGuest && <Suspense fallback={<p role="status">{trK("Arbeitszeit wird geladen …")}</p>}>
        <PersonalPlanning key={card.id} cardId={card.id} version={card.version} />
      </Suspense>}

      <Section id="kd-aufwand" title={trK("Aufwand")}>
        <TimeSection card={card} snapshot={snapshot} canEdit={canEdit} part="time" />
      </Section>

      <Dependencies id="kd-deps" cardId={card.id} snapshot={snapshot} canEdit={canEdit}>
        {(canEdit || card.blocked) && (
          <>
            <ToggleChip
              id="kd-block"
              active={card.blocked}
              disabled={!canEdit}
              onClick={() => save({ blocked: !card.blocked })}
              icon={<Ban size={15} />}
              activeClass="bg-rose-600 text-white border-rose-600"
            >
              {card.blocked ? trK("Blockiert (aufheben)") : trK("Von Hand als blockiert markieren")}
            </ToggleChip>
            {card.blocked && (
              <Field label={trK("Grund der Blockierung")}>
                <input
                  className={inputCls}
                  defaultValue={card.blockedReason ?? ''}
                  placeholder={trK("z. B. Warten auf Freigabe von …")}
                  readOnly={!canEdit}
                  onBlur={(e) => e.target.value !== (card.blockedReason ?? '') && save({ blockedReason: e.target.value || null })}
                />
              </Field>
            )}
          </>
        )}
      </Dependencies>

      <Relations id="kd-bezuege" cardId={card.id} snapshot={snapshot} canEdit={canEdit} />

      <CardParticipants id="kd-beteiligte" cardId={card.id} snapshot={snapshot} canEdit={canEdit} />

      <CardReminders
        cardTitle={card.title}
        ctx={{
          boardId: snapshot.board.id,
          cardId: card.id,
          columns: snapshot.columns,
          canEditCard: canEdit,
          isOwner: snapshot.board.role === 'owner',
          meId: me?.id,
        }}
      />

      <CustomFields id="kd-felder" card={card} snapshot={snapshot} canEdit={canEdit} />

      {card.formOrigin ? (
        <FormOriginLine cardId={card.id} origin={card.formOrigin} />
      ) : (
        <p className="px-1 text-xs text-[var(--ink-soft)]">{trK("Erstellt am")} {new Date(card.createdAt).toLocaleString(uiRegion())}</p>
      )}
    </>
  );
}

/** Herkunft aus einem Formular: eine kompakte Zeile, Antworten auf Wunsch (M03) */
function FormOriginLine({ cardId, origin }: { cardId: string; origin: NonNullable<CardDetailT['formOrigin']> }) {
  const [open, setOpen] = useState(false);
  return (
    <p className="flex flex-wrap items-center gap-x-1.5 px-1 text-xs text-[var(--ink-soft)]">
      <span>
        {trK("Über Formular „")}{origin.formTitle}{trK("“ eingegangen am")} {new Date(origin.at).toLocaleString(uiRegion(), { dateStyle: 'medium', timeStyle: 'short' })} · {origin.number}
        {origin.submitterName ? trK(" · von {0}", origin.submitterName) : origin.contact ? ` · ${origin.contact}` : ''}
      </span>
      <button type="button" className="min-h-9 text-accent-fg underline-offset-2 hover:underline" onClick={() => setOpen(true)}>
        {trK("Originaleinsendung ansehen")}
      </button>
      <SubmissionDialog cardId={cardId} open={open} onClose={() => setOpen(false)} />
    </p>
  );
}

/* ---------- Dateien ---------- */

/** Übersicht: höchstens drei Dateien als Vorschau, Verweis auf alle, „Datei oder Bild hinzufügen“ – dieselben Anhänge wie unter „Dateien“ */
function FilesShort({
  card,
  canEdit,
  upload,
  uploading,
  onAll,
  onPreview,
}: {
  card: CardDetailT;
  canEdit: boolean;
  upload: (files: FileList | File[], asCover?: boolean) => Promise<void>;
  uploading: string[];
  onAll: () => void;
  onPreview: (id: string) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const { data: me } = useMe();
  const [fromLib, setFromLib] = useState(false);
  const files = card.attachments;
  if (!files.length && !canEdit) return null;
  // 0.89: eingeordnete Unterlagen (Briefing, Referenz, Ergebnis) zuerst, sonst die neuesten
  const rank = (x: Attachment) => (x.relevance ? ATTACHMENT_RELEVANCE.indexOf(x.relevance) : 9);
  const shown = [...files].reverse().sort((x, y) => rank(x) - rank(y)).slice(0, 3);
  return (
    <Section
      title={trK("Dateien")}
      aside={
        files.length > 0 ? (
          <SectionAction onClick={onAll}>
            {files.length > 3 ? trK("Alle {0} Dateien →", files.length) : trK("Alle Dateien →")}
          </SectionAction>
        ) : undefined
      }
    >
      {shown.length > 0 && (
        <ul className="grid grid-cols-1 gap-2 min-[420px]:grid-cols-3">
          {shown.map((a) => (
            <li key={a.id} className="min-w-0">
              <button
                type="button"
                onClick={() => onPreview(a.id)}
                aria-label={trK("Vorschau: {0}", a.filename)}
                className="flex min-h-11 w-full items-center gap-2 rounded-lg p-1 text-left hover:bg-black/[0.03] min-[420px]:flex-col min-[420px]:items-stretch dark:hover:bg-white/5"
              >
                {a.thumbUrl ? (
                  <img src={a.thumbUrl} alt="" className="size-10 shrink-0 rounded-md object-cover min-[420px]:aspect-[4/3] min-[420px]:h-auto min-[420px]:w-full" />
                ) : (
                  <span className="flex size-10 shrink-0 items-center justify-center rounded-md bg-black/5 min-[420px]:aspect-[4/3] min-[420px]:h-auto min-[420px]:w-full dark:bg-white/10">
                    <FileIcon mime={a.mime} filename={a.filename} size={20} />
                  </span>
                )}
                <span className="min-w-0 truncate text-sm">{a.filename}</span>
                {a.relevance && <RelevanceBadge r={a.relevance} />}
              </button>
            </li>
          ))}
        </ul>
      )}
      {uploading.map((n) => (
        <div key={n} className="flex items-center gap-2 text-sm text-[var(--ink-soft)]" role="status">
          <Loader2 size={15} className="animate-spin" /> {n} {trK("wird hochgeladen …")}
        </div>
      ))}
      {canEdit && (
        <>
          <span className="flex flex-wrap gap-x-4">
            <button type="button" onClick={() => input.current?.click()} className="inline-flex min-h-11 items-center gap-1.5 self-start rounded-lg px-1 text-sm font-medium text-accent-fg hover:underline">
              <Plus size={16} aria-hidden /> {trK("Datei oder Bild hinzufügen")}
            </button>
            {!me?.isGuest && (
              <button type="button" onClick={() => setFromLib(true)} className="inline-flex min-h-11 items-center gap-1.5 self-start rounded-lg px-1 text-sm font-medium text-accent-fg hover:underline">
                <Library size={16} aria-hidden /> {trK("Aus Bibliothek")}
              </button>
            )}
          </span>
          <LibraryPickDialog open={fromLib} boardId={card.boardId} cardId={card.id} onClose={() => setFromLib(false)} />
          <input
            ref={input}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              if (e.target.files?.length) void upload(e.target.files);
              e.target.value = '';
            }}
          />
        </>
      )}
    </Section>
  );
}

function FilesTab({
  card,
  canEdit,
  boardId,
  uploading,
  upload,
  setCover,
  refresh,
  onPreview,
  members,
}: {
  card: CardDetailT;
  canEdit: boolean;
  boardId: string;
  members: BoardSnapshot['members'];
  uploading: string[];
  upload: (files: FileList | File[], asCover?: boolean) => Promise<void>;
  setCover: (c: Cover | null) => void;
  refresh: () => void;
  onPreview: (id: string) => void;
}) {
  const action = useCardAction(boardId, card.id);
  const fileInput = useRef<HTMLInputElement>(null);
  const cameraInput = useRef<HTMLInputElement>(null);
  const { data: me } = useMe();
  const lib = !me?.isGuest;
  const [fromLib, setFromLib] = useState(false);
  const [toLib, setToLib] = useState<{ id: string; name: string } | null>(null);
  // 0.58: Ablegen auch in die Team-Bibliothek – nur wenn das Board zu einem Team gehört und ich dort ändern darf
  const teamId = useQueryClient().getQueryData<BoardSnapshot>(boardKey(boardId))?.board.teamId ?? null;
  const teamLib = useQuery({
    queryKey: ['library', `team:${teamId}`, 'can-edit'],
    queryFn: () => api.get<{ canEdit?: boolean; teamName?: string }>(`/api/teams/${teamId}/library?type=all`).catch(() => null),
    enabled: !!toLib && !!teamId,
    staleTime: 30_000,
  });
  const targets: { label: string; scope: LibraryScope }[] | undefined =
    teamId && teamLib.data?.canEdit
      ? [
          { label: 'Board', scope: { kind: 'board', boardId } },
          { label: 'Team', scope: { kind: 'team', teamId } },
        ]
      : undefined;
  const cover = card.cover;
  const authorName = (id: string | null) => members.find((m) => m.id === id)?.name ?? trK("ehemaligem Mitglied");
  return (
    <>
      <Section
        title={trK("Dateien")}
        aside={
          canEdit ? (
            <span className="flex items-center">
              <span className="sm:hidden">
                <SectionAction onClick={() => cameraInput.current?.click()}>
                  <Camera size={15} aria-hidden /> {trK("Foto")}
                </SectionAction>
              </span>
              <SectionAction onClick={() => fileInput.current?.click()}>
                <Upload size={15} aria-hidden /> {trK("Datei hinzufügen")}
              </SectionAction>
              {lib && (
                <SectionAction onClick={() => setFromLib(true)}>
                  <Library size={15} aria-hidden /> {trK("Aus Bibliothek")}
                </SectionAction>
              )}
            </span>
          ) : undefined
        }
      >
        <input ref={fileInput} type="file" multiple hidden onChange={(e) => { if (e.target.files?.length) void upload(e.target.files); e.target.value = ''; }} />
        <input ref={cameraInput} type="file" accept="image/*" capture="environment" hidden onChange={(e) => { if (e.target.files?.length) void upload(e.target.files); e.target.value = ''; }} />
        {uploading.map((n) => (
          <div key={n} className="flex items-center gap-2 text-sm text-[var(--ink-soft)]" role="status">
            <Loader2 size={15} className="animate-spin" /> {n} {trK("wird hochgeladen …")}
          </div>
        ))}
        {card.attachments.length === 0 && uploading.length === 0 && (
          <p className="text-sm text-[var(--ink-soft)]">{canEdit ? trK("Noch keine Dateien. Hierher ziehen, einfügen (Strg+V) oder „Datei hinzufügen“.") : trK("Keine Dateien.")}</p>
        )}
        <ul className="-my-2 flex flex-col divide-y divide-[var(--line)]">
          {card.attachments.map((a) => (
            <li key={a.id} className="flex items-center gap-3 py-2">
              <button type="button" onClick={() => onPreview(a.id)} className="shrink-0 cursor-zoom-in" tabIndex={-1} aria-hidden>
                {a.thumbUrl ? (
                  <img src={a.thumbUrl} alt="" className="size-14 rounded-lg object-cover" style={{ backgroundImage: a.placeholder ? `url(${a.placeholder})` : undefined, backgroundSize: 'cover' }} />
                ) : (
                  <span className="flex size-14 items-center justify-center rounded-lg bg-black/5 dark:bg-white/10">
                    <FileIcon mime={a.mime} filename={a.filename} size={22} />
                  </span>
                )}
              </button>
              <div className="min-w-0 flex-1">
                <button type="button" onClick={() => onPreview(a.id)} className="block max-w-full truncate text-left text-sm font-medium hover:underline">
                  {a.filename}
                </button>
                <p className="text-xs text-[var(--ink-soft)]">
                  {formatSize(a.size)} · {new Date(a.createdAt).toLocaleDateString(uiRegion())}
                  {cover?.type === 'image' && cover.attachmentId === a.id && (" " + trK("· Titelbild"))}
                </p>
                {/* 0.89 (K2): Bedeutung an dieser Karte – Briefing, Referenz, Ergebnis (keine Freigabe) */}
                {canEdit ? (
                  <select
                    aria-label={trK("Einordnung von „{0}“", a.filename)}
                    className="mt-0.5 min-h-8 rounded-md border border-[var(--line)] bg-[var(--panel)] px-1.5 text-xs"
                    value={a.relevance ?? ''}
                    onChange={(e) => {
                      const relevance = (e.target.value || null) as AttachmentRelevance | null;
                      action.mutate(async () => {
                        await api.patch(`/api/attachments/${a.id}/relevance`, { relevance });
                        refresh();
                      });
                    }}
                  >
                    <option value="">{trK("Ohne Einordnung")}</option>
                    {ATTACHMENT_RELEVANCE.map((r) => (
                      <option key={r} value={r}>
                        {RELEVANCE_TEXT[r]}
                      </option>
                    ))}
                  </select>
                ) : (
                  a.relevance && <RelevanceBadge r={a.relevance} />
                )}
                {a.commentId && (
                  <button
                    type="button"
                    onClick={() => openCard(card.id, { tab: 'kommentare', commentId: a.commentId! })}
                    className="mt-0.5 inline-flex min-h-8 items-center gap-1 text-xs font-medium text-accent-fg hover:underline"
                  >
                    <MessageSquare size={12} aria-hidden /> {trK("Aus Kommentar von")} {authorName(a.uploaderId)}
                  </button>
                )}
                {canEdit && a.isImage && !(cover?.type === 'image' && cover.attachmentId === a.id) && (
                  <button
                    className="mt-0.5 min-h-8 text-xs font-medium text-accent-fg hover:underline"
                    onClick={() => setCover({ type: 'image', attachmentId: a.id, size: cover?.size ?? 'half', focusX: 0.5, focusY: 0.5 })}
                  >
                    {trK("Als Titelbild verwenden")}
                  </button>
                )}
                {canEdit && cover?.type === 'image' && cover.attachmentId === a.id && (
                  <button className="mt-0.5 min-h-8 text-xs font-medium text-[var(--ink-soft)] hover:underline" onClick={() => setCover(null)}>
                    {trK("Titelbild entfernen")}
                  </button>
                )}
                {a.libraryUpdate && (
                  <p className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs">
                    <span className="inline-flex items-center gap-1 font-medium text-amber-700 dark:text-amber-400">
                      <History size={12} aria-hidden /> {trK("Fassung")} {a.libraryUpdate.version} {trK("in der")} {a.libraryUpdate.team ? trK("Team-Bibliothek") : trK("Bibliothek")}
                    </span>
                    {canEdit && (
                      <button
                        type="button"
                        className="min-h-8 font-medium text-accent-fg hover:underline"
                        aria-label={trK("{0} auf Fassung {1} aktualisieren", a.filename, a.libraryUpdate.version)}
                        onClick={() => {
                          const u = a.libraryUpdate!;
                          action.mutate(async () => {
                            const r = await api.post<{ updated: number }>(`/api/library/files/${u.fileId}/update-attachments`, { attachmentIds: [a.id] });
                            refresh();
                            if (r.updated) toast.info(trK("„{0}“ zeigt jetzt Fassung {1}.", a.filename, u.version));
                          });
                        }}
                      >
                        {trK("Aktualisieren")}
                      </button>
                    )}
                  </p>
                )}
              </div>
              {canEdit && lib && (
                <button
                  type="button"
                  aria-label={trK("{0} in die Bibliothek ablegen", a.filename)}
                  title={trK("In Bibliothek ablegen")}
                  className="inline-flex size-10 items-center justify-center rounded-lg text-[var(--ink-soft)] hover:bg-black/5 dark:hover:bg-white/10"
                  onClick={() => setToLib({ id: a.id, name: a.filename })}
                >
                  <Library size={17} />
                </button>
              )}
              <a
                href={`/api/files/${a.id}/download`}
                className="inline-flex size-10 items-center justify-center rounded-lg text-[var(--ink-soft)] hover:bg-black/5 dark:hover:bg-white/10"
                aria-label={trK("{0} herunterladen", a.filename)}
                title={trK("Herunterladen")}
              >
                <Download size={17} />
              </a>
              {canEdit && (
                <button
                  aria-label={trK("{0} löschen", a.filename)}
                  className="inline-flex size-10 items-center justify-center rounded-lg text-[var(--ink-soft)] hover:bg-rose-50 hover:text-rose-600 dark:hover:bg-rose-950"
                  onClick={() => {
                    if (confirmDelete(a.filename))
                      action.mutate(async () => {
                        await api.del(`/api/attachments/${a.id}`);
                        refresh();
                      });
                  }}
                >
                  <Trash2 size={17} />
                </button>
              )}
            </li>
          ))}
        </ul>
      </Section>
      {lib && (
        <>
          <LibraryPickDialog open={fromLib} boardId={boardId} cardId={card.id} onClose={() => setFromLib(false)} />
          <FolderPicker
            open={!!toLib}
            scope={{ kind: "board", boardId }}
            title={toLib ? trK("„{0}“ in die Bibliothek ablegen", toLib.name) : trK("In die Bibliothek ablegen")}
            confirm={trK("Hier ablegen")}
            targets={targets}
            onClose={() => setToLib(null)}
            onPick={async (folderId, target) => {
              const t = toLib;
              setToLib(null);
              if (!t) return;
              try {
                await api.post(`/api/attachments/${t.id}/to-library`, { folderId, ...(target.kind === 'team' ? { teamId: target.teamId } : {}) });
                await refreshLibrary(target);
                refresh();
                toast.info(trK("„{0}“ liegt jetzt auch in der {1}.", t.name, target.kind === 'team' ? trK("Team-Bibliothek") : trK("Bibliothek")));
              } catch (err) {
                toast.error((err as Error).message);
              }
            }}
          />
        </>
      )}
    </>
  );
}

function lastId(s: BoardSnapshot, columnId: string, exclude: string): string | null {
  const list = s.cards.filter((c) => c.columnId === columnId && c.id !== exclude).sort(byPosition);
  return list[list.length - 1]?.id ?? null;
}

function confirmDelete(name: string) {
  return window.confirm(trK("„{0}“ wirklich löschen? Das lässt sich nicht rückgängig machen.", name));
}

function Field({ label, children, className, id, htmlFor }: { label: string; children: React.ReactNode; className?: string; id?: string; htmlFor?: string }) {
  // `id` macht den Abschnitt anspringbar (Fokus aus dem Arbeitsstand bzw. der Übersicht)
  return (
    <div className={cx('flex min-w-0 scroll-mt-40 flex-col gap-1.5', className)} id={id} tabIndex={id ? -1 : undefined}>
      {htmlFor ? (
        <label htmlFor={htmlFor} className="text-xs font-semibold tracking-wide text-[var(--ink-soft)] uppercase">
          {label}
        </label>
      ) : (
        <span className="text-xs font-semibold tracking-wide text-[var(--ink-soft)] uppercase">{label}</span>
      )}
      {children}
    </div>
  );
}

function ToggleChip({
  id,
  active,
  disabled,
  onClick,
  icon,
  children,
  activeClass,
}: {
  id?: string;
  active: boolean;
  disabled?: boolean;
  onClick: () => void;
  icon: React.ReactNode;
  children: React.ReactNode;
  activeClass: string;
}) {
  return (
    <button
      id={id}
      type="button"
      aria-pressed={active}
      disabled={disabled}
      onClick={onClick}
      className={cx(
        'inline-flex min-h-11 items-center gap-1.5 rounded-lg border px-3 text-sm font-medium sm:min-h-9',
        active ? activeClass : 'border-[var(--line)] hover:bg-black/5 dark:hover:bg-white/5',
      )}
    >
      {icon}
      {children}
    </button>
  );
}

/** Titelbild direkt in der Übersicht bearbeiten: Vorschau mit Bildfokus, Größe, Bild oder Farbe, Alternativtext */
function CoverEditor({
  card,
  upload,
  setCover,
  onDone,
}: {
  card: CardDetailT;
  upload: (files: FileList | File[], asCover?: boolean) => Promise<void>;
  setCover: (c: Cover | null) => void;
  onDone: () => void;
}) {
  const cover = card.cover;
  const coverAtt = cover?.type === 'image' ? card.attachments.find((a) => a.id === cover.attachmentId) : undefined;
  const images = card.attachments.filter((a) => a.isImage);
  const input = useRef<HTMLInputElement>(null);
  const doneBtn = useRef<HTMLButtonElement>(null);
  const [fromLib, setFromLib] = useState(false);
  useEffect(() => doneBtn.current?.focus({ preventScroll: true }), []);
  return (
    <section aria-label={trK("Titelbild bearbeiten")} className="flex flex-col overflow-hidden rounded-xl border border-[var(--line)] bg-[var(--panel)]">
      {cover?.type === 'image' && coverAtt && (
        <div className="relative bg-black/5">
          <img
            src={coverAtt.thumbUrl ?? coverAtt.url}
            alt={cover.alt ?? ''}
            className={cx('w-full cursor-crosshair object-cover', cover.size === 'full' ? 'aspect-[4/3]' : 'aspect-[16/9]')}
            style={{ objectPosition: `${cover.focusX * 100}% ${cover.focusY * 100}%` }}
            onClick={(e) => {
              const r = (e.target as HTMLImageElement).getBoundingClientRect();
              const fx = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
              const fy = Math.min(1, Math.max(0, (e.clientY - r.top) / r.height));
              setCover({ ...cover, focusX: Math.round(fx * 100) / 100, focusY: Math.round(fy * 100) / 100 });
            }}
          />
          <p className="absolute bottom-2 left-2 rounded bg-black/60 px-2 py-0.5 text-[11px] text-white">{trK("Bildfokus: auf die wichtigste Stelle tippen")}</p>
        </div>
      )}
      {cover?.type === 'color' && <div className={cx('h-14', LABEL_BG[cover.color ?? 'gray'])} />}
      <div className="flex flex-col gap-3 p-4">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="flex-1 text-sm font-semibold">{trK("Titelbild")}</h3>
          {cover && (
            <div className="flex gap-1" role="group" aria-label={trK("Größe auf der Karte")}>
              {(['half', 'full'] as const).map((sz) => (
                <button
                  key={sz}
                  type="button"
                  aria-pressed={cover.size === sz}
                  onClick={() => setCover({ ...cover, size: sz })}
                  className={cx('min-h-9 rounded-lg px-2.5 text-xs font-medium', cover.size === sz ? 'bg-accent text-on-accent' : 'bg-black/5 dark:bg-white/10')}
                >
                  {sz === 'half' ? trK("Oben") : trK("Ganze Karte")}
                </button>
              ))}
            </div>
          )}
          <Button ref={doneBtn} size="sm" variant="primary" onClick={onDone}>
            <Check size={15} /> {trK("Fertig")}
          </Button>
        </div>
        {images.length > 0 && (
          <div className="flex flex-wrap gap-2" role="group" aria-label={trK("Bild als Titelbild")}>
            {images.map((a) => (
              <button
                key={a.id}
                type="button"
                aria-label={trK("{0} als Titelbild", a.filename)}
                aria-pressed={cover?.type === 'image' && cover.attachmentId === a.id}
                onClick={() => setCover({ type: 'image', attachmentId: a.id, size: cover?.size ?? 'half', focusX: 0.5, focusY: 0.5 })}
                className={cx('overflow-hidden rounded-lg ring-offset-2', cover?.type === 'image' && cover.attachmentId === a.id && 'ring-2 ring-accent')}
              >
                <img src={a.thumbUrl ?? a.url} alt="" className="h-14 w-24 object-cover" />
              </button>
            ))}
          </div>
        )}
        <div className="flex flex-wrap gap-1.5" role="group" aria-label={trK("Farbe als Titelbild")}>
          {LABEL_COLORS.map((c) => (
            <button
              key={c}
              type="button"
              aria-label={trK("Farbe {0}", LABEL_NAMES[c])}
              aria-pressed={cover?.type === 'color' && cover.color === c}
              onClick={() => setCover({ type: 'color', color: c as LabelColor, size: cover?.size ?? 'half', focusX: 0.5, focusY: 0.5 })}
              className={cx('h-9 w-12 rounded-lg', LABEL_BG[c], cover?.type === 'color' && cover.color === c && 'ring-2 ring-[var(--ink)] ring-offset-2')}
            />
          ))}
        </div>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" onClick={() => input.current?.click()}>
            <Upload size={15} /> {trK("Neues Bild hochladen")}
          </Button>
          <Button size="sm" onClick={() => setFromLib(true)}>
            <Library size={15} aria-hidden /> {trK("Aus Bibliothek")}
          </Button>
          {cover && (
            <Button size="sm" variant="ghost" onClick={() => setCover(null)}>
              <Trash2 size={15} /> {trK("Titelbild entfernen")}
            </Button>
          )}
        </div>
        {cover?.type === 'image' && (
          <label className="flex flex-col gap-1 text-xs">
            <span className="font-medium">{trK("Alternativtext (für Screenreader)")}</span>
            <input
              className={inputCls}
              defaultValue={cover.alt ?? ''}
              placeholder={trK("Was zeigt das Bild?")}
              onBlur={(e) => e.target.value !== (cover.alt ?? '') && setCover({ ...cover, alt: e.target.value || null })}
            />
          </label>
        )}
        <input
          ref={input}
          type="file"
          accept="image/*"
          hidden
          onChange={(e) => {
            if (e.target.files?.length) void upload(e.target.files, true);
            e.target.value = '';
          }}
        />
      </div>
      <LibraryPickDialog open={fromLib} boardId={card.boardId} cardId={card.id} cover onClose={() => setFromLib(false)} />
    </section>
  );
}

function LabelManager({ boardId, startOpen, onDone }: { boardId: string; startOpen?: boolean; onDone?: () => void }) {
  const action = useCardAction(boardId);
  const qc = useQueryClient();
  const [open, setOpenState] = useState(!!startOpen);
  const setOpen = (o: boolean) => {
    setOpenState(o);
    if (!o) onDone?.();
  };
  const [name, setName] = useState('');
  const [color, setColor] = useState<LabelColor>('blue');
  if (!open)
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="inline-flex min-h-9 items-center gap-1 rounded-lg border border-dashed border-[var(--line)] px-2.5 text-sm text-[var(--ink-soft)]"
      >
        <Plus size={14} /> {trK("Label")}
      </button>
    );
  return (
    <form
      className="flex w-full flex-col gap-2 rounded-xl border border-[var(--line)] p-2"
      onSubmit={(e) => {
        e.preventDefault();
        action.mutate(async () => {
          await api.post(`/api/boards/${boardId}/labels`, { name: name.trim(), color });
          await qc.invalidateQueries({ queryKey: ['board', boardId] });
        });
        setName('');
        setOpen(false);
      }}
    >
      <input className={inputCls} autoFocus placeholder="Name (optional)" value={name} onChange={(e) => setName(e.target.value)} />
      <div className="flex flex-wrap gap-1.5">
        {LABEL_COLORS.map((c) => (
          <button
            key={c}
            type="button"
            aria-label={LABEL_NAMES[c]}
            aria-pressed={c === color}
            onClick={() => setColor(c)}
            className={cx('h-8 w-10 rounded-md', LABEL_BG[c], c === color && 'ring-2 ring-[var(--ink)] ring-offset-2')}
          />
        ))}
      </div>
      <div className="flex gap-2">
        <Button size="sm" variant="primary" type="submit">
          {trK("Anlegen")}
        </Button>
        <Button size="sm" variant="ghost" type="button" onClick={() => setOpen(false)}>
          {trK("Abbrechen")}
        </Button>
      </div>
    </form>
  );
}

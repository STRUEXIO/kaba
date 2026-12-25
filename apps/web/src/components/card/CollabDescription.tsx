import { trK } from '../../locale';
import { useEffect, useRef, useState } from 'react';
import { AlertCircle, Check, Loader2, WifiOff } from 'lucide-react';
import type { CardDetail } from '@kaba/shared';
import { useMe } from '../../lib/auth';
import { CollabSession, personColor, useCoEditors, useCollab } from '../../lib/collab';
import { draftKey, setDraft } from '../../lib/drafts';
import { api } from '../../lib/api';
import { toast } from '../../lib/toast';
import { Button } from '../ui/ui';
import { CollabEditor, docHtml, RichTextView, seedDoc } from './RichText';

/** Karten, deren Beschreibung gerade gemeinsam bearbeitet wird (überlebt Reiterwechsel und Neuladen des Tabs) */
const KEY = 'kaba.collabCards';
function loadCards(): string[] {
  try {
    return JSON.parse(sessionStorage.getItem(KEY) ?? '[]') as string[];
  } catch {
    return [];
  }
}
class CardSet extends Set<string> {
  private persist() {
    try {
      sessionStorage.setItem(KEY, JSON.stringify([...this]));
    } catch {
      /* privater Modus */
    }
  }
  override add(id: string) {
    super.add(id);
    if (this.persistReady) this.persist();
    return this;
  }
  override delete(id: string) {
    const r = super.delete(id);
    this.persist();
    return r;
  }
  // Beim Befüllen im Konstruktor noch nicht zurückschreiben (Feld ist dort noch nicht gesetzt)
  private persistReady = true;
}
export const collabCards = new CardSet(loadCards());
/** Karten, bei denen das gemeinsame Bearbeiten scheiterte – dort für diese Sitzung klassisch bearbeiten */
export const collabBlocked = new Set<string>();

/** Nicht Gespeichertes als klassischen Entwurf behalten (wird dann mit „Speichern“ übertragen, offline über die Reihe) */
export function keepAsDraft(card: CardDetail, html: string) {
  setDraft(`${card.id}:descriptionBase`, JSON.stringify({ version: card.version, html: card.description ?? '' }));
  setDraft(draftKey(card.id, 'description'), html);
}

/**
 * Beschreibung gemeinsam bearbeiten (0.48): Änderungen aller erscheinen sofort, gespeichert wird
 * laufend auf dem Server. „Fertig“ schließt den Editor, sobald alles gespeichert ist.
 */
export function CollabDescription({ card, onExit }: { card: CardDetail; onExit: () => void }) {
  const { data: me } = useMe();
  const [session, setSession] = useState<CollabSession | null>(null);
  const cardRef = useRef(card);
  cardRef.current = card;
  useEffect(() => {
    const s = new CollabSession(card.id, { name: me?.name ?? trK("Ich"), color: personColor(me?.id ?? card.id) }, { seed: seedDoc, read: docHtml });
    setSession(s);
    return () => {
      // Ungespeichertes noch sichern lassen; scheitert das, wird es zum Entwurf (F06)
      const id = card.id;
      s.closeGracefully((html) => {
        keepAsDraft(cardRef.current, html);
        collabCards.delete(id);
        toast.info(trK("Die letzten Änderungen an der Beschreibung konnten nicht gespeichert werden – sie liegen als Entwurf in der Karte."));
      });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [card.id]);
  const snap = useCollab(session);
  const co = useCoEditors(session, snap?.generation ?? 0);
  const [busy, setBusy] = useState(false);

  const escZone = useRef<HTMLDivElement>(null);
  const doneRef = useRef<() => void>(() => {});
  useEffect(() => {
    const el = escZone.current;
    if (!el) return;
    const on = () => doneRef.current();
    el.addEventListener('kaba-escape', on);
    return () => el.removeEventListener('kaba-escape', on);
  }, [session]);

  const done = async () => {
    if (!session || busy) return;
    setBusy(true);
    const ok = await session.flush();
    setBusy(false);
    if (!ok && !session.getSnapshot().saved) {
      // Offline oder Fehler: als Entwurf behalten, „Speichern“ überträgt später (keine Erfolgsmeldung, F06)
      const html = docHtml(session.doc);
      keepAsDraft(card, html);
      const why = session.getSnapshot().error;
      toast.error(trK("Beschreibung nicht gespeichert{0} Deine Fassung bleibt als Entwurf – mit „Speichern“ erneut versuchen.", why ? `: ${why}` : (" " + trK("(keine Verbindung)"))));
    }
    collabCards.delete(card.id);
    onExit();
  };
  doneRef.current = () => void done();

  const takeLost = async () => {
    if (!snap?.lost) return;
    try {
      await api.patch(`/api/cards/${card.id}`, { description: snap.lost, expectedVersion: card.version, expectedDescriptionRev: card.descriptionRev });
      session?.dismissLost();
    } catch (err) {
      toast.error((err as Error).message);
    }
  };

  if (!session || !snap) return null;
  const status =
    snap.state === 'error'
      ? null
      : snap.state === 'offline'
        ? { icon: <WifiOff size={13} aria-hidden />, text: snap.saved ? 'Offline' : trK("Offline – wird beim Wiederverbinden zusammengeführt") }
        : snap.saved
          ? { icon: <Check size={13} aria-hidden />, text: trK("Gespeichert") }
          : snap.error
            ? { icon: <AlertCircle size={13} aria-hidden />, text: trK("Nicht gespeichert") }
            : { icon: <Loader2 size={13} className="animate-spin" aria-hidden />, text: trK("Speichert …") };

  return (
    <div className="flex flex-col gap-2" data-keep-escape ref={escZone}>
      {co.length > 0 && (
        <p className="flex flex-wrap items-center gap-1.5 text-xs text-[var(--ink-soft)]" aria-live="polite">
          {trK("Schreibt gerade mit:")}
          {co.map((p) => (
            <span key={p.name} className="inline-flex items-center gap-1 rounded-full bg-black/[0.04] px-2 py-0.5 text-[var(--ink)] dark:bg-white/10">
              <span className="size-2 rounded-full" style={{ background: p.color }} aria-hidden />
              {p.name}
            </span>
          ))}
        </p>
      )}
      {snap.lost && (
        <div role="alert" className="flex flex-col gap-2 rounded-lg bg-amber-50 p-2.5 text-sm text-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
          <p>{trK("Die Beschreibung wurde inzwischen an anderer Stelle ersetzt. Deine letzten Änderungen sind dadurch nicht übernommen worden.")}</p>
          <details className="text-xs">
            <summary className="cursor-pointer font-medium">{trK("Deine Fassung ansehen")}</summary>
            <div className="mt-1 rounded border border-amber-200 bg-white/60 p-1 dark:border-amber-900 dark:bg-black/20">
              <RichTextView value={snap.lost} />
            </div>
          </details>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="primary" onClick={() => void takeLost()}>
              {trK("Meine Fassung übernehmen")}
            </Button>
            <Button size="sm" onClick={() => session.dismissLost()}>
              {trK("Verwerfen")}
            </Button>
          </div>
        </div>
      )}
      {snap.state === 'error' ? (
        <div role="alert" className="flex flex-col gap-2 rounded-lg bg-rose-50 p-2.5 text-sm text-rose-800 dark:bg-rose-950/40 dark:text-rose-200">
          <p>{snap.error ?? trK("Gemeinsames Bearbeiten ist gerade nicht möglich.")}</p>
          <div>
            <Button
              size="sm"
              onClick={() => {
                const html = docHtml(session.doc);
                if (!snap.saved && html) keepAsDraft(card, html);
                collabBlocked.add(card.id);
                collabCards.delete(card.id);
                onExit();
              }}
            >
              {trK("Ohne gemeinsames Bearbeiten weiter")}
            </Button>
          </div>
        </div>
      ) : snap.error ? (
        <div role="alert" className="flex flex-wrap items-center gap-2 rounded-lg bg-amber-50 p-2 text-sm text-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
          <p className="min-w-0 flex-1">{snap.error}</p>
          {!snap.saved && snap.state === 'live' && (
            <Button size="sm" onClick={() => void session.flush()}>
              {trK("Erneut speichern")}
            </Button>
          )}
        </div>
      ) : null}
      {snap.ready ? (
        <CollabEditor
          key={snap.generation}
          session={session}
          generation={snap.generation}
          user={{ name: me?.name ?? trK("Ich"), color: personColor(me?.id ?? card.id) }}
          onDone={() => void done()}
          autoFocus
        />
      ) : snap.state !== 'error' ? (
        <p className="flex min-h-32 items-center justify-center gap-2 rounded-lg border border-[var(--line)] text-sm text-[var(--ink-soft)]">
          <Loader2 size={15} className="animate-spin" aria-hidden /> {snap.state === 'offline' ? trK("Warte auf Verbindung …") : trK("Verbinde …")}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="primary" onClick={() => void done()} disabled={busy}>
          {busy ? <Loader2 size={15} className="animate-spin" /> : <Check size={15} />} {trK("Fertig")}
        </Button>
        {status && (
          <span role="status" className="inline-flex items-center gap-1 text-xs text-[var(--ink-soft)]">
            {status.icon} {status.text}
          </span>
        )}
        <span className="ml-auto hidden text-xs text-[var(--ink-soft)] sm:inline">{trK("Wird laufend gespeichert · Strg/⌘ + Enter oder Escape: fertig")}</span>
      </div>
    </div>
  );
}

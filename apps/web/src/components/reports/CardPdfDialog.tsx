import { trK } from '../../locale';
import { useEffect, useState } from 'react';
import { FileDown } from 'lucide-react';
import { CARD_SHEET_DEFAULT, CARD_SHEET_TEXT, type CardSheetOptions } from '@kaba/shared';
import { Button, Sheet } from '../ui/ui';
import { ReportStatus, useReportJob } from './ReportJob';

/** Kartenblatt als PDF: Inhalte wählen, erstellen lassen, herunterladen */
export function CardPdfDialog({ cardId, open, onClose }: { cardId: string; open: boolean; onClose: () => void }) {
  const [o, setO] = useState<CardSheetOptions>(CARD_SHEET_DEFAULT);
  const r = useReportJob();
  useEffect(() => {
    if (open) r.reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  return (
    <Sheet open={open} onOpenChange={(v) => !v && onClose()} title={trK("Karte als PDF")} side="center">
      <div className="flex flex-col gap-4 p-4">
        <p className="text-sm text-[var(--ink-soft)]">{trK("Kartenblatt mit Titel, Board, Spalte, Status, Zuständigen, Terminen, Priorität, Labels, eigenen Feldern und Beschreibung.")}</p>
        <fieldset className="flex flex-col gap-1">
          <legend className="mb-1 text-sm font-semibold">{trK("Außerdem enthalten")}</legend>
          {(Object.keys(CARD_SHEET_TEXT) as (keyof CardSheetOptions)[]).map((k) => (
            <label key={k} className="flex min-h-11 items-center gap-2.5 text-sm sm:min-h-9">
              <input type="checkbox" className="size-5 accent-[var(--color-accent)]" checked={o[k]} onChange={(e) => setO({ ...o, [k]: e.target.checked })} />
              {CARD_SHEET_TEXT[k]}
            </label>
          ))}
        </fieldset>
        <p className="text-xs text-[var(--ink-soft)]">{trK("Die PDF ist eine eigenständige Datei – ein späterer Entzug des Zugangs holt sie nicht zurück.")}</p>
        <ReportStatus r={r} />
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>{trK("Schließen")}</Button>
          <Button variant="primary" disabled={r.starting || r.active} onClick={() => void r.start({ kind: 'card', cardId, options: o })}>
            <FileDown size={16} aria-hidden /> {r.job?.status === 'done' ? trK("Neu erstellen") : 'PDF erstellen'}
          </Button>
        </div>
      </div>
    </Sheet>
  );
}

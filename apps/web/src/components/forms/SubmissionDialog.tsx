import { trK, uiRegion } from '../../locale';
import { useQuery } from '@tanstack/react-query';
import { evaluateForm, type FormSubmissionView } from '@kaba/shared';
import { api } from '../../lib/api';
import { Button, Sheet } from '../ui/ui';
import { promote } from './Waitlist';
import { Summary } from './FormRenderer';

/** Originaleinsendung: unveränderte Antworten der verwendeten Version (M03, A14) */
export function SubmissionDialog({ cardId, open, onClose }: { cardId: string; open: boolean; onClose: () => void }) {
  const { data, error, refetch } = useQuery({ queryKey: ['submission', cardId], queryFn: () => api.get<FormSubmissionView>(`/api/cards/${cardId}/submission`), enabled: open });
  return (
    <Sheet open={open} onOpenChange={(o) => !o && onClose()} title={trK("Originaleinsendung")} widthClass="sm:w-[640px]">
      <div className="flex flex-col gap-3 p-4">
        {error && <p className="text-sm">{(error as Error).message}</p>}
        {data && (
          <>
            <dl className="grid grid-cols-[8rem_1fr] gap-x-3 gap-y-1 text-sm">
              <dt className="text-[var(--ink-soft)]">{trK("Formular")}</dt>
              <dd>
                {data.formTitle} {trK("(Version")} {data.version})
              </dd>
              <dt className="text-[var(--ink-soft)]">{trK("Eingang")}</dt>
              <dd>
                {data.number} · {new Date(data.at).toLocaleString(uiRegion(), { dateStyle: 'medium', timeStyle: 'short' })}
              </dd>
              {data.submitter && (
                <>
                  <dt className="text-[var(--ink-soft)]">{trK("Eingereicht von")}</dt>
                  <dd>{data.submitter}</dd>
                </>
              )}
              {data.contact && (
                <>
                  <dt className="text-[var(--ink-soft)]">{trK("Kontaktangabe")}</dt>
                  <dd>{data.contact} {trK("(nicht geprüft)")}</dd>
                </>
              )}
              {data.waitlist !== null && (
                <>
                  <dt className="text-[var(--ink-soft)]">{trK("Warteliste")}</dt>
                  <dd className="flex flex-wrap items-center gap-2">
                    {trK("Platz")} {data.waitlist}
                    {data.canManage && (
                      <Button size="sm" onClick={async () => (await promote(data.formId, data.submissionId)) && void refetch()}>
                        {trK("Nachrücken lassen")}
                      </Button>
                    )}
                  </dd>
                </>
              )}
              <dt className="text-[var(--ink-soft)]">{trK("Zuordnung")}</dt>
              <dd>{data.route ? trK("Regel „{0}“", data.route) : trK("Standardfall")}</dd>
            </dl>
            <Summary def={data.definition} ev={evaluateForm(data.definition, data.answers)} uploads={data.files.map((f) => ({ id: f.id, key: '', name: f.name, mime: '', size: 0, status: 'ready' }))} />
            <p className="text-xs text-[var(--ink-soft)]">{trK("Spätere Änderungen an der Karte verändern diese Antworten nicht. Dateien stehen als Anhänge an der Karte.")}</p>
          </>
        )}
      </div>
    </Sheet>
  );
}

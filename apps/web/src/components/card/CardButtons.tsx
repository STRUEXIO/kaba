import { trK } from '../../locale';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Zap } from 'lucide-react';
import { api, ApiError, newOpId } from '../../lib/api';
import { toast } from '../../lib/toast';
import { Button } from '../ui/ui';
import { Section } from './Section';

interface CardButton {
  id: string;
  name: string;
  label: string;
}

/**
 * 0.63: Knöpfe aus Regeln mit dem Auslöser „Manuell“ („Zur Freigabe vorbereiten“). Dieselben Bedingungen und
 * Aktionen wie jede Regel; sind Bedingungen offen, passiert nichts und die Meldung nennt sie.
 */
export function CardButtons({ boardId, cardId, canEdit }: { boardId: string; cardId: string; canEdit: boolean }) {
  const { data } = useQuery({
    queryKey: ['automation-buttons', boardId],
    queryFn: () => api.get<CardButton[]>(`/api/boards/${boardId}/automation-buttons`),
    enabled: canEdit,
    staleTime: 30_000,
  });
  const [busy, setBusy] = useState<string | null>(null);
  if (!canEdit || !data?.length) return null;
  return (
    <Section title={trK("Abläufe")}>
      <div className="flex flex-wrap gap-2">
        {data.map((b) => (
          <Button
            key={b.id}
            disabled={busy !== null}
            title={b.name !== b.label ? b.name : undefined}
            onClick={async () => {
              setBusy(b.id);
              try {
                const r = await api.post<{ status: string; result: string | null; message: string | null }>(`/api/automations/${b.id}/run`, { cardId, opId: newOpId() });
                toast.info(r.result === 'changed' ? trK("„{0}“ ausgeführt.", b.label) : r.status === 'failed' ? `„${b.label}“: ${r.message ?? 'fehlgeschlagen'}` : trK("„{0}“: nichts zu ändern.", b.label));
              } catch (err) {
                toast.error(err instanceof ApiError ? err.message : trK("„{0}“ hat nicht geklappt.", b.label));
              } finally {
                setBusy(null);
              }
            }}
          >
            <Zap size={15} aria-hidden /> {b.label}
          </Button>
        ))}
      </div>
    </Section>
  );
}

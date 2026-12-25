import { trK } from '../../locale';
import { api, newOpId, ApiError } from '../../lib/api';
import { useMe } from '../../lib/auth';
import { newUuid, queryClient } from '../../lib/board';
import { outbox, useOutbox } from '../../lib/outbox';
import { realtime } from '../../lib/realtime';
export const watchPlannerCards = () => realtime.watchCards();
export { api, newOpId, newUuid };
export const usePlannerUser = () => useMe().data?.id ?? '';
export const plannerError = (e: unknown) =>
  e instanceof ApiError ? e.data : undefined;
export const removePlannerDraft = (id: string) => void outbox().remove(id);
export const usePlannerDrafts = () =>
  useOutbox().flatMap((e) =>
    e.kind === 'planning' && e.method === 'PUT' && e.url.includes('/blocks/')
      ? [
          {
            id: e.id,
            body: e.body,
            error: e.message ?? '',
            pending: e.status === 'pending',
          },
        ]
      : [],
  );
// Persönliche Planung hat keine Board-ID. Der Karten-Ausgangskorb darf diese Änderungen nicht
// als Boardereignisse verteilen; serverseitige opId macht identische Wiederholungen sicher.
export const plannerWrite = async (
  method: 'PUT' | 'DELETE',
  url: string,
  body: { opId: string; [key: string]: unknown },
) => {
  const box = outbox(),
    target = String(body.id ?? url.split('/').at(-1));
  try {
    if (navigator.onLine === false || box.hasPendingFor('planning:' + target))
      throw new ApiError(0, 'Offline');
    return method === 'PUT'
      ? await api.put(url, body)
      : await api.del(url, body);
  } catch (e) {
    if (
      !(e instanceof ApiError) ||
      (![0, 401, 408, 429].includes(e.status) && e.status < 500)
    )
      throw e;
    await box.add({
      id: body.opId,
      kind: 'planning',
      boardId: '',
      cardId: 'planning:' + target,
      label: trK("Persönliche Tagesplanung"),
      method,
      url,
      body,
    });
    void box.flush();
    return { queued: true };
  }
};

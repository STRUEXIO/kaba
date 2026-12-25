import { localizedFetch } from '../language';
import { trK } from '../locale';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createApiClient, type ApiClient } from '../core/api';
import { ConnectionManager } from '../core/connections';
import type { Connection } from '../core/types';
import { newId } from '../platform/device';
import { secureSecrets, sqliteRepo, wipeConnection } from '../platform/storage';

export const manager = new ConnectionManager({ repo: sqliteRepo, secrets: secureSecrets, fetch: localizedFetch, newId, wipe: wipeConnection });

interface Ctx {
  ready: boolean;
  connections: Connection[];
  active: Connection | null;
  reload: () => Promise<void>;
  activate: (id: string) => Promise<void>;
}

const ConnectionsContext = createContext<Ctx | null>(null);
const ActiveContext = createContext<{ connection: Connection; api: ApiClient } | null>(null);

export function ConnectionsProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<{ ready: boolean; connections: Connection[]; activeId: string | null }>({ ready: false, connections: [], activeId: null });
  const reload = useCallback(async () => {
    const [connections, activeId] = await Promise.all([manager.list(), manager.activeId()]);
    connections.sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt));
    setState({ ready: true, connections, activeId: connections.some((c) => c.id === activeId) ? activeId : (connections[0]?.id ?? null) });
  }, []);
  useEffect(() => void reload(), [reload]);
  const activate = useCallback(
    async (id: string) => {
      await manager.activate(id);
      await reload();
    },
    [reload],
  );
  const active = state.connections.find((c) => c.id === state.activeId) ?? null;
  const value = useMemo(() => ({ ready: state.ready, connections: state.connections, active, reload, activate }), [state, active, reload, activate]);
  return <ConnectionsContext.Provider value={value}>{children}</ConnectionsContext.Provider>;
}

export function useConnections(): Ctx {
  const c = useContext(ConnectionsContext);
  if (!c) throw new Error(trK("ConnectionsProvider fehlt"));
  return c;
}

/**
 * Eigener API-Client und eigener Query-Cache je Verbindung. Der Inhalt wird beim Wechsel neu
 * aufgebaut (key), damit kein Zustand, keine laufende Anfrage und kein Cache einer anderen
 * Instanz sichtbar bleibt. Späte Antworten landen im Cache ihrer eigenen Verbindung.
 */
export function ActiveConnection({ children }: { children: ReactNode }) {
  const { active, reload } = useConnections();
  const clients = useRef(new Map<string, { api: ApiClient; query: QueryClient }>());
  if (!active) return null;
  let entry = clients.current.get(active.id);
  if (!entry) {
    const id = active.id;
    entry = {
      api: createApiClient({
        connectionId: id,
        baseUrl: active.baseUrl,
        token: () => manager.token(id),
        fetch: localizedFetch,
        onUnauthorized: (cid) => void manager.markSignedOut(cid).then(reload),
      }),
      query: new QueryClient({ defaultOptions: { queries: { retry: 1, staleTime: 15_000 } } }),
    };
    clients.current.set(id, entry);
  }
  return (
    <ActiveContext.Provider key={active.id} value={{ connection: active, api: entry.api }}>
      <QueryClientProvider client={entry.query}>{children}</QueryClientProvider>
    </ActiveContext.Provider>
  );
}

export function useActive() {
  const c = useContext(ActiveContext);
  if (!c) throw new Error(trK("Keine aktive Verbindung"));
  return c;
}

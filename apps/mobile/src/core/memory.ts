import type { Connection, ConnectionRepo, SecretStore } from './types';

/** Ablagen im Speicher – für Tests und als Vorlage für die Geräteadapter */
export function memoryRepo(): ConnectionRepo & { rows: Map<string, Connection> } {
  const rows = new Map<string, Connection>();
  let active: string | null = null;
  return {
    rows,
    list: async () => [...rows.values()].map((c) => ({ ...c })),
    put: async (c) => void rows.set(c.id, { ...c }),
    remove: async (id) => void rows.delete(id),
    getActiveId: async () => active,
    setActiveId: async (id) => void (active = id),
  };
}

export function memorySecrets(): SecretStore & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    get: async (k) => data.get(k) ?? null,
    set: async (k, v) => void data.set(k, v),
    delete: async (k) => void data.delete(k),
  };
}

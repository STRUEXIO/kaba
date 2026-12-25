import { trK } from '../locale';
import type { Fetch } from './types';

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public data?: unknown,
  ) {
    super(message);
  }
}

export interface ApiClient {
  readonly connectionId: string;
  readonly baseUrl: string;
  get<T>(path: string): Promise<T>;
  post<T>(path: string, body?: unknown): Promise<T>;
  patch<T>(path: string, body: unknown): Promise<T>;
  put<T>(path: string, body: unknown): Promise<T>;
  del<T>(path: string, body?: unknown): Promise<T>;
  /** Absolute Adresse für relative Pfade aus Antworten (/api/files/…) – nie gegen eine andere Instanz */
  url(path: string): string;
  /** Header für Bild- und Dateiabrufe dieser Verbindung */
  authHeaders(): Promise<Record<string, string>>;
}

/**
 * Client für genau eine Verbindung. Basisadresse und Token-Quelle stehen beim Anlegen fest –
 * ein Wechsel der aktiven Instanz ändert an einem bestehenden Client nichts.
 */
export function createApiClient(opts: {
  connectionId: string;
  baseUrl: string;
  token: () => Promise<string | null>;
  fetch: Fetch;
  onUnauthorized?: (connectionId: string) => void;
}): ApiClient {
  const base = opts.baseUrl.replace(/\/+$/, '');
  const url = (path: string) => {
    if (!path.startsWith('/') || path.startsWith('//')) throw new Error(trK("Nur Pfade dieser Instanz erlaubt: {0}", path));
    return `${base}${path}`;
  };
  const authHeaders = async (): Promise<Record<string, string>> => {
    const t = await opts.token();
    return t ? { authorization: `Bearer ${t}` } : {};
  };
  async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = { accept: 'application/json', ...(await authHeaders()) };
    if (body !== undefined) headers['content-type'] = 'application/json';
    let res: Response;
    try {
      res = await opts.fetch(url(path), { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined, redirect: 'manual' });
    } catch {
      throw new ApiError(0, trK("Keine Verbindung zum Server"));
    }
    // Weitergeleitet auf einen anderen Ursprung: Antwort nicht verwenden
    if (res.url && !res.url.startsWith(`${base}/`)) throw new ApiError(0, trK("Der Server hat auf eine andere Adresse umgeleitet."));
    if (res.status === 401) opts.onUnauthorized?.(opts.connectionId);
    if (res.status === 204) return undefined as T;
    const text = await res.text();
    let data: unknown = undefined;
    try {
      data = text ? JSON.parse(text) : undefined;
    } catch {
      data = text;
    }
    if (!res.ok) {
      const msg = data && typeof data === 'object' && 'error' in data ? String((data as { error: unknown }).error) : trK("Fehler {0}", res.status);
      throw new ApiError(res.status, msg, data);
    }
    return data as T;
  }
  return {
    connectionId: opts.connectionId,
    baseUrl: base,
    url,
    authHeaders,
    get: (p) => request('GET', p),
    post: (p, b) => request('POST', p, b ?? {}),
    patch: (p, b) => request('PATCH', p, b),
    put: (p, b) => request('PUT', p, b),
    del: (p, b) => request('DELETE', p, b),
  };
}

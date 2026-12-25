import { trK } from '../locale';
export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public data?: unknown,
  ) {
    super(message);
  }
}

async function request<T>(method: string, url: string, body?: unknown, headers?: Record<string, string>): Promise<T> {
  const init: RequestInit = { method, credentials: 'same-origin', headers: { 'Accept-Language': document.documentElement.lang, ...headers } };
  if (body instanceof FormData) {
    init.body = body;
  } else if (body !== undefined) {
    (init.headers as Record<string, string>)['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  let res: Response;
  try {
    res = await fetch(url, init);
  } catch {
    throw new ApiError(0, trK("Keine Verbindung zum Server"));
  }
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  const data = text ? safeJson(text) : undefined;
  if (!res.ok) {
    const msg =
      (data && typeof data === 'object' && ('error' in data || 'message' in data)
        ? String((data as Record<string, unknown>).error ?? (data as Record<string, unknown>).message)
        : null) ?? trK("Fehler {0}", res.status);
    throw new ApiError(res.status, msg, data);
  }
  return data as T;
}

function safeJson(t: string): unknown {
  try {
    return JSON.parse(t);
  } catch {
    return t;
  }
}

const client = (headers?: () => Record<string, string>) => ({
  get: <T>(url: string) => request<T>('GET', url, undefined, headers?.()),
  post: <T>(url: string, body?: unknown) => request<T>('POST', url, body ?? {}, headers?.()),
  patch: <T>(url: string, body: unknown) => request<T>('PATCH', url, body, headers?.()),
  put: <T>(url: string, body: unknown) => request<T>('PUT', url, body, headers?.()),
  del: <T>(url: string, body?: unknown) => request<T>('DELETE', url, body, headers?.()),
  upload: <T>(url: string, form: FormData) => request<T>('POST', url, form, headers?.()),
});
export const api = client();
/** Gleiche Aufrufe mit zusätzlichen Kopfzeilen (eingebettete Formulare, 0.108) */
export const apiWith = client;

/** crypto.randomUUID gibt es nur in sicheren Kontexten (https/localhost) */
export function newOpId(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

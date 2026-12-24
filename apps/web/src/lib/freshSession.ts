/**
 * Better Auth erlaubt Passkeys und Konto-Verknüpfungen nur mit einer Anmeldung jünger als einen Tag (freshAge);
 * KaBa bleibt länger angemeldet. Dann kurz bestätigen statt „Session is not fresh“ (0.102.2).
 */
export function isNotFresh(err: unknown): boolean {
  const e = err as { message?: string; data?: unknown } | null;
  const code = e?.data && typeof e.data === 'object' ? (e.data as { code?: unknown }).code : undefined;
  return code === 'SESSION_NOT_FRESH' || /session is not fresh/i.test(e?.message ?? '');
}

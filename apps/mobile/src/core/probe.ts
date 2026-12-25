import { trK } from '../locale';
import { checkMobileConfig, INSTANCE_URL_ERRORS, normalizeInstanceUrl, type MobileConfig } from '@kaba/shared/native';
import type { Fetch } from './types';

export type ProbeResult =
  | { ok: true; baseUrl: string; host: string; config: MobileConfig; publicUrlDiffers: boolean }
  | { ok: false; reason: ProbeError; message: string };

export type ProbeError = 'input' | 'unreachable' | 'timeout' | 'redirect' | 'not-kaba' | 'server-too-old' | 'app-too-old' | 'server-error';

const MESSAGES: Record<Exclude<ProbeError, 'input'>, string> = {
  unreachable: trK("Der Server ist nicht erreichbar. Prüfe die Adresse und deine Verbindung (WLAN, Mobilfunk, VPN). Auch ein ungültiges Zertifikat führt zu diesem Fehler."),
  timeout: trK("Der Server antwortet nicht. Bitte versuche es gleich noch einmal."),
  redirect: trK("Der Server leitet auf eine andere Adresse um. Bitte gib die Adresse ein, unter der KaBa direkt erreichbar ist."),
  'not-kaba': trK("Unter dieser Adresse läuft kein KaBa – oder eine Version vor 0.56."),
  'server-too-old': trK("Dieser KaBa-Server ist zu alt für die App. Bitte den Betreiber, KaBa zu aktualisieren."),
  'app-too-old': trK("Dieser Server braucht eine neuere Version der App. Bitte aktualisiere die App."),
  'server-error': trK("Der Server meldet einen Fehler. Bitte versuche es später noch einmal."),
};

/**
 * Prüft eine eingegebene Adresse ohne Zugangsdaten: Adressregeln, Erreichbarkeit, Produkt, Version.
 * Weiterleitungen werden nicht verfolgt (keine Sitzung oder Daten an einen fremden Ursprung).
 */
export async function probeInstance(input: string, fetchFn: Fetch, opts: { allowHttpLocal?: boolean; timeoutMs?: number } = {}): Promise<ProbeResult> {
  const n = normalizeInstanceUrl(input, { allowHttpLocal: opts.allowHttpLocal });
  if (!n.ok) return { ok: false, reason: 'input', message: INSTANCE_URL_ERRORS[n.reason] };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 10_000);
  let res: Response;
  try {
    res = await fetchFn(`${n.url}/api/mobile/config`, { headers: { accept: 'application/json' }, redirect: 'manual', signal: ctrl.signal });
  } catch (e) {
    return fail((e as Error)?.name === 'AbortError' ? 'timeout' : 'unreachable');
  } finally {
    clearTimeout(timer);
  }
  if (res.status >= 300 && res.status < 400) return fail('redirect');
  if (res.type === 'opaqueredirect') return fail('redirect');
  // React Native folgt Weiterleitungen immer – dann zeigt die Endadresse den fremden Ursprung
  if (res.url && sameOrigin(res.url, n.url) === false) return fail('redirect');
  if (res.status === 404) return fail('not-kaba');
  if (res.status >= 500) return fail('server-error');
  const data = await res.json().catch(() => null);
  const c = checkMobileConfig(data);
  if (!c.ok) return fail(c.reason);
  let publicUrlDiffers = false;
  try {
    publicUrlDiffers = new URL(c.config.publicUrl).origin !== n.url;
  } catch {
    publicUrlDiffers = false;
  }
  return { ok: true, baseUrl: n.url, host: n.host, config: c.config, publicUrlDiffers };
}

function fail(reason: Exclude<ProbeError, 'input'>): ProbeResult {
  return { ok: false, reason, message: MESSAGES[reason] };
}

function sameOrigin(a: string, origin: string): boolean | null {
  try {
    return new URL(a).origin === origin;
  } catch {
    return null;
  }
}

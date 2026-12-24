/*
 * 0.108: Öffentliches Formular auf einer anderen Webseite (iframe, `/formular/…?einbetten=1`). Dort gilt:
 * kein Cookie (Browser blockieren Drittanbieter-Cookies), kein Service Worker, keine Rückfragen über `confirm`
 * (in fremden Seiten gesperrt), helle Darstellung und nur das Formular selbst – ohne Kopf und eigene Fläche.
 */
export const EMBEDDED = typeof window !== 'undefined' && window.location.pathname.startsWith('/formular/') && new URLSearchParams(window.location.search).get('einbetten') === '1';

/** Sitzungsschlüssel dieses Formulars; sessionStorage (falls erlaubt) hält den Entwurf über ein Neuladen */
const memory = new Map<string, string>();
const storeKey = (token: string) => `kaba.formular.${token.slice(0, 12)}`;
export function embedSession(token: string): string | null {
  const m = memory.get(token);
  if (m) return m;
  try {
    return sessionStorage.getItem(storeKey(token));
  } catch {
    return null;
  }
}
export function setEmbedSession(token: string, key: string) {
  memory.set(token, key);
  try {
    sessionStorage.setItem(storeKey(token), key);
  } catch {
    /* nur im Speicher */
  }
}

/** Der einbettenden Seite die Höhe melden (und nach dem Absenden: nach oben rollen). Enthält nie Inhalte. */
export function reportHeight(el: HTMLElement): () => void {
  if (!EMBEDDED || window.parent === window) return () => undefined;
  const send = () => window.parent.postMessage({ type: 'kaba-formular', height: Math.ceil(el.getBoundingClientRect().height) + 2 }, '*');
  const ro = new ResizeObserver(send);
  ro.observe(el);
  send();
  return () => ro.disconnect();
}
export function scrollToFormTop() {
  if (EMBEDDED && window.parent !== window) window.parent.postMessage({ type: 'kaba-formular', oben: true }, '*');
  else window.scrollTo({ top: 0 });
}

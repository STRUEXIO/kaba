import { trK } from '../locale';
/**
 * Text in die Zwischenablage – zuverlässig auch auf iOS/Android (übernommen aus Werft, ADR 0251). Muss direkt aus
 * einer Nutzeraktion aufgerufen werden. Erst die Clipboard-API, sonst ein unsichtbares Textfeld mit
 * `execCommand('copy')` (ältere iOS-Versionen, unsichere Kontexte wie http im lokalen Netz, verweigerte Berechtigung).
 */
export async function copyText(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      /* weiter mit dem Ersatzweg */
    }
  }
  return legacyCopy(text);
}

/** Wie `copyText`, wirft aber, wenn nicht kopiert werden konnte (für bestehende try/catch- und then/catch-Wege) */
export async function writeClipboard(text: string): Promise<void> {
  if (!(await copyText(text))) throw new Error(trK("copy failed"));
}

function legacyCopy(text: string): boolean {
  const active = document.activeElement as HTMLElement | null;
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  // iOS: sichtbar genug für eine Auswahl, aber außerhalb des Blicks; 16 px verhindert das Hineinzoomen
  area.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;font-size:16px;border:0;padding:0';
  document.body.append(area);
  let ok = false;
  try {
    area.focus({ preventScroll: true });
    area.select();
    area.setSelectionRange(0, text.length);
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  } finally {
    area.remove();
    active?.focus?.({ preventScroll: true });
  }
  return ok;
}

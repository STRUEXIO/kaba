import { trK } from '../locale.js';
/*
 * PDF-Renderer (E05): Chromium über playwright-core, ein Browser je Prozess, je Auftrag ein eigener
 * Kontext ohne JavaScript und ohne Netz (nur data:-Inhalte). Zeitlimit, Neustart nach Absturz,
 * Schließen nach Leerlauf.
 */
import { existsSync } from 'node:fs';
import { chromium, type Browser } from 'playwright-core';
import { config } from '../config.js';

const TIMEOUT_MS = 90_000;
const IDLE_MS = 5 * 60_000;
let browser: Promise<Browser> | null = null;
let idle: ReturnType<typeof setTimeout> | undefined;
let active = 0;

export class RenderError extends Error {}

function executable(): string | undefined {
  if (config.chromiumPath) return config.chromiumPath;
  try {
    const p = chromium.executablePath();
    return existsSync(p) ? p : undefined;
  } catch {
    return undefined;
  }
}

/** Ist PDF-Erstellung auf diesem Server möglich? */
export function pdfAvailable(): boolean {
  const p = executable();
  return !!p && existsSync(p);
}

async function getBrowser(): Promise<Browser> {
  if (!browser) {
    const p = executable();
    if (!p) throw new RenderError(trK("PDF-Erstellung ist auf diesem Server nicht eingerichtet (Chromium fehlt)."));
    browser = chromium
      .launch({ executablePath: p, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--no-first-run'], timeout: 30_000 })
      .then((b) => {
        b.on('disconnected', () => {
          browser = null;
        });
        return b;
      })
      .catch((e) => {
        browser = null;
        throw e;
      });
  }
  return browser;
}

function scheduleClose() {
  clearTimeout(idle);
  idle = setTimeout(() => {
    if (active === 0 && browser) {
      const b = browser;
      browser = null;
      void b.then((x) => x.close()).catch(() => undefined);
    }
  }, IDLE_MS);
  idle.unref?.();
}

export async function closeRenderer(): Promise<void> {
  clearTimeout(idle);
  const b = browser;
  browser = null;
  if (b) await b.then((x) => x.close()).catch(() => undefined);
}

/** HTML → PDF. Wirft RenderError bei Zeitüberschreitung oder Absturz. */
export async function renderPdf(html: string, opts: { landscape: boolean; headerTemplate: string; footerTemplate: string; title: string; compact?: boolean }): Promise<Buffer> {
  active++;
  clearTimeout(idle);
  const b = await getBrowser();
  const ctx = await b.newContext({ javaScriptEnabled: false, offline: true, bypassCSP: false });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const page = await ctx.newPage();
    // Keine Netzzugriffe: nur data:-Inhalte (E05)
    await page.route('**/*', (r) => (r.request().url().startsWith('data:') ? r.continue() : r.abort()));
    const work = (async () => {
      await page.setContent(html, { waitUntil: 'load', timeout: TIMEOUT_MS });
      return page.pdf({
        format: 'A4',
        landscape: opts.landscape,
        printBackground: true,
        tagged: true,
        outline: true,
        displayHeaderFooter: true,
        headerTemplate: opts.headerTemplate,
        footerTemplate: opts.footerTemplate,
        margin: opts.compact ? { top: '14mm', bottom: '14mm', left: '12mm', right: '12mm' } : { top: '18mm', bottom: '18mm', left: '14mm', right: '14mm' },
      });
    })();
    const timeout = new Promise<never>((_, rej) => {
      timer = setTimeout(() => rej(new RenderError(trK("Die Erstellung hat zu lange gedauert. Bitte wähle weniger Karten oder ohne Bilder."))), TIMEOUT_MS);
    });
    return await Promise.race([work, timeout]);
  } catch (e) {
    if (e instanceof RenderError) {
      // Hängender Browser: neu starten
      await closeRenderer();
      throw e;
    }
    throw new RenderError(trK("PDF konnte nicht erstellt werden: {0}", (e as Error).message.split('\n')[0]));
  } finally {
    clearTimeout(timer);
    await ctx.close().catch(() => undefined);
    active--;
    scheduleClose();
  }
}

/** Seitenzahl aus dem PDF (Seitenobjekte zählen) */
export function pageCount(pdf: Buffer): number {
  const m = pdf.toString('latin1').match(/\/Type\s*\/Page(?!s)/g);
  return m ? m.length : 0;
}

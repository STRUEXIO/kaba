import { trK } from './locale.js';
import { spawn, spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HTTPException } from 'hono/http-exception';
import { OFFICE_EXTENSIONS } from '@kaba/shared';
import { config } from './config.js';
import { storagePath } from './storage.js';

/**
 * Office-Vorschau (0.91): Word-, Excel-, PowerPoint- und OpenDocument-Dateien wandelt LibreOffice beim ersten
 * Öffnen in ein PDF um. Das Ergebnis liegt neben der Binärdatei (`<ordner>/office.pdf`) und verschwindet mit ihr
 * (`releaseStorage` löscht den ganzen Ordner). Mehrere Einträge mit derselben Binärdatei teilen sich das PDF.
 *
 * Sicherheit: Makros sind abgeschaltet, Verknüpfungen und externe Inhalte werden nicht nachgeladen (eigenes
 * Profil je Arbeiter, siehe `PROFILE`). Jede Umwandlung läuft mit Zeitgrenze in eigenem Prozess.
 */

/** Profil-Einstellungen: keine Makros, keine Verknüpfungen aktualisieren, keine fremden Adressen laden */
const PROFILE = `<?xml version="1.0" encoding="UTF-8"?>
<oor:items xmlns:oor="http://openoffice.org/2001/registry" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
<item oor:path="/org.openoffice.Office.Common/Security/Scripting"><prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>3</value></prop></item>
<item oor:path="/org.openoffice.Office.Common/Security/Scripting"><prop oor:name="DisableMacrosExecution" oor:op="fuse"><value>true</value></prop></item>
<item oor:path="/org.openoffice.Office.Common/Security/Scripting"><prop oor:name="BlockUntrustedRefererLinks" oor:op="fuse"><value>true</value></prop></item>
<item oor:path="/org.openoffice.Office.Common/Misc"><prop oor:name="UseOpenCL" oor:op="fuse"><value>false</value></prop></item>
<item oor:path="/org.openoffice.Office.Writer/Content/Update"><prop oor:name="Link" oor:op="fuse"><value>1</value></prop></item>
<item oor:path="/org.openoffice.Office.Calc/Content/Update"><prop oor:name="Link" oor:op="fuse"><value>1</value></prop></item>
<item oor:path="/org.openoffice.Office.Common/Load"><prop oor:name="UpdateDocMode" oor:op="fuse"><value>0</value></prop></item>
</oor:items>
`;

/** Tabellen: jedes Blatt auf eine Seite (sonst zerfallen breite Tabellen in viele Teilseiten) */
const CALC_FILTER = 'pdf:calc_pdf_Export:{"SinglePageSheets":{"type":"boolean","value":"true"}}';
const CALC_EXT = new Set(['xls', 'xlsx', 'xlsm', 'xltx', 'ods', 'ots', 'numbers']);

let available: boolean | null = null;
let version: string | null = null;

/** Ist LibreOffice auf diesem Server vorhanden? (einmal geprüft) */
export function officeAvailable(): boolean {
  if (available !== null) return available;
  const p = config.officePath;
  if (!p || /^(aus|off|false|0)$/i.test(p)) return (available = false);
  try {
    const r = spawnSync(p, ['--version'], { timeout: 20_000, encoding: 'utf8', env: { ...process.env, HOME: os.tmpdir() } });
    available = r.status === 0 && /LibreOffice/i.test(r.stdout ?? '');
    version = available ? (/LibreOffice\s+[\d.]+/i.exec(r.stdout ?? '')?.[0] ?? 'LibreOffice') : null;
  } catch {
    available = false;
  }
  return available;
}

/** Für die Administration */
export function officeStatus(): { available: boolean; version: string | null } {
  return { available: officeAvailable(), version };
}

/** Für Tests: Verfügbarkeit neu prüfen */
export function resetOfficeAvailability(): void {
  available = null;
}

/* ---------- Warteschlange (je Serverinstanz) ---------- */

let running = 0;
const waiting: (() => void)[] = [];
const inflight = new Map<string, Promise<string>>();

async function slot<T>(fn: () => Promise<T>): Promise<T> {
  if (running >= config.officeWorkers) await new Promise<void>((r) => waiting.push(r));
  running++;
  try {
    return await fn();
  } finally {
    running--;
    waiting.shift()?.();
  }
}

/** Umwandlungen, die fehlschlugen, eine Weile nicht wiederholen (kaputte Dateien sollen den Server nicht beschäftigen) */
const FAILED_RETRY_MS = 10 * 60 * 1000;

const dirOf = (storageKey: string) => storageKey.replace(/\/[^/]+$/, '');
export const officePdfKey = (storageKey: string) => `${dirOf(storageKey)}/office.pdf`;
const failedKey = (storageKey: string) => `${dirOf(storageKey)}/office.failed`;

export class OfficeError extends Error {}

/**
 * PDF zu einer Office-Datei liefern (Speicherschlüssel). Wandelt bei Bedarf um; gleichzeitige Anfragen für
 * dieselbe Datei warten auf dieselbe Umwandlung.
 */
export async function officePdf(storageKey: string, filename: string, size: number, retry = false): Promise<string> {
  const target = officePdfKey(storageKey);
  if (existsSync(storagePath(target))) return target;
  if (!officeAvailable()) throw new HTTPException(501, { message: trK("Die Vorschau für Office-Dokumente ist auf diesem Server nicht eingerichtet.") });
  if (size > config.officeMaxBytes)
    throw new HTTPException(413, { message: trK("Die Datei ist zu groß für die Vorschau (über {0} MB).", Math.round(config.officeMaxBytes / 1048576)) });
  const failed = storagePath(failedKey(storageKey));
  if (!retry) {
    const f = await stat(failed).catch(() => null);
    if (f && Date.now() - f.mtimeMs < FAILED_RETRY_MS) throw new HTTPException(422, { message: trK("Das Dokument konnte nicht für die Vorschau umgewandelt werden.") });
  }
  let job = inflight.get(target);
  if (!job) {
    job = slot(() => convert(storageKey, filename, target))
      .catch(async (err) => {
        await writeFile(failed, String(err instanceof Error ? err.message : err)).catch(() => undefined);
        console.warn(trK("Office-Vorschau fehlgeschlagen"), filename, err instanceof Error ? err.message : err);
        throw new HTTPException(422, { message: trK("Das Dokument konnte nicht für die Vorschau umgewandelt werden.") });
      })
      .finally(() => inflight.delete(target));
    inflight.set(target, job);
  }
  return job;
}

async function convert(storageKey: string, filename: string, target: string): Promise<string> {
  if (existsSync(storagePath(target))) return target;
  const work = await mkdtemp(path.join(os.tmpdir(), 'kaba-office-'));
  try {
    const profile = path.join(work, 'profile');
    await mkdir(path.join(profile, 'user'), { recursive: true });
    await writeFile(path.join(profile, 'user', 'registrymodifications.xcu'), PROFILE);
    // Eingabe mit passender Endung (LibreOffice erkennt den Filter daran), ohne den ursprünglichen Namen
    const m = /\.([a-z0-9]{1,8})$/i.exec(filename);
    const e = m && m[1]!.toLowerCase() in OFFICE_EXTENSIONS ? m[1]!.toLowerCase() : 'bin';
    const input = path.join(work, `dokument.${e}`);
    await copyFile(storagePath(storageKey), input);
    const out = path.join(work, 'out');
    await mkdir(out);
    await run(
      config.officePath,
      [
        `-env:UserInstallation=file://${profile}`,
        '--headless',
        '--invisible',
        '--nologo',
        '--nodefault',
        '--nolockcheck',
        '--norestore',
        '--convert-to',
        CALC_EXT.has(e) ? CALC_FILTER : 'pdf',
        '--outdir',
        out,
        input,
      ],
      work,
    );
    const pdf = (await readdir(out)).find((f) => f.endsWith('.pdf'));
    if (!pdf) throw new OfficeError(trK("Kein PDF erzeugt"));
    const s = await stat(path.join(out, pdf));
    if (s.size < 100) throw new OfficeError('PDF leer');
    // Erst vollständig ablegen, dann umbenennen – nie ein halbes PDF ausliefern
    const tmp = storagePath(`${target}.part`);
    await copyFile(path.join(out, pdf), tmp);
    await rename(tmp, storagePath(target));
    await rm(storagePath(failedKey(storageKey)), { force: true });
    return target;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

function run(cmd: string, args: string[], cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd,
      detached: true,
      stdio: ['ignore', 'ignore', 'pipe'],
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: cwd, LANG: 'de_DE.UTF-8', SAL_USE_VCLPLUGIN: 'svp' },
    });
    let err = '';
    child.stderr?.on('data', (d: Buffer) => (err = (err + d.toString()).slice(-2000)));
    const timer = setTimeout(() => {
      try {
        process.kill(-child.pid!, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
      reject(new OfficeError(trK("Zeitgrenze überschritten")));
    }, config.officeTimeoutMs);
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new OfficeError(trK("LibreOffice beendet mit {0}: {1}", code, err.trim().slice(-300))));
    });
  });
}

import { trK } from './locale.js';
import path from 'node:path';

function env(name: string, fallback?: string): string | undefined {
  const v = process.env[name];
  return v === undefined || v === '' ? fallback : v;
}

function databaseUrl(): string {
  const direct = env('DATABASE_URL');
  if (direct) return direct;
  const host = env('DB_HOST', 'localhost');
  const port = env('DB_PORT', '5432');
  const name = env('DB_DATABASE', 'kaba');
  const user = env('DB_USERNAME', 'kaba');
  const pass = env('DB_PASSWORD', 'kaba');
  return `postgres://${encodeURIComponent(user!)}:${encodeURIComponent(pass!)}@${host}:${port}/${name}`;
}

/** Coolify liefert je nach Version mit oder ohne Schema */
function publicUrl(): string {
  let url = env('KABA_URL', `http://localhost:${env('KABA_PORT', '3000')}`)!;
  if (!/^https?:\/\//.test(url)) url = `https://${url}`;
  return url.replace(/\/+$/, '');
}

// Zeitzone der Instanz: Tagesgrenzen für Erinnerungen und Wiederholungen ganztägiger Termine
process.env.TZ = env('TZ', 'Europe/Berlin');

const secret = env('KABA_SECRET', env('BETTER_AUTH_SECRET'));
if (process.env.NODE_ENV === 'production' && (!secret || secret.trim().length < 32 || /^(dev-secret|change-me)/i.test(secret))) {
  throw new Error(trK("KABA_SECRET muss in Produktion ein eigener Zufallswert mit mindestens 32 Zeichen sein."));
}

export const config = {
  port: Number(env('KABA_PORT', '3000')),
  publicUrl: publicUrl(),
  databaseUrl: databaseUrl(),
  secret: secret ?? 'dev-secret-bitte-in-produktion-setzen-0123456789',
  secretMissing: !secret,
  dataDir: path.resolve(env('KABA_DATA_DIR', './data')!),
  /** open = jeder darf sich registrieren; invite = nur Eingeladene (das erste Konto entsteht über die Einrichtung) */
  signup: (env('KABA_SIGNUP', 'invite') === 'open' ? 'open' : 'invite') as 'open' | 'invite',
  maxUploadBytes: Number(env('KABA_MAX_UPLOAD_MB', '50')) * 1024 * 1024,
  publicDir: path.resolve(env('KABA_PUBLIC_DIR', './public')!),
  trustedOrigins: (env('KABA_TRUSTED_ORIGINS', '') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  version: env('KABA_VERSION', '0.1.0')!,
  timeZone: process.env.TZ!,
  /** Fester Einrichtungsschlüssel (sonst zufällig, steht im Log) */
  setupKey: env('KABA_SETUP_KEY')?.trim() || null,
  /** Optional: nur diese Adresse darf das Admin-Konto anlegen */
  adminEmail: env('KABA_ADMIN_EMAIL')?.trim().toLowerCase() || null,
  /** Verzeichnis des Backup-Containers (nur lesend eingebunden) */
  backupDir: env('KABA_BACKUP_DIR', '/backups')!,
  /** Chromium für PDF-Berichte (im Image /usr/bin/chromium); leer = Playwright-Standard */
  chromiumPath: env('KABA_CHROMIUM_PATH') ?? null,
  /** Gleichzeitige PDF-Aufträge der Installation */
  pdfWorkers: Math.max(1, Math.min(4, Number(env('KABA_PDF_WORKERS', '2')))),
  /** Office-Vorschau (0.91): LibreOffice (`soffice`); „aus“ schaltet die Umwandlung ab */
  officePath: env('KABA_OFFICE', 'soffice')!,
  /** Gleichzeitige Umwandlungen je Serverinstanz */
  officeWorkers: Math.max(1, Math.min(4, Number(env('KABA_OFFICE_WORKERS', '1')) || 1)),
  /** Größte Datei, die umgewandelt wird (MB) */
  officeMaxBytes: Math.max(1, Number(env('KABA_OFFICE_MAX_MB', '50')) || 50) * 1048576,
  /** Zeitgrenze je Umwandlung (Sekunden) */
  officeTimeoutMs: Math.max(10, Number(env('KABA_OFFICE_TIMEOUT', '90')) || 90) * 1000,
};

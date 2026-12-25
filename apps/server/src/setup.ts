import { trK } from './locale.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { count } from 'drizzle-orm';
import { config } from './config.js';
import { db, schema, sql } from './db/index.js';

/**
 * Ersteinrichtung: Das erste Konto (Admin) lässt sich nur mit dem Einrichtungsschlüssel anlegen.
 * Der Schlüssel kommt aus KABA_SETUP_KEY oder wird beim Start zufällig erzeugt und nur ins
 * Container-Log geschrieben. Er gilt nur, solange es kein Konto gibt.
 */

let mintedKey: string | null = null;

/**
 * Läuft die Registrierung gerade über einen geprüften Weg? (für den Better-Auth-Hook)
 * setup = Einrichtungsschlüssel, invite = gültiger Einladungstoken (Postfach nachgewiesen)
 */
export const signupContext = new AsyncLocalStorage<{ kind: 'setup' | 'invite'; email: string } | { kind: 'guest'; name: string }>();

export async function needsSetup(): Promise<boolean> {
  const [row] = await db.select({ n: count() }).from(schema.user);
  return (row?.n ?? 0) === 0;
}

function activeKey(): string | null {
  return config.setupKey ?? mintedKey;
}

/** Beim Start: Schlüssel erzeugen und ausgeben, falls die Instanz noch nicht eingerichtet ist */
export async function announceSetup(): Promise<void> {
  if (!(await needsSetup())) return;
  if (!config.setupKey) mintedKey = randomBytes(24).toString('base64url');
  const line = '═'.repeat(64);
  const lines = [
    '',
    line,
    ("  " + trK("KaBa ist noch nicht eingerichtet.")),
    ("  " + trK("Öffne {0} und lege das Admin-Konto an.", config.publicUrl)),
    config.setupKey
      ? ("  " + trK("Einrichtungsschlüssel: Wert der Variable KABA_SETUP_KEY"))
      : ("  " + trK("Einrichtungsschlüssel: {0}", mintedKey)),
    config.adminEmail ? ("  " + trK("Nur für die E-Mail-Adresse: {0}", config.adminEmail)) : '',
    line,
    '',
  ].filter((l) => l !== '');
  console.log(lines.join('\n'));
}

function safeEqual(a: string, b: string): boolean {
  // Hash auf gleiche Länge, damit die Länge nicht über die Laufzeit verraten wird
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

export class SetupError extends Error {
  constructor(
    message: string,
    public status: 403 | 409,
  ) {
    super(message);
  }
}

/**
 * Prüft Schlüssel und Adresse und führt `create` aus. Parallele Versuche werden über eine
 * Advisory-Sperre nacheinander abgearbeitet; nach dem ersten Konto ist der Weg zu.
 */
export async function runSetup<T>(key: string, email: string, create: () => Promise<T>): Promise<T> {
  const conn = await sql.reserve();
  try {
    await conn`select pg_advisory_lock(${424250})`;
    try {
      // Erst die Datenbank fragen: Eine eingerichtete Instanz verrät nichts über Schlüssel
      if (!(await needsSetup())) throw new SetupError(trK("KaBa ist bereits eingerichtet."), 409);
      const expected = activeKey();
      if (!expected || !safeEqual(key.trim(), expected)) {
        throw new SetupError(trK("Der Einrichtungsschlüssel stimmt nicht. Du findest ihn im Container-Log."), 403);
      }
      if (config.adminEmail && email.trim().toLowerCase() !== config.adminEmail) {
        throw new SetupError(trK("Das Admin-Konto ist für eine andere E-Mail-Adresse vorgesehen (KABA_ADMIN_EMAIL)."), 403);
      }
      const result = await signupContext.run({ kind: 'setup', email: email.trim().toLowerCase() }, create);
      mintedKey = null;
      return result;
    } finally {
      await conn`select pg_advisory_unlock(${424250})`;
    }
  } finally {
    conn.release();
  }
}

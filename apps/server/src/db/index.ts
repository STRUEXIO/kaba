import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { sql as drizzleSql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { config } from '../config.js';
import * as schema from './schema.js';

export const sql = postgres(config.databaseUrl, { max: 10, onnotice: () => {} });
export const db = drizzle(sql, { schema });
export type DB = typeof db;
export type Tx = Parameters<Parameters<DB['transaction']>[0]>[0];
export { schema };

function migrationsFolder(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // dist/index.js → ../drizzle ; src/db/index.ts → ../../drizzle
  for (const candidate of [path.resolve(here, '../drizzle'), path.resolve(here, '../../drizzle')]) {
    if (existsSync(path.join(candidate, 'meta/_journal.json'))) return candidate;
  }
  throw new Error('Migrationsordner nicht gefunden');
}

export async function runMigrations(): Promise<void> {
  const migrator = postgres(config.databaseUrl, { max: 1, onnotice: () => {} });
  try {
    await migrate(drizzle(migrator), { migrationsFolder: migrationsFolder() });
  } finally {
    await migrator.end();
  }
}

/** Wartet beim Containerstart, bis PostgreSQL erreichbar ist */
export async function waitForDatabase(maxSeconds = 60): Promise<void> {
  const started = Date.now();
  for (;;) {
    try {
      await sql`select 1`;
      return;
    } catch (err) {
      if (Date.now() - started > maxSeconds * 1000) throw err;
      console.log('Warte auf Datenbank …');
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

/** Datenbankfehlercode (postgres.js setzt `code`, drizzle verpackt ihn in `cause`) */
export function pgCode(err: unknown): string | undefined {
  const e = err as { code?: string; cause?: { code?: string } } | null;
  return e?.code ?? e?.cause?.code;
}

/** Vorübergehende Konflikte, bei denen die ganze Transaktion neu laufen darf (Deadlock, Serialisierung) */
const TRANSIENT = new Set(['40P01', '40001']);

/**
 * Prüfbericht 0.63 (L01): Transaktion bei vorübergehenden Konflikten begrenzt wiederholen. Die Funktion muss
 * alles innerhalb der Transaktion neu lesen; Nebenwirkungen nur über Ereignisse/Meldungen in derselben
 * Transaktion (werden beim Abbruch mit zurückgerollt).
 */
export async function txRetry<T>(label: string, fn: (tx: Tx) => Promise<T>, attempts = 3): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await db.transaction(fn);
    } catch (err) {
      const code = pgCode(err);
      if (!code || !TRANSIENT.has(code) || i >= attempts) throw err;
      console.warn(`Transaktion ${label}: ${code}, neuer Versuch ${i + 1}/${attempts}`);
      await new Promise((r) => setTimeout(r, 15 * i + Math.random() * 25));
    }
  }
}

/**
 * Schreibtransaktion an einer Karte (Prüfbericht 0.63, L01): Kartenzeile ZUERST sperren – wie Automationen und
 * `emitCard` –, damit Kindzeilen (Labels, Checkliste, Kommentare, Zeiten …) nie vor der Kartensperre eine
 * Fremdschlüsselsperre halten (sonst Deadlock mit parallelen Änderungen). Vorübergehende Konflikte werden
 * wiederholt.
 */
export function cardTx<T>(cardId: string, fn: (tx: Tx) => Promise<T>, label = 'card'): Promise<T> {
  return txRetry(`${label} ${cardId}`, async (tx) => {
    await tx.execute(drizzleSql`select 1 from card where id = ${cardId} for update`);
    return fn(tx);
  });
}

import { trK } from './locale.js';
/*
 * Ratenlimits (D02): atomare Zähler je Schlüssel und Zeitfenster in PostgreSQL – auch bei mehreren
 * gleichzeitigen Anfragen genau. Grenzwerte über Umgebungsvariablen anpassbar.
 */
import { lt, sql } from 'drizzle-orm';
import { db, schema } from './db/index.js';

const num = (v: string | undefined, d: number) => (v && Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
export const RATE = {
  /** Abgaben je Sitzung bzw. Adresse in 10 Minuten */
  submits: () => num(process.env.KABA_FORM_SUBMITS_PER_10MIN, 10),
  /** Neue öffentliche Sitzungen je Adresse in 10 Minuten */
  sessions: () => num(process.env.KABA_FORM_SESSIONS_PER_10MIN, 60),
  /** Uploads je Adresse in 10 Minuten */
  uploads: () => num(process.env.KABA_FORM_UPLOADS_PER_10MIN, 60),
  /** Tageskontingent je Formular, wenn am Formular nichts eingestellt ist */
  dailyDefault: () => num(process.env.KABA_FORM_DAILY_DEFAULT, 1000),
};

export class RateLimited extends Error {
  constructor(public retryAfter: number) {
    super(trK("Zu viele Anfragen"));
  }
}

/** Zählt einen Versuch; wirft RateLimited, wenn die Grenze im Fenster überschritten ist */
export async function hit(key: string, windowSec: number, limit: number, now = new Date()): Promise<void> {
  const start = new Date(Math.floor(now.getTime() / (windowSec * 1000)) * windowSec * 1000);
  const [row] = (await db.execute(sql`
    insert into rate_counter (key, window_start, count) values (${key}, ${start.toISOString()}, 1)
    on conflict (key, window_start) do update set count = rate_counter.count + 1
    returning count`)) as unknown as { count: number }[];
  if (row!.count > limit) throw new RateLimited(Math.max(1, Math.ceil((start.getTime() + windowSec * 1000 - now.getTime()) / 1000)));
}

export async function cleanupRateCounters(now = new Date()): Promise<void> {
  await db.delete(schema.rateCounter).where(lt(schema.rateCounter.windowStart, new Date(now.getTime() - 2 * 86_400_000)));
}

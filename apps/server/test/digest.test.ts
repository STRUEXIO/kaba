import { describe, expect, it } from 'vitest';
import { DEFAULT_NOTIFY_PREFS } from '@kaba/shared';

describe('Täglicher E-Mail-Versand', async () => {
  // Ohne Datenbank: nur die Auswahl-Logik
  process.env.DATABASE_URL ??= 'postgres://x@localhost/x';
  const { selectForEmail } = await import('../src/deliver.js');
  const prefs = { ...DEFAULT_NOTIFY_PREFS, emailMode: 'daily' as const, quiet: { ...DEFAULT_NOTIFY_PREFS.quiet, enabled: false }, timeZone: 'Europe/Berlin' };
  const row = (iso: string) => ({ id: 1, createdAt: new Date(iso) }) as never;

  it('vor 8 Uhr nichts, ab 8 Uhr alles bis heute 8 Uhr', () => {
    const items = [row('2026-10-19T15:00:00Z'), row('2026-10-20T05:30:00Z'), row('2026-10-20T06:30:00Z')]; // 17:00 Vortag, 7:30, 8:30 Berlin
    expect(selectForEmail(items, prefs, new Date('2026-10-20T05:55:00Z'), 'UTC')).toHaveLength(0); // 7:55
    expect(selectForEmail(items, prefs, new Date('2026-10-20T07:00:00Z'), 'UTC')).toHaveLength(2); // 9:00 → ohne die von 8:30
  });
});

import { defineConfig } from 'vitest/config';

// 0.76 (Prüfbericht 0.75): Zeitzone ausdrücklich – ohne Vorgabe Europe/Berlin, auch unter Windows.
// Zonenübergreifende Läufe setzen TZ selbst (siehe Skript „test“).
process.env.TZ ??= 'Europe/Berlin';

export default defineConfig({
  test: {
    env: { TZ: process.env.TZ },
  },
});

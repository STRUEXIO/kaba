import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    setupFiles: ['test/env.ts'],
    // Integrationstests teilen sich eine Datenbank
    fileParallelism: false,
    testTimeout: 20_000,
    hookTimeout: 30_000,
  },
});

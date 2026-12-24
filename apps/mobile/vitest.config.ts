import { defineConfig } from 'vitest/config';

// Nur die plattformunabhängige Logik (src/core) wird in Node getestet
export default defineConfig({ test: { include: ['src/core/**/*.test.ts'] } });

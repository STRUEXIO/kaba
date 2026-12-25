import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { readFileSync } from 'node:fs';
import { readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';

/** Erzeugt sw.js mit Build-Version und Liste der App-Dateien */
function serviceWorker(): Plugin {
  return {
    name: 'kaba-sw',
    apply: 'build',
    generateBundle(_opts, bundle) {
      const files = Object.keys(bundle)
        .filter((f) => !f.endsWith('.map'))
        // pdf.js (≈1,6 MB) nur bei Bedarf laden; wird beim ersten Öffnen zur Laufzeit zwischengespeichert
        .filter((f) => !/^assets\/pdf[.-]/.test(f))
        .map((f) => `/${f}`);
      const precache = ['/index.html', '/theme-init.js', '/manifest.webmanifest', '/manifest.en.webmanifest', '/icon.svg', '/icon-192.png', ...files.filter((f) => f !== '/index.html')];
      const version = process.env.KABA_VERSION ?? String(Date.now());
      const source = readFileSync(path.resolve(__dirname, 'sw-template.js'), 'utf8')
        .replace('__VERSION__', `${version}-${Date.now().toString(36)}`)
        .replace('__PRECACHE__', JSON.stringify(precache));
      this.emitFile({ type: 'asset', fileName: 'sw.js', source });
    },
  };
}

/** 0.106: Dateien schon beim Bauen komprimieren (.br/.gz daneben) – der Server liefert sie passend zum Browser aus */
function precompress(): Plugin {
  return {
    name: 'kaba-precompress',
    apply: 'build',
    enforce: 'post',
    closeBundle() {
      const dist = path.resolve(__dirname, 'dist');
      for (const rel of readdirSync(dist, { recursive: true, encoding: 'utf8' })) {
        if (!/\.(js|mjs|css|json|svg|html|webmanifest)$/.test(rel)) continue;
        const file = path.join(dist, rel);
        const data = readFileSync(file);
        if (data.length < 1024) continue;
        writeFileSync(`${file}.br`, brotliCompressSync(data, { params: { [constants.BROTLI_PARAM_SIZE_HINT]: data.length } }));
        writeFileSync(`${file}.gz`, gzipSync(data, { level: 9 }));
      }
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), serviceWorker(), precompress()],
  resolve: {
    alias: {
      // Im Frontend direkt den TypeScript-Quelltext des Shared-Pakets nutzen
      '@kaba/shared': path.resolve(__dirname, '../../packages/shared/src/client.ts'),
    },
  },
  server: {
    port: 5173,
    host: true,
    proxy: {
      '/api': { target: 'http://localhost:3000', ws: true },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: true,
    chunkSizeWarningLimit: 900,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.endsWith('/src/english.ts')) return 'english';
        },
      },
      // packages/shared enthält nur Definitionen: Vorlagen, Importleser usw. landen dort, wo sie gebraucht werden
      treeshake: { moduleSideEffects: (id) => !id.includes('/packages/shared/src/') },
    },
  },
});

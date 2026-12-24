import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import electron from 'vite-plugin-electron';
import renderer from 'vite-plugin-electron-renderer';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { createRequire } from 'node:module';

// ESM equivalent of CommonJS __dirname (this file is .mts)
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const { trialPanelsPlugin } = createRequire(import.meta.url)('./scripts/trial-panels.js');

// Check if we should skip electron plugin (when we manually launch electron via concurrently)
// SKIP_ELECTRON_PLUGIN is set by the electron:dev script
const skipElectronPlugin = process.env.SKIP_ELECTRON_PLUGIN === 'true';

export default defineConfig({
  plugins: [
    trialPanelsPlugin('desktop'),
    react(),
    // Only include electron plugin configs when NOT skipping
    // This prevents vite-plugin-electron from auto-launching electron
    // We launch electron manually via concurrently in electron:dev script
    ...(skipElectronPlugin ? [] : [
      electron([
        {
          entry: 'src/main/index.ts',
          vite: {
            build: {
              outDir: 'dist/main',
              minify: false, // Disable minification to preserve parameter names
              rollupOptions: {
                external: ['electron', 'electron-log', 'better-sqlite3', 'fs', 'path', 'os', 'crypto', 'stream', 'util', 'undici'],
                // Inline dynamic imports into the single entry chunk. Code-splitting
                // provides no value in the Electron main process (whole bundle loads
                // once at startup), and this output is overwritten by `build:main`
                // (tsc) immediately after — runtime uses the tsc output, so this is
                // purely about silencing rollup's mixed static/dynamic-import warnings.
                output: { inlineDynamicImports: true }
              }
            }
          }
        },
        {
          entry: 'src/preload/index.ts',
          vite: {
            build: {
              outDir: 'dist/preload',
              rollupOptions: {
                external: ['electron', 'electron-log', 'better-sqlite3', 'fs', 'path', 'os', 'crypto', 'stream', 'util', 'undici'],
                output: { inlineDynamicImports: true }
              }
            }
          }
        }
      ])
    ]),
    renderer()
  ],
  resolve: {
    alias: {
      '@': resolve(__dirname, './src'),
      '@main': resolve(__dirname, './src/main'),
      '@renderer': resolve(__dirname, './src/renderer'),
      '@shared': resolve(__dirname, './src/shared'),
      // Polyfill Node.js modules for browser
      // Note: more specific aliases must come first
      'fs/promises': resolve(__dirname, './src/renderer/polyfills/fs-promises.ts'),
      'path': 'path-browserify',
      'fs': resolve(__dirname, './src/renderer/polyfills/fs.ts'),
      'os': resolve(__dirname, './src/renderer/polyfills/os.ts'),
      'crypto': 'crypto-browserify',
      'stream': 'stream-browserify',
      'buffer': 'buffer'
    },
    // file:-linked packages (the plugin SDK, the arranger editor UI) resolve
    // from their real paths, next to their own node_modules/react — one React
    // for the whole renderer, or hooks break across the boundary (S-061).
    dedupe: ['react', 'react-dom'],
  },
  optimizeDeps: {
    exclude: ['electron', 'fs', 'path', 'crypto', 'os', 'util', 'stream', 'buffer', 'child_process']
  },
  define: {
    'process.env.VITE_ENABLE_LOOP_WORKSTATION': JSON.stringify(process.env.ENABLE_LOOP_WORKSTATION || 'false'),
    'process.env.VITE_ENABLE_TEST_SERVER': JSON.stringify(process.env.ENABLE_TEST_SERVER || 'false'),
    'process.env': {},
    'global': 'globalThis'
  },
  base: process.env.NODE_ENV === 'production' ? '' : './',
  root: '.',
  publicDir: 'public',
  build: {
    outDir: 'dist/renderer',
    emptyOutDir: true,
    chunkSizeWarningLimit: 1500,
    rollupOptions: {
      input: resolve(__dirname, 'index.html'),
      onwarn(warning, defaultHandler) {
        // instrument-classification.ts is bundled into both main and renderer.
        // Its dynamic import of gateway-client is load-bearing for the main bundle
        // (gateway-client uses window.electronAPI and is renderer-only). The
        // "dynamic import will not move module into another chunk" warning is a
        // false positive — the dynamic import isn't for code splitting, it's a
        // process-isolation barrier. The warning is emitted by vite:reporter via
        // this.warn(string), which surfaces as code 'PLUGIN_WARNING'. Filter
        // narrowly on plugin + message fragment so other warnings still surface.
        if (
          warning.code === 'PLUGIN_WARNING' &&
          warning.plugin === 'vite:reporter' &&
          warning.message.includes('dynamic import will not move module') &&
          warning.message.includes('instrument-classification')
        ) {
          return;
        }
        defaultHandler(warning);
      }
    }
  },
  server: {
    port: 5173,
    strictPort: true,
    host: 'localhost'
  }
});
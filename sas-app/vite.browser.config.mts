import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { createRequire } from 'node:module';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
// The preview server answers for /studio as the production gateway does (isolation headers, index.html for every
// path that names no file). A CommonJS script, so Jest can load it too: scripts/__tests__/studio-gateway-mirror.test.ts.
const { studioGatewayMirrorPlugin } = createRequire(import.meta.url)('./scripts/studio-gateway-mirror.js');
const { loopEnginePlugin, loopEngineSha256 } = createRequire(import.meta.url)('./scripts/check-loop-web.js');
const { fxRackPlugin, fxRackSha256 } = createRequire(import.meta.url)('./scripts/check-fx-rack.js');
const { webPanelsPlugin } = createRequire(import.meta.url)('./scripts/web-panels.js');
const { trialOf, trialPanelsPlugin } = createRequire(import.meta.url)('./scripts/trial-panels.js');
const base = process.env.STUDIO_BASE || '/studio/';

export default defineConfig({
  plugins: [trialPanelsPlugin('web'), webPanelsPlugin(), react(), studioGatewayMirrorPlugin(), loopEnginePlugin(), fxRackPlugin(), {
    name: 'studio-browser-entry',
    configurePreviewServer(server) {
      // The gateway serves the app at its base with or without the last slash,
      // and does not redirect. Vite preview answers 404 without it, so a test
      // of the address without the slash could never pass here.
      const bare = (process.env.STUDIO_BASE || '/studio/').replace(/\/$/, '');
      server.middlewares.use((req, _res, next) => {
        const url = req.url ?? '';
        if (req.method === 'GET' && bare && (url === bare || url.startsWith(`${bare}?`))) {
          req.url = `${bare}/${url.slice(bare.length)}`;
        }
        next();
      });
      if (process.env.STUDIO_E2E_GUEST !== '1') return;
      // Vite preview has no gateway. Provide its guest bootstrap response
      // here so the browser fixture can still fail on every HTTP error.
      server.middlewares.use((req, res, next) => {
        if (req.method !== 'GET') return next();
        // Chromium also asks the origin for an icon outside /studio/.
        if (req.url === '/favicon.ico') {
          res.statusCode = 204;
          res.end();
          return;
        }
        if (req.url !== '/s/_/config.json') return next();
        res.setHeader('Content-Type', 'application/json');
        res.end('{}');
      });
    },
    transformIndexHtml: {
      order: 'pre',
      handler: html => html.replace('/src/renderer/main.tsx', '/src/renderer/browserMain.ts'),
    },
  }],
  resolve: {
    alias: {
      '@': resolve(__dirname, './src'),
      '@main': resolve(__dirname, './src/main'),
      '@renderer': resolve(__dirname, './src/renderer'),
      '@shared': resolve(__dirname, './src/shared'),
      '@signalsandsorcery/plugin-sdk/song-lyrics': resolve(__dirname, '../sas-plugin-sdk/src/utils/song-lyrics.ts'),
      '@signalsandsorcery/plugin-sdk': resolve(__dirname, '../sas-plugin-sdk/src/index.ts'),
      '@signalsandsorcery/arranger-ui': resolve(__dirname, '../sas-arranger/packages/ui/src/index.ts'),
      '@signalsandsorcery/arranger-contract': resolve(__dirname, '../sas-arranger/packages/contract/src/index.ts'),
      '@signalsandsorcery/chat-plugin': resolve(__dirname, '../sas-chat-plugin/src/index.ts'),
      '@signalsandsorcery/animate': resolve(__dirname, '../sas-animate-plugin/index.ts'),
      '@signalsandsorcery/arp-generator': resolve(__dirname, '../sas-arpeggiator-plugin/index.ts'),
      '@signalsandsorcery/bass-generator': resolve(__dirname, '../sas-bass-plugin/index.ts'),
      '@signalsandsorcery/drum-generator': resolve(__dirname, '../sas-drum-plugin/index.ts'),
      '@signalsandsorcery/ensemble-generator': resolve(__dirname, '../sas-ensemble-plugin/index.ts'),
      '@signalsandsorcery/freesound': resolve(__dirname, '../sas-freesound-plugin/index.ts'),
      '@signalsandsorcery/instrument-generator': resolve(__dirname, '../sas-instrument-plugin/index.ts'),
      '@signalsandsorcery/loops': resolve(__dirname, '../sas-loops-plugin/index.ts'),
      '@signalsandsorcery/mix-assets': resolve(__dirname, '../sas-mix-assets/index.ts'),
      '@signalsandsorcery/pad-generator': resolve(__dirname, '../sas-pad-plugin/index.ts'),
      '@signalsandsorcery/recorder': resolve(__dirname, '../sas-recorder/index.ts'),
      '@signalsandsorcery/stems': resolve(__dirname, '../sas-stems-plugin/index.ts'),
      '@signalsandsorcery/synth-generator': resolve(__dirname, '../sas-synth-plugin/index.ts'),
      '@signalsandsorcery/text2voice-generator': resolve(__dirname, '../sas-text2voice-plugin/index.ts'),
      'node:child_process': resolve(__dirname, './src/renderer/polyfills/child-process.ts'),
      'child_process': resolve(__dirname, './src/renderer/polyfills/child-process.ts'),
      'fs/promises': resolve(__dirname, './src/renderer/polyfills/fs-promises.ts'),
      'path': 'path-browserify',
      'fs': resolve(__dirname, './src/renderer/polyfills/fs.ts'),
      'os': resolve(__dirname, './src/renderer/polyfills/os.ts'),
      'crypto': 'crypto-browserify',
      'stream': 'stream-browserify',
      'buffer': 'buffer',
    },
    dedupe: ['react', 'react-dom'],
  },
  optimizeDeps: {
    exclude: ['electron', 'fs', 'path', 'crypto', 'os', 'util', 'stream', 'buffer', 'child_process'],
  },
  define: {
    // Where a sign-in comes back to. In a folder of the site only its own index.html is this page.
    'process.env.STUDIO_HOME': JSON.stringify(base === '/studio/' ? base : `${base.replace(/\/?$/, '/')}index.html`),
    'process.env.LOOP_ENGINE_SHA256': JSON.stringify(loopEngineSha256()),
    'process.env.FX_RACK_SHA256': JSON.stringify(fxRackSha256()),
    'process.env.VITE_ENABLE_LOOP_WORKSTATION': JSON.stringify('false'),
    'process.env.VITE_ENABLE_TEST_SERVER': JSON.stringify('false'),
    'process.env': {},
    'global': 'globalThis',
  },
  base,
  root: '.',
  publicDir: 'public',
  build: {
    // A page for trying a panel is never where the published one is taken from.
    outDir: trialOf('web') ? 'dist/browser-try' : 'dist/browser',
    emptyOutDir: true,
    chunkSizeWarningLimit: 2000,
    rollupOptions: {
      input: resolve(__dirname, 'index.html'),
    },
  },
});

import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  // '/' for standalone hosting; '/arranger/' when served by the gateway
  // (npm run bundle:gateway sets it).
  base: process.env.ARRANGER_BASE || '/',
  plugins: [react()],
  // The shared contract package resolves to its TypeScript source in-repo
  // (the "source" export condition); its dist/ is for sas-app and bundlers.
  resolve: { conditions: ['source'] },
  server: {
    // Expose on the LAN so a phone on the same network can reach dev builds
    // (the gateway's CORS must then allow that origin; localhost works today).
    host: true,
    port: 5173,
  },
});

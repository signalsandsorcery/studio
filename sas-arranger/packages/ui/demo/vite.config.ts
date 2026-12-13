import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// `npm run demo` in packages/ui: the editor over the contract's literal fixtures.
export default defineConfig({
  root: __dirname,
  plugins: [react()],
  resolve: { conditions: ['source'] },
  server: { port: 5178, fs: { allow: ['../..'] } },
});

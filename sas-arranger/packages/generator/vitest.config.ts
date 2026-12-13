import { defineConfig } from 'vitest/config';

export default defineConfig({
  // The shared contract package resolves to its TypeScript source in-repo
  // (the "source" export condition); its dist/ is for sas-app and bundlers.
  resolve: { conditions: ['source'] },
});

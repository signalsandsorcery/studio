import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  // The contract resolves to its TypeScript source in-repo (the "source"
  // export condition), like every other in-repo consumer.
  resolve: { conditions: ['source'] },
  test: {
    environment: 'jsdom',
    setupFiles: ['./src/__tests__/setup.ts'],
    // The performance budget runs alone after the rest (vitest.perf.config.ts).
    exclude: [...configDefaults.exclude, 'src/**/*.perf.test.ts'],
  },
});

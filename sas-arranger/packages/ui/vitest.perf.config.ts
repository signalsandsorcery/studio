import { defineConfig } from 'vitest/config';

// The performance budget ALONE (S-116b): after the rest of the ui suite
// (`npm test`), so no sibling test file shares the CPU with it.
export default defineConfig({
  resolve: { conditions: ['source'] },
  test: {
    environment: 'jsdom',
    setupFiles: ['./src/__tests__/setup.ts'],
    include: ['src/**/*.perf.test.ts'],
    fileParallelism: false,
  },
});

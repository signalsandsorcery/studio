/** @type {import('jest').Config} */
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  testMatch: [
    '<rootDir>/src/**/__tests__/**/*.test.ts',
    '<rootDir>/tests/**/*.test.ts',
  ],
  moduleFileExtensions: ['ts', 'js', 'json'],
  // E2E tests spawn a real HTTP server + the compiled `sas` binary as a
  // subprocess; per-test timeout has to be longer than unit-test default.
  testTimeout: 30_000,
  // S-387: tests never read the app's real door file (~/.signals-and-sorcery/api.json).
  setupFiles: ['<rootDir>/jest.setup.js'],
  // The CLI entry-point's top-level `program.parseAsync(process.argv)` would
  // run during a bare `import './index'` — keep tests focused on individual
  // modules and don't import index.ts directly.
};

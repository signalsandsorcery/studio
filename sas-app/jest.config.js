// better-sqlite3 13 (N-API) locates its addon with fs.existsSync; src/test/jest/better-sqlite3-env.js resolves it with
// the real fs so a suite that mocks fs still loads it. The integration, stress and music-engine configs map it too.
/* eslint-disable @typescript-eslint/no-var-requires -- CommonJS jest config */
const { betterSqlite3Mapper } = require('./src/test/jest/better-sqlite3-env');
const { ignoredHere } = require('./src/test/jest/left-out');

module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'jsdom',
  setupFilesAfterEnv: ['<rootDir>/jest.setup.js'],
  // Suites that drive minutes of fake time tick by tick await a real timer per tick. Windows timers
  // fire at ~15.6 ms resolution (macOS ~1 ms), so a "10 minutes of health ticks" test takes ~10 s
  // there. Same tests, same assertions; only the wall-clock budget differs. macOS keeps jest's 5 s.
  ...(process.platform === 'win32' ? { testTimeout: 30_000 } : {}),
  testMatch: [
    '**/__tests__/**/*.test.ts',
    '**/__tests__/**/*.test.tsx',
    // The engine tier's runner is not in every checkout; its own suite is collected only beside it.
    ...(process.platform === 'win32' && require('fs').existsSync(`${__dirname}/scripts/run-core-tests-isolated.js`)
      ? ['**/scripts/__tests__/run-core-tests-isolated.win32.test.js']
      : []),
  ],
  moduleFileExtensions: ['ts', 'tsx', 'js', 'jsx'],
  transform: {
    '^.+\\.tsx?$': 'ts-jest',
  },
  moduleNameMapper: {
    // See src/test/jest/better-sqlite3-env.js (the addon path survives a mocked fs).
    ...betterSqlite3Mapper(),
    // import.meta.glob is Vite-only; redirect to Jest mock
    '(.*)/assets/arcane-backgrounds(/index)?$': '<rootDir>/src/renderer/assets/arcane-backgrounds/__mocks__/index.ts',
    // Force a single React instance. The SDK (@signalsandsorcery/plugin-sdk) is a
    // symlinked package whose bundled dist resolves `react` from its OWN
    // node_modules (a 2nd copy), so rendering an SDK component under the app's
    // react-dom yields a null hook dispatcher. Pin react/react-dom to the app copy.
    '^react$': '<rootDir>/node_modules/react',
    '^react/(.*)$': '<rootDir>/node_modules/react/$1',
    '^react-dom$': '<rootDir>/node_modules/react-dom',
    '^react-dom/(.*)$': '<rootDir>/node_modules/react-dom/$1',
  },
  collectCoverageFrom: [
    'src/**/*.{ts,tsx}',
    '!src/**/*.d.ts',
    '!src/test/**',
    '!src/**/__tests__/**',
  ],
  testPathIgnorePatterns: [
    '/node_modules/',
    '/dist/',
    // Stress/perf tier needs a real engine + a closed app - run via test:stress.
    // Without this entry the default testMatch WOULD pick these up and put
    // load/soak tests in the npm-test gate.
    'src/__tests__/integration/stress/',
    // S-509 (L5 S8): the engine-core tier spawns a real sas-core; it runs only via `npm run test:core`
    // (jest.core.config.js, in a fresh lab root), never in the unit gate.
    'src/__tests__/integration/core/',
    // What cannot be loaded without files this source is made without: src/test/__tests__/left-out.test.ts names each.
    ...ignoredHere(),
  ],
};
/**
 * S-509 r3 (S6, the S8 red team): the engine-core tier's own config. `src/__tests__/integration/core/` is IGNORED by
 * the default jest config (so `npm test` never collects it, whatever SAS_CORE_BIN says); this config runs only it.
 * Use `npm run test:core -- --core-bin <path>` (scripts/run-core-tests-isolated.js), which makes the lab root.
 */
const base = require('./jest.config.js');

module.exports = {
  ...base,
  testEnvironment: 'node',
  testMatch: ['**/src/__tests__/integration/core/**/*.test.ts'],
  testPathIgnorePatterns: ['/node_modules/', '/dist/'],
  maxWorkers: 1,
  testTimeout: 30000,
};

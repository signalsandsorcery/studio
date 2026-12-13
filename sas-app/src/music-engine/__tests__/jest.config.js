module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>'],
  testMatch: ['**/*.test.ts'],
  transform: {
    '^.+\\.ts$': 'ts-jest',
  },
  moduleNameMapper: {
    '^@/(.*)$': '<rootDir>/../../$1',
    // better-sqlite3 13's addon lookup survives a suite that mocks fs (src/test/jest/better-sqlite3-env.js).
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    ...require('../../test/jest/better-sqlite3-env').betterSqlite3Mapper(),
  },
  collectCoverageFrom: [
    '../*.ts',
    '!../index.ts',
    '!../__tests__/**',
    '!../dev-tools/**',
  ],
  coverageDirectory: '<rootDir>/../../../coverage/music-engine',
  verbose: true,
  testTimeout: 10000,
  clearMocks: true,
  restoreMocks: true,
};
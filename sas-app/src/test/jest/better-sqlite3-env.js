'use strict';
/* eslint-disable @typescript-eslint/no-var-requires -- CommonJS, loaded by the jest configs */
/**
 * The `better-sqlite3` moduleNameMapper entry for every jest config (jest.config.js and the configs that do not
 * spread it: integration, stress, music-engine).
 *
 * better-sqlite3 13 finds its addon with fs.existsSync, so a suite that mocks fs (existsSync -> true) sent it to a
 * build/Debug binary that does not exist. This runs in the jest parent, with the REAL fs: it resolves the addon the
 * way better-sqlite3 would and hands it to the shim (./better-sqlite3.js) through the environment, which the test
 * workers inherit. The shim then passes it as `nativeBinding`, a load by path with no fs call.
 */
const path = require('path');
const { assertNodeApi, betterSqliteBinary, isMuslLinux } = require('../../../scripts/better-sqlite3-binary');

const SHIM = path.join(__dirname, 'better-sqlite3.js');

function betterSqlite3Mapper() {
  assertNodeApi();
  const dir = path.dirname(require.resolve('better-sqlite3/package.json'));
  process.env.SAS_JEST_BETTER_SQLITE3_DIR = dir; // the package's `exports` hides lib/: the shim loads it by path
  const binding = betterSqliteBinary(dir, { musl: isMuslLinux() });
  if (binding) process.env.SAS_JEST_BETTER_SQLITE3_BINDING = binding;
  else delete process.env.SAS_JEST_BETTER_SQLITE3_BINDING; // none found: the shim leaves better-sqlite3's own lookup
  return { '^better-sqlite3$': SHIM };
}

module.exports = { betterSqlite3Mapper, SHIM };

'use strict';
/* eslint-disable @typescript-eslint/no-var-requires -- a CommonJS jest shim */
// Jest only (mapped by ./better-sqlite3-env.js): better-sqlite3 13 finds its addon with fs.existsSync, so a suite that
// mocks fs (existsSync -> true) sent it to a build/Debug binary that does not exist. This shim passes the binary the
// jest config resolved with the REAL fs as `nativeBinding`, which better-sqlite3 loads by path with no fs call.
// An explicit nativeBinding from the caller wins. Same class and prototype, so instanceof works; the statics
// (SqliteError) are own properties too, so `import * as X` (which copies own keys only) keeps them.
const path = require('path');

const Base = require(path.join(process.env.SAS_JEST_BETTER_SQLITE3_DIR, 'lib', 'index.js'));

const binding = process.env.SAS_JEST_BETTER_SQLITE3_BINDING || null;

function Database(filename, options) {
  const opts = binding && !(options && 'nativeBinding' in options) ? { ...(options || {}), nativeBinding: binding } : options;
  return new Base(filename, opts);
}
Object.setPrototypeOf(Database, Base);
Object.assign(Database, Base);
Database.SqliteError = Base.SqliteError;
Database.prototype = Base.prototype;

module.exports = Database;

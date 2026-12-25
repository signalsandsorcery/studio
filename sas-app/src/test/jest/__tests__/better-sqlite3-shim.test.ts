/**
 * @jest-environment node
 *
 * The jest-only better-sqlite3 shim (src/test/jest/better-sqlite3.js, mapped by better-sqlite3-env.js). better-sqlite3
 * 13 looks its addon up with fs.existsSync; a suite that mocks fs must still open a database. Pins: the mapper is
 * active, a mocked fs cannot misdirect the load, the class is the real one (instanceof, statics as own keys), and a
 * caller's own nativeBinding wins.
 */
import * as path from 'path';

jest.mock('fs', () => ({
  ...jest.requireActual<typeof import('fs')>('fs'),
  // What the 8 fs-mocking suites do: every path "exists", so better-sqlite3's own lookup picks build/Debug.
  existsSync: jest.fn(() => true),
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const env = require('../better-sqlite3-env') as { SHIM: string };
const BINDING = process.env.SAS_JEST_BETTER_SQLITE3_BINDING;

describe('better-sqlite3 jest shim', () => {
  it('is what `better-sqlite3` resolves to, and the config handed it a real binary', () => {
    expect(require.resolve('better-sqlite3')).toBe(env.SHIM);
    expect(BINDING).toMatch(/better_sqlite3\.node$|prebuilds[\\/][a-z0-9]+-(x64|arm64)\.node$/);
    expect(jest.requireActual<typeof import('fs')>('fs').existsSync(BINDING as string)).toBe(true);
  });

  it('opens :memory: while fs.existsSync is mocked to say every path exists', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const fs = require('fs') as typeof import('fs');
    expect(fs.existsSync(path.join(__dirname, 'no-such-dir', 'build', 'Debug', 'better_sqlite3.node'))).toBe(true);
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const Database = require('better-sqlite3');
    const db = new Database(':memory:');
    try {
      expect(db.prepare('select 41 + 1 as v').get()).toEqual({ v: 42 });
    } finally {
      db.close();
    }
  });

  it('keeps the real class: instanceof, the prototype, and SqliteError as an own key (import * as X)', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const Database = require('better-sqlite3');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const Real = require(path.join(process.env.SAS_JEST_BETTER_SQLITE3_DIR as string, 'lib', 'index.js'));
    const db = Database(':memory:'); // callable without `new`, like the real one
    try {
      expect(db).toBeInstanceOf(Database);
      expect(db).toBeInstanceOf(Real);
      expect(Database.prototype).toBe(Real.prototype);
    } finally {
      db.close();
    }
    expect(Object.prototype.hasOwnProperty.call(Database, 'SqliteError')).toBe(true);
    expect(Database.SqliteError).toBe(Real.SqliteError);
    const ns = await import('better-sqlite3');
    expect((ns as unknown as { SqliteError: unknown }).SqliteError).toBe(Real.SqliteError);
  });

  it("a caller's own nativeBinding wins over the shim's", () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const Database = require('better-sqlite3');
    expect(() => new Database(':memory:', { nativeBinding: path.join(__dirname, 'no-such-addon.node') })).toThrow(/no-such-addon/);
  });
});

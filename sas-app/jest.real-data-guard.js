/**
 * S-246b (10-04): a test must NEVER touch the user's real data folder — not the database (even a
 * read-only open of a WAL database creates -shm / -wal beside it), not any file there.
 *
 * Twice on 10-04 (16:48 and 17:40), during full jest gates, something opened Steve's real
 * sas-music-engine.db — the second time with database.ts's own guard (S-246) in place, so through a
 * route around it. This guard sits at the DRIVER level, for every test file:
 *   - the better-sqlite3 constructor (a Proxy: statics and instanceof are kept) refuses those paths;
 *   - Node's fs open / read / write / copy / move / delete refuse them (sync, callback, promises);
 *   - child_process refuses a command line that names the folder.
 * The real folder comes from the OS account's home (os.userInfo), not $HOME, so a test cannot reach it
 * by leaving HOME alone. A refusal throws with the stack that names the culprit.
 */
const os = require('os');
const path = require('path');
const fs = require('fs');
const childProcess = require('child_process');

let home = '';
try {
  home = os.userInfo().homedir;
} catch {
  home = '';
}
const REAL_DIRS = home
  ? [
      path.join(home, 'Library', 'Application Support', 'signals-and-sorcery'),
      path.join(home, 'Library', 'Application Support', 'Electron'),
      path.join(home, 'Library', 'Application Support', 'Signals & Sorcery'),
    ].map((d) => path.resolve(d))
  : [];

function asPath(p) {
  if (typeof p === 'string') return p;
  if (p instanceof URL && p.protocol === 'file:') return decodeURIComponent(p.pathname);
  if (Buffer.isBuffer(p)) return p.toString('utf8');
  return null;
}

function isReal(p) {
  const s = asPath(p);
  if (!s || s === ':memory:' || s.startsWith('file::memory:')) return false;
  const bare = s.startsWith('file:') ? decodeURIComponent(s.slice(5).split('?')[0]) : s;
  const r = path.resolve(bare);
  return REAL_DIRS.some((d) => r === d || r.startsWith(d + path.sep));
}

function refuse(what, p) {
  throw new Error(`[real-data-guard] a TEST touched the user's real data folder (${what}: ${asPath(p)}). Mock the paths / use a temp dir.`);
}

if (REAL_DIRS.length > 0) {
  // 1. The SQLite driver.
  jest.mock('better-sqlite3', () => {
    const Real = jest.requireActual('better-sqlite3');
    const check = (args) => {
      if (isReal(args[0])) refuse('better-sqlite3 open', args[0]);
    };
    return new Proxy(Real, {
      construct(target, args, newTarget) {
        check(args);
        return Reflect.construct(target, args, newTarget);
      },
      apply(target, thisArg, args) {
        check(args);
        return Reflect.apply(target, thisArg, args);
      },
    });
  });

  // 2. Node's fs (the core module object is shared by every module in this worker).
  const onePath = ['open', 'openSync', 'readFile', 'readFileSync', 'writeFile', 'writeFileSync', 'appendFile', 'appendFileSync',
    'rm', 'rmSync', 'rmdir', 'rmdirSync', 'unlink', 'unlinkSync', 'mkdir', 'mkdirSync', 'truncate', 'truncateSync',
    'createReadStream', 'createWriteStream', 'opendir', 'opendirSync', 'readdir', 'readdirSync'];
  const twoPath = ['copyFile', 'copyFileSync', 'rename', 'renameSync', 'cp', 'cpSync', 'link', 'linkSync', 'symlink', 'symlinkSync'];
  const wrap = (obj, name, nPaths, promised = false) => {
    const orig = obj[name];
    if (typeof orig !== 'function' || orig.__realDataGuard) return;
    const guarded = function (...args) {
      for (let i = 0; i < nPaths; i++) {
        if (isReal(args[i])) {
          if (!promised) refuse(`fs.${name}`, args[i]);
          try {
            refuse(`fs.promises.${name}`, args[i]);
          } catch (err) {
            return Promise.reject(err); // a promise API rejects; it never throws synchronously
          }
        }
      }
      return orig.apply(this, args);
    };
    guarded.__realDataGuard = true;
    Object.defineProperty(guarded, 'name', { value: name });
    obj[name] = guarded;
  };
  for (const n of onePath) wrap(fs, n, 1);
  for (const n of twoPath) wrap(fs, n, 2);
  for (const n of ['open', 'readFile', 'writeFile', 'appendFile', 'rm', 'rmdir', 'unlink', 'mkdir', 'truncate', 'opendir', 'readdir']) wrap(fs.promises, n, 1, true);
  for (const n of ['copyFile', 'rename', 'cp', 'link', 'symlink']) wrap(fs.promises, n, 2, true);

  // 3. Child processes whose command line names the folder (e.g. `sqlite3 <real db>`).
  const namesReal = (cmd, args) => {
    const parts = [cmd, ...(Array.isArray(args) ? args : [])].filter((x) => typeof x === 'string');
    return parts.some((x) => REAL_DIRS.some((d) => x.includes(d)));
  };
  for (const n of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync', 'fork']) {
    const orig = childProcess[n];
    if (typeof orig !== 'function' || orig.__realDataGuard) continue;
    const guarded = function (cmd, args, ...rest) {
      if (namesReal(cmd, args)) refuse(`child_process.${n}`, `${cmd} ${Array.isArray(args) ? args.join(' ') : ''}`);
      return orig.call(this, cmd, args, ...rest);
    };
    guarded.__realDataGuard = true;
    childProcess[n] = guarded;
  }
}

module.exports = { isReal, REAL_DIRS };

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
 *
 * Nor does a test change the computer it runs on. Once a test that was broken on purpose ran the real removal of the `sas`
 * command, which asks for the administrator's password. So here, whatever a test does or mocks away by mistake:
 *   - nothing runs as administrator, and no script talks to other apps (sudo, pkexec, osascript and the like);
 *   - nothing is written, moved or deleted outside this repository and the folders for temporary files.
 * A stand-in (jest.mock) never gets here, so a test that needs such a call gives one.
 */
const os = require('os');
const path = require('path');
const fs = require('fs');
const childProcess = require('child_process');
const { fileURLToPath } = require('url');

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
      ...(process.platform === 'win32'
        ? ['Roaming', 'Local'].flatMap((d) => ['signals-and-sorcery', 'Signals & Sorcery'].map((app) => path.join(home, 'AppData', d, app)))
        : []),
    ].map((d) => path.resolve(d))
  : [];

/** Windows does not tell capitals from small letters in a path. */
const plain = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
const isWithin = (p, dirs) => dirs.some((d) => plain(p) === plain(d) || plain(p).startsWith(plain(d) + path.sep));

function asPath(p) {
  if (typeof p === 'string') return p;
  // Not `instanceof URL`: the first test file of a worker sets the guard for all that follow, and a page's URL is another class.
  if (p && p.protocol === 'file:' && typeof p.href === 'string') return fileURLToPath(p.href);
  if (Buffer.isBuffer(p)) return p.toString('utf8');
  return null;
}

function isReal(p) {
  const s = asPath(p);
  if (!s || s === ':memory:' || s.startsWith('file::memory:')) return false;
  const bare = s.startsWith('file:') ? decodeURIComponent(s.slice(5).split('?')[0]) : s;
  return isWithin(bare, REAL_DIRS);
}

function refuse(what, p) {
  throw new Error(`[real-data-guard] a TEST touched the user's real data folder (${what}: ${asPath(p)}). Mock the paths / use a temp dir.`);
}

const AS_ADMINISTRATOR = /(^|[\s/;|&("'`])(osascript|sudo|pkexec|doas|runas)(\.exe)?($|[\s;|&)"'`])/;
// `native` also makes a long name of a short one: Windows' TEMP is often C:\Users\SOMEBO~1\AppData\Local\Temp.
const real = (d) => { try { return fs.realpathSync.native(d); } catch { return d; } };
const MAY_WRITE = [os.tmpdir(), real(os.tmpdir()), '/tmp', '/private/tmp', '/dev', path.resolve(__dirname, '..'), real(path.resolve(__dirname, '..'))].map((d) => path.resolve(d));
const READS = /^(readFile|readdir|opendir|createReadStream)/;
/** Of two names these change only the second. */
const CHANGES_SECOND = /^(copyFile|cp|link|symlink)/;

/** Whether argument `i` of this call is a place that a test must leave as it is. */
function isOutside(name, args, i) {
  if (READS.test(name) || (i === 0 && CHANGES_SECOND.test(name))) return false;
  if (/^open/.test(name) && (args[1] === undefined || typeof args[1] === 'function' || args[1] === 0 || /^rs?$/.test(String(args[1])))) return false;
  const s = asPath(args[i]);
  return Boolean(s) && !isWithin(s, MAY_WRITE);
}

function refuseOutside(what, p) {
  throw new Error(`[this-computer-guard] a TEST would change the computer it runs on (${what}: ${p}). Give it a stand-in or a temp dir.`);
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
    'createReadStream', 'createWriteStream', 'opendir', 'opendirSync', 'readdir', 'readdirSync',
    'chmod', 'chmodSync', 'utimes', 'utimesSync', 'mkdtemp', 'mkdtempSync'];
  const twoPath = ['copyFile', 'copyFileSync', 'rename', 'renameSync', 'cp', 'cpSync', 'link', 'linkSync', 'symlink', 'symlinkSync'];
  const wrap = (obj, name, nPaths, promised = false) => {
    const orig = obj[name];
    if (typeof orig !== 'function' || orig.__realDataGuard) return;
    const guarded = function (...args) {
      try {
        for (let i = 0; i < nPaths; i++) {
          if (isReal(args[i])) refuse(`fs.${promised ? 'promises.' : ''}${name}`, args[i]);
          if (isOutside(name, args, i)) refuseOutside(`fs.${promised ? 'promises.' : ''}${name}`, asPath(args[i]));
        }
      } catch (err) {
        if (promised) return Promise.reject(err); // a promise API rejects; it never throws synchronously
        throw err;
      }
      return orig.apply(this, args);
    };
    guarded.__realDataGuard = true;
    Object.defineProperty(guarded, 'name', { value: name });
    obj[name] = guarded;
  };
  for (const n of onePath) wrap(fs, n, 1);
  for (const n of twoPath) wrap(fs, n, 2);
  for (const n of ['open', 'readFile', 'writeFile', 'appendFile', 'rm', 'rmdir', 'unlink', 'mkdir', 'truncate', 'opendir', 'readdir', 'chmod', 'utimes', 'mkdtemp']) wrap(fs.promises, n, 1, true);
  for (const n of ['copyFile', 'rename', 'cp', 'link', 'symlink']) wrap(fs.promises, n, 2, true);

  // 3. Child processes whose command line names the folder (e.g. `sqlite3 <real db>`).
  const namesReal = (cmd, args) => {
    const parts = [cmd, ...(Array.isArray(args) ? args : [])].filter((x) => typeof x === 'string');
    return parts.some((x) => REAL_DIRS.some((d) => x.toLowerCase().includes(d.toLowerCase())));
  };
  for (const n of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync', 'fork']) {
    const orig = childProcess[n];
    if (typeof orig !== 'function' || orig.__realDataGuard) continue;
    const guarded = function (cmd, args, ...rest) {
      if (namesReal(cmd, args)) refuse(`child_process.${n}`, `${cmd} ${Array.isArray(args) ? args.join(' ') : ''}`);
      const asked = [cmd, ...(Array.isArray(args) ? args : [])].find((x) => typeof x === 'string' && AS_ADMINISTRATOR.test(x));
      if (asked) refuseOutside(`child_process.${n}`, asked);
      return orig.call(this, cmd, args, ...rest);
    };
    guarded.__realDataGuard = true;
    childProcess[n] = guarded;
  }
}

module.exports = { isReal, REAL_DIRS };

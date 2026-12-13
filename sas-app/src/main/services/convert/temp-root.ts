/**
 * S-550 slice A3 (note §0.3 G6, S8, B4, R2-N5; ADR 0012 Round 2 B1): the run's private temp folder.
 *
 *   - The cache root is exactly `<home>/Library/Caches/sas-convert`: a REAL folder (lstat, never a link), owned by
 *     the user, mode 0700. Anything else is refused and nothing is swept.
 *   - A run's folder is `<root>/<runId>`, runId = 128 random bits as 32 lowercase hex (stage B checks the name equals
 *     the plan's runId), mode 0700, holding `run.lock` `{pid, startTime, appBuild}` for the sweep alone (no open path
 *     reads it: the lock that refuses opens is in memory, run-lock.ts).
 *   - The sweep deletes a `<runId>` folder only when its pid is dead, or alive with another start time; a folder with
 *     no `run.lock` only when older than 24 h. A name that is not 32 lowercase hex is never touched. Removal is
 *     `fs.rm` (it does not follow links; temp-root.test pins it).
 *   - The run's folder is deleted at the end of every run, after the in-memory lock is released.
 */

import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

export const RUN_ID = /^[0-9a-f]{32}$/;
export const LOCKLESS_MAX_AGE_MS = 24 * 3600 * 1000;

export interface RunLockFile {
  pid: number;
  startTime: string;
  appBuild: string;
}

export interface TempRootDeps {
  /** The home folder (the real one in production; the lab's or a temp one in tests). */
  home: string;
  uid: number;
  now(): number;
  /** A pid's start time as the OS reports it (`ps -o lstart=`), or null when no such process. */
  startTimeOf(pid: number): string | null;
}

export function cacheRootOf(home: string): string {
  return path.join(home, 'Library', 'Caches', 'sas-convert');
}

export function newRunId(): string {
  return randomBytes(16).toString('hex');
}

export type RootCheck = { ok: true; root: string } | { ok: false; error: string };

/** lstat the cache root: a real folder, the user's, 0700. `create`: make it (and Library/Caches) when absent. */
export function checkCacheRoot(deps: Pick<TempRootDeps, 'home' | 'uid'>, create: boolean): RootCheck {
  const root = cacheRootOf(deps.home);
  let st: fs.Stats | null = null;
  try {
    st = fs.lstatSync(root);
  } catch {
    st = null;
  }
  if (!st) {
    if (!create) return { ok: false, error: `${root} does not exist` };
    fs.mkdirSync(path.dirname(root), { recursive: true });
    fs.mkdirSync(root, { mode: 0o700 });
    fs.chmodSync(root, 0o700);
    st = fs.lstatSync(root);
  }
  if (st.isSymbolicLink()) return { ok: false, error: `${root} is a link: refused` };
  if (!st.isDirectory()) return { ok: false, error: `${root} is not a folder: refused` };
  if (st.uid !== deps.uid) return { ok: false, error: `${root} is not owned by this user: refused` };
  if ((st.mode & 0o777) !== 0o700) return { ok: false, error: `${root} is mode ${(st.mode & 0o777).toString(8)}, not 700: refused` };
  return { ok: true, root };
}

export interface RunDir {
  runId: string;
  dir: string;
}

/** Make a run's folder (0700, never pre-existing) and write its run.lock (O_EXCL). */
export function createRunDir(deps: TempRootDeps, runId: string, lock: RunLockFile): RunDir | { error: string } {
  if (!RUN_ID.test(runId)) return { error: `runId ${runId} is not 32 lowercase hex` };
  const root = checkCacheRoot(deps, true);
  if (!root.ok) return { error: root.error };
  const dir = path.join(root.root, runId);
  fs.mkdirSync(dir, { mode: 0o700 }); // EEXIST throws: a run folder is never reused
  fs.chmodSync(dir, 0o700);
  const fd = fs.openSync(path.join(dir, 'run.lock'), fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
  try {
    fs.writeSync(fd, JSON.stringify(lock));
  } finally {
    fs.closeSync(fd);
  }
  return { runId, dir };
}

/** Is `dir` exactly `<cacheRoot>/<runId>` and a real folder? (the only thing removeRunDir and the sweep delete) */
function isRunDirUnder(root: string, dir: string): boolean {
  if (path.dirname(dir) !== root || !RUN_ID.test(path.basename(dir))) return false;
  try {
    const st = fs.lstatSync(dir);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

/** Delete a run's folder (end of every run). Never throws: a failure is returned and left to the sweep. */
export function removeRunDir(deps: Pick<TempRootDeps, 'home' | 'uid'>, dir: string): { ok: true } | { ok: false; error: string } {
  const root = checkCacheRoot(deps, false);
  if (!root.ok) return { ok: false, error: root.error };
  if (!isRunDirUnder(root.root, dir)) return { ok: false, error: `${dir} is not a run folder: not removed` };
  try {
    fs.rmSync(dir, { recursive: true, force: false });
    return { ok: true };
  } catch (err: unknown) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export interface SweepResult {
  removed: string[];
  kept: Array<{ name: string; why: string }>;
  refused: string | null;
  /** Bytes the leftovers held (reported, N10). */
  bytes: number;
}

function sizeOf(p: string): number {
  let total = 0;
  const walk = (q: string): void => {
    const st = fs.lstatSync(q);
    if (st.isDirectory() && !st.isSymbolicLink()) for (const n of fs.readdirSync(q)) walk(path.join(q, n));
    else total += st.size;
  };
  try {
    walk(p);
  } catch {
    /* gone meanwhile */
  }
  return total;
}

/** The stale-run sweep (at start, and before a run). `activeRunId`: this app's live run, never swept. */
export function sweepStaleRuns(deps: TempRootDeps, activeRunId: string | null = null): SweepResult {
  const out: SweepResult = { removed: [], kept: [], refused: null, bytes: 0 };
  const root = checkCacheRoot(deps, false);
  if (!root.ok) {
    if (!fs.existsSync(cacheRootOf(deps.home))) return out; // nothing to sweep
    out.refused = root.error;
    return out;
  }
  for (const name of fs.readdirSync(root.root).sort()) {
    if (!RUN_ID.test(name)) {
      out.kept.push({ name, why: 'not a run id' });
      continue;
    }
    if (name === activeRunId) {
      out.kept.push({ name, why: 'the live run' });
      continue;
    }
    const dir = path.join(root.root, name);
    if (!isRunDirUnder(root.root, dir)) {
      out.kept.push({ name, why: 'not a real folder' });
      continue;
    }
    let lock: RunLockFile | null = null;
    try {
      const st = fs.lstatSync(path.join(dir, 'run.lock'));
      if (st.isFile()) lock = JSON.parse(fs.readFileSync(path.join(dir, 'run.lock'), 'utf8')) as RunLockFile;
    } catch {
      lock = null;
    }
    let stale: boolean;
    if (!lock || typeof lock.pid !== 'number' || typeof lock.startTime !== 'string') {
      const age = deps.now() - fs.lstatSync(dir).mtimeMs;
      stale = age > LOCKLESS_MAX_AGE_MS;
      if (!stale) {
        out.kept.push({ name, why: 'no run.lock, younger than 24 h' });
        continue;
      }
    } else {
      if (!(Number.isInteger(lock.pid) && lock.pid > 0 && lock.pid <= 2_147_483_647)) {
        out.kept.push({ name, why: `pid ${lock.pid} is outside pid_t: never "dead"` });
        continue;
      }
      const live = deps.startTimeOf(lock.pid);
      stale = live === null || live !== lock.startTime;
      if (!stale) {
        out.kept.push({ name, why: `its process ${lock.pid} is alive` });
        continue;
      }
    }
    const bytes = sizeOf(dir);
    const r = removeRunDir(deps, dir);
    if (r.ok) {
      out.removed.push(name);
      out.bytes += bytes;
    } else out.kept.push({ name, why: r.error });
  }
  return out;
}

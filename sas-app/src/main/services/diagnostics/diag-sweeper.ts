/**
 * S-484 (ADR 0011 D5, decision 1 "the app gzips closed files"): the sweeper over `{core,host,app}`.
 *
 * At a core launch and every 10 minutes it
 *   1. gzips every CLOSED `.log` file to `.log.gz` (a temporary, then a rename; the mtime is kept, so age and
 *      oldest-first still read the file's last write);
 *   2. removes closed files past 14 days;
 *   3. applies the global cap, 500 MiB across the three folders, oldest first.
 *
 * "Closed" without flock (Node has none): a file is left alone when it is the target of a `current` or `previous`
 * link, or when it is the newest part of a session whose process is still alive (the name carries the pid). A pid
 * reused by another process only makes the sweeper more careful. Every other file of those names is closed: a writer
 * only ever appends to its newest part. Files with other names (the lab's `salt`, anything else) are never touched.
 *
 * Nothing here throws: a sweep failure is counted and logged, never a refused launch.
 */

import * as fs from 'fs';
import * as path from 'path';
import { pipeline } from 'stream/promises';
import * as zlib from 'zlib';
import { parseDiagFileName, type DiagFileName } from './diag-common';
import { COMPONENT_CAP_AGE_MS } from './diag-log';

export const GLOBAL_CAP_BYTES = 500 * 1024 * 1024;
export const SWEEP_INTERVAL_MS = 10 * 60 * 1000;

export interface SweepOptions {
  folders: readonly string[];
  now?: () => Date;
  /** seam: is this pid a live process? */
  isPidAlive?: (pid: number) => boolean;
  globalCapBytes?: number;
  maxAgeMs?: number;
}

export interface SweepResult {
  gzipped: string[];
  removed: string[];
  skippedOpen: string[];
  /** closed `.log` files whose `.log.gz` already exists (never replaced) */
  skippedExisting: string[];
  errors: number;
}

interface Entry {
  dir: string;
  name: string;
  parsed: DiagFileName;
  size: number;
  mtimeMs: number;
}

export function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function linkTarget(dir: string, link: string): string | null {
  try {
    const t = fs.readlinkSync(path.join(dir, link));
    return t.includes('/') ? null : t;
  } catch {
    return null;
  }
}

function list(dir: string): Entry[] {
  const out: Entry[] = [];
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of names) {
    const parsed = parseDiagFileName(name);
    if (!parsed) continue;
    try {
      const st = fs.lstatSync(path.join(dir, name));
      if (!st.isFile()) continue;
      out.push({ dir, name, parsed, size: st.size, mtimeMs: st.mtimeMs });
    } catch {
      // vanished
    }
  }
  return out;
}

/** The names in `dir` the sweeper must not touch (link targets, a live session's newest part). */
function openNames(dir: string, entries: readonly Entry[], isPidAlive: (pid: number) => boolean): Set<string> {
  const keep = new Set<string>();
  for (const l of ['current', 'previous']) {
    const t = linkTarget(dir, l);
    if (t) {
      keep.add(t);
      keep.add(t.replace(/\.gz$/, ''));
    }
  }
  const newest = new Map<string, Entry>();
  for (const e of entries) {
    const n = newest.get(e.parsed.session);
    if (!n || e.parsed.part > n.parsed.part || (e.parsed.part === n.parsed.part && !e.parsed.gz)) newest.set(e.parsed.session, e);
  }
  for (const e of newest.values()) {
    if (isPidAlive(e.parsed.pid)) keep.add(e.name);
  }
  return keep;
}

/**
 * r2 (legacy check NIT 3): the temporary is removed on every failure, and an existing `.log.gz` is never replaced
 * (the link into place fails with EEXIST; the `.log` is then left as it is, for the next sweep or a person to see).
 */
async function gzipFile(e: Entry): Promise<string | null> {
  const src = path.join(e.dir, e.name);
  const dst = `${src}.gz`;
  if (fs.existsSync(dst)) return null;
  const tmp = `${dst}.${process.pid}.tmp`;
  try {
    fs.rmSync(tmp, { force: true });
    await pipeline(fs.createReadStream(src), zlib.createGzip({ level: 6 }), fs.createWriteStream(tmp, { flags: 'wx', mode: 0o600 }));
    const mtime = new Date(e.mtimeMs);
    fs.utimesSync(tmp, mtime, mtime);
    try {
      fs.linkSync(tmp, dst); // never replaces
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') return null;
      throw err;
    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  fs.unlinkSync(src);
  return `${e.name}.gz`;
}

let running: Promise<SweepResult> | null = null;

/** One sweep (single-flight: a sweep asked for while one runs gets that one's result). */
export function sweepDiagFolders(opts: SweepOptions): Promise<SweepResult> {
  if (running) return running;
  running = sweepOnce(opts).finally(() => {
    running = null;
  });
  return running;
}

async function sweepOnce(opts: SweepOptions): Promise<SweepResult> {
  const now = (opts.now ?? ((): Date => new Date()))().getTime();
  const isPidAlive = opts.isPidAlive ?? defaultIsPidAlive;
  const cap = opts.globalCapBytes ?? GLOBAL_CAP_BYTES;
  const maxAge = opts.maxAgeMs ?? COMPONENT_CAP_AGE_MS;
  const result: SweepResult = { gzipped: [], removed: [], skippedOpen: [], skippedExisting: [], errors: 0 };
  const keepBy = new Map<string, Set<string>>();

  // 1. gzip the closed files
  for (const dir of opts.folders) {
    const entries = list(dir);
    const keep = openNames(dir, entries, isPidAlive);
    keepBy.set(dir, keep);
    for (const e of entries) {
      if (e.parsed.gz) continue;
      if (keep.has(e.name)) {
        result.skippedOpen.push(path.join(path.basename(dir), e.name));
        continue;
      }
      try {
        const gz = await gzipFile(e);
        if (gz) result.gzipped.push(path.join(path.basename(dir), gz));
        else result.skippedExisting.push(path.join(path.basename(dir), e.name));
      } catch (err: unknown) {
        result.errors += 1;
        console.warn(`[DiagSweeper] gzip ${e.name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  // 2 + 3. age, then the global cap, oldest first, never an open file
  const all: Entry[] = [];
  for (const dir of opts.folders) all.push(...list(dir));
  all.sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name));
  let total = all.reduce((s, e) => s + e.size, 0);
  const remove = (e: Entry): void => {
    try {
      fs.unlinkSync(path.join(e.dir, e.name));
      result.removed.push(path.join(path.basename(e.dir), e.name));
      total -= e.size;
    } catch {
      result.errors += 1;
    }
  };
  const isKept = (e: Entry): boolean => keepBy.get(e.dir)?.has(e.name) === true || keepBy.get(e.dir)?.has(e.name.replace(/\.gz$/, '')) === true;
  const survivors: Entry[] = [];
  for (const e of all) {
    if (!isKept(e) && now - e.mtimeMs > maxAge) remove(e);
    else survivors.push(e);
  }
  for (const e of survivors) {
    if (total <= cap) break;
    if (isKept(e)) continue;
    remove(e);
  }
  return result;
}

/** At a core launch and every 10 minutes (unref'd); returns the stop. */
export function startDiagSweeper(opts: SweepOptions, intervalMs: number = SWEEP_INTERVAL_MS): () => void {
  const run = (): void => {
    void sweepDiagFolders(opts)
      .then((r) => {
        if (r.gzipped.length || r.removed.length || r.errors) {
          console.log(`[DiagSweeper] gzipped ${r.gzipped.length}, removed ${r.removed.length}, errors ${r.errors}`);
        }
      })
      .catch((err: unknown) => console.warn(`[DiagSweeper] ${err instanceof Error ? err.message : String(err)}`));
  };
  run();
  const t = setInterval(run, intervalMs);
  t.unref?.();
  return (): void => clearInterval(t);
}

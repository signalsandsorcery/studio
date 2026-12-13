/**
 * S-484 (ADR 0011 D4/D5, the app half): the app's own core-facing diagnostic records, in the shared JSON Lines schema
 * (`ts, mono, level, area, thread, seq, pid, comp, corr, msg, fields`), `comp: "app"`, into
 * `~/Library/Logs/Signals & Sorcery/app/`.
 *
 * The file opens lazily, on the first record that passes the level, so an app that never runs the engine core writes
 * nothing (D-418: the C++ engine's sessions are untouched). One file per session, `app-<UTC>-<pid>.log`, rotated at
 * 10 MiB to `…-<n>.log`; `current` links to the active file and `previous` to the last file of the session before.
 * The first record is `session.start {previous, previousClean, levels}`; `close()` writes `session.end`. Writes are
 * whole lines with `O_APPEND`, batched (250 ms, at once for warnings and errors, and at close). The component caps
 * (20 files, 200 MiB, 14 days; oldest first, never the active file) run at the open and at every rotation.
 *
 * Privacy (D8): callers pass ids, counts, codes and durations as they are; any name or path goes through `name()`,
 * which writes `h:<8 hex>` under the install's salt. Nothing here records params, results or document text.
 */

import * as fs from 'fs';
import * as path from 'path';
import {
  type DiagLevel,
  diagFileName,
  hashName,
  isoMicros,
  isValidCorr,
  levelPasses,
  parseDiagFileName,
} from './diag-common';

export const ROTATE_BYTES = 10 * 1024 * 1024;
export const COMPONENT_CAP_FILES = 20;
export const COMPONENT_CAP_BYTES = 200 * 1024 * 1024;
export const COMPONENT_CAP_AGE_MS = 14 * 24 * 60 * 60 * 1000;
export const FLUSH_MS = 250;

/** The app's areas (a subset of ADR 0011 D2's sixteen). */
export type AppDiagArea = 'rpc' | 'intent' | 'bridge' | 'app';

export interface DiagLogOptions {
  /** the app folder (canonical, existing) */
  dir: string;
  /** the install's salt (32 hex) for `name()` */
  salt: string;
  level: DiagLevel;
  /** test seams */
  now?: () => Date;
  mono?: () => bigint;
  pid?: number;
  rotateBytes?: number;
}

export class DiagLogWriter {
  private readonly dir: string;
  private readonly salt: string;
  private level: DiagLevel;
  private readonly now: () => Date;
  private readonly mono: () => bigint;
  private readonly pid: number;
  private readonly rotateBytes: number;
  private fd: number | null = null;
  private start: Date | null = null;
  private part = 0;
  private bytes = 0;
  private seq = 0;
  private pending: string[] = [];
  private timer: NodeJS.Timeout | null = null;
  private closed = false;
  private failed = false;

  constructor(opts: DiagLogOptions) {
    this.dir = opts.dir;
    this.salt = opts.salt;
    this.level = opts.level;
    this.now = opts.now ?? ((): Date => new Date());
    this.mono = opts.mono ?? ((): bigint => process.hrtime.bigint());
    this.pid = opts.pid ?? process.pid;
    this.rotateBytes = opts.rotateBytes ?? ROTATE_BYTES;
  }

  getLevel(): DiagLevel {
    return this.level;
  }

  setLevel(level: DiagLevel): void {
    if (level === this.level) return;
    this.level = level;
    if (this.fd !== null) this.record('app', 'info', 'log.levels', { app: level });
  }

  /** The active file's path, or null before the first record. */
  currentFile(): string | null {
    return this.start ? path.join(this.dir, diagFileName('app', this.start, this.pid, this.part)) : null;
  }

  /** D8: a name or path as written in a record. */
  name(value: string): string {
    return hashName(this.salt, value);
  }

  enabled(level: DiagLevel): boolean {
    return !this.closed && !this.failed && levelPasses(level, this.level);
  }

  record(area: AppDiagArea, level: DiagLevel, msg: string, fields: Record<string, unknown> = {}, corr?: string): void {
    if (!this.enabled(level)) return;
    if (this.fd === null && !this.open()) return;
    this.push(area, level, msg, fields, corr);
    if (level === 'error' || level === 'warn') this.flush();
    else this.arm();
  }

  /** Write `session.end` and close (idempotent). */
  close(): void {
    if (this.closed) return;
    if (this.fd !== null) this.push('app', 'info', 'session.end', {});
    this.flush();
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.fd !== null) {
      try {
        fs.closeSync(this.fd);
      } catch {
        // already closed
      }
    }
    this.fd = null;
  }

  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.fd === null || this.pending.length === 0) return;
    const lines = this.pending.splice(0);
    let chunk = '';
    for (const line of lines) {
      if (this.bytes + Buffer.byteLength(chunk) + Buffer.byteLength(line) > this.rotateBytes && this.bytes + Buffer.byteLength(chunk) > 0) {
        this.writeRaw(chunk);
        chunk = '';
        this.rotate();
        if (this.fd === null) return;
      }
      chunk += line;
    }
    this.writeRaw(chunk);
  }

  // -------------------------------------------------------------------------------------------------------------

  private push(area: AppDiagArea, level: DiagLevel, msg: string, fields: Record<string, unknown>, corr?: string): void {
    const rec: Record<string, unknown> = {
      ts: isoMicros(this.now()),
      mono: this.mono().toString(),
      level,
      area,
      thread: 'main',
      seq: ++this.seq,
      pid: this.pid,
      comp: 'app',
      corr: isValidCorr(corr) ? corr : null,
      msg,
      fields,
    };
    // `mono` is an integer of ns: emitted as a JSON number, not a string (BigInt has no JSON form).
    this.pending.push(JSON.stringify(rec).replace(/"mono":"(\d+)"/, '"mono":$1') + '\n');
  }

  private arm(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => this.flush(), FLUSH_MS);
    this.timer.unref?.();
  }

  private writeRaw(chunk: string): void {
    if (this.fd === null || chunk === '') return;
    try {
      fs.writeSync(this.fd, chunk);
      this.bytes += Buffer.byteLength(chunk);
    } catch (err: unknown) {
      this.fail(err);
    }
  }

  private fail(err: unknown): void {
    this.failed = true;
    console.warn(`[DiagLog] the app's diagnostic log stopped: ${err instanceof Error ? err.message : String(err)}`);
  }

  private open(): boolean {
    try {
      this.start = this.now();
      const prevTarget = readLink(path.join(this.dir, 'current'));
      this.openPart(0);
      const previous = prevTarget && prevTarget !== path.basename(this.currentFile() ?? '') ? prevTarget : null;
      if (previous) relink(this.dir, 'previous', previous);
      enforceComponentCaps(this.dir, 'app', this.currentFile(), this.now());
      this.push('app', 'info', 'session.start', {
        previous,
        previousClean: previous ? previousWasClean(path.join(this.dir, previous)) : null,
        levels: { app: this.level },
      });
      return this.fd !== null;
    } catch (err: unknown) {
      this.fail(err);
      return false;
    }
  }

  private openPart(part: number): void {
    if (!this.start) return;
    this.part = part;
    const file = path.join(this.dir, diagFileName('app', this.start, this.pid, part));
    this.fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW, 0o600);
    this.bytes = fs.fstatSync(this.fd).size;
    relink(this.dir, 'current', path.basename(file));
  }

  private rotate(): void {
    try {
      if (this.fd !== null) fs.closeSync(this.fd);
      this.fd = null;
      this.openPart(this.part + 1);
      enforceComponentCaps(this.dir, 'app', this.currentFile(), this.now());
    } catch (err: unknown) {
      this.fd = null;
      this.fail(err);
    }
  }
}

function readLink(p: string): string | null {
  try {
    const t = fs.readlinkSync(p);
    // only a name inside the folder counts (a link out of it is ignored, as the core does)
    return t.includes('/') || t.includes('\\') ? null : t;
  } catch {
    return null;
  }
}

/** Point `link` at `target` (a bare name) through a temporary link and a rename, so the link is never missing. */
function relink(dir: string, link: string, target: string): void {
  const tmp = path.join(dir, `.${link}.${process.pid}.tmp`);
  fs.rmSync(tmp, { force: true });
  fs.symlinkSync(target, tmp);
  fs.renameSync(tmp, path.join(dir, link));
}

/** D5: a file whose last complete line is not `session.end` was unclean (a torn last line is skipped). */
export function previousWasClean(file: string): boolean | null {
  let text: string;
  try {
    const st = fs.statSync(file);
    const fd = fs.openSync(file, 'r');
    try {
      const len = Math.min(st.size, 64 * 1024);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, st.size - len);
      text = buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim() ?? '';
    if (!line) continue;
    try {
      const rec = JSON.parse(line) as { msg?: unknown };
      return rec.msg === 'session.end';
    } catch {
      // a torn line: skip it
    }
  }
  return false;
}

/**
 * D5's per-component caps in one folder: files of `comp` past 14 days, then past 20 files or 200 MiB, oldest first;
 * never `keep` (the active file) and never the targets of `current` / `previous`. Returns the names removed.
 */
export function enforceComponentCaps(
  dir: string,
  comp: 'core' | 'host' | 'app',
  keep: string | null,
  now: Date,
  caps: { files: number; bytes: number; ageMs: number } = { files: COMPONENT_CAP_FILES, bytes: COMPONENT_CAP_BYTES, ageMs: COMPONENT_CAP_AGE_MS }
): string[] {
  const protectedNames = new Set<string>();
  if (keep) protectedNames.add(path.basename(keep));
  for (const l of ['current', 'previous']) {
    const t = readLink(path.join(dir, l));
    if (t) protectedNames.add(t);
  }
  let entries: Array<{ name: string; size: number; mtimeMs: number }> = [];
  try {
    for (const name of fs.readdirSync(dir)) {
      const parsed = parseDiagFileName(name);
      if (!parsed || parsed.comp !== comp) continue;
      const st = fs.lstatSync(path.join(dir, name));
      if (!st.isFile()) continue;
      entries.push({ name, size: st.size, mtimeMs: st.mtimeMs });
    }
  } catch {
    return [];
  }
  entries.sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name));
  const removed: string[] = [];
  const remove = (name: string): void => {
    try {
      fs.unlinkSync(path.join(dir, name));
      removed.push(name);
    } catch {
      // gone already
    }
  };
  entries = entries.filter((e) => {
    if (!protectedNames.has(e.name) && now.getTime() - e.mtimeMs > caps.ageMs) {
      remove(e.name);
      return false;
    }
    return true;
  });
  let count = entries.length;
  let bytes = entries.reduce((s, e) => s + e.size, 0);
  for (const e of entries) {
    if (count <= caps.files && bytes <= caps.bytes) break;
    if (protectedNames.has(e.name)) continue;
    remove(e.name);
    count -= 1;
    bytes -= e.size;
  }
  return removed;
}

// ---------------------------------------------------------------------------------------------------------------
// The process-wide writer (installed by the diagnostics service on a core launch; absent everywhere else)
// ---------------------------------------------------------------------------------------------------------------

let installed: DiagLogWriter | null = null;

export function installAppDiagLog(writer: DiagLogWriter | null): void {
  if (installed && installed !== writer) installed.close();
  installed = writer;
}

export function getAppDiagLog(): DiagLogWriter | null {
  return installed;
}

/** One record from anywhere in main; a no-op until a core launch installs the writer. */
export function appDiag(area: AppDiagArea, level: DiagLevel, msg: string, fields?: Record<string, unknown>, corr?: string): void {
  const w = installed;
  try {
    if (w && w.enabled(level)) w.record(area, level, msg, fields ?? {}, corr);
  } catch {
    // a diagnostic record never fails its caller (an engine start, an RPC)
  }
}

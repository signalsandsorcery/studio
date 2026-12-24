/**
 * S-484 (ADR 0011, the app half; Steve D-421 "Accept all defaults (Recommended)", D-422, D-418 core mode only): the
 * pieces of the opt-in diagnostic log that the app's writer, sweeper, bundle and launch share.
 *
 *   - the folders: `~/Library/Logs/Signals & Sorcery/{core,host,app,bundles}` (made by the app, 0700, canonical);
 *   - the per-install salt: 16 random bytes as 32 hex digits, 0600, in the app's userData (outside every log folder,
 *     so no bundle can carry it), passed to the core as `SAS_LOG_SALT` (ruling S6);
 *   - the name hash (D8, ruling S5): `h:` + the first 8 hex digits of HMAC-SHA256(key = the 16 salt bytes, msg = the
 *     UTF-8 name), the same in core, host child and app;
 *   - the file names of all three components (`<comp>-<UTC yyyymmddThhmmssZ>-<pid>[-<n>].log[.gz]`, D5);
 *   - the levels and the Settings modes.
 *
 * Pure apart from the folder and salt helpers, which take every path as an argument (tests pass temp dirs; nothing
 * here derives a path from `$HOME` itself).
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { IDENTITY } from '../../../shared/app-identity';
import { logsDirUnder } from '../../../shared/paths';
import type { Env } from '../../../shared/xdg';

export const DIAG_COMPONENTS = ['core', 'host', 'app'] as const;
export type DiagComponent = (typeof DIAG_COMPONENTS)[number];

export const DIAG_LEVELS = ['off', 'error', 'warn', 'info', 'debug', 'trace'] as const;
export type DiagLevel = (typeof DIAG_LEVELS)[number];

/** Settings → Diagnostics. Off: warnings and errors only (the core's default); Normal: info; Verbose: debug, bounded. */
export const DIAG_MODES = ['off', 'normal', 'verbose'] as const;
export type DiagMode = (typeof DIAG_MODES)[number];

/** ADR 0011 D10 (ruling S7): an expiry is 1..=86,400 s, and debug/trace need one. */
export const MAX_EXPIRES_SEC = 86_400;
/** How long Verbose stays on before it falls back to Normal (an assumption of this pass: one hour). */
export const VERBOSE_WINDOW_SEC = 3_600;

/** The wire's `corr` grammar (the 0001 amendment): 1-64 bytes of `[A-Za-z0-9._:-]`. */
export const CORR_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;

export function isValidCorr(value: unknown): value is string {
  return typeof value === 'string' && CORR_PATTERN.test(value);
}

export function isDiagMode(value: unknown): value is DiagMode {
  return typeof value === 'string' && (DIAG_MODES as readonly string[]).includes(value);
}

export function levelRank(level: DiagLevel): number {
  return DIAG_LEVELS.indexOf(level);
}

/** Whether a record at `level` passes a threshold of `threshold` (`off` passes nothing). */
export function levelPasses(level: DiagLevel, threshold: DiagLevel): boolean {
  if (threshold === 'off' || level === 'off') return false;
  return levelRank(level) <= levelRank(threshold);
}

/** The launch level a mode asks for; `null` = pass no `SAS_LOG` (the core's default: warnings and errors). */
export function launchLevelFor(mode: DiagMode): DiagLevel | null {
  return mode === 'off' ? null : 'info';
}

/** The app writer's own threshold for a mode (Verbose only while its window is open; else Normal). */
export function appLevelFor(mode: DiagMode): DiagLevel {
  if (mode === 'off') return 'warn';
  return mode === 'verbose' ? 'debug' : 'info';
}

// ---------------------------------------------------------------------------------------------------------------
// The salt and the name hash (D8)
// ---------------------------------------------------------------------------------------------------------------

export const SALT_HEX_PATTERN = /^[0-9a-f]{32}$/;

/** The salt file in the app's userData (never inside a log folder). */
export const SALT_FILE_NAME = 'diagnostics-log-salt';

/**
 * Read the install's salt, making it on first use (16 random bytes, 32 lowercase hex digits, mode 0600, written to a
 * temporary and linked into place without replacing, so two creators agree on one). A malformed file is replaced the
 * same way after it is moved aside (`.bad`), and the caller is told. Throws only when the folder cannot be written.
 */
export function loadOrCreateInstallSalt(file: string): { salt: string; created: boolean; replacedMalformed: boolean } {
  const existing = readSalt(file);
  if (existing.salt) return { salt: existing.salt, created: false, replacedMalformed: false };
  let replacedMalformed = false;
  if (existing.malformed) {
    try {
      fs.renameSync(file, `${file}.bad`);
      fs.chmodSync(`${file}.bad`, 0o600);
      replacedMalformed = true;
    } catch {
      // another process moved it first; fall through and read what is there now
    }
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const salt = crypto.randomBytes(16).toString('hex');
  fs.writeFileSync(tmp, `${salt}\n`, { mode: 0o600, flag: 'wx' });
  try {
    fs.linkSync(tmp, file); // never replaces: EEXIST when another creator won
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  const now = readSalt(file);
  if (!now.salt) throw new Error(`the diagnostic salt at ${file} is not readable after creation`);
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // the mode was set at creation; a chmod failure leaves it as made
  }
  return { salt: now.salt, created: now.salt === salt, replacedMalformed };
}

/** The install's salt if one exists and is well formed; never makes one. */
export function readInstallSalt(file: string): string | null {
  return readSalt(file).salt;
}

function readSalt(file: string): { salt: string | null; malformed: boolean } {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return { salt: null, malformed: false };
  }
  const v = text.trim().toLowerCase();
  return SALT_HEX_PATTERN.test(v) ? { salt: v, malformed: false } : { salt: null, malformed: true };
}

/** D8: `h:<first 8 hex of HMAC-SHA256(salt bytes, UTF-8 name)>`. */
export function hashName(saltHex: string, name: string): string {
  const key = Buffer.from(saltHex, 'hex');
  return `h:${crypto.createHmac('sha256', key).update(name, 'utf8').digest('hex').slice(0, 8)}`;
}

// ---------------------------------------------------------------------------------------------------------------
// Folders
// ---------------------------------------------------------------------------------------------------------------

export interface DiagFolders {
  root: string;
  core: string;
  host: string;
  app: string;
  bundles: string;
}

/** `<home>/Library/Logs/Signals & Sorcery` on macOS; elsewhere under the app's own logs folder (shared/paths
 * `logsDirUnder`: `<userData>/logs` on Windows, `$XDG_STATE_HOME/<app>/logs` on Linux). */
export function diagLogRoot(homeDir: string, platform: NodeJS.Platform, userDataDir: string, env: Env = process.env): string {
  return platform === 'darwin'
    ? path.join(homeDir, 'Library', 'Logs', IDENTITY.logs)
    : path.join(logsDirUnder(homeDir, userDataDir, platform, env), IDENTITY.logs);
}

/**
 * Make the root and its four folders (0700; an existing folder is narrowed to 0700) and return their canonical
 * paths, which is what the core's `--log-dir` / `--host-log-dir` require (absolute, canonical as given, existing).
 */
export function ensureDiagFolders(root: string): DiagFolders {
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const make = (dir: string): string => {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) throw new Error(`${dir} is not a folder`);
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // keep the mode it has
    }
    return fs.realpathSync(dir);
  };
  const r = make(root);
  return {
    root: r,
    core: make(path.join(r, 'core')),
    host: make(path.join(r, 'host')),
    app: make(path.join(r, 'app')),
    bundles: make(path.join(r, 'bundles')),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// File names (D5)
// ---------------------------------------------------------------------------------------------------------------

/** `<comp>-<yyyymmddThhmmssZ>-<pid>[-<n>].log[.gz]` */
export const DIAG_FILE_PATTERN = /^(core|host|app)-(\d{8}T\d{6}Z)-(\d+)(?:-(\d+))?\.log(\.gz)?$/;

export interface DiagFileName {
  comp: DiagComponent;
  start: string;
  pid: number;
  /** the rotation index (0 = the session's first file) */
  part: number;
  gz: boolean;
  /** `<comp>-<start>-<pid>`: the session this file belongs to */
  session: string;
}

export function parseDiagFileName(name: string): DiagFileName | null {
  const m = DIAG_FILE_PATTERN.exec(name);
  if (!m) return null;
  return {
    comp: m[1] as DiagComponent,
    start: m[2] as string,
    pid: Number(m[3]),
    part: m[4] !== undefined ? Number(m[4]) : 0,
    gz: m[5] !== undefined,
    session: `${m[1]}-${m[2]}-${m[3]}`,
  };
}

export function utcStamp(d: Date): string {
  const p = (n: number, w: number = 2): string => String(n).padStart(w, '0');
  return `${p(d.getUTCFullYear(), 4)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}T${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
}

/** `sas-diag-<UTC>.zip` (the bundle's default name). */
export function defaultBundleName(now: Date): string {
  return `sas-diag-${utcStamp(now)}.zip`;
}

export function diagFileName(comp: DiagComponent, start: Date, pid: number, part: number): string {
  return `${comp}-${utcStamp(start)}-${pid}${part > 0 ? `-${part}` : ''}.log`;
}

/** UTC ISO-8601 with microseconds (the schema's `ts`; JS has milliseconds, so the last three digits are 0). */
export function isoMicros(d: Date): string {
  return d.toISOString().replace(/\.(\d{3})Z$/, '.$1000Z');
}

/**
 * S-484 (ADR 0011, the app half): Settings → Diagnostics, the core launch's log flags, the runtime level switch, the
 * app's own writer, the sweeper and the bundle, behind one service.
 *
 * Core mode only (D-418): nothing here runs for the C++ engine. Its launch, args and logs are unchanged; the
 * folders, the salt, the writer and the sweeper exist only once a PRODUCTION core launch asks for them. r2 (legacy
 * check SHOULD 1): "Save diagnostics bundle…" only reads: it makes no folder, no salt, no writer and no sweeper (with
 * no salt yet it hashes under a one-off salt it never stores). NIT 7 (D-229): a LAB core gets its own random salt per
 * launch and no folder flags; it never sees the install's salt and its launch makes nothing under the real home.
 *
 *   - Off: no `SAS_LOG` (the core's default, warnings and errors); the app writes warnings and errors.
 *   - Normal: `SAS_LOG=info`, the app at info.
 *   - Verbose: launched at info (a production core clamps a launch above info, ruling S7), then `system.setLog
 *     {levels: "debug", expiresInSec}` once the core serves; the window is {@link VERBOSE_WINDOW_SEC} (at most
 *     86,400 s) and the core returns to its launch levels at the expiry by itself. After the window the mode reads
 *     Normal.
 *
 * Every path comes from the deps (tests pass temp dirs; nothing reads Steve's real ~/Library or userData).
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { getConsistentUserDataPath } from '../../../shared/paths';
import {
  appLevelFor,
  type DiagFolders,
  type DiagLevel,
  type DiagMode,
  defaultBundleName,
  diagLogRoot,
  ensureDiagFolders,
  isDiagMode,
  launchLevelFor,
  loadOrCreateInstallSalt,
  parseDiagFileName,
  readInstallSalt,
  MAX_EXPIRES_SEC,
  SALT_FILE_NAME,
  VERBOSE_WINDOW_SEC,
} from './diag-common';
import { DiagLogWriter, getAppDiagLog, installAppDiagLog } from './diag-log';
// diag-bundle (archiver) loads only when a bundle is saved: archiver's glob cannot load under jsdom, and every
// importer of the engine manager would pay for it
import type { BundleFolder, BundleOptions, BundleResult } from './diag-bundle';
import { startDiagSweeper } from './diag-sweeper';

export const MODE_KEY = 'diagnostics.mode';
export const VERBOSE_UNTIL_KEY = 'diagnostics.verboseUntil';

export interface KeyValueStore {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
}

/** One request to the running core (a fresh socket); `null` when no core runs. */
export type CoreRequest = (method: string, params: Record<string, unknown>) => Promise<{ ok: true; result: unknown } | { ok: false; error: string }>;

export interface DiagnosticsDeps {
  homeDir: string;
  userDataDir: string;
  platform: NodeJS.Platform;
  store: KeyValueStore;
  now?: () => Date;
  /** test seam: no sweeper timer */
  startSweeper?: typeof startDiagSweeper;
}

export interface CoreLaunchLog {
  /** production only: `--log-dir` / `--host-log-dir` (canonical, existing, 0700); a lab core uses its own home */
  logDir: string | null;
  hostLogDir: string | null;
  /** `SAS_LOG` (absent for Off) and `SAS_LOG_SALT` */
  env: Record<string, string>;
}

export interface DiagnosticsState {
  mode: DiagMode;
  /** epoch ms, Verbose only */
  verboseUntil: number | null;
  folder: string;
  /** whether the engine core is the running engine (the mode applies to it) */
  coreRunning: boolean;
  /** whether any engine core log exists to bundle (read-only; false on a Mac that only ran the C++ engine) */
  hasLogs: boolean;
}

export class DiagnosticsService {
  private readonly deps: DiagnosticsDeps;
  private readonly now: () => Date;
  private folders: DiagFolders | null = null;
  private salt: string | null = null;
  private stopSweeper: (() => void) | null = null;
  private coreRequest: CoreRequest | null = null;
  private appLevelTimer: NodeJS.Timeout | null = null;

  constructor(deps: DiagnosticsDeps) {
    this.deps = deps;
    this.now = deps.now ?? ((): Date => new Date());
  }

  root(): string {
    return diagLogRoot(this.deps.homeDir, this.deps.platform, this.deps.userDataDir);
  }

  saltFile(): string {
    return path.join(this.deps.userDataDir, SALT_FILE_NAME);
  }

  /** The stored mode; a Verbose whose window has passed reads Normal. Default Off. */
  getMode(): DiagMode {
    const m = this.deps.store.get(MODE_KEY);
    const mode: DiagMode = isDiagMode(m) ? m : 'off';
    if (mode === 'verbose' && this.verboseRemainingSec() <= 0) return 'normal';
    return mode;
  }

  getState(): DiagnosticsState {
    const mode = this.getMode();
    const until = this.deps.store.get(VERBOSE_UNTIL_KEY);
    return {
      mode,
      verboseUntil: mode === 'verbose' && typeof until === 'number' ? until : null,
      folder: this.root(),
      coreRunning: this.coreRequest !== null,
      hasLogs: this.hasLogs(),
    };
  }

  private verboseRemainingSec(): number {
    const until = this.deps.store.get(VERBOSE_UNTIL_KEY);
    if (typeof until !== 'number') return 0;
    return Math.min(MAX_EXPIRES_SEC, Math.floor((until - this.now().getTime()) / 1000));
  }

  /** Settings: store the mode and, with a core running, apply it now (`system.setLog`). */
  async setMode(mode: DiagMode): Promise<{ ok: boolean; state: DiagnosticsState; error?: string }> {
    this.deps.store.set(MODE_KEY, mode);
    this.deps.store.set(VERBOSE_UNTIL_KEY, mode === 'verbose' ? this.now().getTime() + VERBOSE_WINDOW_SEC * 1000 : null);
    this.applyAppLevel();
    const applied = await this.applyToCore();
    return { ok: applied.ok, state: this.getState(), ...(applied.error ? { error: applied.error } : {}) };
  }

  /**
   * A core launch: the folders (0700), the salt, the app writer and the sweeper, and the flags and env the core
   * takes. A lab core gets no folder flags (its `--log-dir` must sit inside its isolated home; it makes its own).
   */
  prepareCoreLaunch(coreBuild: 'production' | 'lab'): CoreLaunchLog {
    const env: Record<string, string> = {};
    const level = launchLevelFor(this.getMode());
    if (level) env.SAS_LOG = level;
    if (coreBuild === 'lab') {
      // NIT 7 (D-229): the lab is its own ring: a salt of its own (never the install's), nothing made here
      env.SAS_LOG_SALT = crypto.randomBytes(16).toString('hex');
      return { logDir: null, hostLogDir: null, env };
    }
    const folders = this.ensureReady();
    if (this.salt) env.SAS_LOG_SALT = this.salt;
    return { logDir: folders ? folders.core : null, hostLogDir: folders ? folders.host : null, env };
  }

  /** The three log folders as they are on disk (never made here), each null when absent or not a real folder. */
  private existingFolders(): { core: string | null; host: string | null; app: string | null; bundles: string | null } {
    const root = this.root();
    const real = (name: string): string | null => {
      const p = path.join(root, name);
      try {
        const st = fs.lstatSync(p);
        return st.isDirectory() && !st.isSymbolicLink() ? fs.realpathSync(p) : null;
      } catch {
        return null;
      }
    };
    return { core: real('core'), host: real('host'), app: real('app'), bundles: real('bundles') };
  }

  /** Whether any core, host or app log file exists (read-only: what "Save diagnostics bundle…" would have to zip). */
  hasLogs(): boolean {
    const f = this.existingFolders();
    for (const d of [f.core, f.host, f.app]) {
      if (!d) continue;
      try {
        if (fs.readdirSync(d).some((n) => parseDiagFileName(n) !== null)) return true;
      } catch {
        // unreadable: nothing to bundle there
      }
    }
    return false;
  }

  /** The core serves: remember how to reach it and apply a Verbose window that is still open. */
  async onCoreReady(request: CoreRequest): Promise<void> {
    this.coreRequest = request;
    if (this.getMode() === 'verbose') await this.applyToCore();
  }

  /** The core stopped (or the C++ engine runs). */
  onCoreStopped(): void {
    this.coreRequest = null;
  }

  async saveBundle(outPath: string | null, includeNames: boolean, extra: { manifest?: Record<string, unknown>; names?: BundleOptions['names'] } = {}): Promise<BundleResult> {
    // SHOULD 1: read-only. No folder, salt, writer or sweeper is made for a bundle.
    const folders = this.existingFolders();
    const salt = this.salt ?? readInstallSalt(this.saltFile()) ?? crypto.randomBytes(16).toString('hex');
    getAppDiagLog()?.flush();
    let logInfo: unknown = null;
    if (this.coreRequest) {
      const r = await this.coreRequest('system.logInfo', {}).catch((): null => null);
      logInfo = r && r.ok ? r.result : null;
    }
    const target = outPath ?? this.defaultBundlePath();
    const sources: BundleFolder[] = [];
    for (const label of ['core', 'host', 'app'] as const) {
      const dir = folders[label];
      if (dir) sources.push({ label, dir });
    }
    const { buildDiagBundle } = await import('./diag-bundle');
    return buildDiagBundle({
      folders: sources,
      outPath: target,
      includeNames,
      salt,
      homeDir: this.deps.homeDir,
      names: extra.names,
      now: this.now,
      manifest: {
        mode: this.getMode(),
        platform: this.deps.platform,
        arch: process.arch,
        osRelease: os.release(),
        cpu: os.cpus()[0]?.model ?? null,
        totalMemBytes: os.totalmem(),
        coreLogInfo: includeNames ? logInfo : stripDir(logInfo),
        ...(extra.manifest ?? {}),
      },
    });
  }

  /** `bundles/` when a core launch made it; otherwise the Desktop (a bundle never creates the log folders). */
  defaultBundlePath(): string {
    const bundles = this.existingFolders().bundles;
    return path.join(bundles ?? path.join(this.deps.homeDir, 'Desktop'), defaultBundleName(this.now()));
  }

  dispose(): void {
    this.stopSweeper?.();
    this.stopSweeper = null;
    if (this.appLevelTimer) clearTimeout(this.appLevelTimer);
    this.appLevelTimer = null;
    installAppDiagLog(null);
  }

  // -------------------------------------------------------------------------------------------------------------

  private ensureReady(): DiagFolders | null {
    if (this.folders && this.salt) return this.folders;
    try {
      this.folders = ensureDiagFolders(this.root());
      const s = loadOrCreateInstallSalt(this.saltFile());
      this.salt = s.salt;
      if (s.replacedMalformed) console.warn('[Diagnostics] the diagnostic salt was malformed; a new one was made');
    } catch (err: unknown) {
      console.warn(`[Diagnostics] the diagnostic log is unavailable: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
    if (!getAppDiagLog()) {
      installAppDiagLog(new DiagLogWriter({ dir: this.folders.app, salt: this.salt, level: this.appLevel() }));
    }
    if (!this.stopSweeper) {
      const f = this.folders;
      this.stopSweeper = (this.deps.startSweeper ?? startDiagSweeper)({ folders: [f.core, f.host, f.app] });
    }
    this.applyAppLevel();
    return this.folders;
  }

  private appLevel(): DiagLevel {
    return appLevelFor(this.getMode());
  }

  private applyAppLevel(): void {
    getAppDiagLog()?.setLevel(this.appLevel());
    if (this.appLevelTimer) clearTimeout(this.appLevelTimer);
    this.appLevelTimer = null;
    const remaining = this.getMode() === 'verbose' ? this.verboseRemainingSec() : 0;
    if (remaining > 0) {
      this.appLevelTimer = setTimeout(() => this.applyAppLevel(), remaining * 1000 + 50);
      this.appLevelTimer.unref?.();
    }
  }

  /** `system.setLog` for the current mode (no core running: nothing to do; the next launch takes the mode). */
  private async applyToCore(): Promise<{ ok: boolean; error?: string }> {
    if (!this.coreRequest) return { ok: true };
    const mode = this.getMode();
    const params: Record<string, unknown> =
      mode === 'verbose'
        ? { levels: 'debug', expiresInSec: Math.max(1, this.verboseRemainingSec()) }
        : { levels: mode === 'off' ? 'warn' : 'info' };
    const r = await this.coreRequest('system.setLog', params).catch((err: unknown) => ({
      ok: false as const,
      error: err instanceof Error ? err.message : String(err),
    }));
    if (!r.ok) {
      console.warn(`[Diagnostics] system.setLog ${JSON.stringify(params)}: ${r.error}`);
      return { ok: false, error: r.error };
    }
    return { ok: true };
  }
}

/** `system.logInfo` without its folder path (a default bundle carries no paths). */
function stripDir(info: unknown): unknown {
  if (!info || typeof info !== 'object' || Array.isArray(info)) return info;
  const { dir: _dir, file: _file, ...rest } = info as Record<string, unknown>;
  void _dir;
  void _file;
  return rest;
}

let shared: DiagnosticsService | null = null;

/** The app's service (electron paths + electron-store); built on first use. */
export function getDiagnosticsService(): DiagnosticsService {
  if (shared) return shared;
  // electron-store needs electron: loaded here, never at import (the tests build the service with a memory store)
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const mod = require('electron-store') as { default?: new () => KeyValueStore } & (new () => KeyValueStore);
  const Store = mod.default ?? mod;
  shared = new DiagnosticsService({
    homeDir: os.homedir(),
    userDataDir: getConsistentUserDataPath(),
    platform: process.platform,
    store: new Store(),
  });
  return shared;
}

export function __setDiagnosticsServiceForTesting(s: DiagnosticsService | null): void {
  shared = s;
}

/**
 * The service the engine manager uses on a core launch. Null until the app's start installs it (index.ts), so a
 * manager built by a test never makes a folder or a salt.
 */
let forEngine: DiagnosticsService | null = null;

export function setEngineDiagnostics(s: DiagnosticsService | null): void {
  forEngine = s;
}

export function getEngineDiagnostics(): DiagnosticsService | null {
  return forEngine;
}

/**
 * The engine profile (S-481, doc 12 §1.2): which engine binary the app runs, and how.
 *
 * The app runs ONE engine process (`AudioEngineManager`), the Rust `sas-core`. The profile says everything the manager
 * needs to know about it: binary, arguments, environment, identity, crash log, health thresholds and exit codes.
 * S-880 P10b: the legacy profile and the engine switch are gone; there is one profile and one mode. Pure module
 * (no electron, no fs), so every launch decision is unit-testable.
 */

import { CORE_RENDER_CACHE_ENV, LEGACY_RENDER_CACHE_ENV } from './core-render-cache';
import * as path from 'path';
import { isUsableOutputDeviceId } from '../../shared/constants/audio-buffer';
import { STALL_RESTART_MS, STALL_WARN_MS } from './engine-health-policy';

/** The one engine the app runs. Kept as a type so every `kind` field stays typed. */
export type EngineKind = 'core';

/**
 * The two builds of `sas-core` (S-469 C-1): `production` is the app's engine (built only by the core repo's
 * `tools/build-production.sh`); `lab` keeps every isolation guard and runs only inside the lab (HOME under
 * `~/sas-lab`, never on the live ports). A packaged app runs production only (doc 12 K7).
 */
export type CoreBuild = 'production' | 'lab';

/** What the manager knows at spawn time; each profile turns it into its own flags. */
export interface LaunchSettings {
  /** The audio block size (Settings → Audio In / Out), or null to let the engine choose. */
  bufferSize: number | null;
  /** `SAS_ENGINE_DUMMY_DEVICE=1`: the engine's virtual device (tests, the live harness). */
  dummyDevice: boolean;
  /**
   * `SAS_ENGINE_SIMULATED_INPUT=<frames>` ({@link simulatedInputFromEnv}): the virtual device's output comes back as a
   * recordable input, that many frames later, so a recording can be tested without a sound card. Only with
   * `dummyDevice`; null or absent = no flag.
   */
  simulatedInput?: number | null;
  /** Beside `simulatedInput`: it goes away for good after this many seconds of use, as a microphone that is pulled out. */
  simulatedInputLostAfter?: number | null;
  /** Beside `simulatedInput`: its own sample rate in Hz, when that is not the output's. */
  simulatedInputRate?: number | null;
  /**
   * D-825: the user's chosen hardware output device (Settings → Audio), passed to a production core as
   * `--audio-device <id>`; null or absent = the system default. Never with `dummyDevice`, never to a lab core.
   */
  audioDeviceId?: string | null;
  /** The folder a production core writes `sas-core-crash-<pid>.log` in (realpath, existing). */
  crashLogDir: string | null;
  /** The core build the launch expects (it decides whether `--crash-log` exists). */
  coreBuild: CoreBuild;
  /**
   * S-509 (L5 S8, the proof harness): a lab core's `--lab-root <dir>` (the folder HOME and CFFIXED_USER_HOME must sit
   * in), from `SAS_CORE_LAB_ROOT` ({@link coreLabRootFromEnv}). Lab builds only; null or absent = the core's default
   * (`<real home>/sas-lab`). A production core has no such flag.
   */
  labRoot?: string | null;
  /**
   * S-484 (ADR 0011 D6/D11): a production core's `--log-dir` and `--host-log-dir` (canonical, existing, 0700; made by
   * the app). Core only, production only; null or absent = no flag (a lab core logs inside its isolated home).
   */
  diagLogDir?: string | null;
  hostLogDir?: string | null;
  /**
   * T1 (the trial path): the staged plugin-host child (`resources/sas-core/<arch>/sas-host-child`, absolute and
   * canonical), passed as `--plugin-host` so the core hosts plugins (default off in the core, S-530). Production only;
   * null or absent = no flag (the core runs without plugin hosting, as before).
   */
  pluginHost?: string | null;
  /**
   * S-631 (dev-only, mgmt's ruling on the lab-plugin harness): a LAB core's plugin hosting, `--plugin-host <child>`
   * and `--plugin-root <dir>`, from `SAS_LAB_PLUGIN_ROOT` ({@link labPluginHostingFromEnv}). Lab builds of an
   * unpackaged app only; both paths realpath'd inside `~/sas-lab` or the lab root. Null or absent = no flags.
   */
  labPluginHost?: string | null;
  labPluginRoot?: string | null;
  /**
   * D-452 / S-553: a production core's own render cache (`~/Library/Application Support/sas-core/render-cache-core`),
   * passed as `SAS_CORE_RENDER_CACHE_DIR`.
   */
  renderCacheDir?: string | null;
  /** S-484: `SAS_LOG` (absent for Off) and `SAS_LOG_SALT` for the core's environment. */
  diagEnv?: Readonly<Record<string, string>>;
}

/** S-509: the env var naming a lab core's `--lab-root` (a dev launch that set `SAS_CORE_LAB=1`; never packaged). */
export const CORE_LAB_ROOT_ENV = 'SAS_CORE_LAB_ROOT';

/**
 * S-509 (pure): the `--lab-root` a launch passes, or null. Only for a lab build and an unpackaged app, and only an
 * absolute path; anything else is null with the reason (the caller logs it), so a typo can never reach a production
 * core (clap would exit 2 on the unknown flag) or move a lab core's root to a relative folder. The core still checks
 * the root itself (never a live path, never the real home or one of its ancestors) and refuses with exit 78.
 */
export function coreLabRootFromEnv(
  value: string | undefined,
  coreBuild: CoreBuild,
  packaged: boolean
): { labRoot: string | null; ignored: string | null } {
  if (value === undefined || value.trim() === '') return { labRoot: null, ignored: null };
  if (packaged) return { labRoot: null, ignored: `${CORE_LAB_ROOT_ENV} is ignored in a packaged app` };
  if (coreBuild !== 'lab') return { labRoot: null, ignored: `${CORE_LAB_ROOT_ENV} is for a lab core only (SAS_CORE_LAB=1)` };
  const v = value.trim();
  if (!path.isAbsolute(v)) return { labRoot: null, ignored: `${CORE_LAB_ROOT_ENV}=${v} is not an absolute path` };
  return { labRoot: path.normalize(v), ignored: null };
}

/** S-631: the env var that turns a lab core's plugin hosting on, naming its `--plugin-root` (dev-only; never packaged). */
export const LAB_PLUGIN_ROOT_ENV = 'SAS_LAB_PLUGIN_ROOT';

/** What {@link labPluginHostingFromEnv} reads beyond the env value (injected: the module stays pure). */
export interface LabPluginHostingContext {
  coreBuild: CoreBuild;
  packaged: boolean;
  /** The real home (`~/sas-lab` lies under it). */
  realHome: string;
  /** The lab core's `--lab-root` (the harness's scratch), when one is passed. */
  labRoot: string | null;
  /**
   * The temp folders a lab root may sit inside (`os.tmpdir()`, `/private/tmp`): with `~/sas-lab`, the only places a
   * lab root is trusted as a fence (red team on 71f5debf: `SAS_CORE_LAB_ROOT=$HOME` or `/` must never widen it).
   */
  tmpRoots: readonly string[];
  /** The staged plugin-host child beside the core binary (core-plugin-host-path.ts), or null. */
  stagedChild: string | null;
  /** `fs.realpathSync` (throws for a missing path). */
  realpath(p: string): string;
}

function inside(p: string, dir: string): boolean {
  const rel = path.relative(dir, p);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * S-631 (pure, dev-only): a LAB core's plugin hosting, or null with the reason. Off unless `SAS_LAB_PLUGIN_ROOT` is
 * set. Refused: a packaged app, a production core (it walks the machine's plugin folders and gets its child from T1),
 * no staged child, a path that does not resolve, and a child or plugin root that, realpath'd, is not inside
 * `~/sas-lab` or the lab root (`--lab-root`, the harness's scratch). The core checks the plugin root again itself
 * (inside its lab root, sas-core main.rs `lab_roots`) and refuses a start with exit 78.
 */
export function labPluginHostingFromEnv(
  value: string | undefined,
  ctx: LabPluginHostingContext
): { pluginHost: string; pluginRoot: string; ignored: null } | { pluginHost: null; pluginRoot: null; ignored: string | null } {
  const off = (why: string | null): { pluginHost: null; pluginRoot: null; ignored: string | null } => ({ pluginHost: null, pluginRoot: null, ignored: why });
  if (value === undefined || value.trim() === '') return off(null);
  if (ctx.packaged) return off(`${LAB_PLUGIN_ROOT_ENV} is ignored in a packaged app`);
  if (ctx.coreBuild !== 'lab') return off(`${LAB_PLUGIN_ROOT_ENV} is for a lab core only (SAS_CORE_LAB=1)`);
  if (!ctx.stagedChild) return off(`${LAB_PLUGIN_ROOT_ENV}: no staged plugin-host child beside the core`);
  const v = value.trim();
  if (!path.isAbsolute(v)) return off(`${LAB_PLUGIN_ROOT_ENV}=${v} is not an absolute path`);
  const real = (p: string): string | null => {
    try {
      return ctx.realpath(p);
    } catch {
      return null; // a fence that does not exist admits nothing
    }
  };
  const fences: string[] = [];
  const sasLab = real(path.join(ctx.realHome, 'sas-lab'));
  if (sasLab) fences.push(sasLab);
  // The lab root is a fence only when it sits strictly inside ~/sas-lab or a temp folder, and never when it is or holds
  // the home, ~/Library or / (a broad SAS_CORE_LAB_ROOT would admit Steve's plugin folders and the S&S tree).
  const labRoot = ctx.labRoot ? real(ctx.labRoot) : null;
  if (labRoot) {
    const home = real(ctx.realHome) ?? ctx.realHome;
    const forbidden = [home, path.join(home, 'Library'), path.parse(labRoot).root];
    const holds = forbidden.some((f) => f === labRoot || inside(f, labRoot));
    const bases = [sasLab, ...ctx.tmpRoots.map((t) => real(t))].filter((b): b is string => b !== null);
    if (!holds && bases.some((b) => inside(labRoot, b))) fences.push(labRoot);
  }
  let root: string;
  let child: string;
  try {
    root = ctx.realpath(v);
    child = ctx.realpath(ctx.stagedChild);
  } catch (err: unknown) {
    return off(`${LAB_PLUGIN_ROOT_ENV}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const ok = (p: string): boolean => fences.some((f) => inside(p, f));
  if (!ok(root)) return off(`${LAB_PLUGIN_ROOT_ENV}=${root} is outside ~/sas-lab and the lab root`);
  if (!ok(child)) return off(`the plugin-host child ${child} is outside ~/sas-lab and the lab root`);
  return { pluginHost: child, pluginRoot: root, ignored: null };
}

/**
 * How the manager reads an engine exit AFTER the spawn. Every kind but `clean` takes the normal auto-restart path
 * (bounded by the restart budget); the kinds only change what is logged and what the final error says.
 *
 * mgmt ruling B2 (red team 2026-11-05): a launch-flag refusal is judged ONLY by the core's `--check-only` before the
 * spawn (engine-launch-check.ts). The spawn uses the very flags that check passed, so a 78 after it is a start-time
 * I/O failure in the core (a thread spawn, the Unix-socket bind, the telemetry segment: every GuardError but
 * PortInUse exits 78, sas-engine-core lib.rs `StartError::exit_code`), never a refusal: `start-failed`, restarted.
 * 69 (another listener took the port) keeps the legacy recovery: the restart re-runs the port scan and moves to the
 * next free port. Nothing after the spawn is fatal.
 */
export type EngineExitKind =
  /** exit 0, or no code and no signal: never restarted */
  | 'clean'
  /** a signal or a non-zero code: the auto-restart path */
  | 'crash'
  /** core 78 after a passed --check-only: the core could not start (I/O); restarted within the budget */
  | 'start-failed'
  /** core 69: the port was taken by another listener; the restart's port scan moves on */
  | 'port-in-use'
  /** core 75 (ENGINE_LOCKED_EXIT): the core's lock was held; retryable */
  | 'locked';

/** The watchdog and monitor thresholds a profile owns (doc 12 §1.2 `healthPolicy`). */
export interface EngineHealthPolicy {
  /** consecutive missed pings before a restart */
  failuresBeforeRestart: number;
  /** message-thread stall that is "busy" (log + telemetry, no restart) */
  stallWarnMs: number;
  /** message-thread stall that is a deadlock (controlled restart) */
  stallRestartMs: number;
  /** audio CPU % thresholds of EngineHealthMonitor's stress levels */
  cpuMediumPercent: number;
  cpuHighPercent: number;
  cpuCriticalPercent: number;
}

export interface CrashLogContext {
  homeDir?: string;
  crashLogDir?: string | null;
}

export interface EngineProfile {
  kind: EngineKind;
  /** The executable's name without a platform extension: 'sas-core'. */
  binaryName: string;
  /** The folder under `resources/` (dev) or `process.resourcesPath` (packaged): 'sas-core'. */
  resourceDir: string;
  /** For logs: "engine core". */
  displayName: string;
  args(port: number, settings: LaunchSettings): string[];
  env(base: NodeJS.ProcessEnv, settings: LaunchSettings): NodeJS.ProcessEnv;
  /** `system.version`'s `version` must match this (engine-identity.ts). */
  identity: RegExp;
  /** A process whose name contains this is this engine (orphan reaping, `killProcessOnPort`). */
  orphanNamePattern: string;
  /** The engine's crash log for `pid`, or null when it writes none the app can find. */
  crashLogPath(pid: number, ctx?: CrashLogContext): string | null;
  healthPolicy: EngineHealthPolicy;
  classifyExit(code: number | null, signal: NodeJS.Signals | string | null): EngineExitKind;
}

/** The core's exit codes (sas-engine-core: `EXIT_REFUSED`, `sas_guard::PORT_IN_USE_EXIT`, `ENGINE_LOCKED_EXIT`). */
export const CORE_EXIT_REFUSED = 78;
export const CORE_EXIT_PORT_IN_USE = 69;
export const CORE_EXIT_LOCKED = 75;

/** The core's `--buffer-size` range (clap `32..=4096`; anything else exits 2 before the guards). */
export const CORE_MIN_BUFFER_SIZE = 32;
export const CORE_MAX_BUFFER_SIZE = 4096;

/**
 * The core's watchdog thresholds (engine-health-policy.ts, AudioEngineManager, EngineHealthMonitor). The core has no
 * message thread (`system.ping` answers `messageThreadStallMs: 0`), so the stall thresholds never fire; the miss
 * budget and the CPU levels keep the values the app has always used until the core's own measurements say otherwise.
 */
export const CORE_HEALTH_POLICY: EngineHealthPolicy = Object.freeze({
  failuresBeforeRestart: 3,
  stallWarnMs: STALL_WARN_MS,
  stallRestartMs: STALL_RESTART_MS,
  cpuMediumPercent: 40,
  cpuHighPercent: 65,
  cpuCriticalPercent: 85,
});

/** What Windows gives a process that aborted itself (`abort()`, a failed runtime check): no handler of its own runs. */
export const WINDOWS_ABORT_EXIT = 0xc0000409;

/** The engine ended itself on Windows, so it wrote no crash log. The code may arrive signed. */
export function endedItselfOnWindows(code: number | null): boolean {
  return code !== null && code >>> 0 === WINDOWS_ABORT_EXIT;
}

/** The longest delay of the engine's simulated input, in frames (two seconds at 48 kHz). */
export const MAX_SIMULATED_INPUT_FRAMES = 96_000;

/**
 * `SAS_ENGINE_SIMULATED_INPUT`: the delay in frames, a whole number the engine takes. Anything else, and any value
 * without the virtual device, is no simulated input: beside a real device the engine refuses to start with one.
 */
export function simulatedInputFromEnv(raw: string | undefined, dummyDevice: boolean): number | null {
  if (!dummyDevice || raw === undefined || !/^\d{1,5}$/.test(raw)) return null;
  const frames = Number(raw);
  return frames <= MAX_SIMULATED_INPUT_FRAMES ? frames : null;
}

/**
 * `SAS_ENGINE_SIMULATED_INPUT_LOST_AFTER` (seconds) and `SAS_ENGINE_SIMULATED_INPUT_RATE` (Hz), as the engine takes them.
 * Without a simulated input, or outside of the engine's limits, there is none: the engine would refuse to start.
 */
export function simulatedInputOptionsFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  simulatedInput: number | null
): Pick<LaunchSettings, 'simulatedInputLostAfter' | 'simulatedInputRate'> {
  const within = (raw: string | undefined, form: RegExp, from: number, to: number): number | null => {
    if (simulatedInput === null || raw === undefined || !form.test(raw)) return null;
    const value = Number(raw);
    return value >= from && value <= to ? value : null;
  };
  return {
    simulatedInputLostAfter: within(env.SAS_ENGINE_SIMULATED_INPUT_LOST_AFTER, /^\d{1,4}(\.\d{1,3})?$/, 0.1, 3600),
    simulatedInputRate: within(env.SAS_ENGINE_SIMULATED_INPUT_RATE, /^\d{4,6}$/, 8000, 192_000),
  };
}

function classifyCommonExit(code: number | null, signal: NodeJS.Signals | string | null): EngineExitKind {
  if (code === null && signal !== null) return 'crash';
  if (code !== null && code !== 0) return 'crash';
  return 'clean';
}

export const CORE_PROFILE: EngineProfile = Object.freeze({
  kind: 'core' as const,
  binaryName: 'sas-core',
  resourceDir: 'sas-core',
  displayName: 'engine core',
  args(port: number, settings: LaunchSettings): string[] {
    const args = ['--port', String(port)];
    if (settings.bufferSize) {
      const n = Math.min(CORE_MAX_BUFFER_SIZE, Math.max(CORE_MIN_BUFFER_SIZE, Math.round(settings.bufferSize)));
      args.push('--buffer-size', String(n));
    }
    if (settings.dummyDevice) {
      args.push('--use-dummy-device');
      if (typeof settings.simulatedInput === 'number') {
        args.push(`--simulated-input=${settings.simulatedInput}`);
        if (typeof settings.simulatedInputLostAfter === 'number') args.push(`--simulated-input-lost-after=${settings.simulatedInputLostAfter}`);
        if (typeof settings.simulatedInputRate === 'number') args.push(`--simulated-input-rate=${settings.simulatedInputRate}`);
      }
    }
    // D-825: the chosen output device (a production core on a real device only; the core falls back to the default
    // with a notice when it is missing). `--audio-device=<id>` keeps an id glued to its flag.
    else if (settings.coreBuild === 'production' && isUsableOutputDeviceId(settings.audioDeviceId)) {
      args.push(`--audio-device=${settings.audioDeviceId}`);
    }
    // A production core requires `--crash-log <dir>` (S-469 C-1); a lab core has no such flag (clap would exit 2).
    if (settings.coreBuild === 'production' && settings.crashLogDir) args.push('--crash-log', settings.crashLogDir);
    // S-509: a lab core's root (a production core has no `--lab-root`; clap would exit 2).
    if (settings.coreBuild === 'lab' && settings.labRoot) args.push('--lab-root', settings.labRoot);
    // S-484: the diagnostic log's folders (a production core; a lab core's must sit in its home, so it gets none).
    if (settings.coreBuild === 'production' && settings.diagLogDir) args.push('--log-dir', settings.diagLogDir);
    if (settings.coreBuild === 'production' && settings.hostLogDir) args.push('--host-log-dir', settings.hostLogDir);
    // T1: the plugin host (a production core; the child writes its logs to --host-log-dir above).
    if (settings.coreBuild === 'production' && settings.pluginHost) args.push('--plugin-host', settings.pluginHost);
    // S-631 (dev-only): a lab core's plugin hosting, both flags or neither (a production core has no --plugin-root)
    if (settings.coreBuild === 'lab' && settings.labPluginHost && settings.labPluginRoot) {
      args.push('--plugin-host', settings.labPluginHost, '--plugin-root', settings.labPluginRoot);
    }
    return args;
  },
  env(base: NodeJS.ProcessEnv, settings?: LaunchSettings): NodeJS.ProcessEnv {
    // The core stops when the app goes away (sas-core main.rs: SAS_EXIT_WITH_PARENT=1), so a crashed app never
    // leaves a core holding the device and the port. The core takes no master-monitor variable.
    // S-484: the app decides the diagnostic levels and the salt; an inherited SAS_LOG / SAS_LOG_SALT never leaks in.
    const env: NodeJS.ProcessEnv = { ...base, SAS_EXIT_WITH_PARENT: '1' };
    // S-553: SAS_RENDER_CACHE_DIR is the C++ engine's variable and is never set for the core (an inherited one is
    // removed); the core's own cache folder goes in SAS_CORE_RENDER_CACHE_DIR, over an inherited one.
    delete env[LEGACY_RENDER_CACHE_ENV];
    if (settings?.renderCacheDir) env[CORE_RENDER_CACHE_ENV] = settings.renderCacheDir;
    if (settings?.diagEnv) {
      delete env.SAS_LOG;
      delete env.SAS_LOG_SALT;
      Object.assign(env, settings.diagEnv);
    }
    return env;
  },
  // sas-wire CORE_VERSION: "sas-core <semver>-L<n>".
  identity: /^sas-core \d+\.\d+\.\d+/,
  orphanNamePattern: 'sas-core',
  crashLogPath(pid: number, ctx?: CrashLogContext): string | null {
    return ctx?.crashLogDir ? path.join(ctx.crashLogDir, `sas-core-crash-${pid}.log`) : null;
  },
  healthPolicy: CORE_HEALTH_POLICY,
  classifyExit(code: number | null, signal: NodeJS.Signals | string | null): EngineExitKind {
    if (code === CORE_EXIT_REFUSED) return 'start-failed';
    if (code === CORE_EXIT_PORT_IN_USE) return 'port-in-use';
    if (code === CORE_EXIT_LOCKED) return 'locked';
    return classifyCommonExit(code, signal);
  },
});

/**
 * D5 (P10 plan, one release for upgraders): the retired C++ engine's process name. An install upgraded from a build
 * that ran it may leave one listening on the engine port; orphan reaping still recognises it, so it is reaped rather
 * than pushing the app onto a fallback port. The app never launches it.
 */
export const LEGACY_ENGINE_PROCESS_NAME = 'sas-audio-engine';

/**
 * The executable a `ps -o comm=` line (a full path on macOS) or a `tasklist /FO CSV` line (`"name.exe","pid",…`)
 * names, without a `.exe`.
 */
export function processExecutableName(processInfo: string): string {
  const info = processInfo.trim();
  const csv = /^"([^"]*)"/.exec(info);
  const name = csv ? csv[1] : (info.split(/[\\/]/).pop() ?? '');
  return name.replace(/\.exe$/i, '');
}

/**
 * A `ps -o comm=` / `tasklist` line names one of our engines: the core, or a retired C++ engine left by an older
 * install (D5). The retired name keeps its historical substring match (`includes('sas-audio-engine')`); the core
 * matches by executable name only (red team NIT 1), so no process merely living under a path that contains "sas-core"
 * is ever taken for it.
 */
export function isEngineProcessName(processInfo: string): boolean {
  if (processInfo.includes(LEGACY_ENGINE_PROCESS_NAME)) return true;
  return processExecutableName(processInfo) === CORE_PROFILE.orphanNamePattern;
}

/** Is this `ps`/`tasklist` line the engine core (it gets a longer SIGTERM grace: it owns a document)? */
export function isCoreProcessName(processInfo: string): boolean {
  return processExecutableName(processInfo) === CORE_PROFILE.orphanNamePattern;
}

/**
 * The engine the manager runs, for readers outside it (the export provenance hash, the health monitor's thresholds).
 * Always the core profile; AudioEngineManager sets it at boot.
 */
let activeProfile: EngineProfile = CORE_PROFILE;

export function getActiveEngineProfile(): EngineProfile {
  return activeProfile;
}

export function setActiveEngineProfile(profile: EngineProfile): void {
  activeProfile = profile;
}

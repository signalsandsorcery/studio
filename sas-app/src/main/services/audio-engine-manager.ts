import { smokeEnabled, smokeLifecycle, captureSmokeLease } from './packaged-smoke-lifecycle';
/**
 * AudioEngineManager - Manages the engine process, the engine core sas-core (S-481, doc 12 §1.2), launched by its
 * profile (engine-profile.ts `CORE_PROFILE`). S-880 P10b: one profile, one mode; the legacy profile, the engine
 * switch and the engine flag are gone.
 *
 * Responsibilities:
 * - Start/stop the engine process
 * - Health check via TCP ping
 * - Auto-restart on crash
 * - Report status to UI via IPC
 * - pre-launch build check (--check-only), identity check, capability read
 */

import { spawn, ChildProcess, execSync } from 'child_process';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import * as net from 'net';
import { app } from 'electron';
import { findAvailablePort } from '../../audio-engine/port-utils';
import { setAudioEnginePort } from '../../audio-engine/port-registry';
import { engineHomeUnder, getNativeBinaryArchDir, logsDirUnder, withExecutableExtension } from '../../shared/paths';
import { DEFAULT_BUFFER_SIZE, OUTPUT_DEVICE_STORE_KEY, isUsableOutputDeviceId } from '../../shared/constants/audio-buffer';
import {
  trackEngineStartSuccess,
  trackEngineStartFailed,
  trackEngineCrash,
  trackEngineRestart,
  trackEngineHealthCheckFailed,
  trackEngineMessageThreadStall,
} from './analytics';
import {
  evaluateEngineHealth,
  EnginePingResult,
} from './engine-health-policy';
import { readCrashBreadcrumbFile } from './engine-crash-breadcrumb';
import { msSinceEngineMessage, takeEventLoopStallMs } from '../../audio-engine/engine-liveness';
import { pingOverSharedLink } from '../../audio-engine/shared-link-ping';
import { ownedEngineTree, readProcessTable, type ProcRow } from './engine-process-cleanup';
import {
  CORE_LAB_ROOT_ENV,
  CORE_PROFILE,
  coreLabRootFromEnv,
  endedItselfOnWindows,
  labPluginHostingFromEnv,
  LAB_PLUGIN_ROOT_ENV,
  isCoreProcessName,
  isEngineProcessName,
  setActiveEngineProfile,
  simulatedInputFromEnv,
  simulatedInputOptionsFromEnv,
  type CoreBuild,
  type EngineExitKind,
  type EngineProfile,
  type LaunchSettings,
} from './engine-profile';
import { checkEngineIdentity, type EngineIdentity } from './engine-identity';
import { CORE_CHECK_TIMEOUT_MS, verifyCoreLaunch } from './engine-launch-check';
import { WindowsEngineGeneration, WINDOWS_JOB_DRAIN_MS, withinWindowsDeadline, type WindowsEngineOwner } from './windows-engine-owner';
import { createLauncherOwner } from './windows-core-launch-owner';
import { requestOverFreshSocket, type HandshakeReply } from './engine-handshake';
import { ReplyReader } from './engine-reply-reader';
import { freshSocketGate } from './fresh-socket-gate';
import { holdCoreStartupNotices, noteCoreEngineStarting } from './core-project-state';
import {
  capabilitiesFromMethods,
  noCapabilities,
  setEngineCapabilities,
} from './engine-capabilities';
import { getEngineDiagnostics, type CoreRequest } from './diagnostics/diagnostics-service';
import { stagedHostChild } from './core-plugin-host-path';
import { IDENTITY } from '../../shared/app-identity';
import { coreRenderCacheDirUnder, ensureCoreRenderCacheDir } from './core-render-cache';
import { TRIAL_METHOD_REFUSED, noteTrialCoreRenderCacheDir } from './trial-core-guards';
import { appDiag } from './diagnostics/diag-log';
import { splitEngineStderr } from './engine-stderr-level';
import { clearEnginePeerKind, noteEnginePeerKind } from '../../audio-engine/engine-peer-kind';

/** S-484: clap's usage-error exit (an older core that does not know `--log-dir` / `--host-log-dir`). */
const CORE_USAGE_EXIT = 2;

/** S-484 r2 (legacy check SHOULD 2): a diagnostics call on an engine start path; a failure is logged, never thrown. */
function safeDiagnostics(fn: () => unknown): void {
  try {
    fn();
  } catch (err: unknown) {
    console.warn(`[AudioEngineManager] diagnostics: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** S-183: a missed ping within this long of ANY engine message is not a dead engine. */
export const ENGINE_ANSWERED_GRACE_MS = 5_000;
/** S-183: our own event loop stalled this long since the last tick — the ping's 2 s timer can't be trusted. */
export const LOOP_STALL_EXCUSE_MS = 1_000;
/**
 * S-189: during a render a missed ping is excused only while the engine still says SOMETHING —
 * silent this long is hung, not busy (a rendering engine keeps answering the other calls).
 */
export const RENDER_SILENCE_RESTART_MS = 60_000;
/** The one health timer's cadence (S-327: the only periodic engine ping in the app). */
export const HEALTH_CHECK_INTERVAL_MS = 10_000;
/** Between the misses that show an engine to be hung, when a restart would cut off a recording. */
export const HUNG_ASK_AGAIN_MS = 1_500;
/** A ping's budget, on the shared link and on a fresh socket alike. */
const PING_TIMEOUT_MS = 2000;
/** S-327: a status read accepts the health timer's last ping when it is at most this old (one tick + slack). */
export const HEALTH_PING_REUSE_MS = HEALTH_CHECK_INTERVAL_MS + 2000;

/** S-663: no cached miss is served this soon after boot (boot pings race the app's own startup stall). */
export const PING_MISS_NO_REUSE_AFTER_BOOT_MS = 10_000;

/**
 * S-663 (red team, defence in depth): may a `maxAgeMs` reader take the cached ping instead of asking? An `alive`
 * answer is reused for up to `maxAgeMs`, as before. A miss proves less (our own stall can cause one, S-663), so it is
 * reused for at most PING_TIMEOUT_MS (a reader then shares a just-finished miss rather than opening another socket),
 * and never inside the first PING_MISS_NO_REUSE_AFTER_BOOT_MS after boot. Without `maxAgeMs` nothing is reused.
 */
export function canReuseCachedPing(
  cached: { at: number; result: EnginePingResult },
  now: number,
  maxAgeMs: number,
  bootAt: number,
): boolean {
  if (maxAgeMs <= 0) return false;
  const ageMs = now - cached.at;
  if (ageMs < 0) return false; // the computer's clock was set back: its age is not known
  if (cached.result.alive) return ageMs <= maxAgeMs;
  if (now - bootAt < PING_MISS_NO_REUSE_AFTER_BOOT_MS) return false;
  return ageMs <= Math.min(maxAgeMs, PING_TIMEOUT_MS);
}

/** S-481: a dev launch of a lab engine core asks for it explicitly (never honoured when packaged). */
export const CORE_LAB_ENV = 'SAS_CORE_LAB';
/** S-481: the identity and capability reads after ready. */
const HANDSHAKE_TIMEOUT_MS = 3000;

/**
 * S-481, mgmt ruling B1 (red team 2026-11-05): a start fails in one of two ways, and only one is fatal.
 *
 *   - a VERDICT (EngineStartRefusedError): the engine answered and its answer is wrong for this launch: a
 *     `system.version` that names another engine or build, a `--check-only` that names the wrong build or none, a
 *     `--check-only` that refused the flags (a real exit code). Restarting would start the same wrong binary, so the
 *     engine is stopped and never restarted.
 *   - a TRANSPORT failure (EngineStartTransientError): nothing was learned about the engine: a `system.version` or
 *     `system.methods` read that timed out, met a closed socket or a socket error, or answered an RPC error; a
 *     `--check-only` that could not be spawned or timed out; a core that exited during its start (ruling B2). These
 *     take the normal crash/restart path inside the restart budget (3 attempts, 2 s x attempt apart); when the
 *     budget is spent the start ends in an error, never silently.
 */
export class EngineStartRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EngineStartRefusedError';
  }
}

export class EngineStartTransientError extends Error {
  /** the exit handler already scheduled the restart (a core that exited during its start) */
  readonly restartScheduled: boolean;
  constructor(message: string, opts: { restartScheduled?: boolean } = {}) {
    super(message);
    this.name = 'EngineStartTransientError';
    this.restartScheduled = opts.restartScheduled ?? false;
  }
}

/** S-481 N3: stop()'s SIGTERM → SIGKILL grace: the core's 15 s (it commits its document). */
export const CORE_STOP_GRACE_MS = 15_000;
/** S-481 N10: how long a reaped core gets to exit, polled every 100 ms (never a blocking sleep). */
const CORE_REAP_GRACE_MS = 2000;

/** S-481: transient handshake reads are tried this many times before the start counts as failed. */
const HANDSHAKE_ATTEMPTS = 2;
/** An engine that ran this long was no failed start: the next end is counted from none. */
const STEADY_ENGINE_MS = 60_000;
/** S-481: the delay before retry n of a transiently failed start (bounded by maxRestartAttempts). */
const TRANSIENT_RETRY_BASE_MS = 2000;

/** S-327: one health tick, as the timer's listeners see it (ConnectionManager's bridge status). */
export interface EngineHealthTick {
  /** The engine answered this tick's ping (over the shared link, or on a fresh socket). */
  alive: boolean;
}

export interface AudioEngineStatus {
  status: 'checking' | 'running' | 'stopped' | 'error' | 'starting';
  pid?: number;
  port?: number;
  version?: string;
  error?: string;
}

export interface EnginePingOptions {
  /**
   * Accept a ping completed within this many ms instead of opening a new
   * socket. Only for pollers whose question is "is it still alive?" — a
   * caller gating a lifecycle decision (has it started? is the port free?)
   * must omit this so it never reads a pre-transition result.
   */
  maxAgeMs?: number;
  /**
   * S-327: ask over the shared engine connection first (the engine answers `system.ping` on its reader
   * thread, so this is as good a liveness signal as a fresh socket, without the connect/disconnect pair).
   * With no live shared link, or a miss on it, the fresh-socket ping answers — so a ping never fails on
   * less evidence than before. Lifecycle callers (has it started? is the port free?) omit it.
   */
  sharedLink?: boolean;
}

// Singleton instance
let instance: AudioEngineManager | null = null;

/**
 * Grace window AFTER the transition render lock releases during which
 * we still treat a failed ping as "engine busy, not dead." Engines can
 * take 1-3 seconds to recover from a finished render (the legacy engine message
 * loop + file-handle close + plugin state settlement); a poll landing
 * in that window would otherwise false-alarm the UI. Five seconds is
 * a comfortable upper bound; a truly dead engine still surfaces on the
 * next tick after the window expires.
 */
const POST_RENDER_GRACE_MS = 5000;

/**
 * Engine IPC methods whose per-call stdout is pure polling chatter.
 *
 * `audio.getInputLevel` alone fires at 1 Hz forever: it accounted for 15,855
 * of the ~17,000 lines in a 4.4-hour `main.log` sample (2026-08-03), which
 * churned the 10 MB rotation in roughly one working day and took every
 * generation timing on disk with it. Dropping these keeps the log useful for
 * diagnosing slow generations without losing any state-carrying line —
 * anything that isn't a `Calling method:` / `Method completed:` pair for one
 * of these names (errors, warnings, lifecycle) still passes through verbatim.
 */
const ENGINE_POLL_METHODS = new Set(['audio.getInputLevel', 'system.ping']);

const ENGINE_METHOD_LINE = /\[IPCServer\] (?:Calling method|Method completed): (\S+)/;

/**
 * S-221 (D-094): every per-call `Calling method` / `Method completed` pair is dropped by default —
 * ~36k of 84k main-log lines in a 28-minute session (S-219), each written twice in dev. The rates
 * stay visible: one `[EngineCalls]` line a minute counts the calls per method. Failures print as
 * `Method exception` and always pass. `SAS_ENGINE_CALL_LOG=1` keeps the full per-call trace (minus
 * the pure polls above) for debugging.
 */
const KEEP_ENGINE_CALL_LINES = process.env.SAS_ENGINE_CALL_LOG === '1';
const engineCallCounts = new Map<string, number>();

/** Strip per-call chatter from an engine stdout chunk (counting the calls it drops). */
export function filterEngineChatter(chunk: string, opts: { keepCalls?: boolean } = {}): string {
  const keepCalls = opts.keepCalls ?? KEEP_ENGINE_CALL_LINES;
  return chunk
    .split('\n')
    .filter((line) => {
      const match = ENGINE_METHOD_LINE.exec(line);
      if (!match) return true;
      if (line.includes('Calling method:')) engineCallCounts.set(match[1], (engineCallCounts.get(match[1]) ?? 0) + 1);
      return keepCalls && !ENGINE_POLL_METHODS.has(match[1]);
    })
    .join('\n')
    .trim();
}

/** The calls counted since the last summary, busiest first (null: none); the counts reset. */
export function takeEngineCallSummary(limit = 12): string | null {
  if (engineCallCounts.size === 0) return null;
  const sorted = [...engineCallCounts].sort((a, b) => b[1] - a[1]);
  engineCallCounts.clear();
  const total = sorted.reduce((n, [, c]) => n + c, 0);
  const shown = sorted.slice(0, limit).map(([m, c]) => `${m}×${c}`);
  return `${total} call(s): ${shown.join(', ')}${sorted.length > limit ? ` (+${sorted.length - limit} more)` : ''}`;
}

/** S-221: once a minute, the engine call counts (one line instead of two per call). */
let engineCallSummaryTimer: ReturnType<typeof setInterval> | null = null;
function startEngineCallSummary(): void {
  if (engineCallSummaryTimer) return;
  engineCallSummaryTimer = setInterval(() => {
    const summary = takeEngineCallSummary();
    if (summary) console.log(`[EngineCalls] last 60 s: ${summary}`);
  }, 60_000);
  engineCallSummaryTimer.unref?.();
}

export class AudioEngineManager {
  private process: ChildProcess | null = null;
  private windowsProcess: WindowsEngineGeneration | null = null;
  private windowsStartEpoch = 0;
  private port: number = IDENTITY.ports.engine;
  private isStarting: boolean = false;
  private startupPromise: Promise<AudioEngineStatus> | null = null; // Singleton lock for startup
  private restartAttempts: number = 0;
  private maxRestartAttempts: number = 3;
  /** When the engine that runs now was ready (a clock that only goes forward); null once its end was counted. */
  private runningSince: number | null = null;
  private healthCheckInterval: NodeJS.Timeout | null = null;
  private lastStatus: AudioEngineStatus = { status: 'stopped' };
  private startupAborted = false;
  private assertStartupActive(): void {
    if (this.startupAborted) throw new EngineStartRefusedError('Application startup was aborted');
  }
  private intentionalStop: boolean = false; // Set true when stop() is called to prevent auto-restart on exit
  private consecutiveHealthCheckFailures: number = 0;
  // S-481 (red team NIT 5): the consecutive missed pings before a restart are the profile's
  // healthPolicy.failuresBeforeRestart (3 for both profiles, ~30 s).
  private recovering: boolean = false; // True while an auto-restart after a crash is in flight; fires recoveryHandler on the next successful start
  private reopened: Promise<boolean> = Promise.resolve(true); // The newest reopening after a restart: false when the project did not come back
  private recoveryHandler: (() => Promise<boolean | void>) | null = null; // Reloads the bound project after a crash-restart so a crash doesn't strand the user (injected from main)
  private pingInFlight: Promise<EnginePingResult> | null = null; // Concurrent pingDetailed callers share one socket
  /** S-663: when this manager (the app) booted; a cached miss is never reused inside PING_MISS_NO_REUSE_AFTER_BOOT_MS of it. */
  private readonly bootAt: number;
  private lastPing: { at: number; result: EnginePingResult } | null = null; // Serves pingDetailed({ maxAgeMs }); cleared on every lifecycle transition
  private healthTickListeners: Set<(tick: EngineHealthTick) => void> = new Set(); // S-327: the one timer's subscribers
  private readonly profile: EngineProfile = CORE_PROFILE; // S-481: the engine this manager runs (the core, only)
  private crashLogDir: string | null = null; // S-481: the core's --crash-log folder for the running process
  private noLogFlagsBinary: string | null = null; // S-484 r2 (NIT 2): a core binary that does not take --log-dir
  private coreLaunchGate: (() => Promise<string | null>) | null = null; // U6 (D-452): the verified backup before a core start
  private startupExit: { kind: EngineExitKind; code: number | null } | null = null; // S-481: the core exited during its start
  private identity: EngineIdentity | null = null; // S-481: what system.version said after the last good start
  // S-481 N2/N5: the ONE pending restart (crash, health, transient retry). One exit → one restart; callers can await
  // its final outcome; stop() cancels it.
  private degradedReason: string | null = null; // S-481 N6: a core running with every capability off, and why
  private pendingRestart: {
    timer: NodeJS.Timeout;
    promise: Promise<AudioEngineStatus>;
    settle: (status: AudioEngineStatus) => void;
  } | null = null;

  /** A null Windows owner selects the production refusal until the staged owner is available. */
  constructor(port?: number, private readonly windowsOwner?: WindowsEngineOwner | null) {
    this.bootAt = Date.now();
    const envPort = process.env.SAS_AUDIO_ENGINE_PORT;
    this.port = port ?? (envPort ? parseInt(envPort, 10) : IDENTITY.ports.engine);
  }

  static getInstance(): AudioEngineManager {
    if (!instance) {
      // Windows: the core runs through sas-core-launch.exe beside it, inside a kill-on-close job (#562).
      instance = new AudioEngineManager(undefined, process.platform === 'win32' ? createLauncherOwner() : undefined);
    }
    return instance;
  }

  /**
   * Register a handler invoked after the engine auto-restarts following a CRASH
   * (a signal kill or non-zero exit), NOT a clean/intentional stop. The handler
   * reloads the currently bound project into the fresh engine so a crash doesn't
   * leave the user staring at an empty session. Best-effort: the handler runs
   * detached and its errors are logged, never thrown into the start path.
   * Injected from the main process to keep this low-level service free of
   * project-binding / engine-load dependencies (mirrors setMutationBroadcaster).
   */
  setRecoveryHandler(handler: (() => Promise<boolean | void>) | null): void {
    this.recoveryHandler = handler;
  }

  /** Settles once the project of the newest restart is open again; false when it did not open. */
  projectReopened(): Promise<boolean> {
    return this.reopened;
  }

  /**
   * Whether the engine is gone or hung, so that a restart cuts nothing off. One missed ping on a busy machine is not
   * enough: as many in a row as the health timer wants, each newly asked, with no word from the engine meanwhile; and
   * while something renders also its silence. An engine that is starting is not hung.
   */
  async noLongerAnswers(): Promise<boolean> {
    const begun = Date.now();
    for (let missed = 0; missed < this.profile.healthPolicy.failuresBeforeRestart; missed++) {
      if (missed > 0) await new Promise((next) => setTimeout(next, HUNG_ASK_AGAIN_MS));
      if (this.isStarting || this.lastStatus.status === 'starting') return false;
      if (!this.isRunning()) return true;
      if ((await this.pingDetailed({ sharedLink: true })).alive) return false;
      const silentMs = msSinceEngineMessage();
      if (silentMs !== null && silentMs < Date.now() - begun) return false;
    }
    if (this.isStarting) return false;
    if (!(await import('./transition-render-lock')).isTransitionRenderInProgress()) return true;
    const silentMs = msSinceEngineMessage();
    return silentMs !== null && silentMs >= RENDER_SILENCE_RESTART_MS;
  }

  /**
   * The boot's check (index.ts) before the first start: the staged core must exist. A missing core is a refusal; there
   * is no other engine to fall back to. Publishes the profile to readers outside the manager.
   */
  assertCoreStaged(): void {
    if (this.windowsOwner === null && !smokeEnabled()) {
      throw new EngineStartRefusedError('The verified Windows engine and owner are unavailable');
    }
    setActiveEngineProfile(this.profile);
    if (!this.binaryExists()) {
      throw new EngineStartRefusedError(`The engine core is missing (${this.getBinaryPath()}); there is no other engine to start`);
    }
  }

  /**
   * U6 (Steve, D-452): a check every engine-core start passes first (null = it may start; a string = the refusal).
   * A caller may install a gate; none is installed by default (the trial backup that once used it is gone, #591 C).
   */
  setCoreLaunchGate(gate: (() => Promise<string | null>) | null): void {
    this.coreLaunchGate = gate;
  }

  private async runCoreLaunchGate(): Promise<string | null> {
    if (!this.coreLaunchGate) return null;
    try {
      return await this.coreLaunchGate();
    } catch (err: unknown) {
      return `its safety check failed (${err instanceof Error ? err.message : String(err)}); nothing was changed.`;
    }
  }

  /** S-481: the profile of the running (or next) engine. */
  getProfile(): EngineProfile {
    return this.profile;
  }

  /** S-481: the running engine's system.version identity (null before the first good start). */
  getIdentity(): EngineIdentity | null {
    return this.identity;
  }

  /**
   * S-484: a core launch with the diagnostic log's flags, judged by its --check-only. A core that does not know
   * `--log-dir` (a build before ADR 0011: clap's usage exit 2) is launched as before, without the log flags and env,
   * with one warning; any other verdict stands as it is. r2 (NIT 2): once the plain launch passed, that binary (path
   * and mtime) is remembered, so its restarts run one check and warn once.
   */
  private async checkedCoreLaunch(
    profile: EngineProfile,
    port: number,
    log: boolean
  ): Promise<{ launch: Awaited<ReturnType<AudioEngineManager['buildLaunch']>>; verdict: Awaited<ReturnType<typeof verifyCoreLaunch>> }> {
    if (smokeEnabled()) throw new EngineStartRefusedError('Packaged smoke check-only must use confined lifecycle');
    const key = this.binaryKey(this.getBinaryPath(profile));
    if (this.noLogFlagsBinary === key) {
      const plain = await this.buildLaunch(profile, port, log, false);
      this.assertStartupActive();
      return { launch: plain, verdict: await this.verifyLaunch(plain) };
    }
    const launch = await this.buildLaunch(profile, port, log, true);
    this.assertStartupActive();
    const verdict = await this.verifyLaunch(launch);
    this.assertStartupActive();
    if (verdict.ok || verdict.code !== CORE_USAGE_EXIT || !launch.diagFlags) return { launch, verdict };
    console.warn(`[AudioEngineManager] the engine core does not take the diagnostic log flags (${verdict.reason}); starting it without them`);
    const plain = await this.buildLaunch(profile, port, false, false);
    this.assertStartupActive();
    const second = await this.verifyLaunch(plain);
    if (second.ok) this.noLogFlagsBinary = key;
    return { launch: plain, verdict: second };
  }

  private verifyLaunch(
    launch: Awaited<ReturnType<AudioEngineManager['buildLaunch']>>
  ): ReturnType<typeof verifyCoreLaunch> {
    const { binaryPath, args, env, coreBuild } = launch;
    if (this.windowsOwner) return verifyCoreLaunch(binaryPath, args, env, coreBuild, this.windowsOwner.checkOnly);
    return verifyCoreLaunch(binaryPath, args, env, coreBuild);
  }

  /** S-484 r2: a binary's identity for the no-log-flags memo (path + mtime; the path alone when it cannot be read). */
  private binaryKey(binaryPath: string): string {
    try {
      return `${binaryPath}@${fs.statSync(binaryPath).mtimeMs}`;
    } catch {
      return binaryPath;
    }
  }

  /**
   * S-481: the launch of `profile` on `port`: binary, argv, env and the core's build / crash-log folder. `log` keeps
   * the historical launch lines (the start path); a silent build passes false. S-484: `diag` adds the
   * diagnostic log's flags and env to a core launch (only when the app installed the diagnostics service).
   */
  private async buildLaunch(
    profile: EngineProfile,
    port: number,
    log: boolean,
    diag: boolean = false
  ): Promise<{ binaryPath: string; args: string[]; env: NodeJS.ProcessEnv; coreBuild: CoreBuild; crashLogDir: string | null; diagFlags: boolean }> {
    // Apply the audio buffer size (Settings → Audio In / Out): the user's choice, or a
    // large default. Boot-time only: a larger buffer trades (inaudible, for a playback
    // app) latency for dropout headroom on synth-heavy projects. The engine clamps to a
    // device-supported size.
    const bufferSize = await this.getConfiguredBufferSize();
    if (bufferSize && log) {
      console.log(`[AudioEngineManager] Applying audio buffer size: ${bufferSize} samples`);
    }
    // Test-only opt-in (the live Electron harness, S-105): a virtual audio device —
    // playback is silent and needs no hardware. Unset = the real device, as always.
    const dummyDevice = process.env.SAS_ENGINE_DUMMY_DEVICE === '1';
    if (dummyDevice && log) {
      console.log('[AudioEngineManager] SAS_ENGINE_DUMMY_DEVICE=1: using the engine\'s virtual audio device');
    }
    // Test-only too: the virtual device's output as an input to record from, this many frames late.
    const simulatedInput = simulatedInputFromEnv(process.env.SAS_ENGINE_SIMULATED_INPUT, dummyDevice);

    // S-481: the core's build and crash-log folder (production requires --crash-log; a lab core has none).
    const coreBuild: CoreBuild = this.expectedCoreBuild();
    const engineHome = engineHomeUnder(app.getPath('home'));
    // The engine keeps recordings only when the folder it names for them is there. In the normal home the app has made it.
    if (IDENTITY.test) fs.mkdirSync(path.join(engineHome, 'Library', 'Application Support', 'signals-and-sorcery'), { recursive: true, mode: 0o700 });
    const crashLogDir = coreBuild === 'production' ? this.prepareCoreCrashLogDir(engineHome) : null;
    // S-509 (L5 S8): the proof harness runs a lab core with its scratch dir as the lab root (SAS_CORE_LAB_ROOT).
    const lab = coreLabRootFromEnv(process.env[CORE_LAB_ROOT_ENV], coreBuild, app.isPackaged);
    if (lab?.ignored && log) console.warn(`[AudioEngineManager] ${lab.ignored}`);
    if (lab?.labRoot && log) console.log(`[AudioEngineManager] lab core root: ${lab.labRoot} (${CORE_LAB_ROOT_ENV})`);
    // S-631 (dev-only): a lab core may host lab plugins (SAS_LAB_PLUGIN_ROOT; never packaged, both paths in the lab)
    const labHosting =
      process.env[LAB_PLUGIN_ROOT_ENV] !== undefined
        ? labPluginHostingFromEnv(process.env[LAB_PLUGIN_ROOT_ENV], {
            coreBuild,
            packaged: app.isPackaged,
            realHome: os.userInfo().homedir,
            labRoot: lab?.labRoot ?? null,
            tmpRoots: [os.tmpdir(), '/private/tmp'],
            stagedChild: stagedHostChild(this.getBinaryPath(profile)).path,
            realpath: (p: string): string => fs.realpathSync(p),
          })
        : null;
    if (labHosting?.ignored && log) console.warn(`[AudioEngineManager] ${labHosting.ignored}`);
    // #613 (dev-only): SurgeManager looks for Surge XT under the lab root this core walks (never a machine folder)
    (await import('./lab-plugin-root')).setActiveLabPluginRoot(labHosting?.pluginHost ? labHosting.pluginRoot : null);
    if (labHosting?.pluginHost && log) console.log(`[AudioEngineManager] lab core plugin host: ${labHosting.pluginHost}, plugin root ${labHosting.pluginRoot} (${LAB_PLUGIN_ROOT_ENV})`);
    // D-825: the chosen output device (a production core only; see CORE_PROFILE.args).
    const audioDeviceId = dummyDevice ? null : await this.getConfiguredOutputDeviceId();
    if (audioDeviceId && log) console.log(`[AudioEngineManager] Applying audio output device: ${audioDeviceId}`);
    const settings: LaunchSettings = {
      bufferSize: bufferSize || null,
      dummyDevice,
      simulatedInput,
      ...simulatedInputOptionsFromEnv(process.env, simulatedInput),
      audioDeviceId,
      crashLogDir,
      coreBuild,
      labRoot: lab?.labRoot ?? null,
      ...(labHosting?.pluginHost ? { labPluginHost: labHosting.pluginHost, labPluginRoot: labHosting.pluginRoot } : {}),
    };
    // T1 (the trial path): the staged plugin-host child beside a production core, so the core hosts plugins; and (D-452)
    // its own render cache, never the C++ engine's folder.
    if (coreBuild === 'production') {
      // A folder that cannot be made throws: the launch is refused rather than let the core fall back to the C++ folder.
      // S-553: ~/Library/Application Support/sas-core/render-cache-core, outside the S&S folder.
      settings.renderCacheDir = ensureCoreRenderCacheDir(coreRenderCacheDirUnder(engineHome), engineHome);
      const child = stagedHostChild(this.getBinaryPath(profile));
      settings.pluginHost = child.path;
      if (log) console.log(child.path ? `[AudioEngineManager] plugin host child: ${child.path}` : `[AudioEngineManager] engine core without plugin hosting: ${child.why}`);
    }
    // S-711: the trial guard's render mode admits a stem render only into a cache folder it knows (unknown = refused).
    noteTrialCoreRenderCacheDir(typeof settings.renderCacheDir === 'string' ? settings.renderCacheDir : null);
    // S-484 (ADR 0011; D-418 core mode only): the core's diagnostic folders, levels and salt. Never for the C++ engine.
    let diagFlags = false;
    const diagnostics = diag ? getEngineDiagnostics() : null;
    if (diagnostics) {
      try {
        const d = diagnostics.prepareCoreLaunch(coreBuild);
        settings.diagLogDir = d.logDir;
        settings.hostLogDir = d.hostLogDir;
        settings.diagEnv = d.env;
        diagFlags = d.logDir !== null || d.hostLogDir !== null || Object.keys(d.env).length > 0;
      } catch (err: unknown) {
        console.warn(`[AudioEngineManager] diagnostic log unavailable for this launch: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return {
      binaryPath: this.getBinaryPath(profile),
      args: profile.args(port, settings),
      env: profile.env(IDENTITY.test ? { ...process.env, HOME: engineHome } : process.env, settings),
      coreBuild,
      crashLogDir,
      diagFlags,
    };
  }

  /**
   * Whether the engine may be started again by itself. The count begins anew only after an engine that ran for a while:
   * one that starts well and ends at once each time (a song that ends it) would else be started for ever.
   */
  private mayStartAgain(): boolean {
    if (this.runningSince !== null && performance.now() - this.runningSince >= STEADY_ENGINE_MS) this.restartAttempts = 0;
    this.runningSince = null;
    return this.restartAttempts < this.maxRestartAttempts;
  }

  /** It is not started again: without a word every button would just do nothing. */
  private sayGaveUp(): void {
    void import('./engine-gone').then((gone) => gone.tellEngineGaveUp()).catch((err: unknown) => console.warn('[AudioEngineManager] gave up:', err));
  }

  /**
   * The ONE restart owner. A restart already pending is returned as is (one exit → one restart, never
   * two timers on one budget); the returned promise settles on that restart's final outcome (its own retries
   * included), so a caller can await it. stop() cancels it.
   */
  private scheduleRestart(delayMs: number): Promise<AudioEngineStatus> {
    if (this.startupAborted) return Promise.resolve({ status: 'stopped', error: 'Application startup was aborted' });
    if (this.pendingRestart) return this.pendingRestart.promise;
    let settle: (status: AudioEngineStatus) => void = () => undefined;
    const promise = new Promise<AudioEngineStatus>((resolve) => {
      settle = resolve;
    });
    const timer = setTimeout(() => {
      const pending = this.pendingRestart;
      this.pendingRestart = null;
      this.start().then(
        (status) => pending?.settle(status),
        (err: unknown) => pending?.settle({ status: 'error', error: err instanceof Error ? err.message : String(err) })
      );
    }, delayMs);
    this.pendingRestart = { timer, promise, settle };
    return promise;
  }

  /** S-481 N5: cancel a pending restart (stop()); its awaiting callers get the reason. */
  private cancelPendingRestart(reason: string): void {
    const pending = this.pendingRestart;
    if (!pending) return;
    this.pendingRestart = null;
    clearTimeout(pending.timer);
    console.log(`[AudioEngineManager] Pending engine restart cancelled: ${reason}`);
    pending.settle({ status: 'stopped', error: `Restart cancelled: ${reason}` });
  }

  /**
   * Get the architecture-specific subdirectory name
   * Matches the directory names used in resources/audio-engine/
   * (mac: arm64 / x86_64; windows: win32-x64 — see getNativeBinaryArchDir)
   */
  private getArchSubdir(): string {
    return getNativeBinaryArchDir();
  }

  /** Platform-correct binary filename (adds .exe on Windows). */
  private getBinaryFilename(profile: EngineProfile = this.profile): string {
    return withExecutableExtension(profile.binaryName);
  }

  /**
   * The path to the engine core binary: `resources/sas-core/<arch>/sas-core` (dev, under the app root) or
   * `<process.resourcesPath>/sas-core/<arch>/sas-core` (packaged). S-880 P10b: the retired root-level
   * (`resources/<dir>/<binary>`, no arch folder) fallback is gone; a core is always staged per arch.
   */
  private getBinaryPath(profile: EngineProfile = this.profile): string {
    const arch = this.getArchSubdir();
    if (!app.isPackaged) {
      const appPath = app.getAppPath();
      const projectRoot = appPath.endsWith(path.join('dist', 'main'))
        ? path.resolve(appPath, '..', '..')
        : appPath;
      return path.join(projectRoot, 'resources', profile.resourceDir, arch, this.getBinaryFilename(profile));
    }
    return path.join(process.resourcesPath, profile.resourceDir, arch, this.getBinaryFilename(profile));
  }

  /**
   * Check if the binary exists
   */
  binaryExists(profile: EngineProfile = this.profile): boolean {
    const binaryPath = this.getBinaryPath(profile);
    return fs.existsSync(binaryPath);
  }

  /**
   * Resolve the audio buffer (block) size to launch the engine with: the user's persisted
   * choice, or DEFAULT_BUFFER_SIZE when unset/invalid. Boot-time only — the device buffer
   * can't change live without reopening the audio device. electron-store is lazily imported
   * and guarded so a missing/locked store (e.g. under Jest) still yields the default.
   */
  private async getConfiguredBufferSize(): Promise<number> {
    try {
      const { default: Store } = await import('electron-store');
      const store = new Store();
      const value = store.get('audioDevice.bufferSizeSamples');
      return typeof value === 'number' && value > 0 ? value : DEFAULT_BUFFER_SIZE;
    } catch (err) {
      console.warn('[AudioEngineManager] Could not read persisted buffer size; using default:', err);
      return DEFAULT_BUFFER_SIZE;
    }
  }

  /**
   * D-825: the hardware output device the user picked (Settings → Audio, `audio_use_output_device`), or null for the
   * system default. Read only, never rewritten here: a device missing at launch keeps its saved id (the core plays on
   * the default and says so). A missing or locked store (Jest) is the default.
   */
  private async getConfiguredOutputDeviceId(): Promise<string | null> {
    try {
      const { default: Store } = await import('electron-store');
      const value: unknown = new Store().get(OUTPUT_DEVICE_STORE_KEY);
      return isUsableOutputDeviceId(value) ? value : null;
    } catch (err) {
      console.warn('[AudioEngineManager] Could not read the persisted output device; using the default:', err);
      return null;
    }
  }

  /**
   * Start the audio engine process
   * Uses a startup promise lock to ensure only one start operation happens at a time.
   * Multiple concurrent callers will all wait for the same startup to complete.
   */
  async start(): Promise<AudioEngineStatus> {
    this.assertStartupActive();
    if (this.windowsOwner === null && !smokeEnabled()) {
      this.lastStatus = { status: 'error', error: 'The verified Windows engine and owner are unavailable' };
      return this.lastStatus;
    }
    if (this.windowsOwner && this.startupPromise) return this.startupPromise;
    if (this.isRunning()) {
      console.log('[AudioEngineManager] Audio engine already running (managed process)');
      return this.getStatus();
    }

    // If already starting, return the existing promise so callers can wait for it. S-481 N2: the promise alone
    // decides (doStart's first 500 ms run before isStarting is set, and a second timer there must not open a
    // second doStart: two engines on one port); a pending restart is the start in flight too.
    if (this.startupPromise) {
      console.log('[AudioEngineManager] Audio engine is already starting, waiting for existing startup...');
      return this.startupPromise;
    }
    if (this.pendingRestart) {
      console.log('[AudioEngineManager] An engine restart is pending, waiting for it...');
      return this.pendingRestart.promise;
    }
    if (this.windowsProcess) {
      return { status: 'error', error: 'The previous Windows engine Job has not drained' };
    }

    // Always start fresh — doStart() will kill any orphaned engine on the port.
    // A stale engine may have wrong audio device config, stale project state,
    // or accumulated errors. Fresh start ensures clean state on every app launch.
    console.log('[AudioEngineManager] Proceeding with fresh engine startup...');

    // Create a new startup promise that all callers can wait on
    this.startupPromise = this.doStart();
    if (smokeEnabled()) {
      try { return await this.startupPromise; }
      finally { this.startupPromise = null; }
    }
    return this.startupPromise;
  }

  /**
   * Internal method that performs the actual startup
   */
  private async doStart(): Promise<AudioEngineStatus> {
    this.assertStartupActive();
    if (smokeEnabled()) {
      try {
        const child = await smokeLifecycle().start(this.profile.kind, this.port, this.getBinaryPath());
        this.assertStartupActive();
        this.process = child.process;
        this.intentionalStop = false;
        setAudioEnginePort(this.port);
        noteEnginePeerKind(this.port, 'core');
        this.lastStatus = { status: 'running', pid: child.process.pid, port: this.port };
        return this.lastStatus;
      } finally { this.startupPromise = null; }
    }

    const epoch = this.windowsStartEpoch;
    let windows: WindowsEngineGeneration | null = null;
    const assertLaunchActive = (): void => {
      this.assertStartupActive();
      if (epoch !== this.windowsStartEpoch) throw new EngineStartRefusedError('Windows engine startup was cancelled');
      if (windows?.observationFailure) {
        throw new EngineStartRefusedError(`Windows engine teardown observation failed: ${windows.observationFailure.message}`);
      }
      const code = windows?.exitCode ?? null;
      if (code !== null) {
        throw new EngineStartTransientError(`The Windows engine exited during startup (exit ${code})`, { restartScheduled: true });
      }
    };

    if (!this.windowsOwner) {
      // The legacy reaper applies only to the legacy lifecycle. Windows owns exactly its Job.
      console.log('[AudioEngineManager] Checking for orphaned audio engine processes...');
      // Only an engine that had to be ended needs a moment to give its port back.
      if (await this.killProcessOnPort()) await new Promise(resolve => setTimeout(resolve, 500));
      this.assertStartupActive();
    }

    // Find an available port (falls back to next in range if preferred is occupied)
    try {
      const availablePort = await findAvailablePort(this.port);
      assertLaunchActive();
      if (availablePort !== this.port) {
        console.log(`[AudioEngineManager] Port ${this.port} unavailable, using fallback port ${availablePort}`);
      }
      this.port = availablePort;
      setAudioEnginePort(this.port);
    } catch (portError) {
      if (epoch !== this.windowsStartEpoch) {
        this.startupPromise = null;
        return { status: 'stopped' };
      }
      const message = portError instanceof Error ? portError.message : String(portError);
      console.error('[AudioEngineManager] No available port:', message);
      this.lastStatus = { status: 'error', error: message };
      this.isStarting = false;
      this.startupPromise = null;
      return this.lastStatus;
    }

    const binaryPath = this.getBinaryPath();

    if (!this.binaryExists()) {
      console.error('[AudioEngineManager] Audio engine binary not found:', binaryPath);
      this.lastStatus = {
        status: 'error',
        error: `Binary not found: ${binaryPath}`
      };
      this.startupPromise = null; // S-481 N2: start() now keys on the promise alone, so every end clears it
      return this.lastStatus;
    }

    const profile = this.profile;
    // U6 (D-452): never a core start before the verified backup (every boot and every restart pass here too).
    const gated = await this.runCoreLaunchGate();
    if (epoch !== this.windowsStartEpoch) {
      this.startupPromise = null;
      return { status: 'stopped' };
    }
    assertLaunchActive();
    if (gated) {
      const error = `The new engine can't start: ${gated}`;
      console.error(`[AudioEngineManager] ${error}`);
      this.lastStatus = { status: 'error', error };
      this.startupPromise = null;
      return this.lastStatus;
    }

    this.isStarting = true;
    this.intentionalStop = false;
    this.startupExit = null;
    this.identity = null;
    this.degradedReason = null;
    this.lastStatus = { status: 'starting' };
    this.invalidatePingCache();
    const startTime = Date.now();

    console.log('[AudioEngineManager] Starting audio engine:', binaryPath);
    console.log('[AudioEngineManager] Port:', this.port);

    try {
      // S-484: a core launch carries the diagnostic log's flags (checked by its --check-only below, with the
      // older-core fallback).
      const checked = await this.checkedCoreLaunch(profile, this.port, true);
      assertLaunchActive();
      const launch = checked.launch;
      const { coreBuild } = launch;
      this.crashLogDir = launch.crashLogDir;
      const engineArgs = launch.args;
      const engineEnv = launch.env;

      // S-481 (doc 12 S1(b)): the binary must pass its own guards with these flags and name the build this
      // launch expects BEFORE it runs. A verdict (refused flags, wrong or no build marker) is fatal for this
      // start; a check that did not run (spawn error, timeout) is transient and retried (ruling B1).
      const verdict = checked.verdict;
      if (!verdict.ok) {
        throw verdict.transient ? new EngineStartTransientError(verdict.reason) : new EngineStartRefusedError(verdict.reason);
      }
      console.log(`[AudioEngineManager] Engine core passed its --check-only (${verdict.build} build)`);

      // S-484 r2 (NIT 1): the request writer keys `corr` off the process on this port, from its spawn on.
      const peerToken = noteEnginePeerKind(this.port, profile.kind);
      // S-563: a new core process: the engine notices held for the previous one are dropped, its own told afresh.
      noteCoreEngineStarting();
      const peerPort = this.port;
      const child = this.windowsOwner ? null : spawn(binaryPath, engineArgs, {
        detached: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: engineEnv
      });
      let owned: ReturnType<WindowsEngineOwner['launch']> | undefined;
      if (this.windowsOwner) {
        try {
          owned = this.windowsOwner.launch(launch.binaryPath, engineArgs, engineEnv);
        } catch (error) {
          clearEnginePeerKind(peerPort, peerToken);
          throw error;
        }
        windows = new WindowsEngineGeneration(owned);
        this.windowsProcess = windows;
      } else {
        this.process = child;
      }
      const pid = owned?.pid ?? child?.pid;
      appDiag('bridge', 'info', 'bridge.spawn', { pid: pid ?? null, port: this.port, build: coreBuild, logFlags: launch.diagFlags });

      // Handle stdout
      startEngineCallSummary();
      (owned?.stdout ?? child?.stdout)?.on('data', (data: Buffer) => {
        const output = filterEngineChatter(data.toString());
        if (output) {
          console.log('[AudioEngine]', output);
        }
      });

      // Handle stderr
      // S-600: each line at the level its content names (engine-stderr-level.ts), not [error] for the whole stream
      (owned?.stderr ?? child?.stderr)?.on('data', (data: Buffer) => {
        for (const run of splitEngineStderr(data.toString())) {
          if (run.level === 'error') console.error('[AudioEngine:stderr]', run.text);
          else if (run.level === 'warn') console.warn('[AudioEngine:stderr]', run.text);
          else console.log('[AudioEngine:stderr]', run.text);
        }
      });

      // Handle process exit
      // S-481 (red team S6): the handlers are bound to THIS child. A previous child's late exit (a restart
      // spawned its successor first) must never null the new process or schedule a restart.
      const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
        if (windows ? this.windowsProcess !== windows : this.process !== child) {
          console.log(`[AudioEngineManager] Exit of a previous engine process (pid ${pid}, code ${code}, signal ${signal}) ignored`);
          return;
        }
        console.log(`[AudioEngineManager] Process exited with code ${code}, signal ${signal}`);
        clearEnginePeerKind(peerPort, peerToken);
        const exitedPid = pid;
        if (windows) this.windowsProcess = null;
        else this.process = null;
        this.lastStatus = { status: 'stopped' };
        this.invalidatePingCache();
        void import('./engine-gone').then((gone) => gone.tellEngineGone()).catch((err: unknown) => console.warn('[AudioEngineManager] engine gone:', err));
        // S-481 (ruling B2): nothing after the spawn is fatal; the kind names what happened. A core that exits during
        // its own start ends waitForReady at once (the restart below is already scheduled).
        const exitKind = profile.classifyExit(code, signal);
        safeDiagnostics(() => getEngineDiagnostics()?.onCoreStopped());
        appDiag('bridge', this.intentionalStop || exitKind === 'clean' ? 'info' : 'warn', 'bridge.exit', {
          pid: exitedPid ?? null,
          code,
          signal,
          kind: exitKind,
          intentional: this.intentionalStop,
        });
        if (!this.intentionalStop && exitKind !== 'clean') {
          if (this.isStarting) this.startupExit = { kind: exitKind, code };
          console.error(`[AudioEngineManager] ${this.describeCoreExit(profile, exitKind, code, signal, exitedPid)}`);
        }

        // Auto-restart if crashed unexpectedly
        // code === null with a signal means the process was killed (SIGKILL, SIGSEGV, etc.)
        // code === 0 means graceful shutdown — don't restart
        // intentionalStop means stop() was called — don't restart (it handles its own restart if needed)
        const wasKilledBySignal = code === null && signal !== null;
        const crashedWithErrorCode = code !== null && code !== 0;
        if (!this.intentionalStop && (wasKilledBySignal || crashedWithErrorCode) && this.mayStartAgain()) {
          // [Stage 0] Attribute the crash to a plugin when the engine's crash
          // log names an in-flight plugin operation (PluginCrashBreadcrumb).
          // Bounded sync read of a small per-PID file on this rare path.
          // S-481: the engine core's log is the profile's (its --crash-log folder).
          const pluginOp = exitedPid
            ? readCrashBreadcrumbFile(profile.crashLogPath(exitedPid, { crashLogDir: this.crashLogDir }))
            : null;
          if (pluginOp) {
            console.error(`[AudioEngineManager] Crash attributed to plugin operation: ${pluginOp}`);
          }
          trackEngineCrash(code, signal, pluginOp);
          this.restartAttempts++;
          console.log(`[AudioEngineManager] Auto-restarting (attempt ${this.restartAttempts}/${this.maxRestartAttempts}) — code=${code}, signal=${signal}`);
          trackEngineRestart(this.restartAttempts);
          // Mark this as a crash recovery so the next successful start() reloads
          // the bound project (the fresh engine comes up with an empty Edit).
          this.recovering = true;
          void this.scheduleRestart(2000);
        } else if (!this.intentionalStop && exitKind !== 'clean') {
          // S-481 (ruling B2): the budget is spent: say so, and where the core's crash log is.
          const error = `${this.describeCoreExit(profile, exitKind, code, signal, exitedPid)}; gave up after ${this.maxRestartAttempts} restarts`;
          console.error(`[AudioEngineManager] ${error}`);
          this.lastStatus = { status: 'error', error };
          this.sayGaveUp();
        }
      };

      child?.on('exit', onExit);
      child?.on('error', (err) => {
        if (this.process !== child && this.process !== null) return; // S-481 (S6): a previous child's error
        console.error('[AudioEngineManager] Process error:', err);
        this.lastStatus = { status: 'error', error: err.message };
        this.isStarting = false;
      });

      if (windows) {
        this.watchWindowsGeneration(windows, onExit);
        let creator: 'live' | 'exited';
        try {
          creator = await withinWindowsDeadline(windows.owned.creator, CORE_CHECK_TIMEOUT_MS, 'creator observation timed out');
        } catch (error) {
          throw new EngineStartRefusedError(`Windows creator observation failed: ${String(error)}`);
        }
        if (creator === 'exited') throw new EngineStartRefusedError('The registered Windows creator exited');
        assertLaunchActive();
      }

      // Wait for the process to be ready (check TCP connection)
      if (windows) await this.waitForReady(undefined, assertLaunchActive);
      else await this.waitForReady();
      assertLaunchActive();

      // S-481: who answered, and what it serves (a verdict is fatal; a transport failure is retried, ruling B1).
      await this.confirmIdentityAndCapabilities(profile, coreBuild);
      assertLaunchActive();

      // S-481 (red team NIT 6): readers outside (export provenance, health thresholds) see the engine that RUNS.
      setActiveEngineProfile(profile);
      this.isStarting = false;
      this.startupPromise = null; // Clear the startup lock
      this.runningSince = performance.now();
      this.consecutiveHealthCheckFailures = 0;
      this.lastStatus = {
        status: 'running',
        pid,
        port: this.port
      };
      const identity = this.getIdentity();
      if (identity) {
        this.lastStatus.version = identity.version;
      }
      if (this.degradedReason) {
        this.lastStatus.error = this.degradedReason; // N6: running, but degraded (visible on audioEngine:getStatus)
      }
      // S-484: the core serves; Settings → Diagnostics can now reach it (`system.setLog`, `system.logInfo`).
      // r2 (SHOULD 2): nothing here can fail or delay a start (each call is guarded; onCoreReady is not awaited).
      const diagnostics = getEngineDiagnostics();
      if (diagnostics) {
        const port = this.port;
        appDiag('bridge', 'info', 'bridge.ready', { pid: pid ?? null, port, version: identity?.version ?? null });
        safeDiagnostics(() =>
          diagnostics
            .onCoreReady(this.coreDiagnosticsRequest(port))
            .catch((err: unknown) => console.warn(`[AudioEngineManager] diagnostics: ${err instanceof Error ? err.message : String(err)}`))
        );
      }

      // Start health check interval
      this.startHealthCheck();

      trackEngineStartSuccess(this.port, Date.now() - startTime);

      // If this start was an auto-restart following a crash, reload the bound
      // project into the fresh engine. Detached + guarded so a slow/failed
      // reload can't block or break the start path; the engine is already
      // connected (waitForReady passed) so the handler can issue RPCs.
      if (this.recovering) {
        this.recovering = false;
        const handler = this.recoveryHandler;
        if (handler) {
          console.log('[AudioEngineManager] Engine recovered after crash — reloading bound project');
          this.reopened = handler().then((back) => back !== false).catch((err) => {
            console.error('[AudioEngineManager] Recovery handler failed:', err);
            return false;
          });
        }
      }

      return this.lastStatus;
    } catch (error) {
      this.isStarting = false;
      if (!this.windowsOwner) this.startupPromise = null;
      if (epoch !== this.windowsStartEpoch) {
        this.startupPromise = null;
        return { status: 'stopped' };
      }
      // S-481: when the exit handler already gave up on a core (budget spent), keep its message (it names the
      // crash log) over the start's own "exited during its start".
      const gaveUp =
        error instanceof EngineStartTransientError && error.restartScheduled && this.lastStatus.status === 'error'
          ? this.lastStatus.error
          : undefined;
      const message = gaveUp ?? (error instanceof Error ? error.message : String(error));
      console.error('[AudioEngineManager] Failed to start:', message);
      if (windows && this.windowsProcess === windows) {
        const mode = windows.exitCode === null ? 'force' : 'exited';
        if (mode === 'force') this.intentionalStop = true;
        try {
          await windows.stop(mode, WINDOWS_JOB_DRAIN_MS);
        } catch (cleanupError) {
          this.startupPromise = null;
          if (epoch !== this.windowsStartEpoch) return { status: 'stopped' };
          this.lastStatus = { status: 'error', error: `${message}; ${String(cleanupError)}` };
          trackEngineStartFailed(this.lastStatus.error ?? message);
          return this.lastStatus;
        }
        if (epoch !== this.windowsStartEpoch) {
          this.startupPromise = null;
          return { status: 'stopped' };
        }
      } else if ((error instanceof EngineStartRefusedError || error instanceof EngineStartTransientError) && this.process && !this.process.killed) {
        // S-481: an engine that answered wrongly, or that we could not confirm, is ended (intentionally, so its exit
        // schedules nothing); a transient failure is then retried below, a verdict never.
        this.intentionalStop = true;
        this.process.kill('SIGTERM');
      }
      this.startupPromise = null;
      this.lastStatus = { status: 'error', error: message };
      trackEngineStartFailed(message);
      // N2: an exit during this start already scheduled its restart (the exit handler is the owner); N5: the
      // caller awaits the final outcome of the retries, not this attempt's error.
      if (error instanceof EngineStartTransientError) {
        if (this.pendingRestart) return this.pendingRestart.promise;
        if (!error.restartScheduled && this.startupExit === null) return this.retryTransientStart(message);
      }
      return this.lastStatus;
    }
  }

  private watchWindowsGeneration(
    windows: WindowsEngineGeneration,
    onExit: (code: number, signal: null) => void
  ): void {
    const observationFailed = (error: unknown): void => {
      if (this.windowsProcess !== windows) return;
      this.invalidatePingCache();
      this.lastStatus = { status: 'error', error: `Windows engine teardown observation failed: ${String(error)}` };
      this.cancelPendingRestart('the previous Windows Job has no confirmed teardown');
    };
    void windows.terminal.then((code) => onExit(code, null), (error: unknown) => {
      if (this.windowsProcess !== windows) return;
      observationFailed(error);
      void windows.stop('force', WINDOWS_JOB_DRAIN_MS).catch(observationFailed);
    });
    void windows.owned.exit.then(() => {
      if (this.windowsProcess !== windows) return;
      void windows.stop('exited', WINDOWS_JOB_DRAIN_MS).catch(observationFailed);
    }, () => undefined);
  }

  /**
   * S-481 (ruling B1): a start that failed on transport is retried on the crash path's budget (the same counter, so
   * a crash loop and a handshake loop share three attempts), 2 s x attempt apart. A spent budget leaves the error.
   */
  private retryTransientStart(reason: string): Promise<AudioEngineStatus> {
    if (this.pendingRestart) return this.pendingRestart.promise;
    if (this.restartAttempts >= this.maxRestartAttempts) {
      const error = `${reason}; gave up after ${this.maxRestartAttempts} restarts`;
      console.error(`[AudioEngineManager] ${error}`);
      this.lastStatus = { status: 'error', error };
      this.sayGaveUp();
      return Promise.resolve(this.lastStatus);
    }
    this.restartAttempts++;
    const delay = TRANSIENT_RETRY_BASE_MS * this.restartAttempts;
    console.warn(
      `[AudioEngineManager] Start failed on transport (${reason}) — retrying in ${delay} ms (attempt ${this.restartAttempts}/${this.maxRestartAttempts})`
    );
    trackEngineRestart(this.restartAttempts);
    return this.scheduleRestart(delay);
  }

  /** S-481 (ruling B2): one line for a core exit, with its crash log when there is one. */
  private describeCoreExit(
    profile: EngineProfile,
    kind: EngineExitKind,
    code: number | null,
    signal: string | null,
    pid: number | undefined
  ): string {
    const what =
      kind === 'start-failed'
        ? `could not start (exit ${code}: a start-time I/O failure after a passed --check-only, not a flag refusal)`
        : kind === 'port-in-use'
          ? this.windowsOwner
            ? `lost port ${this.port} to another listener (exit ${code}); the restart will select a free port`
            : `lost port ${this.port} to another listener (exit ${code}); the restart first reaps an S&S engine on that port (even another app instance's), then moves to the next free port only if the winner is not an engine`
          : kind === 'locked'
            ? `found its engine lock held (exit ${code}, retryable)`
            : endedItselfOnWindows(code)
              ? 'stopped by itself after an internal error (code 0xC0000409; Windows keeps no crash log for this)'
              : `exited (code ${code}, signal ${signal})`;
    const log = pid && !endedItselfOnWindows(code) ? profile.crashLogPath(pid, { crashLogDir: this.crashLogDir }) : null;
    return `The ${profile.displayName} ${what}${log ? `; crash log: ${log}` : ''}`;
  }

  /**
   * S-481: the core build this launch expects. Packaged: production, always (doc 12 K7). Dev: production unless
   * `SAS_CORE_LAB=1` asks for a lab core (which then must pass its own isolated-home and port guards).
   */
  private expectedCoreBuild(): CoreBuild {
    if (app.isPackaged) return 'production';
    return process.env[CORE_LAB_ENV] === '1' ? 'lab' : 'production';
  }

  /**
   * S-481 (S-469 C-1/NEW-S4): a production core requires `--crash-log <dir>`: an existing folder, absolute and
   * canonical as given (a bad one is a launch refusal, exit 78). The app creates it and passes its realpath:
   * `~/Library/Logs` on macOS (beside the C++ engine's `sas-engine-crash-<pid>.log`), the app's logs folder
   * elsewhere.
   */
  private prepareCoreCrashLogDir(engineHome: string): string {
    const dir =
      process.platform === 'darwin'
        ? path.join(engineHome, 'Library', 'Logs')
        : logsDirUnder(app.getPath('home'), app.getPath('userData'));
    // Linux: the logs folder is private state (0700), as the crash logger makes it.
    fs.mkdirSync(dir, { recursive: true, ...(process.platform === 'linux' ? { mode: 0o700 } : {}) });
    return fs.realpathSync(dir);
  }

  /**
   * S-481 (doc 12 §1.2 `waitForReady`, §1.4): after ping, read `system.version` and check it against the profile
   * (a mismatch throws EngineStartRefusedError), then the capability flags from the core's `system.methods`.
   */
  private async confirmIdentityAndCapabilities(profile: EngineProfile, coreBuild: CoreBuild): Promise<void> {
    const version = await this.handshake('system.version');
    // S-701: a trial allowlist refusal is a verdict, not transport: retrying would be refused again.
    if (!version.ok && version.code === TRIAL_METHOD_REFUSED) {
      throw new EngineStartRefusedError(`Engine identity read refused: ${version.error}`);
    }
    if (!version.ok) {
      // Ruling B1: no parsed answer says nothing about identity: transport, retried.
      throw new EngineStartTransientError(`Engine identity read failed: ${version.error}`);
    }
    const verdict = checkEngineIdentity(profile, version.result, {
      packaged: app.isPackaged,
      allowLabCore: coreBuild === 'lab',
    });
    if (!verdict.ok) {
      throw new EngineStartRefusedError(`Engine identity mismatch: ${verdict.reason}`);
    }
    this.identity = verdict.identity;
    // S-563: a core start's startup notices (fdLimitLow, ...) for the core project session, which may not listen yet.
    const r = version.result;
    holdCoreStartupNotices(r !== null && typeof r === 'object' && !Array.isArray(r) ? (r as Record<string, unknown>).startupNotices : undefined);
    console.log(
      `[AudioEngineManager] Engine identity: ${verdict.identity.version}` +
        (verdict.identity.build ? ` (${verdict.identity.build}, buildId ${verdict.identity.buildId ?? '-'})` : '')
    );

    // N6: the read is tried twice (handshake); if the core still cannot list its methods it runs DEGRADED, with
    // every capability off, and says so where the UI and agents look: the capability reason and the engine status.
    const methods = await this.handshake('system.methods');
    if (!methods.ok && methods.code === TRIAL_METHOD_REFUSED) {
      throw new EngineStartRefusedError(`Engine capability read refused: ${methods.error}`);
    }
    const caps = methods.ok ? capabilitiesFromMethods(methods.result, 'core') : null;
    if (!caps) {
      const reason = `The engine core did not list its methods (${methods.ok ? 'unexpected shape' : methods.error}); every capability is off`;
      console.error(`[AudioEngineManager] ${reason}`);
      setEngineCapabilities({ ...noCapabilities('core'), reason });
      this.degradedReason = reason;
      return;
    }
    setEngineCapabilities(caps, verdict.identity);
  }

  /**
   * S-484: Settings → Diagnostics' way to the running core (`system.setLog`, `system.logInfo`), one fresh socket per
   * request. S-701: the trial allowlist checks each one (requestOverFreshSocket); `system.setLog` is refused there.
   */
  private coreDiagnosticsRequest(port: number): CoreRequest {
    return async (method, params) => {
      const r = await requestOverFreshSocket(port, method, params, HANDSHAKE_TIMEOUT_MS);
      return r.ok ? { ok: true as const, result: r.result } : { ok: false as const, error: r.error };
    };
  }

  /** S-481: one handshake read, tried HANDSHAKE_ATTEMPTS times on transport failure. */
  private async handshake(method: string): Promise<HandshakeReply> {
    let reply: HandshakeReply = { ok: false, error: `${method}: not tried` };
    for (let attempt = 1; attempt <= HANDSHAKE_ATTEMPTS; attempt++) {
      reply = await requestOverFreshSocket(this.port, method, {}, HANDSHAKE_TIMEOUT_MS);
      if (reply.ok) return reply;
      if (reply.code === TRIAL_METHOD_REFUSED) return reply; // S-701: refused before any socket; never retried
      if (attempt < HANDSHAKE_ATTEMPTS) {
        console.warn(`[AudioEngineManager] ${reply.error} — asking again (${attempt}/${HANDSHAKE_ATTEMPTS})`);
      }
    }
    return reply;
  }

  /**
   * Wait for the audio engine to be ready (TCP connection established)
   */
  private async waitForReady(timeoutMs: number = 10000, assertOwnedStart?: () => void): Promise<void> {
    const startTime = Date.now();

    while (Date.now() - startTime < timeoutMs) {
      assertOwnedStart?.();
      // S-481: an engine that refused its flags or lost its port exits at once; say so rather than wait 10 s.
      if (this.startupExit) {
        throw new EngineStartTransientError(
          `The engine core exited during its start (${this.startupExit.kind}, exit ${this.startupExit.code})`,
          { restartScheduled: true }
        );
      }
      const isReady = await this.ping();
      assertOwnedStart?.();
      if (isReady) {
        console.log('[AudioEngineManager] Audio engine is ready');
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 25)); // nobody listens yet: the question is refused at once
    }

    throw new Error('Audio engine failed to start within timeout');
  }

  /**
   * Ping the audio engine to check if it's responsive
   */
  async ping(options?: EnginePingOptions): Promise<boolean> {
    return (await this.pingDetailed(options)).alive;
  }

  /**
   * Ping the audio engine and report what the engine knows about its own
   * health. The engine answers system.ping from a dedicated reader thread,
   * so a successful pong means "process alive" even while the message
   * thread is busy inside a plugin; `messageThreadStallMs` carries how
   * long the message thread has gone without draining IPC. Engines that
   * predate the field yield `messageThreadStallMs: null`.
   *
   * S-327: pollers pass `sharedLink` and ride the shared engine connection — no socket of their own
   * (two health timers opening one socket per ping made 198 connect/disconnect pairs in one session,
   * S256 #7). The engine answers `system.ping` on its reader thread, so it never queues behind the
   * shared client's in-flight work. Lifecycle callers (`waitForReady`, port-in-use) pass nothing and
   * get a fresh socket, as before; `maxAgeMs` still lets a poller reuse a recent result.
   */
  async pingDetailed(options?: EnginePingOptions): Promise<EnginePingResult> {
    const windows = this.windowsProcess;
    if (this.windowsOwner !== undefined && !smokeEnabled() && (!windows || windows.exitCode !== null || windows.observationFailure)) {
      return { alive: false, messageThreadStallMs: null, pendingRequests: null };
    }
    const maxAgeMs = options?.maxAgeMs ?? 0;
    if (this.lastPing && canReuseCachedPing(this.lastPing, Date.now(), maxAgeMs, this.bootAt)) {
      return this.lastPing.result;
    }

    // Share an in-flight ping with any concurrent caller regardless of
    // freshness policy: a second socket answers no question the first one
    // isn't already answering.
    if (this.pingInFlight) {
      return this.pingInFlight;
    }

    const inFlight = options?.sharedLink ? this.pingOverSharedLinkFirst() : this.openPingSocket();
    this.pingInFlight = inFlight;
    try {
      const result = await inFlight;
      if (!windows || (this.windowsProcess === windows && this.pingInFlight === inFlight)) {
        this.lastPing = { at: Date.now(), result };
      }
      return result;
    } finally {
      if (this.pingInFlight === inFlight) {
        this.pingInFlight = null;
      }
    }
  }

  /**
   * Drop any cached ping. Called on every process lifecycle transition so a
   * `maxAgeMs` poller can never read an "alive" from before a stop/restart
   * (or a "dead" from before a start) — the cache answers "is the engine we
   * already knew about still up?", which is only a meaningful question while
   * no transition has happened.
   */
  private invalidatePingCache(): void {
    this.lastPing = null;
    if (this.windowsOwner !== undefined) this.pingInFlight = null;
  }

  /**
   * S-327: the shared link first. Only its pong decides "alive" on its own; no live link (startup, a drop,
   * a restart) or a miss on it falls through to the fresh-socket ping, which then answers exactly as it
   * always did. The shared link can only ADD a reason to call the engine alive, never take one away — so
   * the health check can restart an engine no more readily than before.
   */
  private async pingOverSharedLinkFirst(): Promise<EnginePingResult> {
    const shared = await pingOverSharedLink(this.port, PING_TIMEOUT_MS);
    if (shared.kind === 'answered') {
      return { alive: true, messageThreadStallMs: shared.pong.messageThreadStallMs, pendingRequests: shared.pong.pendingRequests };
    }
    if (shared.kind === 'missed') {
      console.warn(`[AudioEngineManager] Health ping unanswered on the shared engine link within ${PING_TIMEOUT_MS} ms — asking on a fresh socket`);
    }
    return this.openPingSocket();
  }

  /**
   * S-327: subscribe to the one health timer's ticks (ConnectionManager's bridge status, instead of a
   * second timer pinging on its own). Returns the unsubscribe.
   */
  onHealthTick(listener: (tick: EngineHealthTick) => void): () => void {
    this.healthTickListeners.add(listener);
    return () => {
      this.healthTickListeners.delete(listener);
    };
  }

  private notifyHealthTick(tick: EngineHealthTick): void {
    for (const listener of this.healthTickListeners) {
      try {
        listener(tick);
      } catch (error) {
        console.error('[AudioEngineManager] Health tick listener failed:', error);
      }
    }
  }

  private openPingSocket(): Promise<EnginePingResult> {
    // S-701: the trial allowlist decides before the socket exists (`system.ping` is pinned on it; a refusal reads dead).
    const lease = captureSmokeLease(this.port);
    const gate = freshSocketGate(this.port, 'system.ping', {}, 'ping');
    if (gate.refused) return Promise.resolve({ alive: false, messageThreadStallMs: null, pendingRequests: null });
    return new Promise((resolve) => {
      const socket = new net.Socket();
      const timeout = PING_TIMEOUT_MS;

      // S-663: the timer measures the ENGINE, not us. When this process's own event loop stalled past the budget
      // (boot: main-process setup held it ~3 s right after ConnectionManager's first ping), the timer fires before
      // the poll phase has even run the connect callback, so the request was never sent and a live engine read as
      // dead; that miss was then cached and served for 12 s to the renderer's first status read ("Process running
      // but not responding" until its next 30 s poll). A timer that fired late by LOOP_STALL_EXCUSE_MS or more
      // gives the pending socket events one more budget; a timer that fired on time decides, as before.
      let armedAt = Date.now();
      let extended = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onTimeout = (): void => {
        const lateMs = Date.now() - armedAt - timeout;
        if (!extended && lateMs >= LOOP_STALL_EXCUSE_MS) {
          extended = true;
          armedAt = Date.now();
          timer = setTimeout(onTimeout, timeout);
          return;
        }
        socket.destroy();
        resolve({ alive: false, messageThreadStallMs: null, pendingRequests: null });
      };
      timer = setTimeout(onTimeout, timeout);

      socket.connect(this.port, '127.0.0.1', () => {
        try { lease?.(); } catch { socket.destroy(); if (timer) clearTimeout(timer); resolve({ alive: false, messageThreadStallMs: null, pendingRequests: null }); return; }
        // Send a ping request
        const request = JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'system.ping',
          params: {}
        }) + '\n';

        socket.write(request, (err?: Error | null) => (err ? gate.unsent() : gate.written()));
      });

      // #568: the ping's reply by its id; the core's `event.*` notifications on this fresh socket are skipped (one
      // taken as the reply read a live engine as dead).
      const reader = new ReplyReader(1);
      socket.on('data', (data) => {
        const read = reader.push(data.toString());
        if (!read) return;
        clearTimeout(timer);
        socket.destroy();
        if (read.kind === 'error') {
          // Got data, assume it's running (legacy behavior)
          resolve({ alive: true, messageThreadStallMs: null, pendingRequests: null });
          return;
        }
        const response = read.msg;
        gate.replied(response);
        const result = response.result as { messageThreadStallMs?: unknown; pendingRequests?: unknown } | string | undefined;
        const fields = typeof result === 'object' && result !== null ? result : {};
        resolve({
          alive: result === 'pong' || result !== undefined,
          messageThreadStallMs: typeof fields.messageThreadStallMs === 'number' ? fields.messageThreadStallMs : null,
          pendingRequests: typeof fields.pendingRequests === 'number' ? fields.pendingRequests : null,
        });
      });

      socket.on('error', () => {
        clearTimeout(timer);
        socket.destroy();
        resolve({ alive: false, messageThreadStallMs: null, pendingRequests: null });
      });

      socket.on('close', () => {
        clearTimeout(timer);
      });
    });
  }

  /**
   * Send a command to stop playback before killing the engine
   * This allows graceful shutdown rather than abrupt termination during audio processing
   */
  private async sendGracefulShutdown(): Promise<void> {
    // S-701: the trial allowlist decides before the socket exists (`transport.stop` is pinned on it; a refusal skips
    // the graceful stop and the kill proceeds).
    const lease = captureSmokeLease(this.port);
    const gate = freshSocketGate(this.port, 'transport.stop', {}, 'graceful-shutdown');
    if (gate.refused) return;
    return new Promise((resolve) => {
      const socket = new net.Socket();
      const timeout = 2000; // 2 second timeout for graceful shutdown

      const timer = setTimeout(() => {
        console.log('[AudioEngineManager] Graceful shutdown timed out');
        socket.destroy();
        resolve();
      }, timeout);

      socket.connect(this.port, '127.0.0.1', () => {
        try { lease?.(); } catch { socket.destroy(); clearTimeout(timer); resolve(); return; }
        // Send transport.stop command to stop any active playback
        const stopRequest = JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'transport.stop',
          params: {}
        }) + '\n';

        console.log('[AudioEngineManager] Sending transport.stop before shutdown');
        socket.write(stopRequest, (err?: Error | null) => (err ? gate.unsent() : gate.written()));
      });

      socket.on('data', () => {
        // Got response, now we can safely shut down
        clearTimeout(timer);
        console.log('[AudioEngineManager] Transport stopped, proceeding with shutdown');
        socket.destroy();
        // Small delay to let audio engine finish any pending operations
        setTimeout(resolve, 100);
      });

      socket.on('error', (err) => {
        clearTimeout(timer);
        console.log('[AudioEngineManager] Graceful shutdown failed (engine may already be down):', err.message);
        socket.destroy();
        resolve();
      });

      socket.on('close', () => {
        clearTimeout(timer);
      });
    });
  }

  /**
   * S-182: an auto-restart (a failed health check, a deadlocked message thread) comes back with an
   * EMPTY Edit — the same as after a crash — so it takes the crash-recovery path: the next good
   * start() reloads the bound project (the injected recovery handler). Before S-182 only a crash
   * did; yapyap's health-check restart left the app with no project ("Nothing is built").
   */
  private restartAndRecover(): void {
    this.recovering = true;
    if (!this.windowsOwner) {
      void this.stop();
      void this.scheduleRestart(2000);
      return;
    }
    const stopped = this.stop();
    const epoch = this.windowsStartEpoch;
    void stopped.then(() => {
      if (this.windowsStartEpoch === epoch) void this.scheduleRestart(2000);
    }, (error: unknown) => console.error('[AudioEngineManager] Windows restart refused:', error));
  }

  /**
   * Start periodic health checks
   */
  private startHealthCheck(): void {
    if (this.healthCheckInterval) {
      clearInterval(this.healthCheckInterval);
    }
    takeEventLoopStallMs(); // S-183: arm the event-loop lag sampler (read once per tick below)

    this.healthCheckInterval = setInterval(async () => {
      const windows = this.windowsProcess;
      if (!this.isRunning()) {
        if (windows) return; // the owner resolves the terminal result after teardown
        this.lastStatus = { status: 'stopped' };
        this.notifyHealthTick({ alive: false });
        return;
      }

      // S-327: the app's only periodic engine ping, over the shared engine link (a fresh socket only
      // when there is no live link or it missed). Its listeners (ConnectionManager) read this result.
      const pingResult = await this.pingDetailed({ sharedLink: true });
      if (windows && (this.windowsProcess !== windows || this.intentionalStop || windows.exitCode !== null)) return;
      const pid = windows?.owned.pid ?? this.process?.pid;
      this.notifyHealthTick({ alive: pingResult.alive });
      // S-183: the longest stall of OUR event loop since the last tick (read every tick, so it resets).
      const loopStallMs = takeEventLoopStallMs();
      const action = evaluateEngineHealth({
        alive: pingResult.alive,
        messageThreadStallMs: pingResult.messageThreadStallMs,
        consecutiveFailures: this.consecutiveHealthCheckFailures,
        failuresBeforeRestart: this.profile.healthPolicy.failuresBeforeRestart,
        // S-481: the profile owns the stall thresholds (CORE_HEALTH_POLICY).
        stallWarnMs: this.profile.healthPolicy.stallWarnMs,
        stallRestartMs: this.profile.healthPolicy.stallRestartMs,
      });

      if (pingResult.alive) {
        this.consecutiveHealthCheckFailures = 0;

        if (action.kind === 'stall-restart' && this.mayStartAgain()) {
          // Process alive but its message thread has been wedged far past
          // any legitimate plugin operation: a real deadlock. Controlled
          // restart, on the same attempt budget as crash restarts.
          this.restartAttempts++;
          console.error(
            `[AudioEngineManager] Message thread deadlocked (stalled ${action.stallMs}ms, ` +
            `pending ${pingResult.pendingRequests ?? '?'} requests) — restarting ` +
            `(attempt ${this.restartAttempts}/${this.maxRestartAttempts})`
          );
          trackEngineMessageThreadStall(action.stallMs, true);
          trackEngineRestart(this.restartAttempts);
          this.restartAndRecover();
          return;
        }

        if (action.kind === 'busy') {
          // Heavy plugin main-thread work (e.g. Diva preset scans). The
          // engine is reachable and will drain when the plugin returns;
          // restarting here is exactly the false positive that used to
          // kill healthy engines. Log + telemetry only.
          console.warn(
            `[AudioEngineManager] Engine busy: message thread stalled ${action.stallMs}ms ` +
            `(pending ${pingResult.pendingRequests ?? '?'} requests) — not restarting, liveness OK`
          );
          trackEngineMessageThreadStall(action.stallMs, false);
        }

        this.lastStatus = {
          status: 'running',
          pid,
          port: this.port
        };
      } else {
        // The engine may legitimately be unresponsive during a transition
        // render: the v1 generator loops over every track in both scenes,
        // each render requires restoring ~12 plugin states (Surge XT,
        // etc.) serially + a 500ms init delay + 300ms message-loop pump +
        // the render itself (10+ seconds at 88 BPM). Consecutive pings
        // can miss during that window even though the engine is healthy
        // and about to respond. A false-positive restart here kills the
        // in-flight render and surfaces as "Request timeout:
        // scene.renderOnly" in the UI.
        //
        // While a transition render is in progress, don't count the
        // failure toward the restart threshold. The transition-render-lock
        // releases in a `finally` block, so even a crashed generation
        // clears this within ~60s worst case. The lock is lifted BEFORE
        // the next health tick so a truly dead engine still restarts.
        // Additionally grant a brief grace window AFTER the render lock
        // releases. The engine can take 1-3 seconds to recover from a
        // finished render (message-loop settlement, file-handle close,
        // The legacy engine cleanup). A health check landing in that window
        // would otherwise fail a ping against a still-busy engine.
        let transitionRenderInProgress = false;
        let inPostRenderGrace = false;
        try {
          const lock = await import('./transition-render-lock');
          transitionRenderInProgress = lock.isTransitionRenderInProgress();
          const last = lock.getTransitionRenderLockLastReleasedAt();
          if (last !== null && Math.abs(Date.now() - last) < POST_RENDER_GRACE_MS) {
            inPostRenderGrace = true;
          }
        } catch {
          // Module may not be loadable during early boot — fall through.
        }

        if (transitionRenderInProgress || inPostRenderGrace) {
          const reason = transitionRenderInProgress
            ? 'during transition render'
            : 'in post-render grace window';
          // S-189: the render excuses a busy engine, never a hung one. Hung = it has said NOTHING
          // (no response, no event) for a minute while our own loop ran fine. That silence already
          // spans six health ticks — more evidence than the three misses outside a render — so it
          // restarts now (the render's RPC fails, its lock releases in `finally`). Before S-189 a
          // hung engine under a long prep was never restarted until the lock let go.
          const silentMs = msSinceEngineMessage();
          if (silentMs !== null && silentMs >= RENDER_SILENCE_RESTART_MS && loopStallMs < LOOP_STALL_EXCUSE_MS) {
            this.consecutiveHealthCheckFailures = 0;
            trackEngineHealthCheckFailed();
            this.lastStatus = {
              status: 'error',
              error: 'Health check failed - audio engine not responding',
              pid,
              port: this.port,
            };
            if (this.mayStartAgain()) {
              this.restartAttempts++;
              console.error(
                `[AudioEngineManager] Health check missed ${reason} and the engine has sent nothing for ${Math.round(silentMs / 1000)} s — ` +
                  `hung, not busy: restarting (attempt ${this.restartAttempts}/${this.maxRestartAttempts})`
              );
              trackEngineRestart(this.restartAttempts);
              this.restartAndRecover();
            }
            return;
          }
          // Also reset the counter — stale failures from before the render
          // started shouldn't carry into the post-render window and trigger
          // a restart on the next failed ping.
          this.consecutiveHealthCheckFailures = 0;
          console.warn(
            `[AudioEngineManager] Health check missed ${reason} — skipping restart counter (the engine last said something ${
              silentMs === null ? 'never' : `${Math.round(silentMs / 1000)} s ago`
            }; hung after ${RENDER_SILENCE_RESTART_MS / 1000} s of silence)`
          );
          this.lastStatus = {
            status: 'running',
            pid,
            port: this.port,
          };
          return;
        }

        // S-183 (yapyap, 10-02): three "failed" pings restarted an engine that completed 59 other calls
        // meanwhile — and its restart crashed (S-184). A miss counts only when the engine sent NOTHING
        // lately AND our own event loop didn't stall (a blocked loop fires the 2 s timer before it
        // reads the pong). A genuinely silent engine still restarts.
        const answeredAgo = msSinceEngineMessage();
        const engineAnswered = answeredAgo !== null && answeredAgo < ENGINE_ANSWERED_GRACE_MS;
        if (engineAnswered || loopStallMs >= LOOP_STALL_EXCUSE_MS) {
          console.warn(
            `[AudioEngineManager] Health check missed, but ${
              engineAnswered ? `the engine answered ${answeredAgo} ms ago` : `this process's event loop stalled ${Math.round(loopStallMs)} ms`
            } — not counting it (${this.consecutiveHealthCheckFailures}/${this.profile.healthPolicy.failuresBeforeRestart})`
          );
          // Proof of life resets the count; a stall of our own only leaves it where it was.
          if (engineAnswered) this.consecutiveHealthCheckFailures = 0;
          this.lastStatus = { status: 'running', pid, port: this.port };
          return;
        }

        this.consecutiveHealthCheckFailures++;
        console.warn(`[AudioEngineManager] Health check failed (${this.consecutiveHealthCheckFailures}/${this.profile.healthPolicy.failuresBeforeRestart} before restart)`);
        trackEngineHealthCheckFailed();
        this.lastStatus = {
          status: 'error',
          error: 'Health check failed - audio engine not responding',
          pid,
          port: this.port
        };

        // Auto-restart only after consecutive failures (engine may just be busy with a heavy operation)
        if (this.consecutiveHealthCheckFailures >= this.profile.healthPolicy.failuresBeforeRestart
            && this.mayStartAgain()) {
          this.restartAttempts++;
          this.consecutiveHealthCheckFailures = 0;
          console.log(`[AudioEngineManager] Auto-restarting after ${this.profile.healthPolicy.failuresBeforeRestart} consecutive health check failures (attempt ${this.restartAttempts}/${this.maxRestartAttempts})`);
          trackEngineRestart(this.restartAttempts);
          this.restartAndRecover();
        }
      }
    }, HEALTH_CHECK_INTERVAL_MS);
  }

  /**
   * Kill any process listening on the audio engine port
   * Used to clean up orphaned processes from previous sessions
   * IMPORTANT: Only kills engine processes (sas-audio-engine or sas-core), never our own process.
   * Answers whether something was ended there; on Windows it is not known, so yes.
   */
  private async killProcessOnPort(): Promise<boolean> {
    let ended = false;
    if (smokeEnabled()) throw new EngineStartRefusedError('Packaged smoke forbids orphan killing');
    if (process.platform === 'win32') {
      this.killProcessOnPortWin32();
      return true;
    }
    try {
      // Find PID of process listening on the port (macOS/Linux)
      const result = execSync(`lsof -ti:${this.port} 2>/dev/null || true`, { encoding: 'utf8' }).trim();
      if (result) {
        const pids = result.split('\n').filter(Boolean);
        const ourPid = process.pid.toString();
        const parentPid = process.ppid?.toString();

        for (const pid of pids) {
          // CRITICAL: Never kill our own process or parent process
          if (pid === ourPid || pid === parentPid) {
            console.log(`[AudioEngineManager] Skipping PID ${pid} - this is our own process`);
            continue;
          }

          // Verify this is a process we should kill:
          // - sas-core: orphaned engine from a previous session
          // - sas-audio-engine: the retired C++ engine left by an install upgraded from an older build (D5)
          // - Signals & Sorcery / Electron: another app instance connected to the same engine
          //   (e.g., production app running while dev build starts)
          let isCore = false;
          try {
            const processInfo = execSync(`ps -p ${pid} -o comm= 2>/dev/null || true`, { encoding: 'utf8' }).trim();
            // S-481: an engine (sas-core, or a retired sas-audio-engine, D5) is ours to reap (doc 12 §1.2; Steve,
            // D-335 "Yes, always clean up").
            const isEngine = isEngineProcessName(processInfo);
            isCore = isCoreProcessName(processInfo);
            const isOtherAppInstance = processInfo.includes('Signals') || processInfo.includes('Electron');
            if (!isEngine && !isOtherAppInstance) {
              console.log(`[AudioEngineManager] Skipping PID ${pid} - unrelated process (${processInfo})`);
              continue;
            }
          } catch {
            // If we can't verify, skip to be safe
            console.log(`[AudioEngineManager] Skipping PID ${pid} - could not verify process name`);
            continue;
          }

          console.log(`[AudioEngineManager] Killing process ${pid} on port ${this.port}`);
          try {
            // Use SIGTERM first for graceful shutdown
            execSync(`kill -15 ${pid}`, { encoding: 'utf8' });
            ended = true;
            // Wait briefly and check if still running. S-481 (red team NIT 2, N10): a core owns a document and a
            // writer thread, so it gets up to 2 s to commit and exit, polled every 100 ms without blocking the main
            // process; a retired engine (D5) keeps its 0.2 s.
            if (isCore) {
              await this.waitForPidExit(pid, CORE_REAP_GRACE_MS);
            } else {
              execSync('sleep 0.2', { encoding: 'utf8' });
            }
            // Force kill if still running
            const stillRunning = execSync(`ps -p ${pid} -o pid= 2>/dev/null || true`, { encoding: 'utf8' }).trim();
            if (stillRunning) {
              console.log(`[AudioEngineManager] Process ${pid} still running, using SIGKILL`);
              execSync(`kill -9 ${pid}`, { encoding: 'utf8' });
            }
          } catch {
            // Process may have already exited
          }
        }
      }
    } catch (error) {
      // lsof may not be available or no process on port - that's fine
      console.log('[AudioEngineManager] No external process found on port');
    }
    return ended;
  }

  /** S-481 N10: poll `ps -p` every 100 ms until `pid` is gone or `maxMs` passes (async: the main loop keeps running). */
  private async waitForPidExit(pid: string, maxMs: number): Promise<void> {
    const until = Date.now() + maxMs;
    while (Date.now() < until) {
      const alive = execSync(`ps -p ${pid} -o pid= 2>/dev/null || true`, { encoding: 'utf8' }).trim();
      if (!alive) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  /**
   * Windows twin of killProcessOnPort: netstat for the listener PID,
   * tasklist to verify it is ours to kill, taskkill to end it.
   */
  private killProcessOnPortWin32(): void {
    try {
      const netstat = execSync('netstat -ano -p TCP', { encoding: 'utf8', windowsHide: true });
      const pids = new Set<string>();
      for (const line of netstat.split('\n')) {
        // e.g. "  TCP    127.0.0.1:9998   0.0.0.0:0   LISTENING   12345"
        if (!line.includes('LISTENING')) continue;
        const columns = line.trim().split(/\s+/);
        if (columns.length < 5) continue;
        const local = columns[1] ?? '';
        const pid = columns[columns.length - 1] ?? '';
        if (local.endsWith(`:${this.port}`) && /^\d+$/.test(pid)) {
          pids.add(pid);
        }
      }

      const ourPid = process.pid.toString();
      const parentPid = process.ppid?.toString();

      for (const pid of pids) {
        if (pid === ourPid || pid === parentPid || pid === '0') {
          console.log(`[AudioEngineManager] Skipping PID ${pid} - this is our own process`);
          continue;
        }

        try {
          const taskInfo = execSync(`tasklist /FI "PID eq ${pid}" /FO CSV /NH`, {
            encoding: 'utf8',
            windowsHide: true,
          }).trim();
          const isEngine = isEngineProcessName(taskInfo);
          const isOtherAppInstance =
            taskInfo.includes('Signals') || taskInfo.toLowerCase().includes('electron');
          if (!isEngine && !isOtherAppInstance) {
            console.log(`[AudioEngineManager] Skipping PID ${pid} - unrelated process (${taskInfo})`);
            continue;
          }
        } catch {
          console.log(`[AudioEngineManager] Skipping PID ${pid} - could not verify process name`);
          continue;
        }

        console.log(`[AudioEngineManager] Killing process ${pid} on port ${this.port}`);
        try {
          execSync(`taskkill /PID ${pid} /T /F`, { encoding: 'utf8', windowsHide: true });
        } catch {
          // Process may have already exited
        }
      }
    } catch (error) {
      console.log('[AudioEngineManager] No external process found on port');
    }
  }

  /** Runtime identity handshake uses the installed ownership lease; no independent or foreign probe. */
  async verifyOwnedSmokeCore(): Promise<void> {
    if (!smokeEnabled() || !this.process) throw new EngineStartRefusedError('Owned smoke core required');
    this.assertStartupActive();
    smokeLifecycle().assertConnect(this.port);
    await this.confirmIdentityAndCapabilities(this.profile, 'production');
    this.assertStartupActive();
    smokeLifecycle().assertConnect(this.port);
    if (!this.identity || this.degradedReason) throw new EngineStartRefusedError('Smoke identity/capability proof incomplete');
  }

  /**
   * Stop the audio engine process
   */
  /** Startup abort: only our ChildProcess handle; no RPC, port attachment or orphan sweep. */
  async stopOwnedStartupChild(): Promise<void> {
    this.startupAborted = true;
    this.intentionalStop = true;
    this.cancelPendingRestart('startup failed');
    if (this.healthCheckInterval) clearInterval(this.healthCheckInterval);
    this.healthCheckInterval = null;
    if (smokeEnabled()) { await smokeLifecycle().stop(); return; }
    if (this.windowsOwner !== undefined) {
      this.windowsStartEpoch++;
      await this.stopWindowsGeneration('force');
      return;
    }
    const child = this.process;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>((resolve, reject) => {
      const onExit = (): void => { clearTimeout(timer); resolve(); };
      const timer = setTimeout(() => {
        child.removeListener('exit', onExit);
        reject(new Error('Owned startup child exit was not confirmed'));
      }, 1500);
      child.once('exit', onExit);
      try {
        if (!child.kill('SIGKILL')) throw new Error('Owned startup child termination refused');
      } catch (error) {
        clearTimeout(timer); child.removeListener('exit', onExit); reject(error);
      }
    });
    if (this.process === child) this.process = null;
  }

  async stop(): Promise<void> {
    if (smokeEnabled()) {
      this.intentionalStop = true;
      this.cancelPendingRestart('packaged smoke stop');
      if (this.healthCheckInterval) clearInterval(this.healthCheckInterval);
      this.healthCheckInterval = null;
      this.invalidatePingCache();
      await smokeLifecycle().stop(); // cleanup failures propagate; never report stopped on failure
      this.process = null;
      this.lastStatus = { status: 'stopped' };
      return;
    }

    this.intentionalStop = true;
    this.invalidatePingCache();
    // S-481 N5: a stopped engine never comes back by itself (a crash/health/transient restart timer is cancelled).
    this.cancelPendingRestart('the engine was stopped');

    if (this.healthCheckInterval) {
      clearInterval(this.healthCheckInterval);
      this.healthCheckInterval = null;
    }

    if (this.windowsOwner !== undefined) {
      this.windowsStartEpoch++;
      const startup = this.startupPromise;
      await this.stopWindowsGeneration('graceful');
      if (startup) await startup;
      return;
    }

    // First, try to gracefully stop playback to avoid killing during audio processing
    console.log('[AudioEngineManager] Attempting graceful shutdown...');
    await this.sendGracefulShutdown();

    // If we have a managed process, stop it gracefully
    if (this.process) {
      console.log('[AudioEngineManager] Stopping managed audio engine...');
      const child = this.process;

      // Try graceful shutdown first (SIGTERM)
      child.kill('SIGTERM');

      // Wait for process to exit
      // S-481 N3, mgmt 2026-11-05: a child that has not EXITED (exitCode/signalCode) is SIGKILLed after the grace,
      // 15 s for the core (it owns a document; a commit can take seconds). (`!child.killed` is true as soon as SIGTERM
      // is SENT, so it never decides this.)
      const graceMs = CORE_STOP_GRACE_MS;
      await new Promise<void>((resolve) => {
        const timeout = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            console.log('[AudioEngineManager] Force killing audio engine');
            child.kill('SIGKILL');
          }
          resolve();
        }, graceMs);

        if (this.process) {
          this.process.once('exit', () => {
            clearTimeout(timeout);
            resolve();
          });
        } else {
          clearTimeout(timeout);
          resolve();
        }
      });

      this.process = null;
    }

    // Also kill any orphaned process on the port (from previous sessions)
    await this.killProcessOnPort();

    this.lastStatus = { status: 'stopped' };
    console.log('[AudioEngineManager] Audio engine stopped');
  }

  private async stopWindowsGeneration(mode: 'graceful' | 'force'): Promise<void> {
    const windows = this.windowsProcess;
    if (windows) {
      try {
        const receipt = await windows.stop(mode, CORE_STOP_GRACE_MS);
        const level = receipt.outcome === 'forced' || receipt.outcome === 'nonzero-exit' ? 'warn' : 'info';
        appDiag('bridge', level, 'bridge.windows_stop', { pid: windows.owned.pid, requestedMode: mode, ...receipt });
        if (level === 'warn') {
          console.warn('[AudioEngineManager] Windows engine teardown:', receipt.outcome, receipt.coreExitCode, receipt.failure);
        }
      } catch (error) {
        if (this.windowsProcess === windows) {
          this.lastStatus = { status: 'error', error: `Windows engine stop failed: ${String(error)}` };
        }
        throw error;
      }
      if (this.windowsProcess && this.windowsProcess !== windows) return;
    }
    this.lastStatus = { status: 'stopped' };
  }

  /** Restart the engine. */
  async restart(opts: { reloadProject?: boolean } = {}): Promise<AudioEngineStatus> {
    console.log('[AudioEngineManager] Restarting audio engine...');
    this.restartAttempts = 0; // asked for: it gets all its attempts again
    await this.stop();
    await new Promise(resolve => setTimeout(resolve, 1000));
    // A manual restart otherwise brings the engine up with an empty Edit. When the caller
    // wants the user's session preserved (e.g. applying a new audio buffer size from
    // Settings), reuse the crash-recovery path: setting `recovering` makes the next
    // successful start() reload the bound project via the injected recovery handler —
    // the exact same reload as an after-crash restart.
    if (opts.reloadProject) {
      this.recovering = true;
    }
    return this.start();
  }

  /**
   * S-175: THIS app's own engine tree right now — our engine child and its descendants (the plugin
   * sandboxes), plus a direct child of ours still running our engine binary. Taken before stop() so
   * the quit cleanup kills only what outlives it — never by name.
   */
  snapshotOwnedProcesses(): ProcRow[] {
    if (smokeEnabled() || this.windowsOwner !== undefined) return [];
    return ownedEngineTree(readProcessTable(), { enginePid: this.process?.pid ?? null, appPid: process.pid, engineBinary: this.getBinaryPath() });
  }

  /**
   * Get current status
   */
  async getStatus(): Promise<AudioEngineStatus> {
    if (smokeEnabled()) {
      if (this.process) smokeLifecycle().assertConnect(this.port);
      return this.lastStatus; // no probe/attach to an external listener
    }
    const windows = this.windowsProcess;
    if (this.windowsOwner !== undefined && (!windows || windows.exitCode !== null || this.lastStatus.status !== 'running')) {
      return this.lastStatus;
    }
    const pid = windows?.owned.pid ?? this.process?.pid;
    // During a transition render the engine is legitimately CPU-bound
    // (12-plugin state restore + 10s offline render per track). A live
    // ping here would time out and flip the UI's connection indicator
    // to an error — the same false-positive logic as the health-check
    // path. Short-circuit with 'running' if the render lock is held OR
    // if we're still within the post-render grace window (engine may
    // still be settling from a just-completed render).
    // The lock releases in a `finally` block so any crash still surfaces
    // as an error on the next poll (or after grace expires).
    if (this.isRunning()) {
      try {
        const lock = await import('./transition-render-lock');
        const inRender = lock.isTransitionRenderInProgress();
        const last = lock.getTransitionRenderLockLastReleasedAt();
        const inGrace = last !== null && Math.abs(Date.now() - last) < POST_RENDER_GRACE_MS;
        if (windows && (this.windowsProcess !== windows || windows.exitCode !== null)) return this.lastStatus;
        if (inRender || inGrace) {
          return {
            status: 'running',
            pid,
            port: this.port,
          };
        }
      } catch {
        // Lock module may not be loadable during early boot — fall through.
      }
    }

    // If we think it's running, verify with a ping — S-327: the health timer's recent one when there is one
    // (the renderer asks every 30 s), else over the shared link; a fresh socket only as the fallback.
    if (this.lastStatus.status === 'running' || this.process || windows) {
      const isAlive = await this.ping({ maxAgeMs: HEALTH_PING_REUSE_MS, sharedLink: true });
      if (windows && (this.windowsProcess !== windows || windows.exitCode !== null)) return this.lastStatus;
      if (isAlive) {
        return {
          status: 'running',
          pid,
          port: this.port
        };
      } else if (this.isRunning()) {
        return {
          status: 'error',
          error: 'Process running but not responding',
          pid,
          port: this.port
        };
      }
    }

    // Check if something else is listening on the port
    if (windows) return this.lastStatus;
    const isPortInUse = await this.ping();
    if (isPortInUse) {
      return {
        status: 'running',
        port: this.port,
        error: 'External process (not managed by app)'
      };
    }

    return this.lastStatus;
  }

  /**
   * Check if audio engine is running
   */
  isRunning(): boolean {
    if (this.windowsOwner !== undefined && !smokeEnabled()) {
      return this.windowsProcess !== null && this.windowsProcess.exitCode === null && !this.windowsProcess.observationFailure;
    }
    return this.process !== null && !this.process.killed;
  }
}

// Export singleton getter
export function getAudioEngineManager(): AudioEngineManager {
  return AudioEngineManager.getInstance();
}

/**
 * Consistent path utilities for the application
 *
 * This module ensures we always use the same paths regardless of dev/prod mode.
 * In dev mode, Electron uses ~/Library/Application Support/Electron/
 * but we want to always use ~/Library/Application Support/signals-and-sorcery/
 */

import * as os from 'os';
import * as path from 'path';
import { IDENTITY } from './app-identity';
import { type Env, xdgBase } from './xdg';

// App name - ALWAYS use this for consistency across dev/prod
export const APP_NAME = IDENTITY.folder;

/**
 * Get the consistent user data path regardless of dev/prod mode
 * This ensures we always use ~/Library/Application Support/signals-and-sorcery/
 * instead of ~/Library/Application Support/Electron/ in dev mode
 */
export function getConsistentUserDataPath(): string {
  const homeDir = os.homedir();

  if (process.platform === 'darwin') {
    return path.join(homeDir, 'Library', 'Application Support', APP_NAME);
  } else if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(homeDir, 'AppData', 'Roaming'), APP_NAME);
  } else {
    // Linux and others: Electron's userData, `$XDG_CONFIG_HOME/<app>` (an absolute value only), else ~/.config/<app>
    return path.posix.join(xdgBase('XDG_CONFIG_HOME', homeDir, process.env), APP_NAME);
  }
}

/**
 * The home the engine is given. It keeps recordings, its list of plug-ins and its renders below it, in folders that it names
 * itself, so a test build gives it another one. Plug-ins are found all the same: it looks for them in the person's real home.
 */
export function engineHomeUnder(homeDir: string): string {
  return IDENTITY.test ? path.join(getConsistentUserDataPath(), 'engine-home') : homeDir;
}

/**
 * #591: S&S's own preset map (`SAS_Preset_Map`: the FX chain files and their manifests) lives under userData on every
 * OS: `<userData>/presets/SAS_Preset_Map`. (The Surge preset store is `<userData>/presets/SurgeXT`.)
 */
export function presetsDirUnder(userDataDir: string): string {
  return path.join(userDataDir, 'presets');
}

export function presetMapDirUnder(userDataDir: string): string {
  return path.join(presetsDirUnder(userDataDir), 'SAS_Preset_Map');
}

export function presetMapDir(): string {
  return presetMapDirUnder(getConsistentUserDataPath());
}

/**
 * Where earlier versions kept the preset map: inside the REAPER DAW's FXChains folder, built from the home directory
 * on every OS. Read once as the source of a copy into userData (preset-map-migration.ts); never written or deleted.
 */
export function legacyReaperPresetMapDir(homeDir: string = os.homedir()): string {
  return path.join(homeDir, 'Library', 'Application Support', 'REAPER', 'FXChains', 'SAS_Preset_Map');
}

/**
 * The app's logs folder (main.log, the session logs, the engine's crash and diagnostic logs): `<userData>/logs` on
 * macOS and Windows; on Linux logs are state, `$XDG_STATE_HOME/<app>/logs` (else ~/.local/state/<app>/logs).
 */
export function logsDirUnder(homeDir: string, userDataDir: string, platform: NodeJS.Platform = process.platform, env: Env = process.env): string {
  if (platform === 'linux') return path.posix.join(xdgBase('XDG_STATE_HOME', homeDir, env), APP_NAME, 'logs');
  return path.join(userDataDir, 'logs');
}

/** [logsDirUnder] for this process's home and userData. */
export function getLogsPath(): string {
  return logsDirUnder(os.homedir(), getConsistentUserDataPath());
}

/**
 * Where the app writes its discovery files (`api.json`: the API door's port and this boot's CLI token; `mcp.json`)
 * and the `sas` CLI reads them: `~/.signals-and-sorcery` on macOS and Windows; on Linux the per-session runtime
 * folder `$XDG_RUNTIME_DIR/<app>` (an absolute value only), else `$XDG_STATE_HOME/<app>/run`. sas-cli computes the
 * same folder (`config.ts`); `__tests__/data/runtime-paths.json`, held byte for byte by both, has the cases.
 */
export function runtimeDirUnder(homeDir: string, platform: NodeJS.Platform = process.platform, env: Env = process.env): string {
  return runtimeDirsUnder(homeDir, platform, env)[0];
}

/**
 * Where a reader (the `sas` CLIs, the goal runner) looks for a discovery file, in order: [runtimeDirUnder] first; on
 * Linux then the ruled fallback `$XDG_STATE_HOME/<app>/run`, for a reader whose `XDG_RUNTIME_DIR` differs from the app's
 * (a container, cron, `su`, a service). The app writes to the first only.
 */
export function runtimeDirsUnder(homeDir: string, platform: NodeJS.Platform = process.platform, env: Env = process.env): string[] {
  if (platform !== 'linux') return [(platform === 'win32' ? path.win32 : path.posix).join(homeDir, `.${APP_NAME}`)];
  const fallback = path.posix.join(xdgBase('XDG_STATE_HOME', homeDir, env), APP_NAME, 'run');
  const run = env.XDG_RUNTIME_DIR;
  return run && path.posix.isAbsolute(run) ? [path.posix.join(run, APP_NAME), fallback] : [fallback];
}

/** The renderer argument that carries [getRuntimeDir] to the preload on Linux (for the UI's text). */
export const DISCOVERY_DIR_ARG = '--sas-discovery-dir=';

/** [runtimeDirUnder] for this process (its environment unless `env` is given). */
export function getRuntimeDir(env: Env = process.env): string {
  return runtimeDirUnder(os.homedir(), process.platform, env);
}

/**
 * The agent records folder (`runs/`, `traces/`): `~/.signals-and-sorcery` on macOS and Windows; on Linux they are
 * state, `$XDG_STATE_HOME/<app>`.
 */
export function agentRecordsDirUnder(homeDir: string, platform: NodeJS.Platform = process.platform, env: Env = process.env): string {
  if (platform !== 'linux') return path.join(homeDir, `.${APP_NAME}`);
  return path.posix.join(xdgBase('XDG_STATE_HOME', homeDir, env), APP_NAME);
}

/** User-installed panel plugins: `<userData>/plugins` on macOS and Windows; on Linux data, `$XDG_DATA_HOME/<app>/plugins`. */
export function pluginsDirUnder(homeDir: string, userDataDir: string, platform: NodeJS.Platform = process.platform, env: Env = process.env): string {
  if (platform !== 'linux') return path.join(userDataDir, 'plugins');
  return path.posix.join(xdgBase('XDG_DATA_HOME', homeDir, env), APP_NAME, 'plugins');
}

/** The renderer's NDJSON log: `<userData>/renderer-logs.ndjson` on macOS and Windows; on Linux in the logs folder. */
export function rendererLogPathUnder(homeDir: string, userDataDir: string, platform: NodeJS.Platform = process.platform, env: Env = process.env): string {
  if (platform !== 'linux') return path.join(userDataDir, 'renderer-logs.ndjson');
  return path.posix.join(logsDirUnder(homeDir, userDataDir, platform, env), 'renderer-logs.ndjson');
}

/** The LLM request logs: `<userData>/llm-logs` on macOS and Windows; on Linux `llm-logs` in the logs folder. */
export function llmLogsDirUnder(homeDir: string, userDataDir: string, platform: NodeJS.Platform = process.platform, env: Env = process.env): string {
  if (platform !== 'linux') return path.join(userDataDir, 'llm-logs');
  return path.posix.join(logsDirUnder(homeDir, userDataDir, platform, env), 'llm-logs');
}

/**
 * Architecture/platform subdirectory for bundled native binaries under
 * resources/{audio-engine,audio-tool,stem-splitter}/.
 *
 * macOS keeps the historical bare-arch dirs (arm64 / x86_64). Windows uses a
 * platform-qualified dir (win32-x64) so one repo checkout can hold staged
 * binaries for both OSes without collision. Windows arm64 is unsupported —
 * x64 binaries run there via emulation if it ever comes up.
 */
export type NativeBinaryArchDir = 'arm64' | 'x86_64' | 'win32-x64';

export function getNativeBinaryArchDir(): NativeBinaryArchDir {
  if (process.platform === 'win32') {
    return 'win32-x64';
  }
  return process.arch === 'arm64' ? 'arm64' : 'x86_64';
}

/**
 * Native executables carry a .exe suffix on Windows and none elsewhere.
 */
export function withExecutableExtension(binaryName: string): string {
  return process.platform === 'win32' ? `${binaryName}.exe` : binaryName;
}

/**
 * Normalize a path to forward slashes on Windows — identity elsewhere.
 *
 * Every path the PluginHost surface hands to plugins (listAudioFiles results,
 * getSamplePackRoot, getUserSampleRoots) goes through this, so plugin-side
 * string logic (`p.split('/')` folder extraction in kit-resolver /
 * instrument-resolver, `startsWith(root)` relativization, basename pops) sees
 * the same mac-shaped paths on every OS. Windows APIs (Node fs, native file APIs)
 * accept forward-slash paths natively, so normalized paths remain directly
 * usable for I/O and engine RPC.
 *
 * Gated on win32 rather than unconditional: on POSIX a backslash is a legal
 * filename character, not a separator — rewriting it would corrupt such names.
 * `platform` is injectable for cross-platform unit tests only.
 */
export function toPosixPath(inputPath: string, platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? inputPath.replace(/\\/gu, '/') : inputPath;
}

/**
 * Root dir for downloaded stock sample packs (drums, instruments).
 *
 * Deliberately a SIBLING of the user-clip dir (`<userData>/samples/`), NOT a
 * child of it: packs install via an atomic `rm -rf <packRoot>` + rename, so if
 * they shared `samples/<category>/` with user-generated clips a (re)install
 * would delete those clips. Keeping the roots separate makes the install safe.
 * Single source of truth — used by both pack-download-service (install target)
 * and sample-ingestion-service (to exclude pack content from library sync).
 */
export function getSamplePacksDir(): string {
  return path.join(getConsistentUserDataPath(), 'sample-packs');
}

/**
 * Get path to subdirectory within user data
 */
export function getUserDataSubpath(...subpaths: string[]): string {
  return path.join(getConsistentUserDataPath(), ...subpaths);
}

/**
 * Expand a path that starts with @userdata/ to the consistent user data path
 */
export function expandUserDataPath(inputPath: string): string {
  if (inputPath.startsWith('@userdata/')) {
    return path.join(getConsistentUserDataPath(), inputPath.substring(10));
  }
  return inputPath;
}

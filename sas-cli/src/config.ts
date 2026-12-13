/**
 * CLI configuration — reads/writes ~/.sas/config.json
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

export interface CLIConfig {
  host: string;
  port: number;
  defaultOutputFormat: 'human' | 'json';
  token?: string;
}

const CONFIG_DIR = path.join(os.homedir(), '.sas');
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');
const TOKEN_FILE = path.join(CONFIG_DIR, 'token');

type DiscoveryEnv = Readonly<Record<string, string | undefined>>;

/**
 * Where the app writes its discovery files, readers first (the same rule as sas-app shared/paths
 * `runtimeDirsUnder`; `runtime-paths.json` holds the cases): `~/.signals-and-sorcery` on macOS and Windows; on Linux
 * `$XDG_RUNTIME_DIR/signals-and-sorcery` (an absolute value only), then the fallback
 * `$XDG_STATE_HOME/signals-and-sorcery/run` (default `~/.local/state/...`), for a reader whose runtime folder differs
 * from the app's (a container, cron, `su`, a service).
 */
export function runtimeDirsUnder(homeDir: string, platform: NodeJS.Platform = process.platform, env: DiscoveryEnv = process.env): string[] {
  if (platform !== 'linux') return [(platform === 'win32' ? path.win32 : path.posix).join(homeDir, '.signals-and-sorcery')];
  const state = env.XDG_STATE_HOME && path.posix.isAbsolute(env.XDG_STATE_HOME)
    ? env.XDG_STATE_HOME
    : path.posix.join(homeDir, '.local', 'state');
  const fallback = path.posix.join(state, 'signals-and-sorcery', 'run');
  const run = env.XDG_RUNTIME_DIR;
  return run && path.posix.isAbsolute(run) ? [path.posix.join(run, 'signals-and-sorcery'), fallback] : [fallback];
}

/** The folder the app writes to: the first of [runtimeDirsUnder]. */
export function runtimeDirUnder(homeDir: string, platform: NodeJS.Platform = process.platform, env: DiscoveryEnv = process.env): string {
  return runtimeDirsUnder(homeDir, platform, env)[0];
}

/** The discovery files to try, in order: `SAS_API_DISCOVERY_FILE` alone when set, else `api.json` in each folder. */
export function discoveryFileCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  const override = env.SAS_API_DISCOVERY_FILE;
  if (override && override.trim() !== '') return [override];
  return runtimeDirsUnder(os.homedir(), process.platform, env).map(d => path.join(d, 'api.json'));
}

/** Is `pid` a live process? (signal 0: EPERM means alive, owned by another user). */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * The first discovery file that parses and whose writer still runs, or undefined (no app running, an older app). A
 * file naming a dead `pid` (an app that crashed before removing it) is skipped; one without a `pid` is taken.
 */
export function readDiscoveryFile(env: NodeJS.ProcessEnv = process.env): unknown {
  for (const file of discoveryFileCandidates(env)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    } catch {
      continue;
    }
    const pid = typeof parsed === 'object' && parsed !== null ? (parsed as { pid?: unknown }).pid : undefined;
    if (typeof pid === 'number' && Number.isInteger(pid) && pid > 0 && !pidAlive(pid)) continue;
    return parsed;
  }
  return undefined;
}

/**
 * S-387 (chat-to-DAW M0): the app's door discovery file. The app writes it at boot (0600) with this boot's bearer
 * token; sending it VERIFIES the caller to the app (it never changes what the call may do). `SAS_API_DISCOVERY_FILE`
 * overrides the path (tests).
 */
export function discoveryFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return discoveryFileCandidates(env)[0];
}

/** The door token from the discovery file, if the app is running and wrote one. */
export function readDoorToken(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const parsed = readDiscoveryFile(env) as { token?: unknown } | undefined;
  return typeof parsed?.token === 'string' && parsed.token !== '' ? parsed.token : undefined;
}

const DEFAULTS: CLIConfig = {
  host: 'localhost',
  port: 7655,
  defaultOutputFormat: 'human',
};

export function getConfig(): CLIConfig {
  let config: CLIConfig = { ...DEFAULTS };

  try {
    if (fs.existsSync(CONFIG_FILE)) {
      const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf-8')) as Partial<CLIConfig>;
      config = { ...DEFAULTS, ...raw };
    }
  } catch {
    // Use defaults
  }

  // Token precedence (S-387): SAS_API_TOKEN env → the app's door file (this boot's token) → the legacy
  // ~/.sas/token. No token at all sends no Authorization header, exactly as before (the app's compat mode).
  const envToken = process.env.SAS_API_TOKEN;
  if (envToken && envToken.trim() !== '') {
    config.token = envToken.trim();
    return config;
  }
  const doorToken = readDoorToken();
  if (doorToken) {
    config.token = doorToken;
    return config;
  }
  try {
    if (fs.existsSync(TOKEN_FILE)) {
      config.token = fs.readFileSync(TOKEN_FILE, 'utf-8').trim();
    }
  } catch {
    // No token
  }

  return config;
}

export function saveConfig(updates: Partial<CLIConfig>): void {
  const current = getConfig();
  const { token: _token, ...rest } = { ...current, ...updates };

  if (!fs.existsSync(CONFIG_DIR)) {
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
  }

  fs.writeFileSync(CONFIG_FILE, JSON.stringify(rest, null, 2) + '\n');
}

export function saveToken(token: string): void {
  if (!fs.existsSync(CONFIG_DIR)) {
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
  }
  fs.writeFileSync(TOKEN_FILE, token, { mode: 0o600 });
}

export function clearToken(): void {
  try {
    if (fs.existsSync(TOKEN_FILE)) {
      fs.unlinkSync(TOKEN_FILE);
    }
  } catch {
    // Ignore
  }
}

/**
 * S-387 (chat-to-DAW M0): the CLI's door credential. The app writes `api.json` (0600; [runtimeDirsUnder]) at boot
 * with this boot's bearer token; the CLI sends it as `Authorization: Bearer …`, which VERIFIES the caller (it does not
 * change gating). Precedence: `SAS_API_TOKEN` env → the discovery file (`SAS_API_DISCOVERY_FILE` overrides its path).
 * No file (app not running, older app) → no header, exactly as before (compat mode).
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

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

/** The discovery file the app writes (the first candidate). */
export function discoveryFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return discoveryFileCandidates(env)[0];
}

/** Where the running app listens, when it had to take another port than its usual one; undefined when no file says so. */
export function readDoorUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const port = (readDiscoveryFile(env) as { port?: unknown } | undefined)?.port;
  return typeof port === 'number' && Number.isInteger(port) && port > 0 && port < 65536 ? `http://127.0.0.1:${port}` : undefined;
}

export function readDoorToken(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const fromEnv = env.SAS_API_TOKEN;
  if (fromEnv && fromEnv.trim() !== '') return fromEnv.trim();
  const parsed = readDiscoveryFile(env) as { token?: unknown } | undefined;
  return typeof parsed?.token === 'string' && parsed.token !== '' ? parsed.token : undefined;
}

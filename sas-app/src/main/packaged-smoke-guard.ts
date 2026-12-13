/**
 * S855 prerequisite guard. This is NOT an enabled smoke runner: a valid plan still
 * refuses boot until native confinement and default cutover are reviewed.
 * Keep this module free of Electron, storage, logger and engine imports.
 */
import * as fs from 'fs';

export const PACKAGED_SMOKE_ENV = 'SAS_PACKAGED_SMOKE';
export const SMOKE_PENDING = 'PACKAGED_SMOKE_CUTOVER_PENDING';

export interface SmokeLayout {
  root: string;
  home: string;
  temp: string;
  appData: string;
  userData: string;
  logs: string;
  projects: string;
  cache: string;
  ports: readonly number[];
}

function refuse(reason: string): never {
  throw new Error(`PACKAGED_SMOKE_ISOLATION_REFUSED: ${reason}`);
}

/** Absent means ordinary behavior. A malformed explicit request must not fall through. */
export function smokeRequested(env: NodeJS.ProcessEnv): boolean {
  if (env.SAS_RELEASE_SMOKE !== undefined) {
    refuse('SAS_RELEASE_SMOKE is retired; use the agreed SAS_PACKAGED_SMOKE contract');
  }
  if (env[PACKAGED_SMOKE_ENV] === undefined) return false;
  if (env[PACKAGED_SMOKE_ENV] !== '1') refuse(`${PACKAGED_SMOKE_ENV} must be exactly 1`);
  return true;
}

/** Pure plan: exact paths/ports, no inherited engine selector or binary override. */
export function smokeLayout(env: NodeJS.ProcessEnv): SmokeLayout | null {
  if (!smokeRequested(env)) return null;
  const root = env.SAS_PACKAGED_SMOKE_ROOT;
  // A direct child of the canonical Darwin scratch directory: never traverse a
  // caller-supplied ancestor or stat a real home to decide whether it is safe.
  if (!root || !/^\/private\/tmp\/sas-packaged-smoke-[a-f0-9]{32}$/.test(root)) {
    refuse('root must be /private/tmp/sas-packaged-smoke-<32 lowercase hex digits>');
  }
  const home = `${root}/home`;
  const appData = `${home}/Library/Application Support`;
  const userData = `${appData}/signals-and-sorcery`;
  const expected: Record<string, string> = {
    HOME: home, CFFIXED_USER_HOME: home, TMPDIR: `${root}/tmp`,
    ELECTRON_USER_DATA_PATH: userData,
    SAS_REQUIRE_ISOLATED_HOME: '1', SAS_ENGINE_DUMMY_DEVICE: '1',
    SAS_API_PORT: '21843', SAS_AUDIO_ENGINE_PORT: '21850', SAS_NATIVE_MCP_PORT: '21870',
  };
  for (const [key, value] of Object.entries(expected)) {
    if (env[key] !== value) refuse(`${key} must match the owned smoke layout`);
  }
  const permittedSas = new Set([
    PACKAGED_SMOKE_ENV, 'SAS_PACKAGED_SMOKE_ROOT', ...Object.keys(expected),
    'SAS_TRIAL_NO_CORE_PLUGIN_SCAN',
  ]);
  for (const key of Object.keys(env)) {
    if ((key.startsWith('SAS_') && !permittedSas.has(key)) ||
        /^(NODE_OPTIONS|NODE_PATH|ELECTRON_RUN_AS_NODE|DYLD_.*|LD_.*|APPDATA|XDG_.*)$/.test(key)) {
      refuse(`inherited override ${key} is forbidden`);
    }
  }
  return Object.freeze({
    root, home, temp: expected.TMPDIR, appData, userData,
    logs: `${userData}/logs`, projects: `${userData}/projects`, cache: `${userData}/render-cache`,
    ports: Object.freeze([21843, ...Array.from({ length: 13 }, (_, i) => 21850 + i), 21870]),
  });
}

export interface SmokeRootInspector {
  lstatSync: typeof fs.lstatSync;
  realpathSync: typeof fs.realpathSync;
  readdirSync: typeof fs.readdirSync;
}

/** Only inspect the syntactically confined scratch root. Never follow its symlink. */
export function inspectFreshSmokeRoot(layout: SmokeLayout, uid: number, io: SmokeRootInspector = fs): void {
  // Re-check even if a caller constructed a layout by hand.
  if (!/^\/private\/tmp\/sas-packaged-smoke-[a-f0-9]{32}$/.test(layout.root)) refuse('invalid root');
  const stat = io.lstatSync(layout.root);
  if (stat.isSymbolicLink() || !stat.isDirectory() || stat.uid !== uid || (Number(stat.mode) & 0o777) !== 0o700) {
    refuse('scratch root must be an owned, private, non-symlink directory');
  }
  if (io.realpathSync(layout.root) !== layout.root) refuse('scratch root is not canonical');
  if (io.readdirSync(layout.root).length !== 0) refuse('scratch root must be fresh and empty');
}

/**
 * No success branch exists yet. No sockets, mkdir, Electron imports or children.
 * A native sandbox/deny policy, port reservations, owned process cleanup and
 * the default Rust cutover are prerequisites to replacing this refusal.
 */
export function guardPackagedSmokeBoot(env: NodeJS.ProcessEnv = process.env): void {
  const layout = smokeLayout(env);
  if (!layout) return;
  if (process.platform !== 'darwin' || !process.getuid) refuse('Darwin ownership inspection required');
  inspectFreshSmokeRoot(layout, process.getuid());
  throw new Error(`${SMOKE_PENDING}: native plugin confinement, isolated startup/reconnect/teardown, and default Rust cutover are not implemented; no app services started`);
}

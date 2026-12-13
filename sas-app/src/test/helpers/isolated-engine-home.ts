/**
 * S-305 — a test engine must never write the real user profile.
 *
 * On macOS the native engine resolves "~" through NSHomeDirectory(), which IGNORES $HOME unless CFFIXED_USER_HOME
 * is set: a test engine started under the real home reads and REWRITES
 * ~/Library/SAS Audio Engine/Settings.xml (its audio_device_setup became the Dummy device at
 * 44.1 kHz / 512 on 2026-10-01 and again in the 2026-10-09 v5.0.0 release run). The engine refuses to
 * start under SAS_REQUIRE_ISOLATED_HOME=1 unless its home is not the real one (sas-audio-engine
 * IsolatedHome.h); this is the same rule on the spawning side, so EngineTestClient refuses BEFORE it
 * spawns anything, with a message that says what to do.
 *
 * The real home comes from the account database (os.userInfo().homedir → getpwuid), never from the
 * environment — the environment is exactly what is being checked. A home UNDER the real one counts as
 * the real one (the engine's rule too). Windows has no CFFIXED_USER_HOME and the engine guard cannot
 * resolve a real home there, so the check does not apply on win32 (the Windows release runs the tier
 * as before).
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export interface IsolationCheckInput {
  platform: NodeJS.Platform;
  env: Readonly<Record<string, string | undefined>>;
  /** The real user's home from the account database (os.userInfo().homedir). */
  realHome: string;
}

/** True when `candidate` is `home` itself or anything inside it. */
export function isUnderHome(candidate: string, home: string): boolean {
  if (!candidate || !home) return false;
  const c = path.resolve(candidate);
  const h = path.resolve(home);
  return c === h || c.startsWith(h.endsWith(path.sep) ? h : h + path.sep);
}

/** The variables that decide the home a spawned engine resolves: macOS reads CFFIXED_USER_HOME, Linux HOME. */
function homeVariables(platform: NodeJS.Platform): readonly string[] {
  return platform === 'darwin' ? ['HOME', 'CFFIXED_USER_HOME'] : ['HOME'];
}

/** "" when a test engine may be spawned from this environment; else why not, and the fix. */
export function isolatedHomeViolation(input: IsolationCheckInput): string {
  const { platform, env, realHome } = input;
  if (platform === 'win32') return '';
  const fix =
    'Run the engine tier through `npm run test:core` (it makes a fresh scratch home), or set HOME' +
    (platform === 'darwin' ? ' and CFFIXED_USER_HOME' : '') +
    ' to a scratch directory outside your home, with SAS_REQUIRE_ISOLATED_HOME=1.';
  if (!realHome) return `Refusing to spawn a test engine: the real home is unknown. ${fix}`;
  for (const name of homeVariables(platform)) {
    const value = env[name];
    if (!value) {
      return `Refusing to spawn a test engine: ${name} is not set, so it would use your real profile (${realHome}). ${fix}`;
    }
    // A scratch home strictly inside `<real home>/sas-lab/home` is the lab's, not the real profile (a lab sas-core
    // allows writes only under `<real home>/sas-lab`; scripts/utils/isolated-engine-test-env.js makes its root there)
    if (isUnderHome(value, realHome) && !strictlyInside(value, path.join(realHome, 'sas-lab', 'home'))) {
      return `Refusing to spawn a test engine: ${name}=${value} is your real home (${realHome}); the engine would rewrite your real settings. ${fix}`;
    }
  }
  return '';
}

/** The check for THIS process. */
export function currentIsolatedHomeViolation(): string {
  return isolatedHomeViolation({ platform: process.platform, env: process.env, realHome: os.userInfo().homedir });
}

/**
 * The environment a spawned test engine runs with: the parent's, plus SAS_REQUIRE_ISOLATED_HOME=1 (the
 * engine refuses a real home itself — defense in depth; not on win32, where it cannot tell) and
 * SAS_EXIT_WITH_PARENT=1 (S-288: the engine exits when the test process dies, never orphaned).
 */
export function testEngineEnv(
  platform: NodeJS.Platform,
  env: Readonly<Record<string, string | undefined>>
): Record<string, string | undefined> {
  return {
    ...env,
    ...(platform === 'win32' ? {} : { SAS_REQUIRE_ISOLATED_HOME: '1' }),
    SAS_EXIT_WITH_PARENT: '1',
  };
}

/**
 * S-871 (6.0.0 train): the lab-core suites (they spawn a LAB `sas-core` directly, with `--lab-root`) accept a lab root
 * in exactly two shapes; anything else is refused before a process is spawned:
 *   A. Mac B's lab rule: a fresh folder strictly inside `<real home>/sas-lab/home` (a shell that sourced the core's
 *      `tools/lab-env.sh`, so TMPDIR is inside that lab home);
 *   B. the runner's own root (scripts/run-core-tests-isolated.js, the release path on a clean machine): the folder the
 *      runner made and exported in SAS_CORE_TEST_RUNNER_LAB_ROOT, a `sas-core-lab-*` child of the OS temp dir, OUTSIDE
 *      the real home (so never the real home and never the app's data under it).
 * In both, HOME = CFFIXED_USER_HOME strictly inside the lab root and SAS_REQUIRE_ISOLATED_HOME=1. Paths are compared
 * by realpath (macOS: /var is a link to /private/var). Returns "" when allowed, else why not.
 */
export const CORE_TEST_RUNNER_LAB_ROOT_VAR = 'SAS_CORE_TEST_RUNNER_LAB_ROOT';

export interface CoreLabRootCheckInput {
  labRoot: string;
  env: Readonly<Record<string, string | undefined>>;
  /** The real user's home from the account database (os.userInfo().homedir). */
  realHome: string;
  /** The OS temp dir (os.tmpdir()). */
  tmpDir: string;
  /** Injectable for tests; fs.realpathSync by default. Throws for a path that does not exist. */
  realpath?: (p: string) => string;
}

/** True when `candidate` is strictly inside `root` (never `root` itself). */
function strictlyInside(candidate: string, root: string): boolean {
  return isUnderHome(candidate, root) && path.resolve(candidate) !== path.resolve(root);
}

export function coreLabRootViolation(input: CoreLabRootCheckInput): string {
  const { labRoot, env, realHome, tmpDir } = input;
  const real = input.realpath ?? ((p: string): string => fs.realpathSync(p));
  const resolve = (p: string): string | null => {
    try {
      return real(p);
    } catch {
      return null;
    }
  };
  if (env.SAS_REQUIRE_ISOLATED_HOME !== '1') return 'SAS_REQUIRE_ISOLATED_HOME=1 is required';
  const home = env.HOME ?? '';
  if (!home || env.CFFIXED_USER_HOME !== home) return 'HOME and CFFIXED_USER_HOME must be the same scratch home';
  if (!realHome) return 'the real home is unknown';
  const root = labRoot ? resolve(labRoot) : null;
  if (!root) return `the lab root ${labRoot || '(unset)'} does not exist`;
  const homeReal = resolve(home);
  if (!homeReal || !strictlyInside(homeReal, root)) return `HOME (${home}) must sit strictly inside the lab root ${labRoot}`;
  const realHomeReal = resolve(realHome) ?? path.resolve(realHome);
  const labHome = path.join(realHomeReal, 'sas-lab', 'home');
  if (strictlyInside(root, labHome)) return ''; // A
  const runnerRoot = env[CORE_TEST_RUNNER_LAB_ROOT_VAR] ? resolve(env[CORE_TEST_RUNNER_LAB_ROOT_VAR] as string) : null;
  const tmpReal = resolve(tmpDir);
  if (
    runnerRoot === root &&
    tmpReal !== null &&
    path.dirname(root) === tmpReal &&
    path.basename(root).startsWith('sas-core-lab-') &&
    !isUnderHome(root, realHomeReal)
  ) {
    return ''; // B
  }
  return (
    `the lab root ${labRoot} must be a fresh folder inside ${labHome}, or the runner's own sas-core-lab-* folder in ` +
    `${tmpDir} outside ${realHome} (named by ${CORE_TEST_RUNNER_LAB_ROOT_VAR}; npm run test:core makes it), holding HOME (${home})`
  );
}

/** The check for THIS process and its lab root. */
export function currentCoreLabRootViolation(labRoot: string): string {
  return coreLabRootViolation({ labRoot, env: process.env, realHome: os.userInfo().homedir, tmpDir: os.tmpdir() });
}

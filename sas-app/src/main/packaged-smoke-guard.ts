/**
 * The packaged smoke's request switch and folder layout, and the refusal for the ordinary entry (index.ts).
 * The smoke itself starts in main-entry.ts: contract, passed sandbox review, then the smoke runtime.
 * Keep this module free of Electron, storage, logger and engine imports.
 */
export const PACKAGED_SMOKE_ENV = 'SAS_PACKAGED_SMOKE';
export const SMOKE_WRONG_ENTRY = 'PACKAGED_SMOKE_WRONG_ENTRY';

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

/**
 * index.ts loads the whole app, so it never runs a smoke: a request that reaches it, well formed or not, is refused
 * before anything else loads. main-entry.ts, the packaged app's entry, does not come here with a smoke request.
 */
export function refuseSmokeInOrdinaryEntry(env: NodeJS.ProcessEnv = process.env): void {
  if (smokeRequested(env)) {
    throw new Error(`${SMOKE_WRONG_ENTRY}: a packaged smoke starts through main-entry; no app services started`);
  }
}

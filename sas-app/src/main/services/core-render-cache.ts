/**
 * D-452 (the trial path T1) and S-553 (2026-11-11): the engine core's render cache is its OWN folder, outside the S&S
 * folder: `~/Library/Application Support/sas-core/render-cache-core`, passed as `SAS_CORE_RENDER_CACHE_DIR`.
 *
 * `SAS_RENDER_CACHE_DIR` is the C++ engine's variable and is NEVER set for the core (an inherited one is removed from
 * the core's environment): the core refuses any cache folder inside the S&S folder, so the two engines can never evict
 * or overwrite each other's renders. The legacy engine's environment is never given the core's variable, and its
 * folder (`<userData>/render-cache`) is never created, read or written here.
 */

import * as fs from 'fs';
import * as path from 'path';
import { APP_NAME } from '../../shared/paths';
import { type Env, xdgBase } from '../../shared/xdg';

export const CORE_RENDER_CACHE_DIR_NAME = 'render-cache-core';
/** S-553: the core's own variable for its render cache (never the C++ engine's SAS_RENDER_CACHE_DIR). */
export const CORE_RENDER_CACHE_ENV = 'SAS_CORE_RENDER_CACHE_DIR';
/** The C++ engine's variable: removed from every core environment (S-553). */
export const LEGACY_RENDER_CACHE_ENV = 'SAS_RENDER_CACHE_DIR';
/** The core's data folder name (the scan record's folder too: `sas-core/plugin-scan.json`). */
export const CORE_DATA_DIR_NAME = 'sas-core';
/** The C++ engine's folder name under userData (SceneRenderer's default): never the core's. */
export const LEGACY_RENDER_CACHE_DIR_NAME = 'render-cache';

/**
 * The app's userData folder under `homeDir` (the layout of shared/paths `getConsistentUserDataPath`, from a home the
 * caller names: the manager passes electron's `app.getPath('home')`, as it does for the crash-log folder, so a test's
 * mocked home never reaches the real one).
 */
export function userDataDirUnder(homeDir: string, platform: NodeJS.Platform = process.platform, appData: string | undefined = process.env.APPDATA, env: Env = process.env): string {
  if (platform === 'darwin') return path.join(homeDir, 'Library', 'Application Support', APP_NAME);
  if (platform === 'win32') return path.join(appData || path.join(homeDir, 'AppData', 'Roaming'), APP_NAME);
  return path.posix.join(xdgBase('XDG_CONFIG_HOME', homeDir, env), APP_NAME);
}

/**
 * The app's folders the core never writes (sas-engine-core `scan_record::dir::app_dirs_under`): userData on macOS and
 * Windows; on Linux the app's four XDG folders (config = userData, data, state = logs and the runtime fallback, cache).
 */
export function appDirsUnder(homeDir: string, platform: NodeJS.Platform = process.platform, env: Env = process.env): string[] {
  if (platform !== 'linux') return [userDataDirUnder(homeDir, platform, env.APPDATA, env)];
  const bases = ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME'] as const;
  return bases.map(b => path.posix.join(xdgBase(b, homeDir, env), APP_NAME));
}

/**
 * Windows: the local (never roaming) application data folder. The core asks the system for it (FOLDERID_LocalAppData);
 * the app has no such call, so it reads `LOCALAPPDATA` (which Windows sets from that folder at logon) when it is an
 * absolute path, else `<home>\AppData\Local` (the core's lab rule).
 */
export function localAppDataUnder(homeDir: string, env: Env = process.env): string {
  const v = env.LOCALAPPDATA;
  return v && path.win32.isAbsolute(v) ? v : path.win32.join(homeDir, 'AppData', 'Local');
}

/**
 * The core's data folder under `homeDir`: the folder the core itself uses (sas-engine-core `scan_record::dir::
 * data_dir_under`), `Library/Application Support/sas-core` on macOS, `$XDG_STATE_HOME/sas-core` on Linux,
 * `<LocalAppData>\signals-and-sorcery\sas-core` on Windows (never roaming; `localAppData`, as the core is given it).
 * `__tests__/data/core-data-paths.json`, held byte for byte by the core, has the cases both sides must produce.
 */
export function coreDataDirUnder(homeDir: string, platform: NodeJS.Platform = process.platform, env: Env = process.env,
  localAppData?: string): string {
  if (platform === 'darwin') return path.join(homeDir, 'Library', 'Application Support', CORE_DATA_DIR_NAME);
  if (platform === 'win32') {
    return path.win32.join(localAppData ?? localAppDataUnder(homeDir, env), APP_NAME, CORE_DATA_DIR_NAME);
  }
  return path.posix.join(xdgBase('XDG_STATE_HOME', homeDir, env), CORE_DATA_DIR_NAME);
}

/** The core's cache folder under `homeDir` (sas-engine-core `cache_dir_under`): its data folder on macOS (and Windows),
 * `$XDG_CACHE_HOME/sas-core` on Linux. */
export function coreCacheDirUnder(homeDir: string, platform: NodeJS.Platform = process.platform, env: Env = process.env,
  localAppData?: string): string {
  if (platform === 'linux') return path.posix.join(xdgBase('XDG_CACHE_HOME', homeDir, env), CORE_DATA_DIR_NAME);
  return coreDataDirUnder(homeDir, platform, env, localAppData);
}

/** S-553: `render-cache-core` in the core's cache folder (`<home>/Library/Application Support/sas-core/` on macOS). */
export function coreRenderCacheDirUnder(homeDir: string, platform: NodeJS.Platform = process.platform, env: Env = process.env,
  localAppData?: string): string {
  const dir = coreCacheDirUnder(homeDir, platform, env, localAppData);
  return platform === 'win32' ? path.win32.join(dir, CORE_RENDER_CACHE_DIR_NAME) : path.join(dir, CORE_RENDER_CACHE_DIR_NAME);
}

/** Is `p` one of the S&S app's folders under `homeDir` ([appDirsUnder]), or inside one? (the core refuses such a cache
 * folder) */
export function isInsideSasFolder(p: string, homeDir: string, platform: NodeJS.Platform = process.platform, env: Env = process.env): boolean {
  const t = path.resolve(p).toLowerCase();
  return appDirsUnder(homeDir, platform, env).some(dir => {
    const sas = path.resolve(dir).toLowerCase();
    return t === sas || t.startsWith(sas + path.sep);
  });
}

/**
 * The core's render cache folder, made if absent (0700), as its canonical path. Throws when it cannot be made, or when
 * it would lie inside the S&S folder (the launch is then refused, never sent to the C++ engine's folder).
 */
export function ensureCoreRenderCacheDir(dir: string, homeDir: string): string {
  if (isInsideSasFolder(dir, homeDir)) throw new Error(`the new engine's render cache ${dir} is inside the S&S folder: refused (S-553)`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const real = fs.realpathSync(dir);
  if (isInsideSasFolder(real, homeDir)) throw new Error(`the new engine's render cache ${real} is inside the S&S folder: refused (S-553)`);
  return real;
}

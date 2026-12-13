/**
 * Ableton extension auto-installer.
 *
 * Copies the bundled `sas-ableton-extension` (manifest.json + dist/extension.cjs)
 * into Ableton Live's user-extension folder so the "Import S&S scene" extension
 * is installed for the user automatically — no manual Settings → Extensions step.
 *
 * Idempotent: installs when missing, updates when the bundled version differs,
 * otherwise skips. macOS-only (the install path is known/stable there):
 *   ~/Library/Application Support/Ableton/Extensions/<id>/{manifest.json,dist/extension.cjs}
 * (confirmed against Live 12.4.5b3). Only runs when Ableton is actually present,
 * so it never creates Ableton folders on machines without Live.
 *
 * The payload is staged into `resources/ableton-extension/` (shipped via
 * package.json `build.extraResources`) by `scripts/sync-ableton-extension.mjs`.
 */

import * as path from 'path';
import * as os from 'os';
import * as fsSync from 'fs';

/** Live's extension id for this extension: `<author-slug>.<name>` from the manifest. */
export const ABLETON_EXTENSION_ID = 'signals--sorcery.sas-ableton-extension';

/**
 * Where this extension installs in Live's user-extension folder:
 *   macOS   ~/Library/Application Support/Ableton/Extensions/<id>/
 *   Windows %APPDATA%\Ableton\Extensions\<id>/
 * Surfaced read-only in Settings → File Locations (auto-install itself is
 * still macOS-only — on Windows this is where to install manually). Mirrors
 * the install target computed in `installAbletonExtension` (extensionsDir +
 * ABLETON_EXTENSION_ID) and the per-OS root of `getAbletonExtensionsDataRoot`.
 */
export function getAbletonExtensionInstallDir(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string {
  const p = platform === 'win32' ? path.win32 : path.posix;
  if (platform === 'win32') {
    const appData = env.APPDATA || p.join(homeDir, 'AppData', 'Roaming');
    return p.join(appData, 'Ableton', 'Extensions', ABLETON_EXTENSION_ID);
  }
  return p.join(
    homeDir,
    'Library',
    'Application Support',
    'Ableton',
    'Extensions',
    ABLETON_EXTENSION_ID,
  );
}

export type InstallAction = 'installed' | 'updated' | 'skipped';

export interface InstallResult {
  action: InstallAction;
  reason?: string;
  version?: string;
  installDir?: string;
}

export interface AbletonInstallerDeps {
  platform: NodeJS.Platform;
  /** ~/Library/Application Support/Ableton */
  abletonBaseDir: string;
  /** <abletonBaseDir>/Extensions */
  extensionsDir: string;
  /** Directory holding the bundled manifest.json + dist/extension.cjs. */
  resourcesExtDir: string;
  fs: Pick<typeof fsSync, 'existsSync' | 'readFileSync' | 'mkdirSync' | 'copyFileSync'>;
  log?: (msg: string) => void;
}

/** Pure decision: given bundled + installed versions, what action to take. */
export function decideInstall(bundledVersion: string, installedVersion: string | null): InstallAction {
  if (installedVersion === null) return 'installed';
  if (installedVersion !== bundledVersion) return 'updated';
  return 'skipped';
}

function readVersion(
  fs: AbletonInstallerDeps['fs'],
  manifestPath: string
): string | null {
  try {
    if (!fs.existsSync(manifestPath)) return null;
    const v = (JSON.parse(fs.readFileSync(manifestPath, 'utf8') as string) as { version?: string }).version;
    return typeof v === 'string' ? v : null;
  } catch {
    return null;
  }
}

/** Install/update the extension into Live's user-extension folder (idempotent). */
export function installAbletonExtension(deps: AbletonInstallerDeps): InstallResult {
  const log = deps.log ?? ((): void => {});
  if (deps.platform !== 'darwin') return { action: 'skipped', reason: 'not-macos' };
  if (!deps.fs.existsSync(deps.abletonBaseDir)) {
    return { action: 'skipped', reason: 'ableton-not-installed' };
  }

  const bundledManifest = path.join(deps.resourcesExtDir, 'manifest.json');
  const bundledEntry = path.join(deps.resourcesExtDir, 'dist', 'extension.cjs');
  const bundledVersion = readVersion(deps.fs, bundledManifest);
  if (bundledVersion === null || !deps.fs.existsSync(bundledEntry)) {
    return { action: 'skipped', reason: 'no-bundled-extension' };
  }

  const installDir = path.join(deps.extensionsDir, ABLETON_EXTENSION_ID);
  const installedVersion = readVersion(deps.fs, path.join(installDir, 'manifest.json'));
  const action = decideInstall(bundledVersion, installedVersion);
  if (action === 'skipped') {
    return { action, reason: 'up-to-date', version: bundledVersion, installDir };
  }

  deps.fs.mkdirSync(path.join(installDir, 'dist'), { recursive: true });
  deps.fs.copyFileSync(bundledManifest, path.join(installDir, 'manifest.json'));
  deps.fs.copyFileSync(bundledEntry, path.join(installDir, 'dist', 'extension.cjs'));
  log(`[ableton-installer] ${action} extension v${bundledVersion} → ${installDir}`);
  return { action, version: bundledVersion, installDir };
}

/** Default wiring against electron + node fs/os. Safe (and silent) to call on startup. */
export async function installAbletonExtensionDefault(): Promise<InstallResult> {
  try {
    const os = await import('os');
    const { app } = await import('electron');
    const home = os.homedir();
    const abletonBaseDir = path.join(home, 'Library', 'Application Support', 'Ableton');
    return installAbletonExtension({
      platform: process.platform,
      abletonBaseDir,
      extensionsDir: path.join(abletonBaseDir, 'Extensions'),
      resourcesExtDir: resolveResourcesExtDir(app),
      fs: fsSync,
      log: (m) => console.log(m),
    });
  } catch (err) {
    return { action: 'skipped', reason: err instanceof Error ? err.message : String(err) };
  }
}

/** Resolve the bundled-extension dir for dev vs packaged (mirrors surge-manager). */
function resolveResourcesExtDir(app: typeof import('electron').app): string {
  const candidates: string[] = app.isPackaged
    ? [path.join(process.resourcesPath, 'ableton-extension')]
    : [
        // app.getAppPath() is dist/main/main in dev — go up to the project root.
        path.resolve(app.getAppPath(), '..', '..', '..', 'resources', 'ableton-extension'),
        path.join(app.getAppPath(), 'resources', 'ableton-extension'),
      ];
  for (const c of candidates) {
    if (fsSync.existsSync(path.join(c, 'manifest.json'))) return c;
  }
  return candidates[0] ?? '';
}

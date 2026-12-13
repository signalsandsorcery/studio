/**
 * Installs the bundled legacy-engine-format Surge XT preset catalog.
 */
import * as fs from 'fs';
import * as path from 'path';
import { app } from 'electron';
import Store from 'electron-store';
import { retryOnBusySync } from '../../shared/retry-fs';
import { getConsistentUserDataPath } from '../../shared/paths';

const store = new Store();
const STORE_KEY = 'enginePresetInstallation';
const VERSION_FILE = 'PRESET_VERSION';
const MANIFEST_FILE = 'manifest.json';

interface EnginePresetInstallationInfo {
  presetVersion: string;
  lastInstallDate: string;
  installPath: string;
}

export type PresetInstallationOutcome =
  | { status: 'installed' | 'already-installed'; version: string }
  | { status: 'retained'; version: string; reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readRegularFile(file: string): string {
  if (!fs.lstatSync(file).isFile()) throw new Error(`Preset resource is not a regular file: ${file}`);
  return fs.readFileSync(file, 'utf8');
}

function readPresetJson(file: string): unknown {
  const contents = readRegularFile(file);
  try {
    return JSON.parse(contents);
  } catch (cause) {
    throw new Error(`Invalid preset JSON: ${file}`, { cause });
  }
}

function inspectPresetSet(directory: string, versionFile: string, checkStates = false): string {
  const version = readRegularFile(versionFile).trim();
  if (!/^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(version)) {
    throw new Error(`Invalid preset version marker: ${versionFile}`);
  }
  if (!fs.lstatSync(directory).isDirectory()) throw new Error(`Preset catalog is not a directory: ${directory}`);
  const manifestPath = path.join(directory, MANIFEST_FILE);
  const manifest = readPresetJson(manifestPath);
  if (!isRecord(manifest) || typeof manifest.plugin !== 'string' || !manifest.plugin.trim() ||
      typeof manifest.version !== 'string' || !manifest.version.trim() ||
      !Array.isArray(manifest.presets) || manifest.presets.length === 0) {
    throw new Error(`Invalid preset manifest: ${manifestPath}`);
  }

  const categories = new Map<string, string[]>();
  for (const preset of manifest.presets) {
    if (!isRecord(preset) || typeof preset.name !== 'string' || !preset.name.trim() ||
        typeof preset.category !== 'string' || !preset.category.trim() || /[/\\]/.test(preset.category)) {
      throw new Error(`Invalid preset entry: ${manifestPath}`);
    }
    const fileName = `${preset.category.toLowerCase()}.json`;
    const names = categories.get(fileName) ?? [];
    names.push(preset.name);
    categories.set(fileName, names);
  }

  const entries = fs.readdirSync(directory, { withFileTypes: true });
  for (const [fileName, names] of categories) {
    const matches = entries.filter(entry => entry.name.toLowerCase() === fileName);
    if (matches.length !== 1 || !matches[0].isFile()) {
      throw new Error(`Missing, ambiguous or non-regular preset category: ${path.join(directory, fileName)}`);
    }
    const file = path.join(directory, matches[0].name);
    if (fs.lstatSync(file).size === 0) throw new Error(`Empty preset category: ${file}`);
    if (checkStates) {
      const states = readPresetJson(file);
      if (!isRecord(states) || names.some(name =>
        !Object.hasOwn(states, name) || typeof states[name] !== 'string' || !states[name]
      )) {
        throw new Error(`Invalid preset category data: ${file}`);
      }
    }
  }
  return version;
}

function installedVersion(directory: string, checkStates = false): string | null {
  try {
    return inspectPresetSet(directory, path.join(directory, VERSION_FILE), checkStates);
  } catch {
    return null;
  }
}

function copyPresetDirectory(source: string, destination: string): void {
  fs.mkdirSync(destination);
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    if (entry.name === '.DS_Store') continue;
    const from = path.join(source, entry.name);
    const to = path.join(destination, entry.name);
    if (entry.isDirectory()) {
      copyPresetDirectory(from, to);
    } else if (entry.isFile()) {
      fs.copyFileSync(from, to);
    } else {
      throw new Error(`Non-regular resource in bundled preset catalog: ${from}`);
    }
  }
}

function replacePresetSet(source: string, versionFile: string, version: string, installPath: string): void {
  const parent = path.dirname(installPath);
  fs.mkdirSync(parent, { recursive: true });
  const staging = fs.mkdtempSync(path.join(parent, '.surge-presets-'));
  const prepared = path.join(staging, 'prepared');
  const previous = path.join(staging, 'previous');
  let backupNeedsRecovery = false;
  try {
    copyPresetDirectory(source, prepared);
    const stagedVersion = path.join(prepared, VERSION_FILE);
    fs.copyFileSync(versionFile, stagedVersion);
    try {
      if (inspectPresetSet(prepared, stagedVersion, true) !== version) {
        throw new Error('Bundled preset version changed during staging');
      }
    } catch (cause) {
      throw new Error(`Bundled preset catalog could not be verified at ${source}: ${cause instanceof Error ? cause.message : String(cause)}`, {
        cause,
      });
    }

    if (fs.existsSync(installPath)) {
      retryOnBusySync(() => fs.renameSync(installPath, previous));
      backupNeedsRecovery = true;
    }
    try {
      retryOnBusySync(() => fs.renameSync(prepared, installPath));
    } catch (error) {
      if (backupNeedsRecovery) {
        try {
          retryOnBusySync(() => fs.renameSync(previous, installPath));
          backupNeedsRecovery = false;
        } catch (restoreError) {
          throw new Error(`Could not restore the previous presets. They are preserved at: ${previous}`, {
            cause: new AggregateError([error, restoreError]),
          });
        }
      }
      throw error;
    }
    backupNeedsRecovery = false;
  } finally {
    if (!backupNeedsRecovery) {
      try {
        retryOnBusySync(() => fs.rmSync(staging, { recursive: true, force: true }));
      } catch (error) {
        console.warn('[EnginePresetInstaller] Could not remove preset staging directory:', staging, error);
      }
    }
  }
}

export class EnginePresetInstallerService {
  private static getInstallPath(): string {
    return path.join(getConsistentUserDataPath(), 'presets', 'SurgeXT');
  }

  public static async installPresets(): Promise<PresetInstallationOutcome> {
    const installPath = this.getInstallPath();
    const resourcePath = app.isPackaged
      ? process.resourcesPath
      : path.resolve(app.getAppPath(), '..', '..', 'resources');
    const bundlePath = path.join(resourcePath, 'synth-presets');
    const source = path.join(bundlePath, 'SurgeXT');
    const versionFile = path.join(bundlePath, VERSION_FILE);
    let version: string;
    try {
      version = inspectPresetSet(source, versionFile);
      if (installedVersion(installPath) === version && installedVersion(installPath, true) === version) {
        return { status: 'already-installed', version };
      }
      // Keep the publish and restore sequence synchronous so startup and setup cannot interleave.
      replacePresetSet(source, versionFile, version, installPath);
    } catch (error) {
      const existingVersion = installedVersion(installPath, true);
      if (!existingVersion) throw error;
      return { status: 'retained', version: existingVersion, reason: error instanceof Error ? error.message : String(error) };
    }

    const info: EnginePresetInstallationInfo = {
      presetVersion: version,
      lastInstallDate: new Date().toISOString(),
      installPath,
    };
    try {
      store.set(STORE_KEY, info);
    } catch (error) {
      console.warn('[EnginePresetInstaller] Could not save preset installation metadata:', error);
    }
    return { status: 'installed', version };
  }

  public static getInstallationStatus(): {
    installed: boolean;
    version: string | null;
    installPath: string;
    lastInstallDate: string | null;
  } {
    const installPath = this.getInstallPath();
    const version = installedVersion(installPath);
    const info = store.get(STORE_KEY) as EnginePresetInstallationInfo | undefined;

    return {
      installed: version !== null,
      version,
      installPath,
      lastInstallDate: version && info?.presetVersion === version ? info.lastInstallDate : null,
    };
  }
}

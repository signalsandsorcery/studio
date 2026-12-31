/**
 * Stem Splitter Installation Service
 *
 * Handles automatic installation of the sas-stem-splitter binary to the
 * signals-and-sorcery application support directory.
 *
 * The stem splitter uses Demucs to separate audio into stems
 * (vocals, drums, bass, other).
 */

import * as fs from 'fs';
import { retryOnBusySync } from '../../shared/retry-fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { spawn } from 'child_process';
import { app } from 'electron';
import Store from 'electron-store';
import { getConsistentUserDataPath, getNativeBinaryArchDir, withExecutableExtension } from '../../shared/paths';
import type { StemModelInstallResult, StemModelStatus } from '../../shared/types/stem-model-setup.types';
import { StemSplitterCapability, type StemModelDescriptor } from './stem-splitter-capability';
import { splitterModelFor } from './stem-splitter-model';

/** Importing this module must not open settings; preserve one store per module on first use. */
let store: Store | undefined;
function getStore(): Store {
  if (!store) store = new Store();
  return store;
}

interface StemSplitterInstallationInfo {
  installedVersion: string;
  lastInstallDate: string;
  installPath: string;
  architecture: 'arm64' | 'x86_64' | 'win32-x64';
  /**
   * SHA-256 of the source binary at install time. Used to detect when the
   * stem-splitter is rebuilt without bumping the app version (matches the
   * audio tool's drift-detection pattern). Absent = legacy install,
   * treat as stale → reinstall.
   */
  sourceBinaryHash?: string;
}

interface PingResult {
  ok: boolean;
  version?: string;
  error?: string;
}

// The deployment can pin an approved source here once the exact weight rights are cleared.
const APPROVED_STEM_MODEL: StemModelDescriptor | undefined = undefined;

export class StemSplitterInstallerService {
  private static modelSetup?: StemSplitterCapability;

  private static setup(): StemSplitterCapability {
    this.modelSetup ??= new StemSplitterCapability(
      process.env.ELECTRON_USER_DATA_PATH || getConsistentUserDataPath(),
      this.getBundledModelPath(splitterModelFor()),
      APPROVED_STEM_MODEL,
      (process.platform === 'darwin' && process.arch === 'arm64')
        || (['linux', 'win32'].includes(process.platform) && process.arch === 'x64'),
    );
    return this.modelSetup;
  }

  public static checkModel(): Promise<StemModelStatus> {
    return this.setup().status();
  }

  public static installModel(): Promise<StemModelInstallResult> {
    return this.setup().install();
  }

  public static cancelModelInstall(): boolean {
    return this.setup().cancel();
  }

  private static readonly STORE_KEY = 'stemSplitterInstallation';

  // Version tracks the app version so every new release triggers a reinstall
  private static get SPLITTER_VERSION(): string {
    return app.getVersion();
  }

  // Binary name
  private static readonly BINARY_NAME = 'sas-stem-splitter';

  /** Platform-correct on-disk filename (adds .exe on Windows). */
  private static get BINARY_FILENAME(): string {
    return withExecutableExtension(this.BINARY_NAME);
  }

  // Install location under Application Support (isolated subdirectory to avoid _internal conflicts)
  private static readonly INSTALL_SUBPATH =
    'Library/Application Support/signals-and-sorcery/bin/stem-splitter';

  /**
   * Get the directory path of this module.
   * Exposed as a method so it can be mocked in tests.
   */
  public static getModuleDir(): string {
    return __dirname;
  }

  /**
   * Get the target installation path
   */
  public static getInstallPath(): string {
    if (process.platform === 'win32') {
      // Honor %APPDATA% (Electron appData) rather than home + 'AppData/Roaming'
      // so redirected profiles install beside the rest of the app's data
      // (matches getConsistentUserDataPath in shared/paths).
      return path.join(app.getPath('appData'), 'signals-and-sorcery', 'bin', 'stem-splitter');
    }
    if (process.platform !== 'darwin') {
      // Linux: beside the rest of the app's data, `$XDG_CONFIG_HOME` included. An install removes what is there first,
      // so a run with folders of its own must never reach the ones in the home directory.
      return path.join(getConsistentUserDataPath(), 'bin', 'stem-splitter');
    }
    const homeDir = app.getPath('home');
    return path.join(homeDir, this.INSTALL_SUBPATH);
  }

  /**
   * Get the full path to the installed binary
   */
  public static getBinaryPath(): string {
    return path.join(this.getInstallPath(), this.BINARY_FILENAME);
  }

  /**
   * Get the source path from the app's bundled resources based on architecture
   */
  private static getSourcePath(): string {
    const arch = getNativeBinaryArchDir();

    if (app.isPackaged) {
      return path.join(process.resourcesPath, 'stem-splitter', arch);
    } else {
      const moduleDir = this.getModuleDir();
      const projectRoot = path.resolve(moduleDir, '..', '..', '..');
      return path.join(projectRoot, 'resources', 'stem-splitter', arch);
    }
  }

  /** Resolve installed weights first, with the bundled model as the legacy fallback. */
  public static async getModelPath(modelName: string): Promise<string> {
    return APPROVED_STEM_MODEL && modelName === splitterModelFor()
      ? this.setup().modelPath()
      : this.getBundledModelPath(modelName);
  }

  private static getBundledModelPath(modelName: string): string {
    if (app.isPackaged) {
      return path.join(process.resourcesPath, 'stem-splitter', 'models', modelName);
    }
    const moduleDir = this.getModuleDir();
    const projectRoot = path.resolve(moduleDir, '..', '..', '..');
    return path.join(projectRoot, 'resources', 'stem-splitter', 'models', modelName);
  }

  /**
   * Get the last installation info from electron-store
   */
  private static getInstallationInfo(): StemSplitterInstallationInfo | null {
    return getStore().get(this.STORE_KEY) as StemSplitterInstallationInfo | null;
  }

  /**
   * Save installation info to electron-store
   */
  private static saveInstallationInfo(info: StemSplitterInstallationInfo): void {
    getStore().set(this.STORE_KEY, info);
  }

  /**
   * Check if stem splitter needs to be installed or upgraded
   */
  private static needsInstallation(): boolean {
    const installInfo = this.getInstallationInfo();
    const currentArch = getNativeBinaryArchDir();

    if (!installInfo) {
      console.log('[StemSplitterInstaller] First time installation needed');
      return true;
    }

    if (installInfo.installedVersion !== this.SPLITTER_VERSION) {
      console.log(
        `[StemSplitterInstaller] Upgrade needed: ${installInfo.installedVersion} -> ${this.SPLITTER_VERSION}`
      );
      return true;
    }

    if (installInfo.architecture !== currentArch) {
      console.log(
        `[StemSplitterInstaller] Architecture change: ${installInfo.architecture} -> ${currentArch}`
      );
      return true;
    }

    const binaryPath = this.getBinaryPath();
    if (!fs.existsSync(binaryPath)) {
      console.log(`[StemSplitterInstaller] Binary missing at ${binaryPath}`);
      return true;
    }

    // Source-binary drift check (mirrors the audio tool pattern).
    // If the source binary in resources/ has been rebuilt — even without
    // an app-version bump — reinstall so the user runs the current code.
    // Self-healing: any hash compute failure falls through and trusts
    // what's on disk.
    try {
      const sourceBinary = path.join(this.getSourcePath(), this.BINARY_FILENAME);
      if (fs.existsSync(sourceBinary)) {
        const installedHash = this.hashFile(binaryPath);
        const sourceHash = this.hashFile(sourceBinary);
        if (installedHash !== sourceHash) {
          console.log(
            `[StemSplitterInstaller] Installed binary (${installedHash.slice(0, 8)}) differs from source (${sourceHash.slice(0, 8)}) — reinstalling`
          );
          return true;
        }
      }
    } catch (err) {
      console.warn('[StemSplitterInstaller] Source-hash check failed (non-fatal):', err);
    }

    console.log(`[StemSplitterInstaller] Already installed version ${this.SPLITTER_VERSION}`);
    return false;
  }

  /**
   * Compute the SHA-256 hex digest of a file. Synchronous because
   * needsInstallation is sync and the binary is only ~tens of MB.
   */
  private static hashFile(filePath: string): string {
    const h = createHash('sha256');
    h.update(fs.readFileSync(filePath));
    return h.digest('hex');
  }

  /**
   * Copy a directory recursively, preserving symlinks.
   */
  private static copyDirRecursive(src: string, dest: string): void {
    if (!fs.existsSync(dest)) {
      fs.mkdirSync(dest, { recursive: true });
    }

    const entries = fs.readdirSync(src, { withFileTypes: true });

    for (const entry of entries) {
      const srcPath = path.join(src, entry.name);
      const destPath = path.join(dest, entry.name);

      try {
        if (entry.isSymbolicLink()) {
          const linkTarget = fs.readlinkSync(srcPath);
          try {
            fs.rmSync(destPath, { force: true, recursive: true });
          } catch {
            // Ignore - file may not exist
          }
          fs.symlinkSync(linkTarget, destPath);
          console.log(`[StemSplitterInstaller] Created symlink: ${entry.name} -> ${linkTarget}`);
        } else if (entry.isDirectory()) {
          this.copyDirRecursive(srcPath, destPath);
        } else {
          fs.copyFileSync(srcPath, destPath);
          if (entry.name === this.BINARY_FILENAME || entry.name.endsWith('.so') || entry.name.endsWith('.dylib')) {
            fs.chmodSync(destPath, 0o755);
          }
        }
      } catch (err) {
        const error = err as Error;
        console.error(`[StemSplitterInstaller] Error copying ${entry.name}: ${error.message}`);
        throw new Error(`Failed to copy ${srcPath}: ${error.message}`);
      }
    }
  }

  /**
   * Install stem splitter binary to application support directory.
   * Non-fatal: if source resources don't exist (e.g., binary not yet built),
   * logs a warning and returns silently.
   */
  public static async install(): Promise<void> {
    try {
      if (!this.needsInstallation()) {
        return;
      }

      const sourcePath = this.getSourcePath();
      const installPath = this.getInstallPath();

      console.log(`[StemSplitterInstaller] Installing from ${sourcePath} to ${installPath}`);

      // Source not existing is non-fatal — the binary may not be built yet
      if (!fs.existsSync(sourcePath)) {
        console.warn(
          `[StemSplitterInstaller] Source path does not exist: ${sourcePath}. ` +
          'Stem splitting will not be available until the binary is built and placed here.'
        );
        return;
      }

      // Clean-room replacement. copyDirRecursive overwrites files but does
      // not delete entries that exist in the destination but not in the
      // source — orphan files from a prior version could be loaded by the
      // new Demucs binary at runtime. Wipe first to guarantee parity.
      if (fs.existsSync(installPath)) {
        console.log(`[StemSplitterInstaller] Removing prior install at ${installPath}`);
        // Retried: on Windows a lingering split process may hold the binary
        // or model weights open (EBUSY/EPERM).
        retryOnBusySync(() => fs.rmSync(installPath, { recursive: true, force: true }));
      }

      console.log(`[StemSplitterInstaller] Creating install directory: ${installPath}`);
      fs.mkdirSync(installPath, { recursive: true });

      this.copyDirRecursive(sourcePath, installPath);

      const binaryPath = this.getBinaryPath();
      if (fs.existsSync(binaryPath)) {
        fs.chmodSync(binaryPath, 0o755);
        console.log(`[StemSplitterInstaller] Made binary executable: ${binaryPath}`);
      }

      // Capture source-binary hash for future drift detection.
      let sourceBinaryHash: string | undefined;
      try {
        const sourceBinary = path.join(sourcePath, this.BINARY_FILENAME);
        if (fs.existsSync(sourceBinary)) {
          sourceBinaryHash = this.hashFile(sourceBinary);
        }
      } catch (err) {
        console.warn('[StemSplitterInstaller] Could not compute source hash (non-fatal):', err);
      }

      const installInfo: StemSplitterInstallationInfo = {
        installedVersion: this.SPLITTER_VERSION,
        lastInstallDate: new Date().toISOString(),
        installPath: installPath,
        architecture: getNativeBinaryArchDir(),
        sourceBinaryHash,
      };
      this.saveInstallationInfo(installInfo);

      console.log(
        `[StemSplitterInstaller] Successfully installed stem splitter (source hash: ${sourceBinaryHash?.slice(0, 8) ?? 'n/a'})`
      );
    } catch (error) {
      // Surface the failure to the caller so it can be logged centrally
      // (the call site in main/index.ts already wraps install() in a
      // try/catch that treats stem-splitter as optional). Swallowing
      // here previously made corrupt installs invisible to the user.
      console.error('[StemSplitterInstaller] Installation failed:', error);
      throw error;
    }
  }

  /**
   * Check if the stem splitter binary is available and functional
   */
  public static isAvailable(): boolean {
    const binaryPath = this.getBinaryPath();
    return fs.existsSync(binaryPath);
  }

  /** Whether this copy of the app has the splitter at all: installed already, or in the app and installed at start. */
  public static isIncluded(): boolean {
    return this.isAvailable() || fs.existsSync(path.join(this.getSourcePath(), this.BINARY_FILENAME));
  }

  /**
   * Ping the stem splitter to verify it's working
   */
  public static async ping(): Promise<PingResult> {
    return new Promise((resolve) => {
      const binaryPath = this.getBinaryPath();

      if (!fs.existsSync(binaryPath)) {
        resolve({ ok: false, error: 'Binary not found' });
        return;
      }

      const proc = spawn(binaryPath, ['ping']);
      let stdout = '';
      let stderr = '';
      let resolved = false;

      const timeoutId = setTimeout(() => {
        if (!resolved) {
          resolved = true;
          proc.kill();
          resolve({ ok: false, error: 'Ping timed out after 5000ms' });
        }
      }, 5000);

      proc.stdout.on('data', (data: Buffer) => {
        stdout += data.toString();
      });

      proc.stderr.on('data', (data: Buffer) => {
        stderr += data.toString();
      });

      proc.on('close', (code) => {
        if (resolved) return;
        resolved = true;
        clearTimeout(timeoutId);

        if (code === 0) {
          try {
            const result = JSON.parse(stdout.trim());
            if (result.type === 'ping' && result.status === 'ok') {
              resolve({ ok: true, version: result.version });
            } else {
              resolve({ ok: false, error: 'Unexpected ping response' });
            }
          } catch {
            resolve({ ok: false, error: 'Failed to parse ping response' });
          }
        } else {
          resolve({ ok: false, error: stderr || `Process exited with code ${code}` });
        }
      });

      proc.on('error', (err) => {
        if (resolved) return;
        resolved = true;
        clearTimeout(timeoutId);
        resolve({ ok: false, error: err.message });
      });
    });
  }

  /**
   * Get installation status (for debugging/UI)
   */
  public static getInstallationStatus(): {
    installed: boolean;
    version: string | null;
    installPath: string;
    binaryPath: string;
    binaryExists: boolean;
    lastInstallDate: string | null;
    architecture: 'arm64' | 'x86_64' | 'win32-x64' | null;
  } {
    const installInfo = this.getInstallationInfo();
    const installPath = this.getInstallPath();
    const binaryPath = this.getBinaryPath();

    return {
      installed: installInfo != null,
      version: installInfo?.installedVersion || null,
      installPath: installPath,
      binaryPath: binaryPath,
      binaryExists: fs.existsSync(binaryPath),
      lastInstallDate: installInfo?.lastInstallDate || null,
      architecture: installInfo?.architecture || null,
    };
  }

  /**
   * Force reinstallation of stem splitter
   */
  public static async forceReinstall(): Promise<void> {
    console.log('[StemSplitterInstaller] Forcing reinstallation...');
    getStore().delete(this.STORE_KEY);
    await this.install();
  }
}

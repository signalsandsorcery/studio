/**
 * Audio Tool Installation Service
 *
 * Installs the sas-audio-tool binary to the application support directory
 * on first launch. Single statically-linked C++ binary — no framework,
 * no _internal/, no symlinks. Darwin validates a staged executable before replacement.
 *
 * Smart re-install fires on app version change, arch change, missing
 * binary, or source-binary hash drift (developer rebuilt without
 * version bump). Metadata is cached in electron-store; `ping()` and
 * `getInstallationStatus()` are the public health-check surface.
 */

import * as fs from 'fs';
import { retryOnBusySync } from '../../shared/retry-fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { spawn } from 'child_process';
import { app } from 'electron';
import Store from 'electron-store';
import { getConsistentUserDataPath, getNativeBinaryArchDir, withExecutableExtension } from '../../shared/paths';

/** Importing this module must not open settings; preserve one store per module on first use. */
let store: Store | undefined;
function getStore(): Store {
  if (!store) store = new Store();
  return store;
}

interface AudioToolInstallationInfo {
  installedVersion: string;
  lastInstallDate: string;
  installPath: string;
  architecture: 'arm64' | 'x86_64' | 'win32-x64';
  /**
   * SHA-256 of the source binary at install time. Used for self-healing
   * rebuild detection — if a developer rebuilds the C++ source without
   * bumping app version, the next launch detects the hash mismatch and
   * reinstalls automatically.
   */
  sourceBinaryHash?: string;
}

interface PingResult {
  ok: boolean;
  version?: string;
  error?: string;
}

export class AudioToolInstallerService {
  private static readonly STORE_KEY = 'audioToolInstallation';

  // Version tracks the app version so every new release triggers a reinstall.
  private static get TOOL_VERSION(): string {
    return app.getVersion();
  }

  private static readonly BINARY_NAME = 'sas-audio-tool';

  /** Platform-correct on-disk filename (adds .exe on Windows). */
  private static get BINARY_FILENAME(): string {
    return withExecutableExtension(this.BINARY_NAME);
  }

  private static readonly INSTALL_SUBPATH =
    'Library/Application Support/signals-and-sorcery/bin/audio-tool';

  /**
   * Install directory left behind by older builds, beside today's. We sweep it best-effort on first launch — frees
   * ~250 MB on macOS. Failures are log-only; the user can `rm -rf` manually if needed.
   */
  private static readonly LEGACY_DIR_NAME = 'audio-processor';

  /** Exposed as a method so it can be mocked in tests. */
  public static getModuleDir(): string {
    return __dirname;
  }

  public static getInstallPath(): string {
    if (process.platform === 'win32') {
      // Honor %APPDATA% (Electron appData) rather than home + 'AppData/Roaming'
      // so redirected profiles install beside the rest of the app's data
      // (matches getConsistentUserDataPath in shared/paths).
      return path.join(app.getPath('appData'), 'signals-and-sorcery', 'bin', 'audio-tool');
    }
    if (process.platform !== 'darwin') {
      // Linux: beside the rest of the app's data, `$XDG_CONFIG_HOME` included. An install removes what is there first,
      // so a run with folders of its own must never reach the ones in the home directory.
      return path.join(getConsistentUserDataPath(), 'bin', 'audio-tool');
    }
    const homeDir = app.getPath('home');
    return path.join(homeDir, this.INSTALL_SUBPATH);
  }

  public static getBinaryPath(): string {
    return path.join(this.getInstallPath(), this.BINARY_FILENAME);
  }

  private static getSourcePath(): string {
    const arch = getNativeBinaryArchDir();
    if (app.isPackaged) {
      return path.join(process.resourcesPath, 'audio-tool', arch);
    }
    const moduleDir = this.getModuleDir();
    const projectRoot = path.resolve(moduleDir, '..', '..', '..');
    return path.join(projectRoot, 'resources', 'audio-tool', arch);
  }

  private static getInstallationInfo(): AudioToolInstallationInfo | null {
    return getStore().get(this.STORE_KEY) as AudioToolInstallationInfo | null;
  }

  private static saveInstallationInfo(info: AudioToolInstallationInfo): void {
    getStore().set(this.STORE_KEY, info);
  }

  private static hashFile(filePath: string): string {
    const h = createHash('sha256');
    h.update(fs.readFileSync(filePath));
    return h.digest('hex');
  }

  private static needsInstallation(): boolean {
    const installInfo = this.getInstallationInfo();
    const currentArch = getNativeBinaryArchDir();

    if (!installInfo) {
      console.log('[AudioToolInstaller] First time installation needed');
      return true;
    }

    if (installInfo.installedVersion !== this.TOOL_VERSION) {
      console.log(
        `[AudioToolInstaller] Upgrade needed: ${installInfo.installedVersion} -> ${this.TOOL_VERSION}`
      );
      return true;
    }

    if (installInfo.architecture !== currentArch) {
      console.log(
        `[AudioToolInstaller] Architecture change: ${installInfo.architecture} -> ${currentArch}`
      );
      return true;
    }

    const binaryPath = this.getBinaryPath();
    if (!fs.existsSync(binaryPath)) {
      console.log(`[AudioToolInstaller] Binary missing at ${binaryPath}`);
      return true;
    }

    // Source-binary drift: developer rebuilt without bumping app version.
    try {
      const sourceBinary = path.join(this.getSourcePath(), this.BINARY_FILENAME);
      if (fs.existsSync(sourceBinary)) {
        const installedHash = this.hashFile(binaryPath);
        const sourceHash = this.hashFile(sourceBinary);
        if (installedHash !== sourceHash) {
          console.log(
            `[AudioToolInstaller] Installed binary (${installedHash.slice(0, 8)}) differs from source (${sourceHash.slice(0, 8)}) — reinstalling`
          );
          return true;
        }
      }
    } catch (err) {
      console.warn('[AudioToolInstaller] Source-hash check failed (non-fatal):', err);
    }

    console.log(`[AudioToolInstaller] Already installed version ${this.TOOL_VERSION}`);
    return false;
  }

  /**
   * Best-effort cleanup of the legacy install directory. Runs once per
   * install attempt; failure is log-only.
   */
  private static cleanupLegacyInstall(): void {
    // Never from `home` on Windows: Electron answers the real profile there, even in a run with its own app data folder.
    const legacyPath = path.join(path.dirname(this.getInstallPath()), this.LEGACY_DIR_NAME);
    if (!fs.existsSync(legacyPath)) {
      return;
    }
    try {
      fs.rmSync(legacyPath, { recursive: true, force: true });
      console.log(`[AudioToolInstaller] Removed legacy install at ${legacyPath}`);
    } catch (err) {
      console.warn(
        `[AudioToolInstaller] Could not remove legacy install at ${legacyPath} (non-fatal):`,
        err
      );
    }
  }

  /** Publish a validated same-volume replacement, keeping the installed executable until commit. */
  private static async installDarwinBinary(
    source: string, destination: string, permissionRepair: boolean
  ): Promise<string> {
    const sourceStat = fs.lstatSync(source, { throwIfNoEntry: false });
    if (!sourceStat?.isFile()) throw new Error(`Audio tool source binary is not an ordinary file: ${source}`);
    const hash = this.hashFile(source);
    if (permissionRepair && this.hashFile(destination) !== hash) {
      throw new Error('Cannot repair permissions for an audio tool that differs from its source');
    }

    const directory = path.dirname(destination);
    fs.mkdirSync(directory, { recursive: true });
    const installFolder = fs.lstatSync(directory);
    if (!installFolder.isDirectory()) throw new Error(`Expected an ordinary audio tool install directory: ${directory}`);
    const scratch = fs.mkdtempSync(path.join(directory, '.sas-audio-tool-'));
    try {
      const candidate = path.join(scratch, this.BINARY_FILENAME);
      fs.copyFileSync(source, candidate, fs.constants.COPYFILE_EXCL);
      fs.chmodSync(candidate, 0o755);
      if (this.hashFile(candidate) !== hash) throw new Error('Staged audio tool bytes differ from its source');
      const health = await this.pingBinary(candidate, { requireSuccessEnvelope: true });
      if (!health.ok) throw new Error(`Staged audio tool failed its ping: ${health.error}`);
      if (this.hashFile(source) !== hash) throw new Error('Audio tool source changed during installation');

      const currentFolder = fs.lstatSync(directory);
      if (!currentFolder.isDirectory() || currentFolder.dev !== installFolder.dev || currentFolder.ino !== installFolder.ino) {
        throw new Error('Audio tool install directory changed during installation');
      }
      const current = fs.lstatSync(destination, { throwIfNoEntry: false });
      if (current && !current.isFile()) throw new Error(`Expected an ordinary installed audio tool: ${destination}`);
      // A virus scanner reads a new program at once, and holds it while it does.
      retryOnBusySync(() => fs.renameSync(candidate, destination));
      return hash;
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  }

  /**
   * Install the audio tool binary and sweep any legacy install directory left behind by older builds.
   */
  public static async install(): Promise<void> {
    return this.installTool();
  }

  private static async installTool(force = false): Promise<void> {
    try {
      // Always run legacy cleanup, even if the audio-tool itself doesn't
      // need to reinstall — handles the case where the user already has
      // the new build but never had the cleanup run before.
      this.cleanupLegacyInstall();

      const needsInstallation = force || this.needsInstallation();
      const darwin = process.platform === 'darwin';
      if (!needsInstallation && !darwin) return;

      const sourcePath = this.getSourcePath();
      const installPath = this.getInstallPath();
      const sourceBinary = path.join(sourcePath, this.BINARY_FILENAME);
      const installedBinary = this.getBinaryPath();

      if (darwin) {
        const current = fs.lstatSync(installedBinary, { throwIfNoEntry: false });
        if (current && !current.isFile()) throw new Error(`Expected an ordinary installed audio tool: ${installedBinary}`);
        if (!needsInstallation && current) {
          try {
            fs.accessSync(installedBinary, fs.constants.X_OK);
            return;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EACCES') throw error;
          }
        }
      }

      console.log(`[AudioToolInstaller] Installing from ${sourcePath} to ${installPath}`);
      if (!fs.existsSync(sourceBinary)) {
        throw new Error(`Audio tool source binary not found: ${sourceBinary}`);
      }

      let sourceBinaryHash: string | undefined;
      if (darwin) {
        sourceBinaryHash = await this.installDarwinBinary(sourceBinary, installedBinary, !needsInstallation);
        if (!needsInstallation) return; // Repairing execute permission keeps the warm installation record.
      } else {
        // Retried on Windows, where a hung analyze may still hold the executable open (EBUSY/EPERM).
        if (fs.existsSync(installPath)) {
          console.log(`[AudioToolInstaller] Removing prior install at ${installPath}`);
          retryOnBusySync(() => fs.rmSync(installPath, { recursive: true, force: true }));
        }
        fs.mkdirSync(installPath, { recursive: true });
        fs.copyFileSync(sourceBinary, installedBinary);
        fs.chmodSync(installedBinary, 0o755);
        try {
          sourceBinaryHash = this.hashFile(sourceBinary);
        } catch (err) {
          console.warn('[AudioToolInstaller] Could not compute source hash (non-fatal):', err);
        }
      }

      const installInfo: AudioToolInstallationInfo = {
        installedVersion: this.TOOL_VERSION,
        lastInstallDate: new Date().toISOString(),
        installPath: installPath,
        architecture: getNativeBinaryArchDir(),
        sourceBinaryHash,
      };
      this.saveInstallationInfo(installInfo);

      console.log(
        `[AudioToolInstaller] Successfully installed audio tool (source hash: ${sourceBinaryHash?.slice(0, 8) ?? 'n/a'})`
      );
    } catch (error) {
      console.error('[AudioToolInstaller] Installation failed:', error);
      throw error;
    }
  }

  /**
   * Ping the audio tool to verify it's working. Returns
   * `{type:"ping", success, version, status}` envelope.
   */
  public static async ping(): Promise<PingResult> {
    return this.pingBinary(this.getBinaryPath());
  }

  private static async pingBinary(binaryPath: string, { requireSuccessEnvelope = false } = {}): Promise<PingResult> {
    return new Promise((resolve) => {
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
            const validSuccessEnvelope = result.success === true &&
              typeof result.version === 'string' && result.version.trim().length > 0;
            if (result.type === 'ping' && result.status === 'ok' && (!requireSuccessEnvelope || validSuccessEnvelope)) {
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

  public static async forceReinstall(): Promise<void> {
    console.log('[AudioToolInstaller] Forcing reinstallation...');
    if (process.platform === 'darwin') {
      await this.installTool(true);
    } else {
      getStore().delete(this.STORE_KEY);
      await this.install();
    }
  }
}

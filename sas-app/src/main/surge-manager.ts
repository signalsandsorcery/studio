import { smokeEnabled } from './services/packaged-smoke-lifecycle';
/**
 * Surge XT Manager for Electron
 * Handles checking installation status and installing Surge XT
 */

import { spawn } from 'child_process';
import { app, BrowserWindow, dialog } from 'electron';
import * as path from 'path';
import * as fs from 'fs';
import { trackSurgeInstallStarted, trackSurgeInstall } from './services/analytics';
import { pluginScanCache } from './services/plugin-scan-cache';
import { getTrackPoolService } from './services/track-pool-service';
import { linuxSurgeSetup, type LinuxSurgeSetup } from './surge-manager/linux';
import { activeLabPluginRoot } from './services/lab-plugin-root';
import { APP_DISPLAY_NAME } from '../shared/constants/app-display-name';

export interface SurgeStatus {
  installed: boolean;
  loadable: boolean;  // Surge XT is installed and usable (the audio engine loads it via the legacy engine)
  pluginName?: string; // Display name of the usable plugin
  installations?: Array<{
    path: string;
    type: string;
    directory: string;
  }>;
  checking: boolean;
  installing: boolean;
  installNotice?: string;
  error?: string;
}

/** S-221: the same status as far as anyone can see (the transient `checking` flag aside). */
export function sameSurgeStatus(a: SurgeStatus, b: SurgeStatus): boolean {
  return (
    a.installed === b.installed &&
    a.loadable === b.loadable &&
    a.installing === b.installing &&
    a.pluginName === b.pluginName &&
    a.error === b.error &&
    a.installNotice === b.installNotice &&
    JSON.stringify(a.installations ?? []) === JSON.stringify(b.installations ?? [])
  );
}

export class SurgeManager {
  private status: SurgeStatus = {
    installed: false,
    loadable: false,
    checking: false,
    installing: false
  };
  
  private checkInterval: NodeJS.Timeout | null = null;
  private mainWindow: BrowserWindow | null = null;

  // The audio engine scans plugins once at connection time. If a probe has
  // observed Surge XT missing this session, any later install happened AFTER
  // that scan, so the engine cannot load Surge XT until plugin.scan runs
  // again. These three fields track that stale window.
  private observedMissingThisSession = false;
  private engineConfirmedLoadable = false;
  private engineRefreshPromise: Promise<boolean> | null = null;
  
  private linuxCheck: Promise<SurgeStatus> | null = null;

  constructor(private readonly platform = process.platform, private readonly linux = platform === 'linux' ? linuxSurgeSetup : undefined) {
    if (this.linux) return;
    // In development, use src path; in production, scripts should be in resources
    const isDev = !app.isPackaged;
    const scriptName = this.platform === 'win32' ? 'install-surge-xt.ps1' : 'install-surge-xt.sh';
    if (isDev) {
      // app.getAppPath() depends on how electron was launched (dist/main/main
      // via some launchers, dist/main via `electron ./dist/main/index.js`, or
      // the package.json dir). Probe upward for the project root instead of
      // assuming one fixed depth; the historical three-up hop is tried first.
      const appPath = app.getAppPath();
      const candidates = [
        path.resolve(appPath, '..', '..', '..'),
        path.resolve(appPath, '..', '..'),
        appPath,
      ].map(root => path.join(root, 'src', 'utils', scriptName));
      this.installScriptPath = candidates.find(candidate => fs.existsSync(candidate)) ?? candidates[0];
    } else {
      this.installScriptPath = path.join(process.resourcesPath, 'utils', scriptName);
    }
    console.log('SurgeManager: Using install script path:', this.installScriptPath);
  }

  private installScriptPath = '';
  
  /**
   * Initialize the manager with a reference to the main window
   */
  init(mainWindow: BrowserWindow) {
    this.mainWindow = mainWindow;
    this.startPolling();
  }
  
  /**
   * The first check (once the renderer is ready). S-221 (D-094): no periodic re-check — the install
   * state only moves on an install / uninstall; the explicit requests (the renderer's status ask,
   * the panel gate, the setup wizard) check on demand. `intervalMs` > 0 restores a periodic check.
   */
  startPolling(intervalMs: number = 0) {
    if (smokeEnabled()) return;
    setTimeout(() => {
      this.checkInstallation().catch(error => {
        console.error('SurgeManager: Error in initial check:', error);
      });
    }, 1000);

    if (intervalMs > 0) {
      this.checkInterval = setInterval(() => {
        this.checkInstallation().catch(error => {
          console.error('SurgeManager: Error in periodic check:', error);
        });
      }, intervalMs);
    }
  }
  
  /**
   * Stop polling
   */
  stopPolling() {
    if (this.checkInterval) {
      clearInterval(this.checkInterval);
      this.checkInterval = null;
    }
  }
  
  /**
   * Check for Surge XT directly without spawning external process
   * Validates that the actual binary exists, not just the plugin folder
   * IMPORTANT: We specifically require VST3 format because our RFXChain presets
   * are built with VST3. CLAP/AU versions won't load these preset chains.
   */
  /** #613 (dev-only): Surge XT in the lab plugin root (`<root>/Surge XT.vst3`); loadable once the engine lists it. */
  private async checkLabInstallation(labRoot: string): Promise<SurgeStatus> {
    const bundle = path.join(labRoot, 'Surge XT.vst3');
    const installed = fs.existsSync(bundle);
    this.updateStatus({ installed, installations: installed ? [{ path: bundle, type: 'vst3', directory: labRoot }] : [], checking: false });
    if (installed && !this.engineConfirmedLoadable) await this.ensureEngineLoadable();
    if (!installed) this.updateStatus({ loadable: false, pluginName: undefined });
    return this.status;
  }

  private checkSurgeDirectly(): { installed: boolean; vst3Installed: boolean; installations: Array<{ path: string; type: string; directory: string }> } {
    const HOME = require('os').homedir();
    const isWindows = this.platform === 'win32';

    // Default plugin folders per platform
    const programFiles = process.env['ProgramFiles'] || 'C:\\Program Files';
    const SEARCH_DIRS = isWindows
      ? [
          // Surge's Windows installer targets the vendor subfolder; scan both.
          path.join(programFiles, 'Common Files', 'VST3'),
          path.join(programFiles, 'Common Files', 'VST3', 'Surge Synth Team'),
          path.join(programFiles, 'Common Files', 'CLAP'),
          path.join(programFiles, 'Common Files', 'CLAP', 'Surge Synth Team'),
          path.join(HOME, 'AppData', 'Local', 'Programs', 'Common', 'VST3'),
        ]
      : [
          '/Library/Audio/Plug-Ins/VST3',
          '/Library/Audio/Plug-Ins/Components',
          '/Library/Audio/Plug-Ins/CLAP',
          path.join(HOME, 'Library/Audio/Plug-Ins/VST3'),
          path.join(HOME, 'Library/Audio/Plug-Ins/Components'),
          path.join(HOME, 'Library/Audio/Plug-Ins/CLAP')
        ];

    // Plugin candidates with their binary paths relative to the plugin folder.
    // Plugins are bundles on both platforms (empty binary = single-file form);
    // checking the inner binary detects corrupted installs.
    const CANDIDATES = isWindows
      ? [
          { folder: 'Surge XT.vst3', binary: path.join('Contents', 'x86_64-win', 'Surge XT.vst3'), isVst3: true },
          { folder: 'Surge XT.vst3', binary: '', isVst3: true },
          { folder: 'Surge XT.clap', binary: '', isVst3: false }
        ]
      : [
          { folder: 'Surge XT.vst3', binary: 'Contents/MacOS/Surge XT', isVst3: true },
          { folder: 'Surge XT.component', binary: 'Contents/MacOS/Surge XT', isVst3: false },
          { folder: 'Surge XT.clap', binary: 'Contents/MacOS/Surge XT', isVst3: false }
        ];

    // Parse REAPER's ini for custom VST paths
    const getReaperExtraDirs = (): string[] => {
      const iniPath = isWindows
        ? path.join(process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming'), 'REAPER', 'reaper.ini')
        : path.join(HOME, 'Library/Application Support/REAPER/reaper.ini');
      if (!fs.existsSync(iniPath)) return [];

      try {
        const txt = fs.readFileSync(iniPath, 'utf8');
        // reaper.ini is CRLF on Windows — split on \r?\n and trim entries,
        // or the last ;-separated path carries a trailing \r and never
        // resolves.
        const line = txt.split(/\r?\n/).find(l => l.startsWith('vstpath64='));
        return line
          ? line.replace('vstpath64=', '').split(';').map(s => s.trim()).filter(Boolean)
          : [];
      } catch (e) {
        console.error('Error reading reaper.ini:', e);
        return [];
      }
    };

    const dirs = [...SEARCH_DIRS, ...getReaperExtraDirs()];
    const installations: Array<{ path: string; type: string; directory: string }> = [];
    let vst3Found = false;

    for (const dir of dirs) {
      try {
        for (const candidate of CANDIDATES) {
          const pluginPath = path.join(dir, candidate.folder);
          // Empty binary = single-file plugin; the plugin path IS the binary.
          const binaryPath = candidate.binary ? path.join(pluginPath, candidate.binary) : pluginPath;

          // Check that both the plugin folder AND the binary exist
          if (fs.existsSync(pluginPath) && fs.existsSync(binaryPath)) {
            const alreadyRecorded = installations.some(existing => existing.path === pluginPath);
            if (alreadyRecorded) continue;
            installations.push({
              path: pluginPath,
              type: candidate.folder.split('.').pop() || 'unknown',
              directory: dir
            });
            if (candidate.isVst3) {
              vst3Found = true;
            }
          }
        }
      } catch (e) {
        // Directory might not exist or be accessible
        continue;
      }
    }

    return {
      // installed is true only if VST3 is found (required for RFXChain presets)
      installed: vst3Found,
      vst3Installed: vst3Found,
      installations
    };
  }

  /**
   * Check if Surge XT is installed
   */
  async checkInstallation(): Promise<SurgeStatus> {
    if (smokeEnabled()) throw new Error('Packaged smoke forbids installed-plugin discovery');
    if (this.status.installing) {
      // Don't check while installing
      return this.status;
    }

    // #613 (dev-only, never packaged): a lab core walks its lab plugin root only, so Surge XT is looked for there,
    // on every OS, and never in the machine's plugin folders; the engine's scan of that root says whether it loads.
    const labRoot = activeLabPluginRoot(app.isPackaged);
    if (labRoot) return this.checkLabInstallation(labRoot);

    if (this.linux) {
      this.linuxCheck ??= this.checkLinuxInstallation(this.linux).finally(() => { this.linuxCheck = null; });
      return this.linuxCheck;
    }
    this.updateStatus({ checking: true });

    try {
      // Check for Surge XT installation directly in Node.js instead of spawning a process
      const info = this.checkSurgeDirectly();
      // S-221: one line, and only when the answer moved (it was a multi-line dump every check).
      if (info.installed !== this.status.installed || (info.installations?.length ?? 0) !== (this.status.installations?.length ?? 0)) {
        console.log(`SurgeManager: Surge XT ${info.installed ? 'installed' : 'not installed'} (${info.installations?.length ?? 0} location(s))`);
      }
      
      // Update installation status
      const updates: Partial<SurgeStatus> = {
        installed: info.installed,
        installations: info.installations || [],
        checking: false,
        error: undefined
      };
      
      // `loadable` means the running audio engine can actually load Surge XT.
      // The engine scans plugins once at connection, so an install that
      // happened mid-session (setup wizard or manual) is invisible to it
      // until we rescan — files on disk are NOT enough.
      if (info.installed) {
        const engineListIsStale =
          this.observedMissingThisSession && !this.engineConfirmedLoadable;
        updates.loadable = !engineListIsStale;
        updates.pluginName = engineListIsStale ? undefined : 'Surge XT';
        if (engineListIsStale) {
          // Surge XT appeared mid-session — refresh the engine's plugin list
          // in the background; status flips to loadable once it confirms.
          void this.ensureEngineLoadable();
        }
      } else {
        this.observedMissingThisSession = true;
        updates.loadable = false;
        updates.pluginName = undefined;
      }

      this.updateStatus(updates);
      
    } catch (error: any) {
      console.error('Surge probe error:', error);
      console.error('Error code:', error.code);
      console.error('Error stdout:', error.stdout);
      console.error('Error stderr:', error.stderr);
      
      // Exit code 1 means not installed (not an error)
      if (error.code === 1) {
        this.observedMissingThisSession = true;
        this.updateStatus({
          installed: false,
          installations: [],
          checking: false,
          error: undefined
        });
      } else {
        // Check if we got valid JSON despite the error
        if (error.stdout) {
          try {
            const info = JSON.parse(error.stdout);
            if (info.installed !== undefined) {
              this.updateStatus({
                installed: info.installed,
                installations: info.installations || [],
                checking: false,
                error: undefined
              });
              return this.status;
            }
          } catch (parseError) {
            // Ignore parse error, continue with error handling
          }
        }
        
        this.updateStatus({
          checking: false,
          error: error.message || 'Unknown error'
        });
      }
    }
    
    return this.status;
  }

  private async checkLinuxInstallation(platform: LinuxSurgeSetup): Promise<SurgeStatus> {
    const installedPath = await platform.installedPath().catch(() => undefined);
    const loadable = installedPath !== undefined && (await platform.confirmEngine().catch(() => false)) === true;
    this.updateStatus({
      installed: installedPath !== undefined,
      loadable,
      installations: installedPath ? [{ path: installedPath, type: 'vst3', directory: path.dirname(installedPath) }] : [],
      pluginName: loadable ? 'Surge XT' : undefined,
      checking: false,
    });
    // #613: a mid-session install (the package installer hand-off, then "check again") must reach the app's plugin
    // list and the synth track pool, as on macOS and Windows; confirmEngine already rescanned the engine itself.
    if (loadable && !this.engineConfirmedLoadable) await this.ensureEngineLoadable();
    return this.status;
  }

  private async handOffLinuxInstallation(platform: LinuxSurgeSetup): Promise<boolean> {
    this.updateStatus({ installing: true, error: undefined, installNotice: undefined });
    try {
      if (await platform.openInstaller(this.mainWindow) === 'opened') {
        this.updateStatus({ installNotice: 'Package installer opened. After installing Surge XT, check again here.' });
      }
    } catch (error) {
      this.updateStatus({ error: error instanceof Error ? error.message : String(error) });
    } finally {
      this.updateStatus({ installing: false });
    }
    return false;
  }

  /**
   * Make a mid-session Surge XT install actually loadable by the running
   * audio engine: rescan the engine's plugin list (via the shared scan
   * cache), then recover the pre-warmed synth track pool whose boot-time
   * Surge XT loads failed. Single-flight — concurrent callers share one
   * refresh. Resolves true once the engine reports Surge XT in its list.
   */
  private ensureEngineLoadable(): Promise<boolean> {
    if (!this.engineRefreshPromise) {
      this.engineRefreshPromise = this.refreshEnginePluginList().finally(() => {
        this.engineRefreshPromise = null;
      });
    }
    return this.engineRefreshPromise;
  }

  private async refreshEnginePluginList(): Promise<boolean> {
    try {
      console.log('[SurgeManager] Rescanning engine plugin list for freshly installed Surge XT...');
      await pluginScanCache.refresh();
      const surgeKnown = await pluginScanCache.isAvailableByName('Surge XT');
      if (!surgeKnown) {
        console.warn('[SurgeManager] Engine rescan finished but Surge XT is not in the known plugin list');
        return false;
      }

      this.engineConfirmedLoadable = true;
      this.updateStatus({ loadable: true, pluginName: 'Surge XT' });
      console.log('[SurgeManager] Engine confirmed Surge XT is loadable');

      // The track pool initialized at boot without Surge XT and ended up
      // empty — rebuild it now so the first synth track needs no load pause.
      try {
        await getTrackPoolService().refill();
      } catch (poolError) {
        const msg = poolError instanceof Error ? poolError.message : String(poolError);
        console.warn(`[SurgeManager] Track pool recovery failed (non-fatal): ${msg}`);
      }

      return true;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      console.warn(`[SurgeManager] Engine plugin rescan failed: ${msg}`);
      return false;
    }
  }

  /**
   * #613: "Rescan" (the pool's notice, setup:rescan-surge-xt, the synth_engine_rescan tool): check for Surge XT again
   * and, when the engine can load it, refresh the plugin list and refill the synth track pool, without a restart.
   */
  async rescanForSynths(): Promise<{ installed: boolean; loadable: boolean; ready: boolean; pool: ReturnType<ReturnType<typeof getTrackPoolService>['status']> }> {
    const status = await this.checkInstallation();
    let engineLoads = false;
    if (status.loadable || status.installed) {
      this.engineConfirmedLoadable = false; // force the shared refresh: a rescan the user asked for always refills
      engineLoads = await this.ensureEngineLoadable();
      if (!engineLoads) {
        // #613 rework (mac-b's finding 2): installed, but the engine does not list it yet. The shared refresh returned
        // before the pool; the Rescan still re-checks: a fresh retry budget, so the pool tries again and, if it still
        // cannot load Surge XT, says so again (in the words for its cause).
        try {
          await getTrackPoolService().refill();
        } catch (poolError) {
          console.warn(`[SurgeManager] Track pool refill on Rescan failed (non-fatal): ${poolError instanceof Error ? poolError.message : String(poolError)}`);
        }
      }
    }
    const pool = getTrackPoolService().status();
    // "loadable" is the engine's word (it lists Surge XT), never the file check; "ready": loadable and the pool full,
    // or, with a project open (the pool is empty on purpose then, never built inside a project), loadable alone.
    // #613: "ready" is the engine's word that it loads Surge XT. The pool is an optimisation that may stay empty (a
    // project is open, or the engine core keeps no scene without one), so it never decides "ready".
    return { installed: this.status.installed, loadable: engineLoads, ready: engineLoads, pool };
  }

  /**
   * Install Surge XT
   */
  async installSurge(): Promise<boolean> {
    if (smokeEnabled()) throw new Error('Packaged smoke forbids plugin installation');
    if (this.status.installing) {
      return false;
    }

    if (this.linux) return this.handOffLinuxInstallation(this.linux);
    this.updateStatus({ installing: true, error: undefined });

    try {
      // Check if script exists
      if (!fs.existsSync(this.installScriptPath)) {
        throw new Error('Installation script not found');
      }

      // Skip confirmation dialog in automated wizard mode
      if (process.env.AUTO_COMPLETE_WIZARD !== 'true') {
        const elevationStep = this.platform === 'win32'
          ? '2. A Windows security (UAC) prompt will appear\n' +
            '3. Approve it to complete installation\n\n'
          : '2. A macOS password dialog will appear\n' +
            '3. Enter your Mac password to complete installation\n\n';
        const result = await dialog.showMessageBox(this.mainWindow!, {
          type: 'info',
          title: 'Install Surge XT',
          message: 'Install Surge XT Synthesizer',
          detail: 'This will download and install Surge XT, a free open-source synthesizer.\n\n' +
                  '📋 What will happen:\n' +
                  '1. Download Surge XT (~150MB)\n' +
                  elevationStep +
                  'After installation, Surge XT is detected automatically.',
          buttons: ['Install', 'Cancel'],
          defaultId: 0,
          cancelId: 1
        });

        if (result.response !== 0) {
          this.updateStatus({ installing: false });
          return false;
        }
      } else {
        console.log('[SurgeManager] AUTO_COMPLETE_WIZARD mode — skipping confirmation dialog');
      }

      // Only count attempts that survive the user-confirmation dialog as
      // "started". Pre-confirmation Cancel is not an install attempt — it
      // would inflate the failure rate.
      trackSurgeInstallStarted();

      // Run installation script
      // Note: Do NOT use shell: true - it causes paths with spaces to be split incorrectly
      // Pass TEST_MACOS_PASSWORD to the install script for automated admin auth
      return new Promise((resolve) => {
        const env = { ...process.env };
        if (process.env.TEST_MACOS_PASSWORD) {
          env.TEST_MACOS_PASSWORD = process.env.TEST_MACOS_PASSWORD;
        }
        const install = this.platform === 'win32'
          ? spawn('powershell.exe',
                  ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', this.installScriptPath],
                  { env })
          : spawn('/bin/bash', [this.installScriptPath], { env });

        let processExited = false;
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        let output = ''; // Collect output for potential debugging

        // Set up timeout - 3 minutes max for installation
        const INSTALL_TIMEOUT_MS = 180000; // 3 minutes
        const installTimeout = setTimeout(() => {
          if (!processExited) {
            console.error('SurgeManager: Installation timed out after 3 minutes');
            install.kill('SIGTERM');

            this.updateStatus({
              installing: false,
              error: 'Installation timed out after 3 minutes. The installer may have been waiting for a password dialog. Please try again.'
            });

            // Send timeout error to renderer
            if (this.mainWindow && !this.mainWindow.isDestroyed()) {
              this.mainWindow.webContents.send('surge-install-progress', {
                message: 'ERROR: Installation timed out. Please try again.',
                error: true
              });
            }

            trackSurgeInstall(false, 'timeout');
            resolve(false);
          }
        }, INSTALL_TIMEOUT_MS);

        install.stdout.on('data', (data) => {
          output += data.toString();
          console.log('Install:', data.toString());

          // Send progress to renderer
          if (this.mainWindow && !this.mainWindow.isDestroyed()) {
            this.mainWindow.webContents.send('surge-install-progress', {
              message: data.toString().trim()
            });
          }
        });

        install.stderr.on('data', (data) => {
          const stderrMsg = data.toString().trim();

          // curl sends progress bar to stderr - extract percentage and show as progress
          // Progress bar looks like: "######## 50.0%" or just "  50.0%"
          const percentMatch = stderrMsg.match(/(\d+\.?\d*)%/);

          if (percentMatch || stderrMsg.includes('#')) {
            // This is curl progress - send as progress update
            const percent = percentMatch ? percentMatch[1] : null;
            if (percent && this.mainWindow && !this.mainWindow.isDestroyed()) {
              this.mainWindow.webContents.send('surge-install-progress', {
                message: `Downloading... ${Math.round(parseFloat(percent))}%`
              });
            }
          } else if (stderrMsg) {
            console.error('Install stderr:', stderrMsg);

            // Only send actual error messages to renderer
            const isActualError = stderrMsg.toLowerCase().includes('error') ||
                                  stderrMsg.toLowerCase().includes('failed') ||
                                  stderrMsg.toLowerCase().includes('denied') ||
                                  stderrMsg.toLowerCase().includes('permission');

            if (isActualError && this.mainWindow && !this.mainWindow.isDestroyed()) {
              this.mainWindow.webContents.send('surge-install-progress', {
                message: `ERROR: ${stderrMsg}`,
                error: true
              });
            }
          }
        });

        install.on('error', (err) => {
          console.error('SurgeManager: Spawn error:', err);
          processExited = true;
          clearTimeout(installTimeout);

          this.updateStatus({
            installing: false,
            error: `Failed to start installer: ${err.message}`
          });

          trackSurgeInstall(false, `spawn_error: ${err.message}`);
          resolve(false);
        });

        install.on('close', async (code) => {
          processExited = true;
          clearTimeout(installTimeout);

          if (code === 0) {
            // Installation successful
            this.updateStatus({ installing: false });

            // Check installation immediately
            await this.checkInstallation();

            // The engine's plugin list predates this install — rescan and
            // wait for confirmation so the success dialog tells the truth.
            const engineReady = await this.ensureEngineLoadable();

            // Show success dialog (skip in automated mode)
            if (process.env.AUTO_COMPLETE_WIZARD !== 'true') {
              dialog.showMessageBox(this.mainWindow!, {
                type: 'info',
                title: 'Installation Complete',
                message: 'Surge XT installed successfully!',
                detail: engineReady
                  ? 'Surge XT is now available to the audio engine.'
                  : `Restart ${APP_DISPLAY_NAME} to finish making Surge XT available to the audio engine.`,
                buttons: ['OK']
              });
            } else {
              console.log(`[SurgeManager] AUTO_COMPLETE_WIZARD — Surge XT installed successfully (engineReady=${engineReady})`);
            }

            trackSurgeInstall(true);
            resolve(true);
          } else {
            // Installation failed
            const errorMsg = code === null
              ? 'Installation was cancelled or terminated'
              : `Installation failed with code ${code}`;

            this.updateStatus({
              installing: false,
              error: errorMsg
            });

            if (process.env.AUTO_COMPLETE_WIZARD !== 'true') {
              dialog.showErrorBox(
                'Installation Failed',
                'Failed to install Surge XT. Please check the console for details.'
              );
            } else {
              console.error('[SurgeManager] AUTO_COMPLETE_WIZARD — Surge XT installation failed:', errorMsg);
            }

            trackSurgeInstall(false, code === null ? 'terminated' : `exit_code_${code}`);
            resolve(false);
          }
        });
      });

    } catch (error: any) {
      console.error('Install error:', error);
      const errorMessage = error.message || 'Unknown error';
      this.updateStatus({
        installing: false,
        error: errorMessage
      });

      if (process.env.AUTO_COMPLETE_WIZARD !== 'true') {
        dialog.showErrorBox('Installation Error', errorMessage);
      }
      trackSurgeInstall(false, errorMessage);
      return false;
    }
  }
  
  /**
   * Get current status
   */
  getStatus(): SurgeStatus {
    return { ...this.status };
  }

  /** In-process status listeners (PluginHost onSurgeXtStatus rides these). */
  private statusListeners = new Set<(status: SurgeStatus) => void>();

  /**
   * Subscribe to status changes in-process (main). The renderer path stays
   * the existing 'surge-status-update' webContents broadcast; this registry
   * is what lets PluginHostImpl expose `onSurgeXtStatus` without polling.
   */
  onStatusChange(listener: (status: SurgeStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  /**
   * Update status and notify renderer
   */
  private updateStatus(update: Partial<SurgeStatus>) {
    const before = this.status;
    this.status = { ...this.status, ...update };
    // S-221 (D-094): only a real change is announced (log, listeners, renderer, MCP). The transient
    // `checking` flag of a synchronous disk check moves nothing. An explicit status request still
    // gets its reply (the 'check-surge-status' handler sends the status itself).
    if (sameSurgeStatus(before, this.status)) return;
    console.log(
      `SurgeManager: status installed=${this.status.installed} loadable=${this.status.loadable} installing=${this.status.installing}` +
        (this.status.error ? ` error=${this.status.error}` : '')
    );

    for (const listener of this.statusListeners) {
      try {
        listener(this.getStatus());
      } catch (error) {
        console.error('SurgeManager: status listener threw:', error);
      }
    }
    
    try {
      if (this.mainWindow && !this.mainWindow.isDestroyed()) {
        this.mainWindow.webContents.send('surge-status-update', this.status);
      } else {
        console.log('SurgeManager: MainWindow not available');
      }
    } catch (error) {
      console.error('SurgeManager: Error sending status update:', error);
      // Don't rethrow - just log the error
    }
  }
  
  /**
   * Clean up resources
   */
  destroy() {
    this.stopPolling();
    this.mainWindow = null;
  }
}

// Singleton instance - lazy initialization to avoid side effects at import time
// This is important for the single-instance lock to work correctly
let _surgeManager: SurgeManager | null = null;

export function getSurgeManager(): SurgeManager {
  if (!_surgeManager) {
    _surgeManager = new SurgeManager();
  }
  return _surgeManager;
}

// For backward compatibility - but prefer getSurgeManager() for lazy init
export const surgeManager = {
  get instance() { return getSurgeManager(); },
  init: (...args: Parameters<SurgeManager['init']>) => getSurgeManager().init(...args),
  getStatus: () => getSurgeManager().getStatus(),
  checkInstallation: () => getSurgeManager().checkInstallation(),
  installSurge: () => getSurgeManager().installSurge(),
  rescanForSynths: () => getSurgeManager().rescanForSynths(),
  destroy: () => getSurgeManager().destroy(),
};
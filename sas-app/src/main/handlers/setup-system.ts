import { ipcMain, dialog, shell } from 'electron';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { surgeManager } from '../surge-manager';
import { isWebAddress } from '../../shared/web-address';
import { trackSurgeCheck, trackPresetsInstall } from '../services/analytics';
import { BUILT_IN_SYNTH_LIBRARY } from '../../shared/constants/built-in-synth';

/**
 * Environment / setup IPC handlers: directory dialog, open-external, the system's
 * sound settings, Surge XT install checks, legacy-engine-preset + audio-tool
 * installers, and the bundled-deps installer. These touch the host environment but hold no engine-load state.
 *
 * Extracted verbatim from setup-handlers.ts (god-file split W8). Relative import
 * paths bumped one level for the new handlers/ depth.
 */
export function registerSetupSystemHandlers(): void {
  // Dialog to select directory
  ipcMain.handle('dialog:select-directory', async (event, options) => {
    const result = await dialog.showOpenDialog({
      properties: ['openDirectory'],
      title: options.title || 'Select Directory',
      buttonLabel: options.buttonLabel || 'Select'
    });

    if (result.canceled) {
      return null;
    }

    return result.filePaths[0];
  });

  // Open external URL
  ipcMain.handle('open:external', async (event, url: string) => {
    try {
      // For macOS System Preferences/Settings URLs, use the open command directly
      // as Electron's shell.openExternal may have issues with custom URL schemes
      if (url.startsWith('x-apple.systempreferences:')) {
        if (!/^x-apple\.systempreferences:com\.apple\.[A-Za-z0-9._?-]+$/.test(url)) {
          throw new Error('Only allowed System Settings panes can be opened.');
        }
        await promisify(execFile)('/usr/bin/open', [url]);
      } else {
        if (!isWebAddress(url)) throw new Error('Only a web address can be opened.');
        await shell.openExternal(url);
      }
    } catch (err) {
      console.error('[setup-handlers] Error opening external URL:', url, err);
      throw err;
    }
  });

  // Check Surge XT installation
  // IMPORTANT: We require VST3 specifically because our RFXChain presets are built for VST3.
  // CLAP/AU versions won't load these preset chains.
  // E12: the system's sound settings (Settings → Audio's "Change device" button), per OS (services/sound-settings.ts).
  ipcMain.handle('system:openSoundSettings', async () => {
    const { openSoundSettings } = await import('../services/sound-settings');
    return openSoundSettings();
  });

  // Whether assistants reach this copy of the app on the tool port (services/tool-port.ts).
  ipcMain.handle('setup:tool-port-status', async () => {
    const { toolPortStatus } = await import('../services/tool-port');
    return toolPortStatus();
  });

  ipcMain.handle('setup:check-surge-xt', async () => {
    const { isSimulacrumDesktopLibraryInstalled } = await import('../../music-engine/services/simulacrum-preset-service');
    const builtInDefault = isSimulacrumDesktopLibraryInstalled();
    try {
      // Use SurgeManager which properly checks for VST3 binary (not just folder)
      const surgeStatus = await surgeManager.checkInstallation();

      if (surgeStatus.installed) {
        trackSurgeCheck(true);
        // Find VST3 installation for path info
        const vst3Install = surgeStatus.installations?.find(i => i.type === 'vst3');
        return {
          installed: true,
          ...(builtInDefault ? { builtInDefault: true } : {}),
          ...(process.platform === 'linux' ? { loadable: surgeStatus.loadable === true } : {}),
          installing: surgeStatus.installing,
          path: vst3Install?.path,
          format: 'VST3'
        };
      } else {
        trackSurgeCheck(false);
        // Include info about other formats found (for user info)
        const otherFormats = surgeStatus.installations?.map(i => i.type).join(', ');
        return {
          installed: false,
          ...(builtInDefault ? { builtInDefault: true } : {}),
          ...(process.platform === 'linux' ? { loadable: false } : {}),
          installing: surgeStatus.installing,
          otherFormatsFound: otherFormats || undefined
        };
      }
    } catch (error) {
      trackSurgeCheck(false);
      return {
        installed: false,
        ...(builtInDefault ? { builtInDefault: true } : {}),
        installing: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });

  // #613: Rescan (the synth pool's notice): check for Surge XT again; when loadable, refresh the plugin list and refill
  // the synth track pool without a restart. Headless twin: the synth_engine_rescan tool.
  ipcMain.handle('setup:rescan-surge-xt', async () => {
    try {
      const r = await surgeManager.rescanForSynths();
      // #613 rework: the Rescan button answers at once, in the words for what it found (not after another wait)
      const { showToast } = await import('../toast-helper');
      const { surgeNoticeFor, SURGE_POOL_TOAST_KEY } = await import('../services/track-pool-service');
      if (r.ready) {
        showToast({ type: 'success', title: 'Surge XT is ready', message: 'Songs made with it play again.', key: SURGE_POOL_TOAST_KEY });
      } else {
        const notice = surgeNoticeFor(r.installed);
        showToast({ type: 'warning', title: notice.title, message: notice.message, duration: 0, ...(r.installed ? { action: { label: 'Rescan', id: 'surge-rescan' } } : {}), key: SURGE_POOL_TOAST_KEY });
      }
      return { success: true, ...r };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // Install Surge XT (opens download page)
  ipcMain.handle('setup:install-surge-xt', async () => {
    try {
      await shell.openExternal('https://surge-synthesizer.github.io/');
      return { success: true };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // Check built-in Simulacrum (or legacy engine) Presets installation status
  ipcMain.handle('setup:check-presets', async () => {
    try {
      const { isSimulacrumDesktopLibraryInstalled, resolveDefaultSimulacrumLibraryPath } = await import('../../music-engine/services/simulacrum-preset-service');
      if (isSimulacrumDesktopLibraryInstalled()) {
        return {
          installed: true,
          version: BUILT_IN_SYNTH_LIBRARY,
          path: resolveDefaultSimulacrumLibraryPath(),
        };
      }
      const { EnginePresetInstallerService } = await import('../services/engine-preset-installer');
      const status = EnginePresetInstallerService.getInstallationStatus();
      return {
        installed: status.installed,
        version: status.version,
        path: status.installPath,
        lastInstallDate: status.lastInstallDate
      };
    } catch (error) {
      return {
        installed: false,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  });

  ipcMain.handle('setup:check-stem-model', async () => {
    const { StemSplitterInstallerService } = await import('../services/stem-splitter-installer');
    return StemSplitterInstallerService.checkModel();
  });

  ipcMain.handle('setup:install-stem-model', async () => {
    const { StemSplitterInstallerService } = await import('../services/stem-splitter-installer');
    const status = await StemSplitterInstallerService.installModel();
    if (status.state === 'ready' && status.source === 'installed') {
      const { broadcastMutation } = await import('../services/mutation-broadcaster');
      broadcastMutation('tool-executed', { action: 'setup:install-stem-model', success: true });
    }
    return status;
  });

  ipcMain.handle('setup:cancel-stem-model-install', async () => {
    const { StemSplitterInstallerService } = await import('../services/stem-splitter-installer');
    return StemSplitterInstallerService.cancelModelInstall();
  });

  // Check audio tool installation status
  ipcMain.handle('setup:check-audio-tool', async () => {
    try {
      const { AudioToolInstallerService } = await import('../services/audio-tool-installer');
      const status = AudioToolInstallerService.getInstallationStatus();

      // If binary exists, ping to verify it works (regardless of store entry)
      if (status.binaryExists) {
        const pingResult = await AudioToolInstallerService.ping();
        return {
          installed: pingResult.ok,
          version: pingResult.version || status.version,
          path: status.binaryPath,
          architecture: status.architecture || (process.arch === 'arm64' ? 'arm64' : 'x64'),
          error: pingResult.error
        };
      }

      return {
        installed: false,
        version: null,
        path: status.binaryPath,
        architecture: null,
        error: 'Audio tool not installed'
      };
    } catch (error) {
      return {
        installed: false,
        version: null,
        path: null,
        architecture: null,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  });

  // Install audio tool binary
  ipcMain.handle('setup:install-audio-tool', async () => {
    try {
      const { AudioToolInstallerService } = await import('../services/audio-tool-installer');
      await AudioToolInstallerService.install();
      return { success: true, error: '' };
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      return { success: false, error: errorMsg };
    }
  });

  // Force reinstall audio tool (clears existing installation first)
  ipcMain.handle('setup:reinstall-audio-tool', async () => {
    try {
      const { AudioToolInstallerService } = await import('../services/audio-tool-installer');
      await AudioToolInstallerService.forceReinstall();
      return { success: true, error: '' };
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      return { success: false, error: errorMsg };
    }
  });

  // Install all bundled dependencies (Presets + Audio Tool)
  ipcMain.handle('setup:install-bundled-deps', async () => {
    console.log('[Setup] Starting bundled deps installation...');

    const results: {
      luasocket: { success: boolean; error: string };
      bridge: { success: boolean; error: string };
      presets: { success: boolean; error: string };
      audioTool: { success: boolean; error: string };
    } = {
      // LuaSocket and bridge no longer needed with the legacy engine - mark as success
      luasocket: { success: true, error: '' },
      bridge: { success: true, error: '' },
      presets: { success: false, error: '' },
      audioTool: { success: false, error: '' }
    };

    try {
      // Install the engine presets (SurgeXT .fxp-style presets)
      console.log('[Setup] Installing engine presets...');
      const { installPresetsAndNotify } = await import('../services/presets-status-events');
      const outcome = await installPresetsAndNotify();
      results.presets = { success: true, error: '' };
      trackPresetsInstall(true);
      console.log('[Setup] Engine preset installation outcome:', outcome);
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      console.error('[Setup] Engine presets installation failed:', errorMsg);
      results.presets = { success: false, error: errorMsg || 'Unknown Presets error' };
      trackPresetsInstall(false, errorMsg);
    }

    try {
      // Install Audio Tool (C++ replacement for audio tool)
      console.log('[Setup] Installing Audio Tool...');
      const { AudioToolInstallerService } = await import('../services/audio-tool-installer');
      await AudioToolInstallerService.install();
      results.audioTool = { success: true, error: '' };
      console.log('[Setup] Audio Tool installed successfully');
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      console.error('[Setup] Audio Tool installation failed:', errorMsg);
      results.audioTool = { success: false, error: errorMsg || 'Unknown Audio Tool error' };
    }

    const allSuccess = results.presets.success && results.audioTool.success;
    console.log('[Setup] Bundled deps installation complete. Success:', allSuccess, 'Results:', results);

    return {
      success: allSuccess,
      results
    };
  });
}

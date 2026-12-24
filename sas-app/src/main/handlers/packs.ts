import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';
import { ipcMain } from 'electron';
import { userIntentHandler } from '../services/user-intent';

/**
 * Sample-pack + versioned-pack download IPC handlers.
 *
 * - `sample-pack:*` — the original sample-pack download flow
 *   (SamplePackDownloadService), incl. self-healing install-flag reconciliation.
 * - `pack:*` — the generic versioned-pack flow for drums + instruments
 *   (PackDownloadService), incl. post-install sample-library prune-sync.
 *
 * Extracted verbatim from setup-handlers.ts (god-file split W8). All services
 * are loaded lazily via dynamic import inside each handler, exactly as before.
 */
export function registerPackHandlers(): void {
  // ============================================
  // Sample Pack Download Handlers
  // ============================================

  // Get available sample packs
  ipcMain.handle('sample-pack:get-available-packs', async () => {
    try {
      const { SamplePackDownloadService } = await import('../services/sample-pack-download-service');
      const packs = SamplePackDownloadService.getAvailablePacks();
      return packs;
    } catch (error) {
      console.error('[IPC] Failed to get available packs:', error);
      return [];
    }
  });

  // Check if a pack is installed
  ipcMain.handle('sample-pack:is-pack-installed', async (_event, packId: string) => {
    try {
      const { SamplePackDownloadService } = await import('../services/sample-pack-download-service');
      return SamplePackDownloadService.isPackInstalled(packId);
    } catch (error) {
      console.error('[IPC] Failed to check pack installation:', error);
      return false;
    }
  });

  // Deep installation check: verifies flag AND actual DB sample count
  ipcMain.handle('sample-pack:check-installation', async (_event, packId: string) => {
    try {
      const { SamplePackDownloadService } = await import('../services/sample-pack-download-service');
      const { getSampleLibraryService } = await import('../services/sample-library-service');

      const flagInstalled = SamplePackDownloadService.isPackInstalled(packId);
      const sampleLibrary = getSampleLibraryService();
      const dbSampleCount = sampleLibrary.getAllSamples().length;

      // Forward self-healing: flag says installed but DB is empty → clear the stale flag
      if (flagInstalled && dbSampleCount === 0) {
        console.warn(`[IPC] sample-pack:check-installation - flag set but DB empty for ${packId}, clearing stale flag`);
        SamplePackDownloadService.clearInstallation(packId);
        return { flagInstalled: false, dbSampleCount, installed: false };
      }

      // Reverse self-healing: DB has samples but flag is missing (interrupted install)
      if (!flagInstalled && dbSampleCount > 0) {
        console.warn(`[IPC] sample-pack:check-installation - DB has ${dbSampleCount} samples but flag missing for ${packId}, restoring flag`);
        SamplePackDownloadService.markAsInstalled(packId, dbSampleCount);
        return { flagInstalled: true, dbSampleCount, installed: true };
      }

      return {
        flagInstalled,
        dbSampleCount,
        installed: flagInstalled && dbSampleCount > 0,
      };
    } catch (error) {
      // The library was the retired music DB's (D-672): the same answer (and no self-heal of the flag), without the
      // error line at boot.
      if (!(error instanceof LegacyDatabaseRetiredError)) console.error('[IPC] Failed to check installation:', error);
      return { flagInstalled: false, dbSampleCount: 0, installed: false };
    }
  });

  // Get pack installation info
  ipcMain.handle('sample-pack:get-pack-install-info', async (_event, packId: string) => {
    try {
      const { SamplePackDownloadService } = await import('../services/sample-pack-download-service');
      return SamplePackDownloadService.getPackInstallInfo(packId);
    } catch (error) {
      console.error('[IPC] Failed to get pack install info:', error);
      return null;
    }
  });

  // Get current download status
  ipcMain.handle('sample-pack:get-status', async () => {
    try {
      const { SamplePackDownloadService } = await import('../services/sample-pack-download-service');
      return SamplePackDownloadService.getStatus();
    } catch (error) {
      console.error('[IPC] Failed to get sample pack status:', error);
      return { status: 'error' as const, progress: 0, message: 'Failed to get status', error: String(error) };
    }
  });

  // Start downloading a sample pack
  ipcMain.handle('sample-pack:start-download', userIntentHandler('sample-pack:start-download', async (_event, packId: string) => {
    try {
      const { SamplePackDownloadService } = await import('../services/sample-pack-download-service');
      const { BrowserWindow } = await import('electron');
      const mainWindow = BrowserWindow.getAllWindows()[0] || null;
      return await SamplePackDownloadService.startDownload(packId, mainWindow);
    } catch (error) {
      console.error('[IPC] Failed to start sample pack download:', error);
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }));

  // Cancel ongoing download
  ipcMain.handle('sample-pack:cancel-download', userIntentHandler('sample-pack:cancel-download', async () => {
    try {
      const { SamplePackDownloadService } = await import('../services/sample-pack-download-service');
      await SamplePackDownloadService.cancelDownload();
      return { success: true };
    } catch (error) {
      console.error('[IPC] Failed to cancel sample pack download:', error);
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }));

  console.log('[Setup] ✓ sample pack download handlers registered');

  // ============================================================================
  // Versioned Pack Download Handlers (drums + instruments)
  // ============================================================================

  ipcMain.handle('pack:get-available', async () => {
    try {
      const { PackDownloadService } = await import('../services/pack-download-service');
      return PackDownloadService.getAvailablePacks();
    } catch (error) {
      console.error('[IPC] pack:get-available failed:', error);
      return [];
    }
  });

  ipcMain.handle('pack:is-current', async (_event, packId: string) => {
    try {
      const { PackDownloadService } = await import('../services/pack-download-service');
      return await PackDownloadService.isCurrent(packId);
    } catch (error) {
      console.error('[IPC] pack:is-current failed:', error);
      return false;
    }
  });

  ipcMain.handle('pack:get-installed-version', async (_event, packId: string) => {
    try {
      const { PackDownloadService } = await import('../services/pack-download-service');
      return await PackDownloadService.getInstalledVersion(packId);
    } catch (error) {
      console.error('[IPC] pack:get-installed-version failed:', error);
      return null;
    }
  });

  ipcMain.handle('pack:get-sample-root', async (_event, packId: string) => {
    try {
      const { PackDownloadService } = await import('../services/pack-download-service');
      const isCurrent = await PackDownloadService.isCurrent(packId);
      if (!isCurrent) return null;
      return PackDownloadService.getSampleRoot(packId);
    } catch (error) {
      console.error('[IPC] pack:get-sample-root failed:', error);
      return null;
    }
  });

  ipcMain.handle('pack:get-status', async (_event, packId: string) => {
    try {
      const { PackDownloadService } = await import('../services/pack-download-service');
      return PackDownloadService.getStatus(packId);
    } catch (error) {
      console.error('[IPC] pack:get-status failed:', error);
      return { packId, status: 'error' as const, progress: 0, message: '', error: String(error) };
    }
  });

  ipcMain.handle('pack:get-installed-info', async (_event, packId: string) => {
    try {
      const { PackDownloadService } = await import('../services/pack-download-service');
      return await PackDownloadService.getInstalledInfo(packId);
    } catch (error) {
      console.error('[IPC] pack:get-installed-info failed:', error);
      return null;
    }
  });

  ipcMain.handle('pack:start-download', userIntentHandler('pack:start-download', async (_event, packId: string, variant?: 'small' | 'large') => {
    try {
      const { PackDownloadService } = await import('../services/pack-download-service');
      const { BrowserWindow } = await import('electron');
      const mainWindow = BrowserWindow.getAllWindows()[0] || null;
      const result = await PackDownloadService.startDownload(packId, mainWindow, variant);
      return result;
    } catch (error) {
      console.error('[IPC] pack:start-download failed:', error);
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }));

  ipcMain.handle('pack:cancel-download', userIntentHandler('pack:cancel-download', async (_event, packId: string) => {
    try {
      const { PackDownloadService } = await import('../services/pack-download-service');
      await PackDownloadService.cancelDownload(packId);
      return { success: true };
    } catch (error) {
      console.error('[IPC] pack:cancel-download failed:', error);
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }));

  console.log('[Setup] ✓ versioned pack download handlers registered');
}

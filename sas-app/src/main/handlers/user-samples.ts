import { ipcMain, dialog, BrowserWindow } from 'electron';
import type {
  UserSampleScanResult,
  UserSampleImportCommit,
  UserSampleImportResult,
  UserSamplePackSummary,
  UserSamplePackUsage,
} from '../../shared/types/user-samples.types';
import { FACTORY_PACK_OF, type UserSampleKind } from '../../shared/constants/user-sample-import';
import { userIntentHandler } from '../services/user-intent';

/**
 * IPC handlers for the user-imported sample library (Local Samples feature).
 *
 * The user imports their OWN sample packs into the drum / instrument plugins,
 * strictly separated from stock content under `<userData>/user-samples/`. These
 * channels drive the app-level import wizard and the Manage Imported Packs UI:
 *
 *   user-samples:scan         folder → ScanResult (review table)
 *   user-samples:commit       reviewed scan → new pack on disk (atomic)
 *   user-samples:list-packs   enumerate imported packs (management UI)
 *   user-samples:remove-pack  delete a pack (whole-pack granularity, v1)
 *
 * Services are lazy-imported so this module stays cheap to load and matches the
 * rest of the handlers/ files. Every handler returns a structured result the
 * renderer can branch on (never throws across IPC).
 */
export function registerUserSampleHandlers(): void {
  // Scan a source folder: group files, suggest roles, report skips.
  ipcMain.handle(
    'user-samples:scan',
    async (_event, sourcePath: string, kind: UserSampleKind): Promise<{ success: boolean; result?: UserSampleScanResult; error?: string }> => {
      try {
        const { UserSampleImportService } = await import('../services/user-sample-import-service');
        const result = await UserSampleImportService.scanSource(sourcePath, kind);
        return { success: true, result };
      } catch (error) {
        console.error('[IPC] user-samples:scan failed:', error);
        return { success: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
  );

  // Commit a reviewed scan into a new pack.
  ipcMain.handle(
    'user-samples:commit',
    userIntentHandler('user-samples:commit', async (_event, commit: UserSampleImportCommit): Promise<UserSampleImportResult> => {
      try {
        const { UserSampleImportService } = await import('../services/user-sample-import-service');
        return await UserSampleImportService.commitImport(commit);
      } catch (error) {
        console.error('[IPC] user-samples:commit failed:', error);
        return { success: false, error: error instanceof Error ? error.message : String(error) };
      }
    }),
  );

  // List imported packs (optionally filtered by kind).
  ipcMain.handle(
    'user-samples:list-packs',
    async (_event, kind?: UserSampleKind): Promise<{ success: boolean; packs: UserSamplePackSummary[]; error?: string }> => {
      try {
        const { UserSampleLibraryService } = await import('../services/user-sample-library-service');
        const packs = await UserSampleLibraryService.listPacks(kind);
        return { success: true, packs };
      } catch (error) {
        console.error('[IPC] user-samples:list-packs failed:', error);
        return { success: false, packs: [], error: error instanceof Error ? error.message : String(error) };
      }
    },
  );

  // Remove an imported pack (caller runs the usage-confirm UX first).
  ipcMain.handle(
    'user-samples:remove-pack',
    userIntentHandler('user-samples:remove-pack', async (_event, packId: string): Promise<{ success: boolean; error?: string }> => {
      try {
        const { UserSampleLibraryService } = await import('../services/user-sample-library-service');
        return await UserSampleLibraryService.removePack(packId);
      } catch (error) {
        console.error('[IPC] user-samples:remove-pack failed:', error);
        return { success: false, error: error instanceof Error ? error.message : String(error) };
      }
    }),
  );

  // Disable the stock/factory pack for a kind by renaming its install dir to a
  // `<subdir>-backup` sibling, so ONLY the user's imported packs resolve.
  // Reversible (rename the backup folder back); takes effect after an app restart.
  ipcMain.handle(
    'user-samples:disable-factory-pack',
    userIntentHandler('user-samples:disable-factory-pack', async (
      _event,
      kind: UserSampleKind,
    ): Promise<{ success: boolean; movedTo?: string; alreadyDisabled?: boolean; error?: string }> => {
      try {
        const packId = FACTORY_PACK_OF[kind];
        if (!packId) return { success: false, error: `No factory pack of ${kind} can be set aside.` };
        const { PackDownloadService } = await import('../services/pack-download-service');
        return await PackDownloadService.disableStockPack(packId);
      } catch (error) {
        console.error('[IPC] user-samples:disable-factory-pack failed:', error);
        return { success: false, error: error instanceof Error ? error.message : String(error) };
      }
    }),
  );

  // "What breaks if I remove this pack?" — drives the remove-confirm dialog.
  ipcMain.handle(
    'user-samples:check-usage',
    async (_event, packId: string): Promise<{ success: boolean; usage?: UserSamplePackUsage; error?: string }> => {
      try {
        const { UserSampleUsageService } = await import('../services/user-sample-usage-service');
        return { success: true, usage: await UserSampleUsageService.checkUsage(packId) };
      } catch (error) {
        console.error('[IPC] user-samples:check-usage failed:', error);
        return { success: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
  );

  // Back up the whole user-samples/ tree to a zip the user picks.
  ipcMain.handle(
    'user-samples:backup',
    async (
      event,
    ): Promise<{ success: boolean; canceled?: boolean; path?: string; bytes?: number; error?: string }> => {
      try {
        const win = BrowserWindow.fromWebContents(event.sender) ?? undefined;
        const picked = win
          ? await dialog.showSaveDialog(win, {
              title: 'Back Up My Samples',
              defaultPath: 'my-sample-library.zip',
              filters: [{ name: 'Zip archive', extensions: ['zip'] }],
            })
          : await dialog.showSaveDialog({
              title: 'Back Up My Samples',
              defaultPath: 'my-sample-library.zip',
              filters: [{ name: 'Zip archive', extensions: ['zip'] }],
            });
        if (picked.canceled || !picked.filePath) return { success: false, canceled: true };
        const { UserSampleLibraryService } = await import('../services/user-sample-library-service');
        const res = await UserSampleLibraryService.backupToZip(picked.filePath);
        return { ...res, path: res.success ? picked.filePath : undefined };
      } catch (error) {
        console.error('[IPC] user-samples:backup failed:', error);
        return { success: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
  );

  // Restore packs from a backup zip (merge into the live library).
  ipcMain.handle(
    'user-samples:restore',
    userIntentHandler('user-samples:restore', async (
      event,
    ): Promise<{ success: boolean; canceled?: boolean; imported?: number; skipped?: number; error?: string }> => {
      try {
        const win = BrowserWindow.fromWebContents(event.sender) ?? undefined;
        const picked = win
          ? await dialog.showOpenDialog(win, {
              title: 'Restore Samples From Backup',
              properties: ['openFile'],
              filters: [{ name: 'Zip archive', extensions: ['zip'] }],
            })
          : await dialog.showOpenDialog({
              title: 'Restore Samples From Backup',
              properties: ['openFile'],
              filters: [{ name: 'Zip archive', extensions: ['zip'] }],
            });
        if (picked.canceled || picked.filePaths.length === 0) return { success: false, canceled: true };
        const { UserSampleLibraryService } = await import('../services/user-sample-library-service');
        return await UserSampleLibraryService.restoreFromZip(picked.filePaths[0]);
      } catch (error) {
        console.error('[IPC] user-samples:restore failed:', error);
        return { success: false, error: error instanceof Error ? error.message : String(error) };
      }
    }),
  );
}

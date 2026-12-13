import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';
import { ipcMain } from 'electron';
import { projectBindingService } from '../../music-engine/services/project-binding-service';
import { DomainEventBus } from '../services/domain-event-bus';
import { makeDomainEvent } from '../../shared/types/domain-events';
import { userEventOptions, userIntentHandler } from '../services/user-intent';

/**
 * Sample-library + sample-track CRUD IPC handlers.
 *
 * Covers the sample-library:* query/import/sync handlers and the sample-track:*
 * CRUD handlers (create/update/delete/get-for-scene). sample:time-stretch was
 * removed with the timeStretchSample host method (D-686: no renderer or panel
 * caller). NOTE: sample-track:load-to-engine is intentionally NOT
 * here — it delegates to the engine-load closure helper and stays with the
 * coupled engine-load handlers (god-file split W8).
 *
 * Extracted verbatim from setup-handlers.ts; relative import paths bumped one
 * level for the new handlers/ depth.
 */
export function registerSampleLibraryHandlers(): void {
  // Get all samples in the library
  ipcMain.handle('sample-library:get-all', async () => {
    try {
      const { getSampleLibraryService } = await import('../services/sample-library-service');
      const service = getSampleLibraryService();
      const samples = service.getAllSamples();
      return { success: true, samples };
    } catch (error) {
      // The library was the retired music DB's (D-672): the same answer, without the error line at boot.
      if (!(error instanceof LegacyDatabaseRetiredError)) console.error('[IPC] Failed to get all samples:', error);
      return { success: false, error: error instanceof Error ? error.message : String(error), samples: [] };
    }
  });

  // Get filtered samples
  ipcMain.handle('sample-library:get-filtered', async (_event, filter: {
    bpm?: number;
    key?: { tonic: string; mode?: string };
    chords?: string[];
    category?: string;
    searchQuery?: string;
  }) => {
    try {
      const { getSampleLibraryService } = await import('../services/sample-library-service');
      const service = getSampleLibraryService();
      const samples = service.getFilteredSamples(filter);
      return { success: true, samples };
    } catch (error) {
      console.error('[IPC] Failed to get filtered samples:', error);
      return { success: false, error: error instanceof Error ? error.message : String(error), samples: [] };
    }
  });

  // Get sample by ID
  ipcMain.handle('sample-library:get-by-id', async (_event, id: string) => {
    try {
      const { getSampleLibraryService } = await import('../services/sample-library-service');
      const service = getSampleLibraryService();
      const sample = service.getSampleById(id);
      return { success: true, sample };
    } catch (error) {
      console.error('[IPC] Failed to get sample by ID:', error);
      return { success: false, error: error instanceof Error ? error.message : String(error), sample: null };
    }
  });

  // Import samples from directory
  ipcMain.handle('sample-library:import-directory', userIntentHandler('sample-library:import-directory', async (_event, sourcePath: string) => {
    try {
      const { getSampleIngestionService } = await import('../services/sample-ingestion-service');
      const service = getSampleIngestionService();
      const result = await service.importFromDirectory(sourcePath);
      const sampleIds = (result?.samples ?? [])
        .map((s: { id?: string }) => s.id)
        .filter((id: string | undefined): id is string => typeof id === 'string');
      if (sampleIds.length > 0) {
        DomainEventBus.getInstance().emit(
          makeDomainEvent('sample:imported', { sampleIds }, userEventOptions())
        );
      }
      return result;
    } catch (error) {
      console.error('[IPC] Failed to import samples:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
        imported: 0,
        skipped: 0,
        errors: [],
        samples: []
      };
    }
  }));

  // Sync library with filesystem
  ipcMain.handle('sample-library:sync', userIntentHandler('sample-library:sync', async () => {
    try {
      const { getSampleIngestionService } = await import('../services/sample-ingestion-service');
      const service = getSampleIngestionService();
      // Manual sync = full reconcile: also re-index user audio files found on
      // disk with no DB row (automatic syncs are prune-only).
      const result = await service.syncLibraryWithFilesystem({ reindexOrphanFiles: true });
      return result;
    } catch (error) {
      console.error('[IPC] Failed to sync sample library:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
        missing: 0,
        orphaned: 0,
        reindexed: 0,
        errors: []
      };
    }
  }));

  // Get library statistics
  ipcMain.handle('sample-library:get-stats', async () => {
    try {
      const { getSampleIngestionService } = await import('../services/sample-ingestion-service');
      const service = getSampleIngestionService();
      const stats = service.getLibraryStats();
      return { success: true, stats };
    } catch (error) {
      console.error('[IPC] Failed to get library stats:', error);
      return { success: false, error: error instanceof Error ? error.message : String(error), stats: null };
    }
  });





  // Get sample tracks for a scene
  ipcMain.handle('sample-track:get-for-scene', async (_event, sceneId: string) => {
    try {
      const project = projectBindingService.getCurrentProject();
      if (!project) {
        return { success: false, error: 'No project bound', tracks: [] };
      }
      const { getSampleLibraryService } = await import('../services/sample-library-service');
      const service = getSampleLibraryService();
      const tracks = service.getSampleTracksForScene(sceneId, project.id);
      return { success: true, tracks };
    } catch (error) {
      console.error('[IPC] Failed to get sample tracks for scene:', error);
      return { success: false, error: error instanceof Error ? error.message : String(error), tracks: [] };
    }
  });

  console.log('[Setup] ✓ sample-library handlers registered');
}

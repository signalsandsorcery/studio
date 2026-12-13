import { ipcMain } from 'electron';

/**
 * audio-track:* IPC handlers (Migration 009): persistence (get-by-project). The engine-facing add / delete channels
 * had no renderer, tool or CLI caller and are gone (#591).
 *
 * NOTE: audio-track:load-to-engine is intentionally NOT here — it owns its own
 * loading flag and stays with the coupled engine-load handlers (god-file split W8).
 *
 * Extracted verbatim from setup-handlers.ts; relative import paths bumped one
 * level for the new handlers/ depth.
 */
export function registerAudioTrackHandlers(): void {
  // Handler for getting audio tracks by project
  ipcMain.handle('audio-track:get-by-project', async () => {
    // S-591C: no legacy project is ever bound (the legacy binding store is retired, D-672): getAudioTracksForProject()
    // answered [] without a read (a core project included: this channel has no core fork).
    return { success: true, audioTracks: [] };
  });
  console.log('[Setup] ✓ audio-track handlers registered');
}

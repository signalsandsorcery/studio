/**
 * S-638 (D-499 headless parity): three panel host methods on a project of the engine core, joining
 * `core-host-methods.ts`' table (classified `route` in plugin-host-core-classification.ts):
 *
 *   - `exportTrackAudio(trackId)`: the panel's own track bounced as heard (core-scene-export.ts `coreBounceTrack`, the
 *     The legacy engine host's track-bounce.ts recipe), copied to `<userData>/temp/track-exports/` (the legacy slot: a scratch
 *     file of the app, never inside the package), `{path, bpm, durationMs}`;
 *   - `exportTracksAsMidiBundle(options)`: the panel's tracks of the active scene, their notes from the document, one
 *     SMF each in a zip at the path the save dialog names (the legacy dialog and reply shapes);
 *   - `setTrackVolumeAutomation(trackId, points)`: the core's `track.setVolumeAutomation` (C++'s `{time, db}` points)
 *     on the panel's own track, ONE write in the call's write context (one undo step, the panel's actor). On the legacy engine
 *     the lane was session state re-applied by the panel on reopen; on the core it is the document's, so it persists.
 */

import * as fs from 'fs';
import * as path from 'path';
import { PluginError, type ExportMidiBundleOptions, type ExportMidiBundleResult, type ExportTrackAudioResult } from '../../shared/types/plugin-sdk.types';
import { getConsistentUserDataPath } from '../../shared/paths';
import { coreSceneFor } from './core-musical-context';
import { getCurrentCoreProject } from './core-project-state';
import { coreHostingKit, type CoreHostingCall, type CoreHostingHandler } from './core-plugin-hosting';
import { CoreExportError, warningWords } from './core-scene-export';

function assertSameProject(call: CoreHostingCall, what: string): void {
  if (getCurrentCoreProject()?.id !== call.projectRef) {
    throw new PluginError('NO_PROJECT', `The project changed while ${what} waited; nothing was written`, { reason: 'PROJECT_CHANGED_WHILE_WAITING', retryable: false });
  }
}

/** The panel's result has no place for what the render named, so the musician is told in a toast. */
async function tellRenderWarnings(title: string, warnings: readonly string[] | undefined): Promise<void> {
  if (!warnings || warnings.length === 0) return;
  const { toast } = await import('../toast-helper');
  toast.warning(title, warningWords(warnings), 12_000);
}

function exportError(what: string, err: unknown): PluginError {
  if (err instanceof PluginError) return err;
  const msg = err instanceof Error ? err.message : String(err);
  if (err instanceof CoreExportError && err.code === 'track_not_found') return new PluginError('TRACK_NOT_FOUND', `${what}: ${msg}`);
  if (err instanceof CoreExportError && err.code === 'no_project') return new PluginError('NO_PROJECT', `${what}: ${msg}`);
  return new PluginError('ENGINE_ERROR', `${what}: sceneRenderOnly failed: ${msg}`);
}

const exportTrackAudio: CoreHostingHandler = async (call, [trackId]): Promise<ExportTrackAudioResult> => {
  const { track } = coreHostingKit.ownedTrack(call, trackId);
  const { isTransitionRenderInProgress, yieldBackgroundRender, describeActiveRender, getActiveRenderKind } = await import('./transition-render-lock');
  await yieldBackgroundRender(); // S-115: background work steps aside for the user
  if (isTransitionRenderInProgress()) {
    throw new PluginError('ENGINE_ERROR', `exportTrackAudio: ${describeActiveRender(getActiveRenderKind())} — the export can start once it finishes`, {
      reason: 'TRANSITION_RENDER_IN_PROGRESS',
      retryable: true,
    });
  }
  assertSameProject(call, 'exportTrackAudio');
  const { coreBounceTrack } = await import('./core-scene-export');
  let bounce: Awaited<ReturnType<typeof coreBounceTrack>>;
  try {
    bounce = await coreBounceTrack(track.id);
  } catch (err: unknown) {
    throw exportError('exportTrackAudio', err);
  }
  const exportDir = path.join(getConsistentUserDataPath(), 'temp', 'track-exports');
  if (!fs.existsSync(exportDir)) fs.mkdirSync(exportDir, { recursive: true });
  const outPath = path.join(exportDir, `${call.pluginId.replace(/[^a-z0-9-]/gi, '_')}-${track.id}-${Date.now()}.wav`);
  fs.copyFileSync(bounce.renderedPath, outPath);
  await tellRenderWarnings('Track exported', bounce.renderWarnings);
  return { path: outPath, bpm: bounce.bpm, durationMs: Math.round(bounce.durationSeconds * 1000) };
};

const exportTracksAsMidiBundle: CoreHostingHandler = async (call, [options]): Promise<ExportMidiBundleResult> => {
  try {
    const doc = coreHostingKit.docOrThrow();
    const scene = coreSceneFor(doc, call.activeSceneId);
    const tracks = scene ? scene.tracks.filter((t) => coreHostingKit.ownerOf(t) === call.pluginId) : [];
    if (!scene || tracks.length === 0) return { success: false, error: 'No tracks to export in the active scene' };
    const { coreMidiBundleTracks, writeMidiBundleZip } = await import('./core-scene-export');
    const bpm = doc.project.tempo;
    const bundle = await coreMidiBundleTracks(tracks, scene, bpm);
    if (bundle.tracks.length === 0) return { success: false, error: 'No tracks contain MIDI data to export' };
    const opts = typeof options === 'object' && options !== null ? (options as ExportMidiBundleOptions) : undefined;
    const { dialog, BrowserWindow } = await import('electron');
    const mainWindow = BrowserWindow.getAllWindows()[0];
    const defaultBase = (typeof opts?.defaultName === 'string' ? opts.defaultName : 'midi-tracks').replace(/[<>:"/\\|?*]/g, '_');
    const dialogOptions: Electron.SaveDialogOptions = { title: 'Export MIDI Tracks', defaultPath: `${defaultBase}.zip`, filters: [{ name: 'ZIP Archive', extensions: ['zip'] }] };
    const saveResult = mainWindow ? await dialog.showSaveDialog(mainWindow, dialogOptions) : await dialog.showSaveDialog(dialogOptions);
    if (saveResult.canceled || !saveResult.filePath) return { success: false, canceled: true };
    assertSameProject(call, 'exportTracksAsMidiBundle');
    await writeMidiBundleZip(saveResult.filePath, bundle.tracks, bpm, `${scene.meter.num}/${scene.meter.den}`);
    console.log(`[CoreExport:${call.pluginId}] Exported ${bundle.tracks.length} MIDI tracks (skipped ${bundle.skippedCount}) to ${saveResult.filePath}`);
    return { success: true, filePath: saveResult.filePath, trackCount: bundle.tracks.length, skippedCount: bundle.skippedCount };
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error(`[CoreExport:${call.pluginId}] exportTracksAsMidiBundle failed:`, error);
    return { success: false, error: msg };
  }
};

function pointsArg(v: unknown): Array<{ time: number; db: number }> {
  if (!Array.isArray(v)) throw new PluginError('VALIDATION_ERROR', 'setTrackVolumeAutomation: points must be an array of {time, db}', { reason: 'INVALID_POINTS' });
  return v.map((p, i) => {
    const time = typeof p === 'object' && p !== null ? (p as { time?: unknown }).time : undefined;
    const db = typeof p === 'object' && p !== null ? (p as { db?: unknown }).db : undefined;
    if (typeof time !== 'number' || !Number.isFinite(time) || typeof db !== 'number' || !Number.isFinite(db)) {
      throw new PluginError('VALIDATION_ERROR', `setTrackVolumeAutomation: point ${i} must be {time: seconds, db: number}`, { reason: 'INVALID_POINTS' });
    }
    return { time, db };
  });
}

const setTrackVolumeAutomation: CoreHostingHandler = async (call, args) => {
  const [trackId, rawPoints] = args;
  const { track } = coreHostingKit.ownedTrack(call, trackId);
  const points = pointsArg(rawPoints);
  await coreHostingKit.hostingWrite(call, 'setTrackVolumeAutomation', args, async () => {
    const r = await coreHostingKit.facade(call, 'track.setVolumeAutomation', { trackId: track.id, points }, false);
    if (!r.ok) throw coreHostingKit.coreFailure('setTrackVolumeAutomation', r);
    // C++'s `{success: false}`: the track was not found (nothing changed)
    if (typeof r.data === 'object' && r.data !== null && (r.data as { success?: unknown }).success === false) {
      throw new PluginError('ENGINE_ERROR', 'Failed to set track volume automation: the new engine did not find the track');
    }
  });
};

export const CORE_EXPORT_HOST_HANDLERS: Readonly<Record<string, CoreHostingHandler>> = {
  exportTrackAudio,
  exportTracksAsMidiBundle,
  setTrackVolumeAutomation,
};

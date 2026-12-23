// Puts a song read from a .sasplay file into browser storage: its scenes, and its tracks with what their panels keep.
// Reading the file is shared with the other hosts: shared/sasplay/reader.ts.

import { isSafeKey, type BrowserSceneRecord, type ParsedSasplayProject } from '../../shared/sasplay/reader';
import type { BrowserPluginStateStore, BrowserPluginTrack } from './browserPluginState';
import { rowValues } from './browserSasplayRows';
import { saveProjectState, type BrowserProjectState, type StorageLike } from './browserProjectPersistence';

export * from '../../shared/sasplay/reader';

export function restoreSasplayProject(
  project: ParsedSasplayProject,
  opts: {
    storage?: StorageLike;
    pluginStore?: BrowserPluginStateStore;
  } = {},
): { success: boolean; error?: string; scenesRestored: number; tracksRestored: number } {
  const scenesMap: Record<string, BrowserSceneRecord> = Object.create(null);
  for (const scene of project.scenes) {
    if (isSafeKey(scene.id)) {
      scenesMap[scene.id] = { ...scene };
    }
  }
  const state: BrowserProjectState = {
    projectId: project.projectId,
    bpm: project.bpm,
    beatsPerBar: project.beatsPerBar,
    activeSceneId: project.activeSceneId,
    scenes: scenesMap,
    ...(project.arrangement ? { arrangement: project.arrangement } : {}),
    updatedAt: new Date().toISOString(),
  };

  // Stage all rows and clips as one replacement. Appending individual tracks
  // leaks the previous project's notes when scene or track IDs coincide.
  const store = opts.pluginStore;
  const previous = store?.snapshot();
  if (store) {
    const tracks: BrowserPluginTrack[] = [];
    const kv: Record<string, unknown> = Object.create(null);
    for (const { midiClip, rowOrder: _place, voice: _voice, fade: _fade, crossfade: _crossfade, ...track } of project.tracks) {
      tracks.push({
        ...track, dbId: track.id, altGroupId: track.altGroupId ?? null, altGroupOrder: track.altGroupOrder ?? null,
        createdAt: state.updatedAt, updatedAt: state.updatedAt,
      });
      if (midiClip) kv[store.kvKey(track.pluginId, track.sceneId, `track:${track.id}:midi`)] = midiClip;
    }
    Object.assign(kv, rowValues(project.tracks, (...key) => store.kvKey(...key)));
    const applied = store.replaceSnapshot({ tracks, kv }, project.projectId);
    if (!applied.success) {
      return { success: false, error: applied.error, scenesRestored: 0, tracksRestored: 0 };
    }
  }
  const saved = saveProjectState(state, opts.storage);
  if (!saved.success) {
    if (store && previous && !store.replaceSnapshot(previous).success) {
      return { success: false, error: 'Import failed and could not restore tracks', scenesRestored: 0, tracksRestored: 0 };
    }
    return { success: false, error: saved.error, scenesRestored: 0, tracksRestored: 0 };
  }

  return {
    success: true,
    scenesRestored: project.scenes.length,
    tracksRestored: store ? project.tracks.length : 0,
  };
}

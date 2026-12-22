import { describe, it, expect, beforeEach } from '@jest/globals';
import {
  createSceneInBrowser,
  deleteScene,
  duplicateScene,
  loadProjectState,
  saveSceneChordProgression,
  setSceneName,
  type StorageLike,
} from '../browserProjectPersistence';
import { BrowserPluginStateStore } from '../browserPluginState';

function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
  };
}

describe('Browser mode Scene CRUD edge cases', () => {
  let storage: StorageLike;
  let pluginStore: BrowserPluginStateStore;

  beforeEach(() => {
    storage = createMemoryStorage();
    pluginStore = new BrowserPluginStateStore();
  });

  it('refuses deleting the last remaining scene', () => {
    const seeded = createSceneInBrowser('browser-default', 'Scene 1', '#3B82F6', storage);
    const sid = seeded.sceneId!;

    const res = deleteScene('browser-default', sid, storage);
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/last remaining scene/i);

    const state = loadProjectState('browser-default', storage);
    expect(Object.keys(state.scenes)).toEqual([sid]);
    expect(state.activeSceneId).toBe(sid);
  });

  it('sanitizes control chars, preserves name on empty/whitespace, and clamps long names to 80 chars', () => {
    const seeded = createSceneInBrowser('browser-default', 'Scene 1', '#3B82F6', storage);
    const sid = seeded.sceneId!;

    setSceneName('browser-default', sid, '   \n\t  ', storage);
    expect(loadProjectState('browser-default', storage).scenes[sid]?.name).toBe('Scene 1');

    setSceneName('browser-default', sid, 'Drop\x00\x1f <Hook>', storage);
    expect(loadProjectState('browser-default', storage).scenes[sid]?.name).toBe('Drop <Hook>');

    const longName = 'A'.repeat(120);
    setSceneName('browser-default', sid, longName, storage);
    expect(loadProjectState('browser-default', storage).scenes[sid]?.name).toHaveLength(80);
  });

  it('clones canonical C:min chords (non-aliased) and MIDI tracks on duplicateScene', () => {
    const seeded = createSceneInBrowser('browser-default', 'Drop', '#3B82F6', storage);
    const sid = seeded.sceneId!;
    saveSceneChordProgression(
      'browser-default',
      sid,
      { key: { tonic: 'C', mode: 'minor' }, chords: ['C:min', 'Ab:maj', 'Eb:maj', 'Bb:maj'] },
      storage,
    );
    const t1 = pluginStore.addTrack('@signalsandsorcery/drum-generator', { name: 'Kit' }, sid);
    const t2 = pluginStore.addTrack('@signalsandsorcery/bass-generator', { name: 'Sub' }, sid);

    const dup = duplicateScene('browser-default', sid, undefined, storage);
    expect(dup.success).toBe(true);
    const dupId = dup.sceneId!;
    const clonedTracks = pluginStore.cloneSceneTracks(sid, dupId);
    expect(clonedTracks).toHaveLength(2);
    expect(clonedTracks.map((t) => t.name)).toEqual(['Kit', 'Sub']);
    expect(clonedTracks.map((t) => t.id)).not.toContain(t1.id);
    expect(clonedTracks.map((t) => t.id)).not.toContain(t2.id);

    const state = loadProjectState('browser-default', storage);
    expect(state.scenes[dupId]?.key).toEqual({ tonic: 'C', mode: 'minor' });
    // Preserve the source's one chord per bar and verify every beat in the normalized copy.
    const bars = ['C:min', 'Ab:maj', 'Eb:maj', 'Bb:maj'];
    expect(state.scenes[sid]?.chords).toEqual(bars);
    expect(state.scenes[dupId]?.chords).toEqual(bars.flatMap(chord => [chord, chord, chord, chord]));
    // Non-aliased arrays/objects
    expect(state.scenes[dupId]?.chords).not.toBe(state.scenes[sid]?.chords);
    expect(state.scenes[dupId]?.key).not.toBe(state.scenes[sid]?.key);
  });

  it('copies every value stored under a track, for that track only, without sharing it', () => {
    const drums = '@signalsandsorcery/drum-generator';
    const sid = createSceneInBrowser('browser-default', 'Drop', '#3B82F6', storage).sceneId!;
    const kick = pluginStore.addTrack(drums, { name: 'Kick' }, sid);
    const hat = pluginStore.addTrack(drums, { name: 'Hat' }, sid);
    const notes = { notes: [{ pitch: 36, startBeat: 0, durationBeats: 0.25, velocity: 100 }] };
    pluginStore.save(drums, `track:${kick.id}:midi`, notes, sid);
    pluginStore.save(drums, `track:${kick.id}:prompt`, 'four on the floor', sid);
    pluginStore.save(drums, `track:${kick.id}0:midi`, { notes: [] }, sid);

    const dupId = duplicateScene('browser-default', sid, undefined, storage).sceneId!;
    const [kickCopy, hatCopy] = pluginStore.cloneSceneTracks(sid, dupId);
    const copied = pluginStore.get(drums, `track:${kickCopy.id}:midi`, dupId);
    expect(copied).toEqual(notes);
    expect(copied).not.toBe(pluginStore.get(drums, `track:${kick.id}:midi`, sid));
    expect(pluginStore.get(drums, `track:${kickCopy.id}:prompt`, dupId)).toBe('four on the floor');
    expect(pluginStore.get(drums, `track:${hatCopy.id}:midi`, dupId)).toBeFalsy();
    expect(pluginStore.get(drums, `track:${kick.id}:midi`, sid)).toEqual(notes);
    expect(hatCopy.id).not.toBe(hat.id);
    expect(Object.keys(pluginStore.snapshot().kv).filter(key => key.includes(`::${dupId}::`)).sort()).toEqual([
      `${drums}::${dupId}::track:${kickCopy.id}:midi`, `${drums}::${dupId}::track:${kickCopy.id}:prompt`,
    ]);
  });
});

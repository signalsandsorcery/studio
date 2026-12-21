/**
 * Focused unit tests for browser-mode track row controls (M/S/Vol/Pan/Delete,
 * getTrackInfo, isAnySoloActive) across reload persistence and shim wiring.
 */
import { describe, it, expect, beforeEach } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';
import { BrowserPluginStateStore } from '../browserPluginState';

describe('Browser track row controls (M/S/Vol/Pan/Delete)', () => {
  const pluginId = '@signalsandsorcery/drum-generator';
  const sceneId = 'scene-1';

  beforeEach(() => {
    localStorage.clear();
  });

  it('persists Mute, Solo, Volume, Pan, and getTrackInfo across reload', () => {
    const store = new BrowserPluginStateStore();
    const added = store.invoke(
      pluginId,
      'createTrack',
      [{ name: 'Kick', role: 'kicks', contentType: 'midi' }],
      sceneId,
    );
    expect(added.handled).toBe(true);
    const track = added.result as { id: string; dbId: string };
    expect(track.id).toBeTruthy();
    expect(track.dbId).toBe(track.id);

    expect(store.invoke(pluginId, 'setTrackMute', [track.id, true], sceneId).handled).toBe(true);
    expect(store.invoke(pluginId, 'setTrackSolo', [track.id, true], sceneId).handled).toBe(true);
    expect(store.invoke(pluginId, 'setTrackVolume', [track.id, 0.42], sceneId).handled).toBe(true);
    expect(store.invoke(pluginId, 'setTrackPan', [track.id, -0.35], sceneId).handled).toBe(true);

    // Simulate page reload with a fresh BrowserPluginStateStore reading localStorage
    const reloaded = new BrowserPluginStateStore();
    const info = reloaded.invoke(pluginId, 'getTrackInfo', [track.id], sceneId);
    expect(info.handled).toBe(true);
    expect(info.result).toEqual(
      expect.objectContaining({
        id: track.id,
        dbId: track.id,
        muted: true,
        soloed: true,
        volume: 0.42,
        pan: -0.35,
        hasMidi: true,
        hasAudio: false,
        plugins: [],
      }),
    );

    const anySolo = reloaded.invoke(pluginId, 'isAnySoloActive', [], sceneId);
    expect(anySolo).toEqual({ handled: true, result: true });

    // Un-solo and verify isAnySoloActive flips back to false
    reloaded.invoke(pluginId, 'setTrackSolo', [track.id, false], sceneId);
    expect(reloaded.invoke(pluginId, 'isAnySoloActive', [], sceneId)).toEqual({
      handled: true,
      result: false,
    });
  });

  it('persists deleteTrack across reload and supports updateTrackById', () => {
    const store = new BrowserPluginStateStore();
    const t1 = (
      store.invoke(pluginId, 'createTrack', [{ name: 'Snare', role: 'snares' }], sceneId).result as {
        id: string;
      }
    ).id;
    const t2 = (
      store.invoke(pluginId, 'createTrack', [{ name: 'Hat', role: 'hats' }], sceneId).result as {
        id: string;
      }
    ).id;

    const byId = store.updateTrackById(t1, { muted: true, volume: 0.6 });
    expect(byId).toEqual(expect.objectContaining({ id: t1, muted: true, volume: 0.6 }));

    const deleted = store.invoke(pluginId, 'deleteTrack', [t2], sceneId);
    expect(deleted).toEqual({ handled: true, result: { success: true, removed: true } });

    const reloaded = new BrowserPluginStateStore();
    const tracks = reloaded.invoke(pluginId, 'getPluginTracks', [], sceneId).result as Array<{
      id: string;
      muted: boolean;
      volume: number;
    }>;
    expect(tracks.map((t) => t.id)).toEqual([t1]);
    expect(tracks[0]).toEqual(expect.objectContaining({ muted: true, volume: 0.6 }));
    expect(reloaded.invoke(pluginId, 'getTrackInfo', [t2], sceneId)).toEqual({
      handled: true,
      result: null,
    });
  });

  it('wires pluginHost.invoke and trackControl in browserElectronApiShim.ts', () => {
    const shimPath = path.resolve(__dirname, '../browserElectronApiShim.ts');
    const src = fs.readFileSync(shimPath, 'utf8');
    expect(src).toContain("if (method === 'setTrackMute')");
    expect(src).toContain("if (method === 'setTrackSolo')");
    expect(src).toContain("if (method === 'setTrackVolume'");
    expect(src).toContain("if (method === 'setTrackPan'");
    expect(src).toContain('getBrowserPluginStateStore().updateTrackById');
  });
});

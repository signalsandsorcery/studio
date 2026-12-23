/**
 * Focused unit tests for browser-mode track row controls (M/S/Vol/Pan/Delete,
 * getTrackInfo, isAnySoloActive) across reload persistence and shim wiring.
 */
import { describe, it, expect, beforeEach } from '@jest/globals';
import { BrowserPluginStateStore } from '../browserPluginState';
import { loadBrowserShim } from './loadBrowserShim';

interface TrackInfo { id: string; muted: boolean; soloed: boolean; volume: number; pan: number }
interface ShimApi {
  pluginHost: { invoke: (pluginId: string, method: string, args?: unknown[], sceneId?: string | null) => Promise<unknown> };
  trackControl: {
    setMute: (trackId: string, muted: boolean) => Promise<{ success: boolean; error?: string }>;
    setSolo: (trackId: string, solo: boolean) => Promise<{ success: boolean; error?: string }>;
    setVolume: (trackId: string, volume: number) => Promise<{ success: boolean; error?: string }>;
    setPan: (trackId: string, pan: number) => Promise<{ success: boolean; error?: string }>;
  };
}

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
        hasMidi: false,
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

  it('the real shim applies M/S/Vol/Pan through pluginHost.invoke and through trackControl, and both persist', async () => {
    const api = loadBrowserShim<ShimApi>();
    const info = async (id: string): Promise<TrackInfo> =>
      (await api.pluginHost.invoke(pluginId, 'getTrackInfo', [id])) as TrackInfo;
    const track = (await api.pluginHost.invoke(pluginId, 'createTrack', [{ name: 'Kick', role: 'kicks' }])) as { id: string };

    // The row's own controls (the plugin host path).
    await api.pluginHost.invoke(pluginId, 'setTrackMute', [track.id, true]);
    await api.pluginHost.invoke(pluginId, 'setTrackSolo', [track.id, true]);
    await api.pluginHost.invoke(pluginId, 'setTrackVolume', [track.id, 0.42]);
    await api.pluginHost.invoke(pluginId, 'setTrackPan', [track.id, -0.35]);
    expect(await info(track.id)).toEqual(expect.objectContaining({ muted: true, soloed: true, volume: 0.42, pan: -0.35 }));
    expect(await api.pluginHost.invoke(pluginId, 'isAnySoloActive', [])).toBe(true);

    // The mixer's controls (trackControl), in both call shapes the preload accepts.
    expect(await api.trackControl.setMute(track.id, false)).toEqual({ success: true });
    expect(await api.trackControl.setSolo(track.id, false)).toEqual({ success: true });
    expect(await api.trackControl.setVolume(track.id, 0.9)).toEqual({ success: true });
    expect(
      await (api.trackControl.setPan as unknown as (a: { trackId: string; pan: number }) => Promise<{ success: boolean }>)({
        trackId: track.id,
        pan: 0.25,
      }),
    ).toEqual({ success: true });
    expect(await info(track.id)).toEqual(expect.objectContaining({ muted: false, soloed: false, volume: 0.9, pan: 0.25 }));
    expect(await api.pluginHost.invoke(pluginId, 'isAnySoloActive', [])).toBe(false);

    // A reload reads the same values back.
    const reloaded = new BrowserPluginStateStore().invoke(pluginId, 'getTrackInfo', [track.id], null).result;
    expect(reloaded).toEqual(expect.objectContaining({ muted: false, soloed: false, volume: 0.9, pan: 0.25 }));

    // A wrong value or an unknown track is refused with words, and changes nothing.
    expect(await api.trackControl.setVolume(track.id, Number.NaN)).toEqual({ success: false, error: 'Invalid volume value' });
    expect(await api.trackControl.setMute('no-such-track', true)).toEqual({ success: false, error: 'Track not found' });
    expect((await info(track.id)).volume).toBe(0.9);
  });
});

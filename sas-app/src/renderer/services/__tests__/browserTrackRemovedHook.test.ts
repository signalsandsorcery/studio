import { BrowserPluginStateStore } from '../browserPluginState';

describe('browserPluginState setOnTrackRemoved & PluginTrackInfo edge cases', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('invokes setOnTrackRemoved on removeTrack/deleteTrack, skips misses, and swallows throws', () => {
    const store = new BrowserPluginStateStore();
    const cleaned: string[] = [];
    store.setOnTrackRemoved((trackId) => cleaned.push(trackId));

    store.invoke('synth', 'createTrack', [{ id: 'trk-lead', name: 'Lead' }], 'scene-1');
    const delRes = store.invoke('synth', 'deleteTrack', ['trk-lead'], 'scene-1');
    expect(delRes.result).toEqual({ success: true, removed: true });
    expect(cleaned).toEqual(['trk-lead']);
    expect(store.getTrackInfo('synth', 'trk-lead', 'scene-1')).toBeNull();

    // Missing track does not fire cleanup hook.
    expect(store.removeTrack('synth', 'trk-missing', 'scene-1')).toEqual({
      success: true,
      removed: false,
    });
    expect(cleaned).toEqual(['trk-lead']);

    // Throwing cleanup hook never fails track deletion.
    store.setOnTrackRemoved(() => {
      throw new Error('audioEngine already closed');
    });
    store.invoke('synth', 'createTrack', [{ id: 'trk-pad', name: 'Pad' }], 'scene-1');
    expect(store.removeTrack('synth', 'trk-pad', 'scene-1')).toEqual({
      success: true,
      removed: true,
    });
  });

  it('preserves PluginTrackInfo fields and hasMidi/hasAudio across content types and isolates scenes', () => {
    const store = new BrowserPluginStateStore();
    store.addTrack('drums', { id: 'trk-kick', name: 'Kick', role: 'kick', contentType: 'sample' }, 'scene-1');
    store.addTrack('synth', { id: 'trk-keys', name: 'Keys', role: 'keys', contentType: 'midi' }, 'scene-1');
    store.addTrack('audio', { id: 'trk-vox', name: 'Vox', role: 'vocal', contentType: 'audio' }, 'scene-2');

    const kick = store.getTrackInfo('drums', 'trk-kick', 'scene-1');
    expect(kick).not.toBeNull();
    expect(kick).toMatchObject({
      id: 'trk-kick',
      dbId: 'trk-kick',
      name: 'Kick',
      role: 'kick',
      contentType: 'sample',
      sceneId: 'scene-1',
      muted: false,
      soloed: false,
      hasMidi: false,
      hasAudio: true,
      plugins: [],
    });

    const keys = store.getTrackInfo('synth', 'trk-keys', 'scene-1');
    expect(keys).toMatchObject({ hasMidi: false, hasAudio: false });
    store.invoke('synth', 'save', ['track:trk-keys:midi', { notes: [{ pitch: 60, startBeat: 0, durationBeats: 1 }] }], 'scene-1');
    expect(store.getTrackInfo('synth', 'trk-keys', 'scene-1')).toMatchObject({ hasMidi: true, hasAudio: false });

    const vox = store.getTrackInfo('audio', 'trk-vox', 'scene-2');
    expect(vox).toMatchObject({ hasMidi: false, hasAudio: true });

    // Cross-plugin / cross-scene isolation.
    expect(store.getTrackInfo('synth', 'trk-kick', 'scene-1')).toBeNull();
    expect(store.getTrackInfo('drums', 'trk-kick', 'scene-2')).toBeNull();
  });

  it('tracks isAnySoloActive per scene and updates via updateTrackById', () => {
    const store = new BrowserPluginStateStore();
    store.addTrack('drums', { id: 'trk-1', name: 'Kick' }, 'scene-1');
    store.addTrack('bass', { id: 'trk-2', name: 'Bass' }, 'scene-2');

    expect(store.isAnySoloActive('scene-1')).toBe(false);
    expect(store.isAnySoloActive('scene-2')).toBe(false);

    const updated = store.updateTrackById('trk-1', { muted: true, soloed: true, volume: 0.5, pan: -0.25 });
    expect(updated).toMatchObject({ muted: true, soloed: true, volume: 0.5, pan: -0.25 });
    expect(store.isAnySoloActive('scene-1')).toBe(true);
    expect(store.isAnySoloActive('scene-2')).toBe(false);
    expect(store.isAnySoloActive(null)).toBe(true);
    expect(store.updateTrackById('trk-nonexistent', { muted: true })).toBeNull();
  });
});

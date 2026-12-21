import { describe, it, expect, beforeEach } from '@jest/globals';
import { BrowserPluginStateStore } from '../browserPluginState';

describe('BrowserPluginStateStore.clearTracksAndSceneData', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('clears all tracks, plugin KV clips, and invokes onTrackRemoved for each removed track', () => {
    const store = new BrowserPluginStateStore();
    const removed: string[] = [];
    store.setOnTrackRemoved((id) => removed.push(id));

    const t1 = store.addTrack('drum-machine', { name: 'Kick', role: 'kick' }, 'scene-1');
    const t2 = store.addTrack('synth-generator', { name: 'Lead', role: 'lead' }, 'scene-1');
    store.save('drum-machine', `track:${t1.id}:midi`, [{ pitch: 36, velocity: 100, startBeat: 0, durationBeats: 0.25 }], 'scene-1');
    store.save('synth-generator', `track:${t2.id}:midi`, [{ pitch: 60, velocity: 100, startBeat: 0, durationBeats: 1 }], 'scene-1');

    expect(store.listAllTracks()).toHaveLength(2);
    expect(store.get('drum-machine', `track:${t1.id}:midi`, 'scene-1')).not.toBeNull();

    store.clearTracksAndSceneData();

    expect(store.listAllTracks()).toHaveLength(0);
    expect(store.get('drum-machine', `track:${t1.id}:midi`, 'scene-1')).toBeNull();
    expect(store.get('synth-generator', `track:${t2.id}:midi`, 'scene-1')).toBeNull();
    expect(removed).toEqual([t1.id, t2.id]);

    // Persisted empty state survives re-instantiation
    const reloaded = new BrowserPluginStateStore();
    expect(reloaded.listAllTracks()).toHaveLength(0);
  });
});

/**
 * Focused unit tests for BrowserPluginStateStore (S-1107+ Web Lab '+ Add Track' & plugin state)
 * and its wiring into browserElectronApiShim.ts.
 */
import { describe, it, expect, beforeEach } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';
import { BrowserPluginStateStore } from '../browserPluginState';

describe('BrowserPluginStateStore', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('supports addTrack, getSceneTracks, listSceneTracks, updateTrack, setTrackMix, and removeTrack', () => {
    const store = new BrowserPluginStateStore();
    const drum = store.invoke(
      '@signalsandsorcery/drum-generator',
      'addTrack',
      [{ name: 'Kick', role: 'kicks', contentType: 'midi' }],
      'scene-1',
    );
    expect(drum.handled).toBe(true);
    const created = drum.result as { id: string; name: string; volume: number };
    expect(created.name).toBe('Kick');
    expect(created.volume).toBe(0.8);

    // Second plugin track in same scene
    store.invoke(
      '@signalsandsorcery/synth-generator',
      'addTrack',
      [{ name: 'Lead', role: 'lead' }],
      'scene-1',
    );

    const pluginTracks = store.invoke('@signalsandsorcery/drum-generator', 'getSceneTracks', [], 'scene-1');
    expect((pluginTracks.result as Array<{ id: string }>).map((t) => t.id)).toEqual([created.id]);

    const allSceneTracks = store.invoke('@signalsandsorcery/drum-generator', 'listSceneTracks', [], 'scene-1');
    expect((allSceneTracks.result as Array<unknown>).length).toBe(2);

    const updated = store.invoke(
      '@signalsandsorcery/drum-generator',
      'updateTrack',
      [created.id, { name: 'Sub Kick' }],
      'scene-1',
    );
    expect((updated.result as { name: string }).name).toBe('Sub Kick');

    const mixed = store.invoke(
      '@signalsandsorcery/drum-generator',
      'setTrackMix',
      [created.id, { volume: 0.5, muted: true, pan: -0.25 }],
      'scene-1',
    );
    expect(mixed.result).toEqual(expect.objectContaining({ volume: 0.5, muted: true, pan: -0.25 }));

    // Persists across re-instantiation via localStorage
    const reloaded = new BrowserPluginStateStore();
    expect(reloaded.getSceneTracks('@signalsandsorcery/drum-generator', 'scene-1')).toHaveLength(1);

    const removed = reloaded.invoke('@signalsandsorcery/drum-generator', 'removeTrack', [created.id], 'scene-1');
    expect(removed.result).toEqual({ success: true, removed: true });
    expect(reloaded.getSceneTracks('@signalsandsorcery/drum-generator', 'scene-1')).toHaveLength(0);
  });

  it('supports save, get, and delete scoped plugin data', () => {
    const store = new BrowserPluginStateStore();
    expect(store.invoke('p1', 'save', ['preset', { cutoff: 420 }], 'scene-a')).toEqual({
      handled: true,
      result: { success: true },
    });
    expect(store.get('p1', 'preset', 'scene-a')).toEqual({ cutoff: 420 });

    const reloaded = new BrowserPluginStateStore();
    expect(reloaded.get('p1', 'preset', 'scene-a')).toEqual({ cutoff: 420 });

    expect(reloaded.invoke('p1', 'delete', ['preset'], 'scene-a')).toEqual({
      handled: true,
      result: { success: true, deleted: true },
    });
    expect(reloaded.get('p1', 'preset', 'scene-a')).toBeNull();
  });

  it('verifies browserElectronApiShim wires getBrowserPluginStateStore().invoke', () => {
    const shimPath = path.resolve(__dirname, '../browserElectronApiShim.ts');
    const src = fs.readFileSync(shimPath, 'utf8');
    expect(src).toContain('getBrowserPluginStateStore().invoke(pluginId, method, args ?? [], activeSceneId)');
  });
});

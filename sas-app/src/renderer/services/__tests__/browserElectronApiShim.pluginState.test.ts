/**
 * Focused unit tests for BrowserPluginStateStore (S-1107+ Web Lab '+ Add Track' & plugin state)
 * and its wiring into browserElectronApiShim.ts.
 */
import { describe, it, expect, beforeEach } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';
import { BrowserPluginStateStore } from '../browserPluginState';
import { createBrowserShimFallbacks } from '../browserShimFallbacks';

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

  it('persists settings.set / settings.get / settings.getAll across reload', () => {
    const store = new BrowserPluginStateStore();
    expect(store.invoke('@signalsandsorcery/synth', 'settings.set', ['theme', 'midnight'])).toEqual({
      handled: true,
      result: { success: true },
    });
    expect(store.invoke('@signalsandsorcery/synth', 'settings.get', ['theme'])).toEqual({
      handled: true,
      result: 'midnight',
    });
    expect(store.invoke('@signalsandsorcery/synth', 'settings.get', ['missing'])).toEqual({
      handled: true,
      result: null,
    });
    expect(store.invoke('@signalsandsorcery/synth', 'settings.get', ['missing', 'dark'])).toEqual({
      handled: true,
      result: 'dark',
    });

    const reloaded = new BrowserPluginStateStore();
    expect(reloaded.invoke('@signalsandsorcery/synth', 'settings.getAll', [])).toEqual({
      handled: true,
      result: { theme: 'midnight' },
    });
  });

  it('handles showToast, setProgress, setStatusMessage, and logMetric cleanly', () => {
    const store = new BrowserPluginStateStore();
    const events: Array<{ type: string; detail: unknown }> = [];
    const onToast = (e: Event): void => {
      events.push({ type: 'toast', detail: (e as CustomEvent).detail });
    };
    const onProgress = (e: Event): void => {
      events.push({ type: 'progress', detail: (e as CustomEvent).detail });
    };
    const onStatus = (e: Event): void => {
      events.push({ type: 'status', detail: (e as CustomEvent).detail });
    };
    window.addEventListener('sas:plugin-toast', onToast);
    window.addEventListener('sas:plugin-progress', onProgress);
    window.addEventListener('sas:plugin-status', onStatus);
    try {
      expect(store.invoke('p1', 'showToast', ['Saved!', 'success'])).toEqual({
        handled: true,
        result: { success: true },
      });
      expect(store.invoke('p1', 'showToast', ['warning', 'Select SCENE', 'Pick one'])).toEqual({
        handled: true,
        result: { success: true },
      });
      expect(events.find((e) => e.type === 'toast' && (e.detail as { title?: string }).title === 'Select SCENE')?.detail).toEqual(
        expect.objectContaining({ type: 'warning', title: 'Select SCENE', message: 'Pick one' }),
      );
      expect(store.invoke('p1', 'setProgress', [0.5, 'Generating'])).toEqual({
        handled: true,
        result: { success: true },
      });
      expect(store.invoke('p1', 'setStatusMessage', ['Ready'])).toEqual({
        handled: true,
        result: { success: true },
      });
      expect(store.invoke('p1', 'logMetric', ['gen_ms', { ms: 42 }])).toEqual({
        handled: true,
        result: { success: true },
      });
      expect(store.getMetricLog()).toHaveLength(1);
      expect(store.getMetricLog()[0]).toEqual(
        expect.objectContaining({ pluginId: 'p1', name: 'gen_ms', data: { ms: 42 } }),
      );
      expect(events).toHaveLength(4);
    } finally {
      window.removeEventListener('sas:plugin-toast', onToast);
      window.removeEventListener('sas:plugin-progress', onProgress);
      window.removeEventListener('sas:plugin-status', onStatus);
    }
  });

  it('returns track-backed getSampleTrackInfo and honest browser-mode renderSampleEffect', () => {
    const store = new BrowserPluginStateStore();
    const added = store.addTrack(
      '@signalsandsorcery/loops',
      {
        name: 'Breakbeat',
        role: 'drums',
        contentType: 'sample',
        meta: { samplePath: 'opfs://loops/break.wav', bpm: 128, bars: 4 },
      },
      'scene-1',
    );
    const info = store.invoke('@signalsandsorcery/loops', 'getSampleTrackInfo', [added.id], 'scene-1');
    expect(info.handled).toBe(true);
    expect(info.result).toEqual(
      expect.objectContaining({
        id: added.id,
        name: 'Breakbeat',
        samplePath: 'opfs://loops/break.wav',
        bpm: 128,
        bars: 4,
        browserMode: true,
      }),
    );

    expect(store.invoke('@signalsandsorcery/loops', 'getSampleTrackInfo', ['missing'], 'scene-1')).toEqual({
      handled: true,
      result: null,
    });

    const rendered = store.invoke(
      '@signalsandsorcery/loops',
      'renderSampleEffect',
      [{ trackId: added.id }],
      'scene-1',
    );
    expect(rendered.handled).toBe(true);
    expect(rendered.result).toEqual(
      expect.objectContaining({
        success: false,
        unsupported: true,
        browserMode: true,
        trackFound: true,
      }),
    );
  });

  it('arrangement export fallback returns ok: false and unsupported: true for ArrangementExportDialog', async () => {
    const { namespaces } = createBrowserShimFallbacks({
      getActiveProjectId: () => 'proj-1',
      getAuthHeader: async () => ({}),
      studioFetch: async () => ({}),
      getGatewayBase: () => '',
      getAudioEngineState: () => ({ contextState: 'running', isPlaying: false }),
      noopUnsub: () => {},
    });
    const ctx = await namespaces.arrangement.exportContext();
    expect(ctx).toEqual(expect.objectContaining({ ok: false, success: false, unsupported: true }));
    const exp = await namespaces.arrangement.export();
    expect(exp).toEqual(expect.objectContaining({ ok: false, success: false, unsupported: true }));
  });

  it('matches Electron pluginHost IPC shapes for createTrack, getSceneTracks, listSceneTracks, duplicateTrack, setTrackMix, and removeTrack', () => {
    const store = new BrowserPluginStateStore();
    const synthPlugin = '@signalsandsorcery/synth-generator';

    const created = store.invoke(
      synthPlugin,
      'createTrack',
      [{ name: 'Saw Lead', role: 'lead', contentType: 'midi', volume: 0.75, pan: 0.2, meta: { patch: 'init' } }],
      'scene-1',
    ).result as { id: string; dbId: string; altGroupId: null; altGroupOrder: null; name: string };

    expect(created.id).toBeTruthy();
    expect(created.dbId).toBe(created.id);
    expect(created.altGroupId).toBeNull();
    expect(created.altGroupOrder).toBeNull();

    // Save MIDI clip data on original track
    store.invoke(synthPlugin, 'save', [`track:${created.id}:midi`, { notes: [{ pitch: 60, startBeat: 0, durationBeats: 1 }] }], 'scene-1');

    // listSceneTracks includes SceneTrackSummary fields (dbId, name, role, hasMidi)
    const summary = store.invoke(synthPlugin, 'listSceneTracks', [], 'scene-1').result as Array<{
      dbId: string;
      name: string;
      role: string | null;
      hasMidi: boolean;
    }>;
    expect(summary).toHaveLength(1);
    expect(summary[0]).toEqual(expect.objectContaining({ dbId: created.id, name: 'Saw Lead', role: 'lead', hasMidi: true }));

    // duplicateTrack refuses missing/unowned trackId instead of fabricating a track
    expect(store.invoke(synthPlugin, 'duplicateTrack', ['nonexistent-id'], 'scene-1').result).toBeNull();
    expect(store.invoke('@signalsandsorcery/bass-generator', 'duplicateTrack', [created.id], 'scene-1').result).toBeNull();

    // duplicateTrack clones metadata + MIDI clip data
    const dup = store.invoke(synthPlugin, 'duplicateTrack', [created.id], 'scene-1').result as {
      id: string;
      dbId: string;
      name: string;
      role: string | null;
      volume: number;
      pan: number;
      altGroupId: null;
      altGroupOrder: null;
    };
    expect(dup.id).not.toBe(created.id);
    expect(dup.name).toBe('Saw Lead Copy');
    expect(dup.role).toBe('lead');
    expect(dup.volume).toBe(0.75);
    expect(dup.pan).toBe(0.2);
    expect(dup.altGroupId).toBeNull();
    expect(dup.altGroupOrder).toBeNull();
    expect(store.invoke(synthPlugin, 'readMidiNotes', [dup.id], 'scene-1').result).toEqual({
      notes: [{ pitch: 60, startBeat: 0, durationBeats: 1 }],
    });

    // setTrackMix supports mute/solo aliases and clamps volume/pan
    const mixed = store.invoke(
      synthPlugin,
      'setTrackMix',
      [dup.id, { volume: 9, pan: -5, mute: true, solo: true }],
      'scene-1',
    ).result as { volume: number; pan: number; muted: boolean; soloed: boolean };
    expect(mixed).toEqual(expect.objectContaining({ volume: 2, pan: -1, muted: true, soloed: true }));

    // removeTrack cleans up track:<id>:midi kv entries
    expect(store.invoke(synthPlugin, 'removeTrack', [created.id], 'scene-1').result).toEqual({
      success: true,
      removed: true,
    });
    expect(store.get(synthPlugin, `track:${created.id}:midi`, 'scene-1')).toBeNull();
  });
});

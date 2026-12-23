import { describe, it, expect, beforeEach } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';
import { BrowserPluginStateStore } from '../browserPluginState';

describe('Browser-mode Add + Create flow for Bass, Ensemble, Arpeggiator, and Pads', () => {
  const panels = [
    { pluginId: '@signalsandsorcery/bass', name: 'Sub Bass', role: 'bass' },
    { pluginId: '@signalsandsorcery/ensemble', name: 'Strings', role: 'strings' },
    { pluginId: '@signalsandsorcery/arpeggiator', name: 'Pluck Arp', role: 'arp' },
    { pluginId: '@signalsandsorcery/pad', name: 'Warm Pad', role: 'pad' },
  ];

  beforeEach(() => {
    localStorage.clear();
  });

  it('supports Add Track, getAllSceneData, MIDI/preset/family reads, and Delete without null/undefined crashes', () => {
    const store = new BrowserPluginStateStore();
    const sceneId = 'scene-1';

    for (const panel of panels) {
      const added = store.invoke(
        panel.pluginId,
        'createTrack',
        [{ name: panel.name, role: panel.role, contentType: 'midi' }],
        sceneId,
      );
      expect(added.handled).toBe(true);
      const track = added.result as { id: string; dbId: string };
      expect(track.id).toBeTruthy();

      expect(store.invoke(panel.pluginId, 'setTrackRole', [track.id, panel.role], sceneId).handled).toBe(true);
      expect(store.invoke(panel.pluginId, 'setTrackInstrument', [track.id, 'surge-xt'], sceneId).handled).toBe(true);
      expect(
        store.invoke(panel.pluginId, 'setSceneData', [sceneId, `track:${track.dbId}:prompt`, 'warm groove'], sceneId)
          .handled,
      ).toBe(true);

      // getAllSceneData must return an object Record<string, unknown> (not [])
      const allData = store.invoke(panel.pluginId, 'getAllSceneData', [sceneId], sceneId);
      expect(allData.handled).toBe(true);
      expect(Array.isArray(allData.result)).toBe(false);
      expect(allData.result).toEqual({ [`track:${track.dbId}:prompt`]: 'warm groove' });

      // readMidiNotes, shufflePreset, listSceneFamilyTracks must return safe shapes for .length / .map
      const midi = store.invoke(panel.pluginId, 'readMidiNotes', [track.id], sceneId).result as { notes: unknown[] };
      expect(Array.isArray(midi.notes)).toBe(true);
      expect(midi.notes.length).toBe(0);

      const preset = store.invoke(panel.pluginId, 'shufflePreset', [track.id], sceneId).result as {
        presetName: string;
        presetCategory: string;
      };
      expect(typeof preset.presetName).toBe('string');

      const family = store.invoke(panel.pluginId, 'listSceneFamilyTracks', [sceneId], sceneId).result as unknown[];
      expect(family.map((x) => x)).toEqual([]);

      // Reload persistence check
      const reloaded = new BrowserPluginStateStore();
      expect(reloaded.invoke(panel.pluginId, 'getAllSceneData', [sceneId], sceneId).result).toEqual({
        [`track:${track.dbId}:prompt`]: 'warm groove',
      });
      expect(reloaded.invoke(panel.pluginId, 'getTrackInfo', [track.id], sceneId).result).toEqual(
        expect.objectContaining({ id: track.id, role: panel.role, hasMidi: false }),
      );

      expect(reloaded.invoke(panel.pluginId, 'deleteTrack', [track.id], sceneId)).toEqual({
        handled: true,
        result: { success: true, removed: true },
      });
    }
  });

  it('wires Create-path host methods in browserElectronApiShim.ts', () => {
    const shimPath = path.resolve(__dirname, '../browserElectronApiShim.ts');
    const src = fs.readFileSync(shimPath, 'utf8');
    expect(src).toContain("if (method === 'getMusicalContext')");
    expect(src).toContain("if (method === 'getGenerationContext')");
    expect(src).toContain("if (method === 'generateWithLLM')");
    expect(src).toContain("if (method === 'generateWithLLMTools')");
    expect(src).toContain("if (method === 'postProcessMidi')");
    expect(src).toContain("if (method === 'writeMidiClip')");
  });
});

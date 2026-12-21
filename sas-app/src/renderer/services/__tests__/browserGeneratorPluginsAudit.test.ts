import { describe, it, expect, beforeEach } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';
import { BrowserPluginStateStore } from '../browserPluginState';

describe('Generator plugins browser-mode invoke safety audit', () => {
  const pluginIds = [
    '@signalsandsorcery/instrument',
    '@signalsandsorcery/synth',
    '@signalsandsorcery/bass',
    '@signalsandsorcery/ensemble',
    '@signalsandsorcery/arpeggiator',
    '@signalsandsorcery/pad',
  ];

  beforeEach(() => {
    localStorage.clear();
  });

  it('handles setTrackRole, duplicateTrack, adoptSceneTracks, readMidiNotes, shufflePreset, and scanInstrumentLibrary without null', () => {
    const store = new BrowserPluginStateStore();
    const sceneId = 'scene-1';

    for (const pluginId of pluginIds) {
      const created = store.invoke(
        pluginId,
        'createTrack',
        [{ name: 'Lead', role: 'synth' }],
        sceneId,
      );
      expect(created.handled).toBe(true);
      const track = created.result as { id: string; role: string | null };

      const roleUpdated = store.invoke(pluginId, 'setTrackRole', [track.id, 'pad'], sceneId);
      expect(roleUpdated.handled).toBe(true);
      expect((roleUpdated.result as { role: string }).role).toBe('pad');

      const dup = store.invoke(pluginId, 'duplicateTrack', [track.id], sceneId);
      expect(dup.handled).toBe(true);
      expect((dup.result as { name: string; role: string }).name).toBe('Lead Copy');
      expect((dup.result as { role: string }).role).toBe('pad');

      const adopted = store.invoke(pluginId, 'adoptSceneTracks', [], sceneId);
      expect(adopted.handled).toBe(true);
      expect(Array.isArray(adopted.result)).toBe(true);
      expect((adopted.result as unknown[]).length).toBe(2);
    }

    const family = store.invoke(pluginIds[0], 'listSceneFamilyTracks', [sceneId], sceneId);
    expect(family).toEqual({ handled: true, result: [] });

    const midi = store.invoke(pluginIds[0], 'readMidiNotes', ['t1'], sceneId);
    expect(midi).toEqual({ handled: true, result: { notes: [] } });

    const importMidi = store.invoke(pluginIds[0], 'readImportableTrackMidi', ['t1'], sceneId);
    expect(importMidi).toEqual({ handled: true, result: { notes: [] } });

    const cleared = store.invoke(pluginIds[0], 'clearMidi', ['t1'], sceneId);
    expect(cleared.handled).toBe(true);

    expect(() => store.invoke(pluginIds[1], 'shufflePreset', ['t1'], sceneId)).toThrow('unknown track');
    const id = store.listAllTracks().find(t => t.pluginId === pluginIds[1])!.id;
    const shuffled = store.invoke(pluginIds[1], 'shufflePreset', [id], sceneId);
    expect(shuffled.result).toEqual({ presetName: expect.any(String), presetCategory: 'pad' });
    const changed = store.getTrackInfo(pluginIds[1], id, sceneId)?.meta?.presetId;
    expect(changed).toBeTruthy();
    expect(new BrowserPluginStateStore().getTrackInfo(pluginIds[1], id, sceneId)?.meta?.presetId).toBe(changed);

    const cat = store.invoke(pluginIds[1], 'classifyPresetCategory', ['warm pad'], sceneId);
    expect(cat).toEqual({ handled: true, result: 'synth' });

    const scan = store.invoke(pluginIds[0], 'scanInstrumentLibrary', ['/'], sceneId);
    expect(scan.handled).toBe(true);
    expect(scan.result).toEqual({ root: '/', version: '', flat: [], folders: [] });

    expect(store.invoke(pluginIds[2], 'setTrackInstrument', ['t1', 'surge'], sceneId).handled).toBe(true);
    expect(store.invoke(pluginIds[0], 'setTrackInstrumentSampler', ['t1', {}], sceneId).handled).toBe(true);
    expect(store.invoke(pluginIds[0], 'auditionNote', ['t1', 60, 100, 200], sceneId).handled).toBe(true);
  });

  it('wires generateWithLLMTools and duplicateTrack/setTrackRole sync in browserElectronApiShim.ts', () => {
    const shimPath = path.resolve(__dirname, '../browserElectronApiShim.ts');
    const src = fs.readFileSync(shimPath, 'utf8');
    expect(src).toContain("if (method === 'generateWithLLMTools')");
    expect(src).toContain('candidates: []');
    expect(src).toContain("method === 'duplicateTrack'");
    expect(src).toContain("method === 'setTrackRole'");
  });
});

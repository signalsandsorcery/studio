import { parseContractPromptOffline } from '../browserContractPrompt';
import { BrowserPluginStateStore } from '../browserPluginState';
import { loadProjectState } from '../browserProjectPersistence';
import { buildSasplayZip } from '../browserSasplayExport';
import { parseSasplayZip, restoreSasplayProject } from '../browserSasplayImport';

describe('.sasplay Save/Open contract round-trip (BPM/key/meter/chords/scenes/tracks)', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('preserves offline contract BPM, key, meter, chords, scenes, and tracks identically', () => {
    const contract = parseContractPromptOffline('ambient waltz 3/4 8 bars in D major');
    const beatsPerBar = Number(contract.effectiveTimeSignature.split('/')[0]);

    const zip = buildSasplayZip({
      projectId: 'contract-rt-1',
      projectName: 'Ambient Waltz',
      bpm: contract.parameters.bpm,
      beatsPerBar,
      key: contract.parameters.key,
      chords: contract.chords,
      activeSceneId: 'scene-1',
      scenes: [
        {
          id: 'scene-1',
          name: 'Scene 1',
          genre: contract.genre ?? undefined,
          contractPrompt: contract.parameters.style,
          key: contract.parameters.key,
          chords: contract.chords,
          bars: contract.effectiveBars,
          timeSignature: contract.effectiveTimeSignature,
        },
      ],
      tracks: [
        {
          id: 'trk-pad-1',
          pluginId: 'synth',
          sceneId: 'scene-1',
          name: 'Warm Pad',
          role: 'pad',
          contentType: 'midi',
          volume: 0.8,
          pan: -0.1,
          muted: false,
          soloed: false,
        },
      ],
    });

    const parsed = parseSasplayZip(zip.bytes);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.project.bpm).toBe(78);
    expect(parsed.project.beatsPerBar).toBe(3);
    expect(parsed.project.key).toEqual({ tonic: 'D', mode: 'major' });
    expect(parsed.project.chords).toEqual(contract.chords);
    expect(parsed.project.scenes).toHaveLength(1);
    expect(parsed.project.scenes[0]).toMatchObject({
      id: 'scene-1',
      genre: 'ambient',
      bars: 8,
      timeSignature: '3/4',
      key: { tonic: 'D', mode: 'major' },
      chords: contract.chords,
    });
    expect(parsed.project.tracks).toHaveLength(1);
    expect(parsed.project.tracks[0]).toMatchObject({
      id: 'trk-pad-1',
      pluginId: 'synth',
      name: 'Warm Pad',
      volume: 0.8,
      pan: -0.1,
    });

    const pluginStore = new BrowserPluginStateStore();
    const restored = restoreSasplayProject(parsed.project, { storage: localStorage, pluginStore });
    expect(restored).toEqual({ success: true, scenesRestored: 1, tracksRestored: 1 });

    const persisted = loadProjectState('contract-rt-1', localStorage);
    expect(persisted.bpm).toBe(78);
    expect(persisted.beatsPerBar).toBe(3);
    expect(persisted.scenes['scene-1'].timeSignature).toBe('3/4');
    expect(persisted.scenes['scene-1'].bars).toBe(8);
    expect(persisted.scenes['scene-1'].key).toEqual({ tonic: 'D', mode: 'major' });
    expect(persisted.scenes['scene-1'].chords).toEqual(contract.chords);
    expect(pluginStore.listSceneTracks('scene-1').map((t) => t.id)).toEqual(['trk-pad-1']);
  });
});

import { describe, it, expect } from '@jest/globals';
import { buildSasplayZip } from '../browserSasplayExport';
import { parseSasplayZip, restoreSasplayProject } from '../browserSasplayImport';
import { loadProjectState, type StorageLike } from '../browserProjectPersistence';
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

describe('Multi-track .sasplay round-trip (Drums + Bass + Pads, C:min, 140 BPM)', () => {
  it('exports, parses, restores, and enforces strict CRC32 & key checks', () => {
    const canonicalChords = ['C:min', 'Ab:maj', 'Eb:maj', 'Bb:maj'];
    const canonicalKey = { tonic: 'C', mode: 'minor' };

    const tracks = [
      {
        id: 'trk-drums-1',
        pluginId: '@signalsandsorcery/drum-generator',
        sceneId: 'scene-1',
        name: 'Dubstep Kit',
        role: 'drums',
        contentType: 'midi',
        volume: 0.9,
        pan: 0,
        muted: false,
        soloed: false,
      },
      {
        id: 'trk-bass-1',
        pluginId: '@signalsandsorcery/bass-generator',
        sceneId: 'scene-1',
        name: 'Wobble Sub',
        role: 'bass',
        contentType: 'midi',
        volume: 0.85,
        pan: -0.15,
        muted: false,
        soloed: true,
      },
      {
        id: 'trk-pads-1',
        pluginId: '@signalsandsorcery/pad-generator',
        sceneId: 'scene-1',
        name: 'Dark Swell',
        role: 'pad',
        contentType: 'midi',
        volume: 0.65,
        pan: 0.25,
        muted: true,
        soloed: false,
      },
    ];

    const exported = buildSasplayZip({
      projectId: 'proj-dubstep-140',
      projectName: 'Dark Dubstep 140',
      bpm: 140,
      beatsPerBar: 4,
      key: canonicalKey,
      chords: canonicalChords,
      activeSceneId: 'scene-1',
      scenes: [
        {
          id: 'scene-1',
          name: 'Drop',
          genre: 'dubstep',
          key: canonicalKey,
          chords: canonicalChords,
          bars: 4,
          timeSignature: '4/4',
          updatedAt: '2026-12-21T00:00:00.000Z',
        },
      ],
      tracks,
      drumPattern: [1, 0, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0, 0, 0, 1, 0],
    });

    expect(exported.fileName).toBe('Dark-Dubstep-140.sasplay');
    expect(exported.bytes.length).toBeGreaterThan(100);

    // 1. Parse and verify canonical key, chords, BPM, and all 3 tracks
    const parsed = parseSasplayZip(exported.bytes);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.project.projectId).toBe('proj-dubstep-140');
    expect(parsed.project.bpm).toBe(140);
    expect(parsed.project.key).toEqual(canonicalKey);
    expect(parsed.project.chords).toEqual(canonicalChords);
    expect(parsed.project.activeSceneId).toBe('scene-1');
    expect(parsed.project.scenes).toHaveLength(1);
    expect(parsed.project.scenes[0].key).toEqual(canonicalKey);
    expect(parsed.project.scenes[0].chords).toEqual(canonicalChords);
    expect(parsed.project.tracks).toHaveLength(3);
    expect(parsed.project.tracks.map((t) => t.pluginId)).toEqual([
      '@signalsandsorcery/drum-generator',
      '@signalsandsorcery/bass-generator',
      '@signalsandsorcery/pad-generator',
    ]);
    expect(parsed.project.tracks[1].soloed).toBe(true);
    expect(parsed.project.tracks[1].pan).toBeCloseTo(-0.15, 4);
    expect(parsed.project.tracks[2].muted).toBe(true);

    // 2. Restore into clean storage + BrowserPluginStateStore
    const storage = createMemoryStorage();
    const pluginStore = new BrowserPluginStateStore();
    const restored = restoreSasplayProject(parsed.project, { storage, pluginStore });
    expect(restored).toEqual({
      success: true,
      scenesRestored: 1,
      tracksRestored: 3,
    });

    const persisted = loadProjectState('proj-dubstep-140', storage);
    expect(persisted.bpm).toBe(140);
    expect(persisted.activeSceneId).toBe('scene-1');
    expect(persisted.scenes['scene-1']?.key).toEqual(canonicalKey);
    expect(persisted.scenes['scene-1']?.chords).toEqual(canonicalChords);
    expect(pluginStore.listSceneTracks('scene-1').map((t) => t.id)).toEqual([
      'trk-drums-1',
      'trk-bass-1',
      'trk-pads-1',
    ]);

    // 3. Strict CRC32 check: flip 1 byte inside project.json payload -> must fail
    const corrupted = new Uint8Array(exported.bytes);
    const marker = new TextEncoder().encode('"Dark Dubstep 140"');
    let idx = -1;
    for (let i = 0; i <= corrupted.length - marker.length; i += 1) {
      let match = true;
      for (let j = 0; j < marker.length; j += 1) {
        if (corrupted[i + j] !== marker[j]) {
          match = false;
          break;
        }
      }
      if (match) {
        idx = i + 1;
        break;
      }
    }
    expect(idx).toBeGreaterThan(0);
    corrupted[idx] ^= 0x01;
    const badCrc = parseSasplayZip(corrupted);
    expect(badCrc.ok).toBe(false);
    if (!badCrc.ok) {
      expect(badCrc.error).toMatch(/CRC32/i);
    }
  });
});

describe('A saved file opens with its alternatives and scene colours', () => {
  const SYNTH = '@signalsandsorcery/synth-generator';
  const track = (id: string, altGroupId: unknown, altGroupOrder: unknown, pluginId = SYNTH, sceneId = 's1') =>
    ({ id, pluginId, sceneId, name: id, role: 'lead', contentType: 'midi', volume: 0.8, pan: 0, muted: false, soloed: false, altGroupId, altGroupOrder });
  const reopen = (tracks: Record<string, unknown>[], colors: unknown[] = ['#3B82F6', '#f00']) => {
    const parsed = parseSasplayZip(buildSasplayZip({
      projectId: 'p', projectName: 'P', bpm: 120, activeSceneId: 's1', tracks,
      scenes: colors.map((color, i) => ({ id: `s${i + 1}`, color })),
    }).bytes);
    if (!parsed.ok) throw new Error(parsed.error);
    const storage = createMemoryStorage();
    const pluginStore = new BrowserPluginStateStore();
    expect(restoreSasplayProject(parsed.project, { storage, pluginStore }).success).toBe(true);
    return {
      groups: pluginStore.listAllTracks().map(t => [t.id, t.altGroupId, t.altGroupOrder]),
      colors: Object.values(loadProjectState('p', storage).scenes).map(scene => scene.color),
    };
  };

  it('keeps a group, its order, and tracks that share a place', () => {
    expect(reopen([track('a', 'g', 0), track('b', 'g', 2), track('c', 'g', 2), track('d', null, null)]).groups)
      .toEqual([['a', 'g', 0], ['b', 'g', 2], ['c', 'g', 2], ['d', null, null]]);
  });

  it.each([
    ['one alternative', [track('a', 'g', 0), track('b', null, null)]],
    ['one place', [track('a', 'g', 1), track('b', 'g', 1)]],
    ['two panels', [track('a', 'g', 0), track('b', 'g', 1, '@signalsandsorcery/bass-generator')]],
    ['two scenes', [track('a', 'g', 0), track('b', 'g', 1, SYNTH, 's2')]],
    ['no usable order', [track('a', 'g', 0), track('b', 'g', -1), track('c', 'g', 1.5), track('d', 'g', '1')]],
    ['no usable id', [track('a', '__proto__', 0), track('b', '__proto__', 1), track('c', 7, 0), track('d', 7, 1)]],
  ])('ungroups what is not a group: %s', (_what, tracks) => {
    expect(reopen(tracks).groups).toEqual(tracks.map(t => [t.id, null, null]));
  });

  it('keeps a scene colour, and only a colour', () => {
    expect(reopen([], ['#3B82F6', ' #f00 ', 'url(https://example.com/x)', 7]).colors).toEqual(['#3B82F6', '#f00', undefined, undefined]);
  });
});

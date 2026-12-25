/** @jest-environment jsdom */
import { beforeEach, describe, expect, it } from '@jest/globals';
import { buildSasplayZip } from '../browserSasplayExport';
import { parseSasplayZip } from '../../../shared/sasplay/reader';
import {
  buildBrowserTransitionFallbackChords,
  generateBrowserTransitionChords,
} from '../browserTransitionContract';
import { loadBrowserShim } from './loadBrowserShim';

interface SceneDto {
  id: string;
  name: string;
  displayName: string;
  color: string;
  bars: number;
  timeSignature: string;
  genre: string | null;
  contractPrompt: string | null;
  chordProgression: { key: { tonic: string; mode: string }; chords: string[] };
  sceneType: string;
  scene_type: string;
  transitionFromSceneId: string | null;
  transition_from_scene_id: string | null;
  transitionToSceneId: string | null;
  transition_to_scene_id: string | null;
}

interface ShimApi {
  capabilities: { supportsTransitions: boolean };
  projectBinding: {
    getCurrentProject(): Promise<{ success: boolean; project: { id: string; activeSceneId: string; scenes: SceneDto[] } }>;
    createScene(name?: string, color?: string): Promise<{ success: boolean; sceneId?: string }>;
    createTransitionScene(fromSceneId: string, toSceneId: string, barLength: number): Promise<{
      success: boolean;
      partial?: boolean;
      error?: string;
      scene?: {
        id: string;
        engineSceneId: string;
        name: string;
        displayName: string;
        sceneType: string;
        transitionFromSceneId: string;
        transitionToSceneId: string;
        barLength: number;
        timeSignature: string;
        key: string;
      };
    }>;
    saveSceneChordProgression(params: {
      sceneId: string;
      chordProgression: { key: { tonic: string; mode: string }; chords: string[] };
      genre?: string | null;
    }): Promise<{ success: boolean }>;
    setSceneTimeSignature?: unknown;
  };
  scene: {
    setTimeSignature(sceneId: string, ts: string): Promise<{ success: boolean }>;
  };
  undo: {
    undo(): Promise<{ ok: boolean }>;
    redo(): Promise<{ ok: boolean }>;
  };
  pluginHost: {
    invoke(pluginId: string, method: string, args: unknown[], activeSceneId?: string | null): Promise<unknown>;
  };
}

describe('Web transition scenes', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('builds deterministic fallback chords landing on the target tonic', () => {
    const chords2 = buildBrowserTransitionFallbackChords(
      { tonic: 'C', mode: 'major' },
      { tonic: 'F', mode: 'major' },
      2,
      '4/4',
    );
    expect(chords2).toHaveLength(8);
    expect(chords2.slice(0, 4).every((c) => c === 'C:7')).toBe(true);
    expect(chords2.slice(4).every((c) => c === 'F:maj')).toBe(true);

    const chords4 = buildBrowserTransitionFallbackChords(
      { tonic: 'C', mode: 'major' },
      { tonic: 'A', mode: 'minor' },
      4,
      '3/4',
    );
    expect(chords4).toHaveLength(12);
    expect(chords4.slice(0, 6).every((c) => c === 'C:maj')).toBe(true);
    expect(chords4.slice(6, 9).every((c) => c === 'E:7')).toBe(true);
    expect(chords4.slice(9).every((c) => c === 'A:min')).toBe(true);
  });

  it('falls back offline without calling the gateway and handles gateway errors', async () => {
    let calls = 0;
    const offline = await generateBrowserTransitionChords(
      {
        fromKey: { tonic: 'C', mode: 'major' },
        toKey: { tonic: 'G', mode: 'major' },
        bars: 4,
        timeSignature: '4/4',
      },
      async () => {
        calls += 1;
        return { success: false, error: 'should not be called' };
      },
      false,
    );
    expect(calls).toBe(0);
    expect(offline.partial).toBe(true);
    expect(offline.chords).toHaveLength(16);

    const online = await generateBrowserTransitionChords(
      {
        fromKey: { tonic: 'C', mode: 'major' },
        toKey: { tonic: 'G', mode: 'major' },
        bars: 4,
        timeSignature: '4/4',
      },
      async () => ({
        success: true,
        data: {
          choices: [{ message: { content: '{"chords":["C","Am","D7","Em"]}' } }],
        },
      }),
      true,
    );
    expect(online.partial).toBe(false);
    expect(online.chords).toHaveLength(16);
    expect(online.chords.slice(12).every((c) => c === 'G:maj')).toBe(true);
  });

  it('creates a transition scene inheriting target key/meter/genre, activates it, and supports undo/redo', async () => {
    const api = loadBrowserShim<ShimApi>();
    expect(api.capabilities.supportsTransitions).toBe(true);

    const initial = await api.projectBinding.getCurrentProject();
    const verseId = initial.project.activeSceneId;
    const chorusRes = await api.projectBinding.createScene('Chorus');
    expect(chorusRes.success).toBe(true);
    const chorusId = chorusRes.sceneId!;

    await api.scene.setTimeSignature(chorusId, '3/4');
    await api.projectBinding.saveSceneChordProgression({
      sceneId: chorusId,
      chordProgression: {
        key: { tonic: 'A', mode: 'minor' },
        chords: ['A:min', 'F:maj', 'G:maj', 'A:min'],
      },
      genre: 'Synthwave',
    });

    const badBars = await api.projectBinding.createTransitionScene(verseId, chorusId, 3);
    expect(badBars.success).toBe(false);
    expect(badBars.error).toMatch(/barLength/);

    const missingSrc = await api.projectBinding.createTransitionScene('nope', chorusId, 4);
    expect(missingSrc.success).toBe(false);

    const created = await api.projectBinding.createTransitionScene(verseId, chorusId, 4);
    expect(created.success).toBe(true);
    expect(created.partial).toBe(true);
    expect(created.scene).toMatchObject({
      name: 'Scene 1 → Chorus',
      displayName: 'Scene 1 → Chorus',
      sceneType: 'transition',
      transitionFromSceneId: verseId,
      transitionToSceneId: chorusId,
      barLength: 4,
      timeSignature: '3/4',
      key: 'A minor',
    });

    const after = await api.projectBinding.getCurrentProject();
    expect(after.project.activeSceneId).toBe(created.scene!.id);
    const dto = after.project.scenes.find((s) => s.id === created.scene!.id)!;
    expect(dto).toMatchObject({
      color: '#9333EA',
      bars: 4,
      timeSignature: '3/4',
      genre: 'Synthwave',
      sceneType: 'transition',
      scene_type: 'transition',
      transitionFromSceneId: verseId,
      transition_from_scene_id: verseId,
      transitionToSceneId: chorusId,
      transition_to_scene_id: chorusId,
      contractPrompt: 'Transition from Scene 1 (C major) to Chorus (A minor)',
    });
    expect(dto.chordProgression.key).toEqual({ tonic: 'A', mode: 'minor' });
    expect(dto.chordProgression.chords).toHaveLength(12);

    // Undo removes the transition scene and restores active scene.
    expect((await api.undo.undo()).ok).toBe(true);
    const undone = await api.projectBinding.getCurrentProject();
    expect(undone.project.scenes.some((s) => s.id === created.scene!.id)).toBe(false);
    expect(undone.project.activeSceneId).toBe(verseId);

    // Redo restores the transition scene with metadata intact.
    expect((await api.undo.redo()).ok).toBe(true);
    const redone = await api.projectBinding.getCurrentProject();
    const restored = redone.project.scenes.find((s) => s.id === created.scene!.id)!;
    expect(restored.sceneType).toBe('transition');
    expect(restored.transitionFromSceneId).toBe(verseId);
    expect(restored.transitionToSceneId).toBe(chorusId);
  });

  it('supports Transition Designer read methods on pluginHost', async () => {
    const api = loadBrowserShim<ShimApi>();
    const initial = await api.projectBinding.getCurrentProject();
    const sceneA = initial.project.activeSceneId;
    const synth = '@signalsandsorcery/synth-generator';
    const drums = '@signalsandsorcery/drum-generator';

    const track = (await api.pluginHost.invoke(synth, 'createTrack', [{ name: 'Lead' }], sceneA)) as { id: string; dbId?: string };
    const trackDbId = track.dbId ?? track.id;
    await api.pluginHost.invoke(synth, 'setSceneData', [sceneA, `track:${track.id}:prompt`, 'Warm lead'], sceneA);
    await api.pluginHost.invoke(synth, 'writeMidiClip', [track.id, {
      startTime: 0,
      endTime: 2,
      tempo: 120,
      notes: [{ pitch: 60, startBeat: 0, durationBeats: 1, velocity: 100 }],
    }], sceneA);

    const drumTrack = (await api.pluginHost.invoke(drums, 'createTrack', [{ name: 'Drums' }], sceneA)) as { id: string; dbId?: string };
    await api.pluginHost.invoke(drums, 'setTrackDrumKit', [drumTrack.id, { samplePath: 'web-synth://drums/kick/kick-deep.wav' }], sceneA);

    expect(await api.pluginHost.invoke(synth, 'getSceneName', [sceneA], sceneA)).toBe('Scene 1');
    expect(await api.pluginHost.invoke(synth, 'getSceneKey', [sceneA], sceneA)).toEqual({ key: 'C', mode: 'major' });

    const familyTracks = (await api.pluginHost.invoke(synth, 'listSceneFamilyTracks', [sceneA], sceneA)) as Array<{ dbId: string; name: string; prompt?: string }>;
    expect(familyTracks).toEqual([{ dbId: trackDbId, name: 'Lead', prompt: 'Warm lead' }]);

    const allTracks = (await api.pluginHost.invoke(synth, 'listSceneTracks', [sceneA], sceneA)) as Array<{ dbId: string; hasMidi: boolean }>;
    expect(allTracks.find((t) => t.dbId === trackDbId)?.hasMidi).toBe(true);
    expect(allTracks.find((t) => t.dbId === (drumTrack.dbId ?? drumTrack.id))?.hasMidi).toBe(false);

    const midi = (await api.pluginHost.invoke(synth, 'readImportableTrackMidi', [trackDbId], sceneA)) as { notes: unknown[] };
    expect(midi.notes).toHaveLength(1);

    const synthSound = await api.pluginHost.invoke(synth, 'getTrackSound', [trackDbId], sceneA);
    expect(synthSound === null || (typeof synthSound === 'object' && synthSound !== null)).toBe(true);
    expect(await api.pluginHost.invoke(drums, 'getTrackSound', [drumTrack.dbId ?? drumTrack.id], sceneA)).toMatchObject({
      kind: 'sample',
      samplePath: 'web-synth://drums/kick/kick-deep.wav',
    });
  });

  it('round-trips transition metadata through .sasplay and strips dangling endpoint refs', () => {
    const valid = buildSasplayZip({
      projectId: 'p-1',
      projectName: 'Transition Song',
      bpm: 120,
      activeSceneId: 'tr-1',
      scenes: [
        { id: 's-1', name: 'Verse', bars: 4, updatedAt: '2026-01-01T00:00:00Z' },
        { id: 's-2', name: 'Chorus', bars: 4, updatedAt: '2026-01-01T00:00:00Z' },
        {
          id: 'tr-1',
          name: 'Verse → Chorus',
          color: '#9333EA',
          sceneType: 'transition',
          transitionFromSceneId: 's-1',
          transitionToSceneId: 's-2',
          bars: 4,
          updatedAt: '2026-01-01T00:00:00Z',
        },
      ],
      tracks: [],
    });
    const parsedValid = parseSasplayZip(valid.bytes);
    expect(parsedValid.ok).toBe(true);
    if (parsedValid.ok) {
      const tr = parsedValid.project.scenes.find((s) => s.id === 'tr-1')!;
      expect(tr.sceneType).toBe('transition');
      expect(tr.transitionFromSceneId).toBe('s-1');
      expect(tr.transitionToSceneId).toBe('s-2');
    }

    const dangling = buildSasplayZip({
      projectId: 'p-2',
      projectName: 'Dangling Song',
      bpm: 120,
      activeSceneId: 'tr-1',
      scenes: [
        { id: 's-1', name: 'Verse', bars: 4, updatedAt: '2026-01-01T00:00:00Z' },
        {
          id: 'tr-1',
          name: 'Verse → Gone',
          sceneType: 'transition',
          transitionFromSceneId: 's-1',
          transitionToSceneId: 'missing-scene',
          bars: 4,
          updatedAt: '2026-01-01T00:00:00Z',
        },
      ],
      tracks: [],
    });
    const parsedDangling = parseSasplayZip(dangling.bytes);
    expect(parsedDangling.ok).toBe(true);
    if (parsedDangling.ok) {
      const tr = parsedDangling.project.scenes.find((s) => s.id === 'tr-1')!;
      expect(tr.sceneType).toBeUndefined();
      expect(tr.transitionFromSceneId).toBeUndefined();
      expect(tr.transitionToSceneId).toBeUndefined();
    }
  });
});

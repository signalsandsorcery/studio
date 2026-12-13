/**
 * Unit/integration tests for the Transition Designer orchestration service.
 *
 * Per sas-app/CLAUDE.md: real in-memory SQLite with seed data; only the audio
 * engine, project-binding engine reads, and the LLM are mocked. Covers pool
 * resolution (same-plugin narrowing + used-once), meta IO exactness against
 * the SDK-pinned shapes, the musical-context block, layer creation via the
 * engine-copy recipe (incl. self-heal + volume normalization), LIFO rollback,
 * fade semantics (drum flatten, gesture auto), and removal cleanup.
 */

import type Database from 'better-sqlite3';

let mockTestDb: Database.Database;

const mockEngine = {
  getTrackList: jest.fn<any>(),
  getOrCreateScene: jest.fn<any>(),
  copyTrackToScene: jest.fn<any>(),
  clearMidiClips: jest.fn<any>(),
  createMidiClip: jest.fn<any>(),
  setTrackVolume: jest.fn<any>(),
  setTrackName: jest.fn<any>(),
  deleteTrack: jest.fn<any>(),
  setTrackVolumeAutomation: jest.fn<any>(),
};

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn<any>().mockResolvedValue(mockEngine),
  onSharedEngineEvent: jest.fn(() => () => {}),
}));

const mockPBS = {
  getCurrentProject: jest.fn<any>(),
  getTrackMidiData: jest.fn<any>(),
  getSceneMusicalContext: jest.fn<any>(),
};
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: mockPBS,
}));

const mockLLM = {
  isAvailable: jest.fn<any>(() => true),
  generate: jest.fn<any>(),
};
jest.mock('../llm-service', () => ({
  getLLMService: () => mockLLM,
}));

const mockScheduleProjectSave = jest.fn();
jest.mock('../debounced-project-save', () => ({
  scheduleProjectSave: (...args: unknown[]) => mockScheduleProjectSave(...args),
}));

// Raw-state replay hardening: layer creation calls ensureTrackExternalFx on
// each engine copy (ValueTree copies corrupt raw VST3 patches — Diva/Serum).
const mockEnsureTrackExternalFx = jest.fn<any>().mockResolvedValue([]);
jest.mock('../track-external-fx-service', () => ({
  ensureTrackExternalFx: (...args: unknown[]) => mockEnsureTrackExternalFx(...args),
}));

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import {
  createTestDatabase,
  seedProject,
  seedScene,
  seedTrack,
  seedChordProgression,
  type ProjectSeed,
  type SceneSeed,
} from '../../../test/helpers/create-test-database';
import { FAMILY_PLUGIN_IDS, buildTransitionMusicalContext, listTransitionScenes, loadScenePool, readSceneRow, readTransitionMetas, writeFadeMeta } from '../transition-designer-service';

// Plugin data lived in the retired music DB (D-672): the host logic under test binds an in-memory stand-in.
jest.mock('../plugin-data-service', () => require('../../../test/helpers/in-memory-plugin-data-service'));

interface World {
  project: ProjectSeed;
  from: SceneSeed;
  to: SceneSeed;
  transition: SceneSeed;
  fromBassId: string;
  toBassId: string;
  fromPadId: string;
  fromDrumId: string;
}

const LLM_NOTES = [
  { pitch: 48, startBeat: 0, durationBeats: 1, velocity: 100 },
  { pitch: 55, startBeat: 4, durationBeats: 1, velocity: 90 },
  { pitch: 60, startBeat: 8, durationBeats: 2, velocity: 80 },
];

async function setupWorld(): Promise<World> {
  mockTestDb = await createTestDatabase();
  const project = seedProject(mockTestDb, { tempo: 120, active_scene_id: null });

  const cp = seedChordProgression(mockTestDb, {
    project_id: project.id,
    key_tonic: 'C',
    key_mode: 'minor',
    // Production storage format: one entry PER BEAT (`position` = beat index),
    // each per-bar chord repeated across its 4 beats. Cm·Gm·A#·Cm over 4 bars.
    chords: JSON.stringify(
      ([['C', 'min'], ['G', 'min'], ['A#', 'maj'], ['C', 'min']] as Array<[string, string]>)
        .flatMap(([root, quality], bar) =>
          [0, 1, 2, 3].map((b) => ({ root, quality, position: bar * 4 + b })),
        ),
    ),
  });

  const from = seedScene(mockTestDb, project.id, {
    name: '11111111-1111-1111-1111-111111111111',
    display_name: 'Verse',
    length_bars: 4,
  });
  const to = seedScene(mockTestDb, project.id, {
    name: '22222222-2222-2222-2222-222222222222',
    display_name: 'Drop',
    length_bars: 4,
  });
  const transition = seedScene(mockTestDb, project.id, {
    name: '33333333-3333-3333-3333-333333333333',
    display_name: 'Verse → Drop',
    length_bars: 4,
    chord_progression_id: cp.id,
  });
  mockTestDb
    .prepare(
      `UPDATE loop_sections SET scene_type = 'transition', transition_from_scene_id = ?, transition_to_scene_id = ? WHERE id = ?`,
    )
    .run(from.id, to.id, transition.id);

  const fromBass = seedTrack(mockTestDb, {
    project_id: project.id,
    scene_id: from.id,
    engine_track_id: 'eng-from-bass',
    display_name: 'Verse Bass',
    role: 'bass',
    plugin_id: FAMILY_PLUGIN_IDS.synth,
    content_type: 'midi',
  });
  mockTestDb
    .prepare('UPDATE tracks SET preset_state = ?, layer_family = ? WHERE id = ?')
    .run(JSON.stringify({ pluginState: 'SURGE-BLOB-A', synth: { name: 'Deep Sub' } }), 'harmonic', fromBass.id);

  const toBass = seedTrack(mockTestDb, {
    project_id: project.id,
    scene_id: to.id,
    engine_track_id: 'eng-to-bass',
    display_name: 'Drop Bass',
    role: 'bass',
    plugin_id: FAMILY_PLUGIN_IDS.synth,
    content_type: 'midi',
  });
  mockTestDb
    .prepare('UPDATE tracks SET preset_state = ?, layer_family = ? WHERE id = ?')
    .run(JSON.stringify({ pluginState: 'SURGE-BLOB-B', synth: { name: 'Reese' } }), 'harmonic', toBass.id);

  const fromPad = seedTrack(mockTestDb, {
    project_id: project.id,
    scene_id: from.id,
    engine_track_id: 'eng-from-pad',
    display_name: 'Warm Pad',
    role: 'pads',
    plugin_id: FAMILY_PLUGIN_IDS.synth,
    content_type: 'midi',
  });

  const fromDrum = seedTrack(mockTestDb, {
    project_id: project.id,
    scene_id: from.id,
    engine_track_id: 'eng-from-drum',
    display_name: 'Kick Groove',
    role: 'kicks',
    plugin_id: FAMILY_PLUGIN_IDS.drum,
    content_type: 'midi',
  });

  return {
    project, from, to, transition,
    fromBassId: fromBass.id,
    toBassId: toBass.id,
    fromPadId: fromPad.id,
    fromDrumId: fromDrum.id,
  };
}

beforeEach(async () => {
  jest.clearAllMocks();
  mockLLM.isAvailable.mockReturnValue(true);
  mockLLM.generate.mockResolvedValue(JSON.stringify({ notes: LLM_NOTES, role: 'bass' }));
  mockPBS.getTrackMidiData.mockResolvedValue([
    { pitch: 50, startTime: 0, duration: 1, velocity: 100, channel: 0 },
  ]);
  mockPBS.getSceneMusicalContext.mockImplementation(async (sceneId: string) => ({
    key: sceneId.startsWith('1111') ? 'G' : 'C',
    mode: 'minor',
    genre: null,
    chords: null,
    barsPerChord: null,
  }));

  let engineTrackCounter = 0;
  mockEngine.getOrCreateScene.mockResolvedValue({ ok: true, data: { sceneId: 'eng-scene-tr', created: false } });
  mockEngine.copyTrackToScene.mockImplementation(async () => ({
    ok: true,
    data: { trackId: `eng-layer-${++engineTrackCounter}` },
  }));
  mockEngine.clearMidiClips.mockResolvedValue({ ok: true });
  mockEngine.createMidiClip.mockResolvedValue({ ok: true });
  mockEngine.setTrackVolume.mockResolvedValue({ ok: true });
  mockEngine.setTrackName.mockResolvedValue({ ok: true });
  mockEngine.deleteTrack.mockResolvedValue({ ok: true });
  mockEngine.setTrackVolumeAutomation.mockResolvedValue({ ok: true });
  mockEngine.getTrackList.mockResolvedValue({ ok: true, data: [] });
});

describe('readSceneRow / listTransitionScenes', () => {
  it('reads transition metadata project-scoped', async () => {
    const world = await setupWorld();
    const row = readSceneRow(mockTestDb, world.project.id, world.transition.id);
    expect(row).toEqual({
      dbSceneId: world.transition.id,
      name: 'Verse → Drop',
      sceneType: 'transition',
      fromSceneId: world.from.id,
      toSceneId: world.to.id,
      bars: 4,
      // Migration 078: readSceneRow now surfaces the scene meter ('4/4' fallback).
      timeSignature: '4/4',
    });
    // Wrong project → null (scoping rule).
    expect(readSceneRow(mockTestDb, 'other-project', world.transition.id)).toBeNull();
    // Regular scene → sceneType 'scene'.
    expect(readSceneRow(mockTestDb, world.project.id, world.from.id)?.sceneType).toBe('scene');
  });

  it('lists only transition scenes', async () => {
    const world = await setupWorld();
    const transitions = listTransitionScenes(mockTestDb, world.project.id);
    expect(transitions.map((t) => t.dbSceneId)).toEqual([world.transition.id]);
  });
});

describe('loadScenePool', () => {
  it('applies the same-panel narrowing per family and flags used sources', async () => {
    const world = await setupWorld();

    // Consume the from-bass via a fade meta, then reload the pool.
    writeFadeMeta(world.project.id, FAMILY_PLUGIN_IDS.synth, world.transition.id, 'layer-x', {
      direction: 'out', gesture: 'build', sourceTrackDbId: world.fromBassId,
      sourceSceneId: world.from.id, sourceName: 'Verse Bass', soundLabel: 'Deep Sub', sliderPos: 0.5,
    });
    const metas = readTransitionMetas(mockTestDb, world.project.id, world.transition.id);
    const pool = loadScenePool(mockTestDb, world.project.id, world.from.id, metas.usedSourceDbIds);

    const byId = new Map(pool.map((t) => [t.dbId, t]));
    // Synth panel tracks land in the synth family; the drum track in drum.
    expect(byId.get(world.fromBassId)?.family).toBe('synth');
    expect(byId.get(world.fromPadId)?.family).toBe('synth');
    expect(byId.get(world.fromDrumId)?.family).toBe('drum');
    // Used-once flag derives from metas alone.
    expect(byId.get(world.fromBassId)?.used).toBe(true);
    expect(byId.get(world.fromPadId)?.used).toBe(false);
  });
});

describe('buildTransitionMusicalContext', () => {
  it('builds the generateWithLLM-shaped context block for the transition scene', async () => {
    const world = await setupWorld();
    const ctx = buildTransitionMusicalContext(mockTestDb, world.project.id, world.transition.id);
    expect(ctx.key).toBe('C');
    expect(ctx.mode).toBe('minor');
    expect(ctx.bpm).toBe(120);
    expect(ctx.bars).toBe(4);
    expect(ctx.block).toContain('Musical Context:');
    expect(ctx.block).toContain('- Key: C minor');
    expect(ctx.block).toContain('- BPM: 120');
    expect(ctx.block).toContain('- Bars: 4');
    // Chord symbols use the quality map (min → m) with beat timing.
    expect(ctx.block).toContain('Cm (beat 0-4)');
    expect(ctx.block).toContain('- Total clip length: 16 quarter-note beats (4 bars of 4/4)');
  });
});


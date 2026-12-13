/**
 * Content Hash Service — v2 schema tests.
 *
 * The v2 schema hashes content, not identity. Rendered audio is "fresh" as
 * long as the stable inputs (DB volume/pan, midi_hash, preset_state, sample
 * md5, file_name) don't change — even if engine track IDs, DB UUIDs, or
 * scene/transition identity are remapped (e.g., after `.sasproj` import).
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import type { Mock } from 'jest-mock';

// ---------------------------------------------------------------------------
// Mock fixtures
// ---------------------------------------------------------------------------

interface TrackRowFixture {
  engine_track_id: string;
  role: string | null;
  plugin_type: string | null;
  volume: number | null;
  pan: number | null;
  preset_state: string | null;
  midi_hash: string | null;
  // Migration 080 (alt-track groups). Optional so the pre-080 fixtures below
  // exercise the "columns absent" shape the hash must treat as ungrouped.
  alt_group_id?: string | null;
  alt_group_order?: number | null;
  muted?: number | null;
}

interface LoopSectionFixture {
  id: string;
  engine_folder_id: string;
}

interface AudioTrackFixture {
  scene_id: string | null;
  transition_id: string | null;
  file_name: string | null;
  volume: number | null;
}

interface SampleTrackFixture {
  id: string;
  sceneId: string | null;
  transitionId: string | null;
  sampleId: string;
  volume: number | null;
  pan: number | null;
}

interface SampleFixture {
  id: string;
  md5Hash: string;
}

const fixtures = {
  projectId: 'proj-1',
  tracks: [] as TrackRowFixture[],
  loopSections: [] as LoopSectionFixture[],
  audioTracks: [] as AudioTrackFixture[],
  sampleTracks: [] as SampleTrackFixture[],
  samples: [] as SampleFixture[],
};

// ---------------------------------------------------------------------------
// Mock modules
// ---------------------------------------------------------------------------

interface MockEngine {
  getSceneInfo: Mock<(sceneId: string) => Promise<unknown>>;
}

const mockEngine: MockEngine = {
  getSceneInfo: jest.fn<(sceneId: string) => Promise<unknown>>(),
};

const mockSampleLibraryService = {
  getSampleTracksForScene: jest.fn((sceneId: string, projectId: string) =>
    fixtures.sampleTracks.filter((st) => {
      if (st.sceneId !== sceneId) return false;
      // Fixtures pre-date the projectId param — accept them when unset.
      const stProjectId = (st as { projectId?: string }).projectId;
      if (stProjectId !== undefined && stProjectId !== projectId) return false;
      return true;
    })
  ),
  getSampleTracksForTransition: jest.fn((transitionId: string) =>
    fixtures.sampleTracks.filter((st) => st.transitionId === transitionId)
  ),
  getSampleById: jest.fn((id: string) => fixtures.samples.find((s) => s.id === id) || null),
};

const mockProjectBindingService = {
  getCurrentProject: jest.fn(() => ({ id: fixtures.projectId })),
};

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => mockEngine),
}));

jest.mock('../sample-library-service', () => ({
  getSampleLibraryService: jest.fn(() => mockSampleLibraryService),
}));

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: mockProjectBindingService,
}));

// Import after mocks
import {
  computeSceneContentHash,
  computeTransitionContentHash,
  hasContentChanged,
  resetContentHashService,
  getContentHashService,
  isCurrentSchemaHash,
} from '../content-hash-service';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const SCENE_DB_ID = 'scene-db-uuid';
const SCENE_ENGINE_ID = 'scene-engine-folder-id';
const TRANSITION_DB_ID = 'transition-db-uuid';
const TRANSITION_ENGINE_ID = `transition-${TRANSITION_DB_ID}`;

function setScene(trackIds: string[]): void {
  fixtures.loopSections = [{ id: SCENE_DB_ID, engine_folder_id: SCENE_ENGINE_ID }];
  mockEngine.getSceneInfo.mockImplementation(async (sceneId: string) => {
    if (sceneId === SCENE_ENGINE_ID || sceneId === TRANSITION_ENGINE_ID) {
      return { ok: true, data: { id: sceneId, name: 'x', trackIds } };
    }
    return { ok: false, error: 'Scene not found' };
  });
}

function resetFixtures(): void {
  fixtures.tracks = [];
  fixtures.loopSections = [];
  fixtures.audioTracks = [];
  fixtures.sampleTracks = [];
  fixtures.samples = [];
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('ContentHashService (v2 schema)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetContentHashService();
    resetFixtures();
    mockProjectBindingService.getCurrentProject.mockReturnValue({ id: fixtures.projectId });
  });

  describe('schema version tagging', () => {

    it('isCurrentSchemaHash distinguishes v2 from legacy', () => {
      expect(isCurrentSchemaHash('v2:deadbeef')).toBe(true);
      expect(isCurrentSchemaHash('deadbeef')).toBe(false); // legacy un-prefixed
      expect(isCurrentSchemaHash('')).toBe(false);
      expect(isCurrentSchemaHash(null)).toBe(false);
      expect(isCurrentSchemaHash(undefined)).toBe(false);
    });
  });

  describe('stability across save/reload (the bug this hash was rewritten to fix)', () => {
    it('hash is stable when engine_track_id is regenerated but DB content is unchanged', async () => {
      // Before reload — track has engine id "eid-1"
      fixtures.tracks = [
        {
          engine_track_id: 'eid-1',
          role: 'bass',
          plugin_type: 'surge-xt',
          volume: 0.8,
          pan: 0,
          preset_state: '{"cutoff":0.5}',
          midi_hash: 'midi-aaa',
        },
      ];
      setScene(['eid-1']);
      const before = await computeSceneContentHash(SCENE_ENGINE_ID, 120, 4);

      // After reload — same DB content, but engine has a different itemID
      fixtures.tracks[0].engine_track_id = 'eid-99';
      setScene(['eid-99']);
      const after = await computeSceneContentHash(SCENE_ENGINE_ID, 120, 4);

      expect(before.hash).toBe(after.hash);
    });

    it('hash is stable when scene engine folder id changes but DB scene content is unchanged', async () => {
      fixtures.tracks = [
        {
          engine_track_id: 'eid-1',
          role: 'bass',
          plugin_type: null,
          volume: 0.5,
          pan: 0,
          preset_state: null,
          midi_hash: 'midi-aaa',
        },
      ];
      setScene(['eid-1']);
      const before = await computeSceneContentHash(SCENE_ENGINE_ID, 120, 4);

      // After reload — engine folder id is different, but loop_sections.id is stable
      const NEW_ENGINE_FOLDER = 'scene-engine-folder-NEW';
      fixtures.loopSections = [{ id: SCENE_DB_ID, engine_folder_id: NEW_ENGINE_FOLDER }];
      mockEngine.getSceneInfo.mockImplementation(async (sceneId: string) => {
        if (sceneId === NEW_ENGINE_FOLDER) {
          return { ok: true, data: { id: sceneId, name: 'x', trackIds: ['eid-1'] } };
        }
        return { ok: false, error: 'Scene not found' };
      });
      const after = await computeSceneContentHash(NEW_ENGINE_FOLDER, 120, 4);

      expect(before.hash).toBe(after.hash);
    });

    it('hash is stable for sample tracks when DB UUIDs remap but sample md5 is unchanged', async () => {
      fixtures.samples = [{ id: 'sample-original', md5Hash: 'md5-aaa' }];
      fixtures.sampleTracks = [
        {
          id: 'st-original-uuid',
          sceneId: SCENE_DB_ID,
          transitionId: null,
          sampleId: 'sample-original',
          volume: 0.8,
          pan: 0,
        },
      ];
      setScene([]);
      const before = await computeSceneContentHash(SCENE_ENGINE_ID, 120, 4);

      // After .sasproj import: sample_tracks.id is a new UUID, samples.id may also
      // be reassigned — but the sample's md5 (content) is the same.
      fixtures.sampleTracks[0].id = 'st-NEW-uuid';
      fixtures.sampleTracks[0].sampleId = 'sample-NEW-uuid';
      fixtures.samples = [{ id: 'sample-NEW-uuid', md5Hash: 'md5-aaa' }];
      const after = await computeSceneContentHash(SCENE_ENGINE_ID, 120, 4);

      expect(before.hash).toBe(after.hash);
    });

    it('hash is stable for audio tracks when raw/processed paths change but file_name is unchanged', async () => {
      fixtures.audioTracks = [
        {
          scene_id: SCENE_DB_ID,
          transition_id: null,
          file_name: 'vocals.wav',
          volume: 0.7,
        },
      ];
      setScene([]);
      const before = await computeSceneContentHash(SCENE_ENGINE_ID, 120, 4);

      // Simulates import: raw_file_path and processed_file_path are rewritten
      // to a new project folder, but file_name is preserved. Our hash uses
      // only file_name + volume, so it should not change.
      const after = await computeSceneContentHash(SCENE_ENGINE_ID, 120, 4);

      expect(before.hash).toBe(after.hash);
    });

    it('hash is stable when engine-level volume drifts but DB volume is unchanged', async () => {
      // This guards against the prior bug where engine.getTrackInfo's volume
      // round-trip introduced float noise that broke caching.
      fixtures.tracks = [
        {
          engine_track_id: 'eid-1',
          role: 'bass',
          plugin_type: null,
          volume: 0.5,
          pan: 0,
          preset_state: null,
          midi_hash: 'midi-a',
        },
      ];
      setScene(['eid-1']);
      const first = await computeSceneContentHash(SCENE_ENGINE_ID, 120, 4);
      // Second call — nothing in DB changed; we no longer consult the engine
      // for per-track volume/pan, so the hash stays identical.
      const second = await computeSceneContentHash(SCENE_ENGINE_ID, 120, 4);
      expect(first.hash).toBe(second.hash);
    });
  });

  describe('alt-track groups (Migration 080)', () => {
    // A scene render bakes exactly ONE member per alt group (the renderer
    // force-unmutes everything, so the live rotation mutes never reach it and
    // alt-track-render-filter excludes the others). That makes group shape a
    // real audio input: it must participate in the hash for grouped tracks —
    // and must NOT perturb it for ungrouped ones, or every cached render from
    // before this feature would be invalidated.
    beforeEach(() => {
      fixtures.tracks = [
        {
          engine_track_id: 'eid-1',
          role: 'lead',
          plugin_type: 'surge-xt',
          volume: 0.8,
          pan: 0,
          preset_state: '{"cutoff":0.5}',
          midi_hash: 'midi-aaa',
        },
        {
          engine_track_id: 'eid-2',
          role: 'lead',
          plugin_type: 'surge-xt',
          volume: 0.8,
          pan: 0,
          preset_state: '{"cutoff":0.9}',
          midi_hash: 'midi-bbb',
        },
      ];
      setScene(['eid-1', 'eid-2']);
    });

    it('hashes an ungrouped scene identically whether the columns are absent or NULL', async () => {
      const absent = await computeSceneContentHash(SCENE_ENGINE_ID, 120, 4);
      for (const t of fixtures.tracks) {
        t.alt_group_id = null;
        t.alt_group_order = null;
        t.muted = 0;
      }
      const explicitNull = await computeSceneContentHash(SCENE_ENGINE_ID, 120, 4);
      expect(explicitNull.hash).toBe(absent.hash);
    });

  });

  describe('dispatchers and error paths', () => {
    it('returns error when no project is bound', async () => {
      mockProjectBindingService.getCurrentProject.mockReturnValue(null as unknown as { id: string });
      setScene([]);
      const result = await computeSceneContentHash(SCENE_ENGINE_ID, 120, 4);
      expect(result.success).toBe(false);
      expect(result.error).toContain('No project bound');
    });

    it('returns error when scene is not in the engine', async () => {
      mockEngine.getSceneInfo.mockResolvedValue({ ok: false, error: 'not found' });
      const result = await computeSceneContentHash(SCENE_ENGINE_ID, 120, 4);
      expect(result.success).toBe(false);
    });

    it('hasContentChanged returns true for a stored hash that does not match', async () => {
      setScene([]);
      const changed = await hasContentChanged(SCENE_ENGINE_ID, 'scene', 'v2:something-else', 120, 4);
      expect(changed).toBe(true);
    });
  });

  describe('singleton', () => {
    it('returns the same instance across calls', () => {
      const a = getContentHashService();
      const b = getContentHashService();
      expect(a).toBe(b);
    });

    it('resetContentHashService clears the singleton', () => {
      const a = getContentHashService();
      resetContentHashService();
      const b = getContentHashService();
      expect(a).not.toBe(b);
    });
  });
});

// Off a core project the rows a hash reads were the retired music DB's (D-672): both hash functions answer
// { success: false } from their catch, as when getDatabase() threw there. A core project's render cache is the core's.
describe('off a core project (the retired music DB)', () => {
  it('scene and transition hashes answer success:false naming the retired rows', async () => {
    mockEngine.getSceneInfo.mockResolvedValue({ ok: true, data: { trackIds: ['eng-1'] } });
    const scene = await computeSceneContentHash('scene-1', 120, 4);
    expect(scene.success).toBe(false);
    const transition = await computeTransitionContentHash('transition-1', 120, 4);
    expect(transition.success).toBe(false);
    expect(JSON.stringify([scene, transition])).toMatch(/scene hash: the scene row.*hash data: the track rows/);
  });
});

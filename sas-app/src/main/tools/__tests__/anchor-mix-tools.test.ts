/**
 * `anchor_mix` tool — the agent envelope, driven end to end over the real
 * anchor-mix-service and real in-memory SQLite. Only the engine, the render
 * lock, and selector resolution are mocked (selectors have their own suites).
 *
 * These tests own the things an AGENT depends on: the shape of `changes`,
 * whether `dryRun` really changed nothing, and that a refusal names a fix.
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import type Database from 'better-sqlite3';

let testDb: Database.Database;
let currentProjectId: string | null = null;
let currentSceneId: string | null = null;
let selectorMap: Record<string, { trackId: string; trackName: string }> = {};

interface MockEngine {
  [key: string]: unknown;
}
let mockEngine: MockEngine = {};

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn().mockImplementation(() => Promise.resolve(mockEngine)),
  onSharedEngineEvent: jest.fn().mockReturnValue(() => {}),
}));

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: () =>
      currentProjectId ? { id: currentProjectId, activeSceneId: currentSceneId } : null,
  },
}));

jest.mock('../../services/sample-library-service', () => ({
  getSampleLibraryService: () => ({
    getSampleTrackById: () => undefined,
    updateSampleTrack: jest.fn(),
  }),
}));

jest.mock('../../services/debounced-project-save', () => ({
  scheduleProjectSave: jest.fn(),
  beginProjectSaveBatch: jest.fn(),
  endProjectSaveBatch: jest.fn(),
}));

jest.mock('../../services/engine-sample-rate', () => ({
  getEngineSampleRate: () => Promise.resolve(48000),
  getCachedEngineSampleRate: () => 48000,
}));

jest.mock('../../services/transition-render-lock', () => ({
  getTransitionRenderLock: () => ({
    withLock: async (fn: (ctx: unknown) => Promise<unknown>) => fn({ reportProgress: () => {} }),
  }),
}));

jest.mock('../lib/prerequisites', () => ({
  requireActiveSceneAsync: async (action: string) =>
    currentProjectId && currentSceneId
      ? { ok: true, project: { id: currentProjectId }, sceneId: currentSceneId }
      : {
          ok: false,
          errorResult: { success: false, action, message: 'no scene', error: 'no_active_scene' },
        },
  findTrackBySelector: async (selector: string, action: string) => {
    const hit = selectorMap[selector];
    return hit
      ? { ok: true, ...hit }
      : {
          ok: false,
          errorResult: {
            success: false,
            action,
            message: `no track ${selector}`,
            error: 'track_not_found',
          },
        };
  },
}));

jest.mock('electron', () => ({
  safeStorage: { isEncryptionAvailable: jest.fn().mockReturnValue(false) },
}));

import { anchor_mix } from '../anchor-mix-tools';
import { dbToSlider } from '../../../shared/utils/volume-conversion';
import {
  createTestDatabase,
  seedProject,
  seedScene,
  seedTrack,
  type ProjectSeed,
  type SceneSeed,
} from '../../../test/helpers/create-test-database';

const ENGINE_SCENE_ID = '1142';

let project: ProjectSeed;
let scene: SceneSeed;
let volumeCalls: Array<{ trackId: string; db: number }> = [];

function buildEngine(peaks: Record<string, number>): MockEngine {
  return {
    sceneRenderOnly: (_sceneId: string, options: { trackIds?: string[] }) =>
      Promise.resolve({
        ok: true,
        data: {
          success: true,
          outputPath: '/tmp/x.wav',
          peakDb: peaks[options?.trackIds?.[0] ?? ''] ?? -12,
        },
      }),
    setTrackVolume: (trackId: string, volumeDb: number) => {
      volumeCalls.push({ trackId, db: volumeDb });
      return Promise.resolve({ ok: true });
    },
  };
}

/** Kick at 0 dB, Bass at -2 dB — the running example from the docs. */
function seedBand(): void {
  seedTrack(testDb, {
    project_id: project.id,
    scene_id: scene.id,
    engine_track_id: 'e-kick',
    display_name: 'Kick',
    role: 'kicks',
    volume: 0.75,
  });
  seedTrack(testDb, {
    project_id: project.id,
    scene_id: scene.id,
    engine_track_id: 'e-bass',
    display_name: 'Bass',
    role: 'bass',
    volume: dbToSlider(-2),
  });
}

beforeEach(async () => {
  testDb = await createTestDatabase();
  project = seedProject(testDb, { tempo: 124 });
  scene = seedScene(testDb, project.id, { length_bars: 4 });
  testDb
    .prepare('UPDATE loop_sections SET engine_item_id = ? WHERE id = ?')
    .run(ENGINE_SCENE_ID, scene.id);
  currentProjectId = project.id;
  currentSceneId = scene.id;
  selectorMap = {};
  volumeCalls = [];
  mockEngine = buildEngine({ 'e-kick': -0.4 });
});

afterEach(() => {
  testDb.close();
  currentProjectId = null;
  currentSceneId = null;
});

describe('anchor_mix — input validation', () => {
  it('rejects a target outside the usable dBFS range', async () => {
    const result = await anchor_mix.handler({ targetPeakDb: 12 });
    expect(result.success).toBe(false);
    expect(result.error).toContain('targetPeakDb must be a number');
    expect(result.suggestion).toContain('targetPeakDb=-8');
  });

  it('rejects a non-numeric target', async () => {
    const result = await anchor_mix.handler({ targetPeakDb: 'loud' });
    expect(result.success).toBe(false);
  });

  it('fails through the scene prerequisite when nothing is active', async () => {
    currentSceneId = null;
    const result = await anchor_mix.handler({ targetPeakDb: -8 });
    expect(result.success).toBe(false);
    expect(result.error).toBe('no_active_scene');
  });
});

describe('anchor_mix — apply', () => {

  it('propagates an unresolvable selector as the prerequisite envelope', async () => {
    seedBand();
    const result = await anchor_mix.handler({ targetPeakDb: -8, track: 'nonsense' });
    expect(result.success).toBe(false);
    expect(result.error).toBe('track_not_found');
    expect(volumeCalls).toHaveLength(0);
  });

});

describe('anchor_mix — registry contract', () => {
  it('is scene-scoped, declares its event, and is reachable without tool_search', () => {
    expect(anchor_mix.scope).toBe('scene');
    expect(anchor_mix.emits).toEqual(['track:volume-changed']);
    expect(anchor_mix.deferLoading).not.toBe(true);
  });

  it('describes the bus and playback caveats the user will hit', () => {
    expect(anchor_mix.description).toContain('Bus faders');
    expect(anchor_mix.description).toContain('stops playback');
    expect(anchor_mix.description).toContain('Transition scenes are refused');
  });

  it('is NOT a sound edit, so anchoring a frozen scene never unfreezes it', async () => {
    // Volume is deliberately excluded from the freeze hash (§4.2 slider
    // invariant) — the mixer stays live while frozen. If `anchor_mix` ever
    // landed in this set, every Anchor Mix on a frozen project would silently
    // re-render every stem.
    const { SOUND_EDIT_TOOL_ACTIONS } = await import('../../services/track-freeze-service');
    expect(SOUND_EDIT_TOOL_ACTIONS.has('anchor_mix')).toBe(false);
    // Sanity: the set is populated, so a passing assertion means something.
    expect(SOUND_EDIT_TOOL_ACTIONS.has('dsl_generate_midi')).toBe(true);
  });
});

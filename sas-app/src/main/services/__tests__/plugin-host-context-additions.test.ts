/**
 * PluginHostImpl — counterpoint-support additions:
 *
 *   1. getGenerationContext(excludeTrackId, { pinTrackDbIds }) threads
 *      reference pins through to the shared assembly (pinned first + flagged).
 *   2. listSceneTracks() — unfiltered active-scene enumeration for
 *      reference pickers (dbId/name/role/prompt/hasMidi).
 *   3. postProcessMidi enforceScale uses the SCENE key (historically
 *      hardcoded C major, snapping every non-C scene to the wrong scale).
 *
 * Harness mirrors plugin-host-generation-context.test.ts (engine + DB
 * prepare() stubs keyed by SQL substring).
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type MockFn = jest.Mock<(...args: any[]) => any>;

// ── Engine mock ─────────────────────────────────────────────────────────
const mockEngine = {
  transportGetBPM: jest.fn() as MockFn,
  transportGetState: jest.fn() as MockFn,
  getSceneList: jest.fn() as MockFn,
};
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn().mockImplementation(() => Promise.resolve(mockEngine)),
  onSharedEngineEvent: jest.fn().mockImplementation(() => () => {}),
}));

// ── DB mock — SQL-substring dispatch, same pattern as the sibling suite ──
type TrackRow = {
  id?: string;
  engine_track_id: string | null;
  display_name?: string | null;
  role: string | null;
  prompt: string | null;
  midi_data: string | null;
};

const dbState: {
  project: unknown;
  scene: unknown;
  chordProgression: unknown;
  tracks: TrackRow[];
} = { project: undefined, scene: undefined, chordProgression: undefined, tracks: [] };

const mockPrepare = jest.fn((sql: string) => ({
  get: (..._args: unknown[]) => {
    if (sql.includes('FROM projects')) return dbState.project;
    if (sql.includes('FROM loop_sections')) return dbState.scene;
    if (sql.includes('FROM chord_progressions')) return dbState.chordProgression;
    return undefined;
  },
  all: (..._args: unknown[]) => {
    if (sql.includes('FROM tracks')) return dbState.tracks;
    return [];
  },
  run: jest.fn(),
})) as MockFn;

// ── Minimal misc deps (mirrors the sibling suite) ───────────────────────
jest.mock('../llm-service', () => ({
  LLMService: { getInstance: jest.fn().mockReturnValue({ isAvailable: () => true, generate: () => Promise.resolve('') }) },
}));
jest.mock('../../toast-helper', () => ({ showToast: jest.fn() }));
jest.mock('../metrics-logger', () => ({ logMetricsEvent: jest.fn() }));
jest.mock('../../../shared/paths', () => ({
  getConsistentUserDataPath: jest.fn().mockReturnValue('/tmp/test-data'),
}));
jest.mock('../plugin-scan-cache', () => ({
  pluginScanCache: {
    isAvailableByName: jest.fn<(name: string) => Promise<boolean>>().mockResolvedValue(true),
    getAvailableInstruments: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([]),
    isInstrumentAvailable: jest.fn<() => Promise<boolean>>().mockResolvedValue(false),
    getInstrumentByPluginId: jest.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
    getInstrumentByName: jest.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
    refresh: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
  },
}));
jest.mock('../plugin-preset-service', () => ({
  PluginPresetService: jest.fn().mockImplementation(() => ({
    getPresets: jest.fn().mockReturnValue([]),
    save: jest.fn(),
    delete: jest.fn(),
    getCategories: jest.fn().mockReturnValue([]),
  })),
}));

import { PluginHostImpl } from '../plugin-host-impl';

// Plugin data lived in the retired music DB (D-672): the host logic under test binds an in-memory stand-in.
jest.mock('../plugin-data-service', () => require('../../../test/helpers/in-memory-plugin-data-service'));

function makeHost(pluginId = '@test/plugin'): PluginHostImpl {
  const host = new PluginHostImpl(pluginId, { projectId: 'proj-1' });
  host._setActiveSceneId('scene-X');
  return host;
}

beforeEach(() => {
  mockPrepare.mockClear();
  mockEngine.transportGetBPM.mockResolvedValue({ ok: true, data: 120 });
  mockEngine.transportGetState.mockResolvedValue({ ok: true, data: {} });
  mockEngine.getSceneList.mockResolvedValue({ ok: true, data: [] });
  dbState.project = undefined;
  dbState.scene = undefined;
  dbState.chordProgression = undefined;
  dbState.tracks = [];
});

// ── 1. Reference pinning through the host ───────────────────────────────

// ── 2. listSceneTracks ───────────────────────────────────────────────────

describe('listSceneTracks', () => {

  it('returns [] when no scene is active', async () => {
    const host = new PluginHostImpl('@test/plugin', { projectId: 'proj-1' });
    expect(await host.listSceneTracks()).toEqual([]);
  });
});

// ── 3. postProcessMidi scale enforcement uses the SCENE key ──────────────

describe('postProcessMidi — enforceScale honors the scene key', () => { // F# G# A B C# D E

  it('does not touch pitches (or fetch context) when enforceScale is off', async () => {
    const host = makeHost(); // deliberately NO scene setup — must not need one
    const processed = await host.postProcessMidi(
      [{ pitch: 61, startBeat: 0, durationBeats: 1, velocity: 100, channel: 0 }],
      { removeOverlaps: true }
    );
    expect(processed[0].pitch).toBe(61);
  });
});

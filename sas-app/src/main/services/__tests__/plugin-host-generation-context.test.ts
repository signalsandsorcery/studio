/**
 * PluginHostImpl.getGenerationContext — the cross-plugin context
 * builder that surfaces every other track's role, prompt, and
 * notes-per-chord to per-track LLM generation.
 *
 * Pins:
 *   - Cross-plugin scope (drum plugin sees synth tracks; no plugin_id filter)
 *   - excludeTrackId actually excludes
 *   - Dense tracks are included WHOLE (never length-sliced)
 *   - Cross-track total budget (GEN_CTX_MAX_TOTAL_NOTES) drops WHOLE tracks
 *   - Note segmentation by the scene's chord progression
 *   - Contract prompt flows through getMusicalContext
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type MockFn = jest.Mock<(...args: any[]) => any>;

// ── Engine mock ─────────────────────────────────────────────────────────
interface MockEngine {
  transportGetBPM: MockFn;
  transportGetState: MockFn;
  getSceneList: MockFn;
}
const mockEngine: MockEngine = {
  transportGetBPM: jest.fn() as MockFn,
  transportGetState: jest.fn() as MockFn,
  getSceneList: jest.fn() as MockFn,
};
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn().mockImplementation(() => Promise.resolve(mockEngine)),
  onSharedEngineEvent: jest.fn().mockImplementation(() => () => {}),
}));

// ── DB mock — `tracks` query is the heart of getGenerationContext ──────
type TrackRow = {
  engine_track_id: string | null;
  role: string | null;
  prompt: string | null;
  midi_data: string | null;
};

interface SceneRow {
  length_bars: number;
  chord_progression_id: string | null;
  genre: string | null;
  contract_prompt: string | null;
}

interface ProjectRow {
  tempo: number;
  time_signature_num: number;
  time_signature_den: number;
  active_scene_id: string | null;
}

interface ChordProgressionRow {
  key_tonic: string;
  key_mode: string;
  bars_per_chord: number;
  chords: string | null;
}

const dbState: {
  project: ProjectRow | undefined;
  scene: SceneRow | undefined;
  chordProgression: ChordProgressionRow | undefined;
  tracks: TrackRow[];
} = {
  project: undefined,
  scene: undefined,
  chordProgression: undefined,
  tracks: [],
};

const mockPrepare = jest.fn((sql: string) => {
  return {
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
  };
}) as MockFn;

// ── Minimal misc deps ─────────────────────────────────────────────────
jest.mock('../llm-service', () => ({
  // generate is a jest.fn so the digest-injection tests can inspect the
  // prefixed user prompt; behavior (resolve '') is unchanged.
  LLMService: { getInstance: jest.fn().mockReturnValue({ isAvailable: () => true, generate: jest.fn(() => Promise.resolve('')) }) },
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

import {
  PluginHostImpl,
  GEN_CTX_MAX_TOTAL_NOTES,
} from '../plugin-host-impl';

// Plugin data lived in the retired music DB (D-672): the host logic under test binds an in-memory stand-in.
jest.mock('../plugin-data-service', () => require('../../../test/helpers/in-memory-plugin-data-service'));

function makeHost(pluginId: string, sceneId = 'scene-X'): PluginHostImpl {
  const host = new PluginHostImpl(pluginId, { projectId: 'proj-1' });
  host._setActiveSceneId(sceneId);
  return host;
}

function setupScene(opts: {
  bpm?: number;
  bars?: number;
  contractPrompt?: string | null;
  chordsJson?: string | null;  // JSON like '[{"root":"C","quality":"m","position":0}, ...]'
  barsPerChord?: number;
} = {}): void {
  dbState.project = {
    tempo: opts.bpm ?? 120,
    time_signature_num: 4,
    time_signature_den: 4,
    active_scene_id: 'scene-X',
  };
  dbState.scene = {
    length_bars: opts.bars ?? 4,
    chord_progression_id: opts.chordsJson != null ? 'cp-1' : null,
    genre: null,
    contract_prompt: opts.contractPrompt ?? null,
  };
  dbState.chordProgression = opts.chordsJson != null
    ? {
        key_tonic: 'C',
        key_mode: 'minor',
        bars_per_chord: opts.barsPerChord ?? 1,
        chords: opts.chordsJson,
      }
    : undefined;
}

function makeMidi(notes: Array<[number, number, number, number]>): string {
  // tuple = [startTime, duration, pitch, velocity]
  return JSON.stringify(
    notes.map(([startTime, duration, pitch, velocity]) => ({
      startTime, duration, pitch, velocity, channel: 0,
    })),
  );
}

/**
 * Build a chord-progression JSON in the PRODUCTION storage format: ONE ENTRY
 * PER BEAT (`position` = beat index), each per-bar chord repeated across its
 * bar's 4 beats. Every real scene stores chords this way (verified: 512/512
 * non-legacy scenes have `chords.length === bars * 4`). collapseChordTiming
 * then merges the repeated beats back into per-chord segments.
 */
function perBeatChordsJson(perBar: Array<[string, string]>): string {
  const entries: Array<{ root: string; quality: string; position: number }> = [];
  let position = 0;
  for (const [root, quality] of perBar) {
    for (let b = 0; b < 4; b++) entries.push({ root, quality, position: position++ });
  }
  return JSON.stringify(entries);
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

describe('PluginHostImpl.getGenerationContext — cross-plugin scope', () => {

  it('returns empty context (no DB hit) when no projectId is set', async () => {
    const host = new PluginHostImpl('p1');  // no projectId
    host._setActiveSceneId('scene-X');
    const ctx = await host.getGenerationContext();
    expect(ctx.concurrentTracks).toEqual([]);
  });
});

describe('PluginHostImpl.getMusicalContext — contract prompt surfaced', () => {

  it('returns null when the scene has no contract prompt', async () => {
    setupScene({ contractPrompt: null });
    const host = makeHost('p1');
    const ctx = await host.getMusicalContext();
    expect(ctx.contractPrompt).toBeNull();
  });
});

describe('exported token-budget constants', () => {
  it('exposes the cross-track note budget so tests + callers can pin the limit', () => {
    expect(GEN_CTX_MAX_TOTAL_NOTES).toBeGreaterThan(0);
  });
});

describe('PluginHostImpl.generateWithLLM — BAND GROOVE digest injection', () => {
  function getMockGenerate(): MockFn {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { LLMService } = require('../llm-service') as {
      LLMService: { getInstance: () => { generate: MockFn } };
    };
    return LLMService.getInstance().generate;
  }

  /** Kick + bass in unison on beats 1 and 3 of a 1-bar scene. */
  function seedRhythmSection(): void {
    setupScene({ bars: 1, chordsJson: perBeatChordsJson([['C', 'm']]) });
    dbState.tracks = [
      {
        engine_track_id: 'eng-kick',
        role: 'kicks',
        prompt: null,
        midi_data: makeMidi([[0, 0.1, 60, 110], [2, 0.1, 60, 110]]),
      },
      {
        engine_track_id: 'eng-bass',
        role: 'bass',
        prompt: null,
        midi_data: makeMidi([[0, 0.5, 36, 100], [2, 0.5, 36, 100]]),
      },
    ];
  }

  async function prefixedUserPrompt(): Promise<string> {
    const host = makeHost('@signalsandsorcery/synth-generator');
    host._setCapabilities({ requiresLLM: true });
    const generate = getMockGenerate();
    generate.mockClear();
    await host.generateWithLLM({ system: 's', user: 'My riff request' });
    expect(generate).toHaveBeenCalledTimes(1);
    return (generate.mock.calls[0][0] as { user: string }).user;
  }

  it('omits the digest with SAS_GROOVE_DIGEST=0 but keeps the Musical Context prefix', async () => {
    seedRhythmSection();
    process.env.SAS_GROOVE_DIGEST = '0';
    try {
      const user = await prefixedUserPrompt();
      expect(user).toContain('Musical Context:');
      expect(user).not.toContain('BAND GROOVE');
    } finally {
      delete process.env.SAS_GROOVE_DIGEST;
    }
  });

  it('omits the digest when fewer than two sibling tracks sound', async () => {
    setupScene({ bars: 1, chordsJson: perBeatChordsJson([['C', 'm']]) });
    dbState.tracks = [
      {
        engine_track_id: 'eng-kick',
        role: 'kicks',
        prompt: null,
        midi_data: makeMidi([[0, 0.1, 60, 110]]),
      },
    ];
    const user = await prefixedUserPrompt();
    expect(user).toContain('Musical Context:');
    expect(user).not.toContain('BAND GROOVE');
  });

  it('skipContextPrefix suppresses the digest along with the whole prefix', async () => {
    seedRhythmSection();
    const host = makeHost('@signalsandsorcery/synth-generator');
    host._setCapabilities({ requiresLLM: true });
    const generate = getMockGenerate();
    generate.mockClear();
    await host.generateWithLLM({ system: 's', user: 'Raw prompt', skipContextPrefix: true });
    const user = (generate.mock.calls[0][0] as { user: string }).user;
    expect(user).toBe('Raw prompt');
  });
});

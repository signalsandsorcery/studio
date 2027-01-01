/**
 * Progress-reporting contract of generateEnsemble (SDK 3.11.0
 * services.reportStep): stage sequence for a clean run, loop counts reaching
 * done === total, non-decreasing percentFloor, and the guided-retry stage.
 * Harness mirrors ensemble-generation.test.ts (kept separate on purpose —
 * new coverage lands in new files).
 */

import type {
  GenerationServices,
  GenerationStep,
  GeneratorTrackState,
  LLMToolUseRequest,
} from '@signalsandsorcery/plugin-sdk';
import { SUBMIT_ENSEMBLE_TOOL_NAME } from '@signalsandsorcery/plugin-sdk';
import { generateEnsemble } from '../ensemble-generation';

type VoicesArg = { voices: Array<{ voiceIndex: number; notes: Array<{ pitch: number; startBeat: number; durationBeats: number; velocity: number }> }> };

function llmResponse(args: VoicesArg): unknown {
  return {
    candidates: [
      { content: { role: 'model', parts: [{ functionCall: { name: SUBMIT_ENSEMBLE_TOOL_NAME, args } }] } },
    ],
  };
}

const CLEAN_VOICES: VoicesArg = {
  voices: [
    { voiceIndex: 0, notes: [
      { pitch: 81, startBeat: 0, durationBeats: 1, velocity: 100 },
      { pitch: 79, startBeat: 1.5, durationBeats: 0.5, velocity: 90 },
      { pitch: 77, startBeat: 3, durationBeats: 1, velocity: 95 },
    ] },
    { voiceIndex: 1, notes: [
      { pitch: 64, startBeat: 0.5, durationBeats: 1.5, velocity: 85 },
      { pitch: 66, startBeat: 2.5, durationBeats: 1, velocity: 85 },
    ] },
    { voiceIndex: 2, notes: [
      { pitch: 45, startBeat: 0, durationBeats: 4, velocity: 100 },
    ] },
  ],
};

/** Parallel fifths in A minor — triggers the guided retry. */
const DIRTY_VOICES: VoicesArg = {
  voices: [
    { voiceIndex: 0, notes: [
      { pitch: 76, startBeat: 0, durationBeats: 1, velocity: 100 },
      { pitch: 74, startBeat: 1, durationBeats: 1, velocity: 100 },
    ] },
    { voiceIndex: 1, notes: [
      { pitch: 69, startBeat: 0, durationBeats: 1, velocity: 100 },
      { pitch: 67, startBeat: 1, durationBeats: 1, velocity: 100 },
    ] },
    { voiceIndex: 2, notes: [{ pitch: 45, startBeat: 0, durationBeats: 4, velocity: 100 }] },
  ],
};

function makeHarness(opts: { llmResults?: unknown[] } = {}): {
  services: GenerationServices;
  track: GeneratorTrackState;
  steps: GenerationStep[];
} {
  const steps: GenerationStep[] = [];
  const sceneData = new Map<string, unknown>();
  const llmResults = [...(opts.llmResults ?? [llmResponse(CLEAN_VOICES)])];

  const host = {
    getSceneData: jest.fn(async (_scene: string, key: string) => sceneData.get(key) ?? null),
    setSceneData: jest.fn(async (_scene: string, key: string, value: unknown) => { sceneData.set(key, value); }),
    deleteSceneData: jest.fn(async () => {}),
    getMusicalContext: jest.fn(async () => ({
      key: 'A', mode: 'minor', bpm: 120, bars: 1, genre: 'dnb',
      timeSignature: '4/4',
      chordProgression: [{ symbol: 'Am', startQn: 0, endQn: 4 }],
      contractPrompt: 'late-night strings',
    })),
    getGenerationContext: jest.fn(async () => ({
      chordProgression: { key: { tonic: 'A', mode: 'minor' }, chordsWithTiming: [], genre: null },
      concurrentTracks: [],
    })),
    generateWithLLMTools: jest.fn(async (_request: LLMToolUseRequest) =>
      llmResults.length > 1 ? llmResults.shift() : llmResults[0],
    ),
    writeMidiClip: jest.fn(async () => ({})),
    setTrackRole: jest.fn(async () => {}),
    setTrackMute: jest.fn(async () => {}),
    shufflePreset: jest.fn(async (engineId: string) => ({ presetName: `P-${engineId}`, presetCategory: 'Strings-hi' })),
    deleteTrack: jest.fn(async () => {}),
    showToast: jest.fn(),
  };

  let voicesMade = 0; // the anchor is voice 0
  const services = {
    host: host as never,
    activeSceneId: 'scene-1',
    tracks: [{ id: 0 }],
    updateTrack: jest.fn(),
    setTracks: jest.fn(),
    reloadTracks: jest.fn(async () => {}),
    soundHistory: {} as never,
    engineToDbId: (id: string) => id,
    trackDataKey: (dbId: string, suffix: string) => `track:${dbId}:${suffix}`,
    markEditLoaded: jest.fn(),
    createFamilyTrack: jest.fn(async (suffix = `-v${++voicesMade}`) => ({
      id: `eng-new${suffix}`, name: `ensemble${suffix}`, dbId: `db-new${suffix}`,
    })),
    resolvedGroups: jest.fn(() => []),
    reportStep: jest.fn((step: GenerationStep) => { steps.push(step); }),
  } as unknown as GenerationServices;

  const track = {
    handle: { id: 'eng-a', name: 'ensemble-1', dbId: 'db-a' },
    prompt: '3 voices, misty counterpoint',
    role: '',
    runtimeState: { muted: false, solo: false },
  } as unknown as GeneratorTrackState;

  return { services, track, steps };
}

describe('generateEnsemble — progress reporting', () => {
  it('reports the stage sequence compose → create-tracks → write-clips → choose-sounds → save', async () => {
    const h = makeHarness();
    await generateEnsemble(h.track, h.services);

    const stageOrder = h.steps.map((s) => s.stage).filter((s, i, all) => all.indexOf(s) === i);
    expect(stageOrder).toEqual(['compose', 'create-tracks', 'write-clips', 'choose-sounds', 'save']);
  });

  it('loop stages report before the first item and after every item, reaching done === total', async () => {
    const h = makeHarness();
    await generateEnsemble(h.track, h.services);

    // 3 filled voices, anchor reused → 2 created tracks.
    const creates = h.steps.filter((s) => s.stage === 'create-tracks');
    expect(creates.map((s) => s.done)).toEqual([0, 1, 2]);
    expect(creates.every((s) => s.total === 2)).toBe(true);

    const clips = h.steps.filter((s) => s.stage === 'write-clips');
    expect(clips.map((s) => s.done)).toEqual([0, 1, 2, 3]);
    expect(clips.every((s) => s.total === 3)).toBe(true);

    const sounds = h.steps.filter((s) => s.stage === 'choose-sounds');
    expect(sounds.map((s) => s.done)).toEqual([0, 1, 2, 3]);
  });

  it('percentFloor is non-decreasing across the run and never exceeds 95', async () => {
    const h = makeHarness();
    await generateEnsemble(h.track, h.services);

    const floors = h.steps.map((s) => s.percentFloor).filter((f): f is number => f != null);
    expect(floors.length).toBeGreaterThan(0);
    for (let i = 1; i < floors.length; i++) {
      expect(floors[i]).toBeGreaterThanOrEqual(floors[i - 1]);
    }
    expect(Math.max(...floors)).toBeLessThanOrEqual(95);
  });

  it('the guided retry reports compose-retry between compose and create-tracks', async () => {
    const h = makeHarness({ llmResults: [llmResponse(DIRTY_VOICES), llmResponse(CLEAN_VOICES)] });
    await generateEnsemble(h.track, h.services);

    const stages = h.steps.map((s) => s.stage);
    const retryAt = stages.indexOf('compose-retry');
    expect(retryAt).toBeGreaterThan(stages.indexOf('compose'));
    expect(retryAt).toBeLessThan(stages.indexOf('create-tracks'));
  });

  it('a strategy run with NO reportStep in services still completes (optional sink)', async () => {
    const h = makeHarness();
    delete (h.services as { reportStep?: unknown }).reportStep;
    await expect(generateEnsemble(h.track, h.services)).resolves.toBeUndefined();
  });
});

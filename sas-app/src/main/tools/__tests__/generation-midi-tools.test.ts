/**
 * Tests for MIDI Generation Tools
 *
 * Tests the pure/testable functions in the generation pipeline:
 * - selectPresetCategoryWithLLM()
 * - insertClipToTrack() (tested via generateMidi indirectly)
 * - resolveTrack() (tested via generateMidi)
 * - dsl_generate_midi handler dedup
 * - dsl_generate_drums handler params
 */

// --- Mocks ---

const mockEngine = {
  getTrackList: jest.fn<any>(),
  clearMidiClips: jest.fn<any>(),
  createMidiClip: jest.fn<any>(),
  transportGetBPM: jest.fn<any>(),
  projectSave: jest.fn<any>(),
  loadPlugin: jest.fn<any>(),
  getPluginList: jest.fn<any>(),
  setPluginState: jest.fn<any>(),
};

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn<any>().mockResolvedValue(mockEngine),
}));

jest.mock('../../../audio-engine/plugin-utils', () => ({
  getPluginIndexSafe: jest.fn<any>().mockResolvedValue({ found: true, pluginIndex: 0 }),
}));

const mockLLMService = {
  isAvailable: jest.fn<any>().mockReturnValue(true),
  generate: jest.fn<any>(),
  generateMIDI: jest.fn<any>(),
};

jest.mock('../../services/llm-service', () => ({
  getLLMService: jest.fn<any>().mockReturnValue(mockLLMService),
}));

const mockTracker = {
  startGeneration: jest.fn<any>(),
  setLLMAvailable: jest.fn<any>(),
  trackGenerationContext: jest.fn<any>(),
  trackLLMRequest: jest.fn<any>(),
  trackLLMResponse: jest.fn<any>(),
  trackValidation: jest.fn<any>(),
  trackInsertion: jest.fn<any>(),
  completeGeneration: jest.fn<any>().mockReturnValue(null),
};

jest.mock('../../tracking/midi-generation-tracker', () => ({
  midiGenerationTracker: mockTracker,
}));

// Phase 3: dsl_generate_midi now calls requireActiveScene + findTrackBySelector
// at the top of its handler so the prereq chain shows up. The tests below
// exercise the post-gate path, so mock a bound project + active scene.
const mockGetCurrentProject = jest.fn<any>().mockReturnValue({
  id: 'p1',
  name: 'Test Project',
  activeSceneId: 'scene-1',
});
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: () => mockGetCurrentProject(),
  },
}));

jest.mock('../../../music-engine/services/engine-preset-service', () => ({
  enginePresetService: {
    getCategories: jest.fn<any>().mockResolvedValue(['Synths', 'Basses', 'Pads', 'Pianos', 'Keys']),
    getRandomPreset: jest.fn<any>().mockResolvedValue(null),
  },
}));

jest.mock('../../../music-engine/services/note-range-analyzer', () => ({
  buildPresetCategory: jest.fn<any>().mockReturnValue('synths-hi'),
}));

jest.mock('../../../services/midi/post-processing/midi-processor', () => ({
  MidiProcessor: {
    processClipSpec: jest.fn<any>().mockImplementation((spec: Record<string, unknown>) => spec),
    sortNotes: jest.fn<any>().mockImplementation((spec: Record<string, unknown>) => spec),
  },
}));

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import {
  selectPresetCategoryWithLLM,
  dsl_generate_midi,
  dsl_generate_drums,
  _resetActiveGenerationsForTests,
} from '../generation-midi-tools';
import { JobManager } from '../../services/job-manager';
import { expectAsyncJob } from '../../services/__tests__/helpers/expect-async-job';

/** Reset the JobManager singleton between MIDI-generation tests. */
function resetJobMgr(): void {
  const mgr = JobManager.getInstance();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (mgr as any).jobs.clear();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (mgr as any).pendingWorkflows.clear();
}

describe('selectPresetCategoryWithLLM', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockLLMService.isAvailable.mockReturnValue(true);
  });

  it('returns exact category match from LLM', async () => {
    mockLLMService.generate.mockResolvedValue('Basses');
    const result = await selectPresetCategoryWithLLM('deep bass sound', 'bass');
    expect(result).toBe('Basses');
  });

  it('case-insensitive match', async () => {
    mockLLMService.generate.mockResolvedValue('basses');
    const result = await selectPresetCategoryWithLLM('bass line', 'bass');
    expect(result).toBe('Basses');
  });

  it('throws for non-matching category (no fuzzy fallback)', async () => {
    mockLLMService.generate.mockResolvedValue('Bass');
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    await expect(selectPresetCategoryWithLLM('bass groove', 'bass')).rejects.toThrow('invalid category');
    errorSpy.mockRestore();
  });

  it('throws for invalid LLM response (no sensible fallback)', async () => {
    mockLLMService.generate.mockResolvedValue('NonexistentCategory');
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    await expect(selectPresetCategoryWithLLM('something weird', undefined)).rejects.toThrow('invalid category');
    errorSpy.mockRestore();
  });

  it('throws when LLM unavailable', async () => {
    mockLLMService.isAvailable.mockReturnValue(false);
    await expect(selectPresetCategoryWithLLM('anything', undefined)).rejects.toThrow('not available');
  });
});

describe('dsl_generate_midi handler (async-job-wrapped)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetJobMgr();
    _resetActiveGenerationsForTests();
    mockEngine.getTrackList.mockResolvedValue({
      ok: true,
      data: [
        { id: 'guid-1', name: 'Bass Track', index: 0 },
        { id: 'guid-2', name: 'Melody Track', index: 1 },
      ],
    });
    mockEngine.clearMidiClips.mockResolvedValue({ ok: true });
    mockEngine.transportGetBPM.mockResolvedValue({ ok: true, data: 120 });
    mockEngine.createMidiClip.mockResolvedValue({ ok: true, data: 8 });
    mockEngine.projectSave.mockResolvedValue({ ok: true });
    mockLLMService.isAvailable.mockReturnValue(true);
    mockLLMService.generateMIDI.mockResolvedValue({
      meta: { role: 'melody', key: 'C', mode: 'major', bars: 4, time_signature: '4/4', swing: 0 },
      notes: [
        { start_qn: 0, dur_qn: 1, pitch: 60, vel: 80 },
        { start_qn: 1, dur_qn: 1, pitch: 64, vel: 90 },
      ],
    });
  });

  it('returns immediate jobId envelope with status=running, then resolves track', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    const result = await dsl_generate_midi.handler({
      track: 'Bass Track',
      description: 'funky bass',
      bars: 4,
    });

    // Immediate envelope is the async-job contract.
    expect(result.success).toBe(true);
    expect(typeof result.changes?.jobId).toBe('string');
    expect(result.changes?.status).toBe('running');
    expect(result.changes?.operation).toBe('dsl_generate_midi');

    // Allow the background workflow a tick to enter the engine call.
    await new Promise((r) => setTimeout(r, 50));

    expect(mockEngine.getTrackList).toHaveBeenCalled();
    expect(mockTracker.startGeneration).toHaveBeenCalled();

    errorSpy.mockRestore();
  });

  it('non-existent track fails synchronously via findTrackBySelector (no jobId)', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    const result = await dsl_generate_midi.handler({
      // Selector that tokenizes to no role + name that doesn't match Bass/Melody.
      track: 'Foobar Banana',
      description: 'something',
    });

    // Sync prereq gate — does NOT queue a job.
    expect(result.success).toBe(false);
    expect(result.changes?.jobId).toBeUndefined();
    expect((result.error ?? '') + (result.message ?? '')).toMatch(/not found|not_found|no .* match/i);

    errorSpy.mockRestore();
  });

  it('queues behind dependsOn jobs (status=queued)', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const mgr = JobManager.getInstance();
    const parentId = mgr.createJob('parent');

    const result = await dsl_generate_midi.handler({
      track: 'Bass Track',
      description: 'test',
      dependsOn: [parentId],
    });

    expect(result.success).toBe(true);
    expect(result.changes?.status).toBe('queued');
    expect(result.changes?.dependsOn).toEqual([parentId]);

    errorSpy.mockRestore();
  });

  it('LLM unavailable surfaces as terminal failed job', async () => {
    mockLLMService.isAvailable.mockReturnValue(false);
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    await expectAsyncJob({
      handler: dsl_generate_midi.handler,
      args: { track: 'Bass Track', description: 'test' },
      expectStatus: 'failed',
      timeoutMs: 8000,
    });

    errorSpy.mockRestore();
  });
});

describe('dsl_generate_drums handler (async-job-wrapped)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetJobMgr();
    _resetActiveGenerationsForTests();
    mockEngine.getTrackList.mockResolvedValue({
      ok: true,
      // `role: 'drums'` is required so findTrackBySelector resolves the
      // track via the role dimension (the tokenizer treats 'track' as a
      // stop word, so name-only matching scores zero).
      data: [{ id: 'guid-drums', name: 'Drum Track', role: 'drums', index: 0 }],
    });
    mockEngine.clearMidiClips.mockResolvedValue({ ok: true });
    mockEngine.transportGetBPM.mockResolvedValue({ ok: true, data: 120 });
    mockEngine.createMidiClip.mockResolvedValue({ ok: true, data: 16 });
    mockEngine.projectSave.mockResolvedValue({ ok: true });
    mockLLMService.isAvailable.mockReturnValue(true);
    mockLLMService.generateMIDI.mockResolvedValue({
      meta: { role: 'drums', key: 'C', mode: 'major', bars: 4, time_signature: '4/4', swing: 0 },
      notes: [
        { start_qn: 0, dur_qn: 0.5, pitch: 36, vel: 100, chan: 9 },
        { start_qn: 1, dur_qn: 0.5, pitch: 38, vel: 90, chan: 9 },
      ],
    });
  });

  it('returns immediate jobId envelope with status=running, then forwards to generator', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    const result = await dsl_generate_drums.handler({
      track: 'Drum Track',
      style: 'rock beat',
      bars: 4,
      swing: 20,
    });

    expect(result.success).toBe(true);
    expect(typeof result.changes?.jobId).toBe('string');
    expect(result.changes?.status).toBe('running');
    expect(result.changes?.operation).toBe('dsl_generate_drums');

    // Wait for the background workflow to enter the generator.
    await new Promise((r) => setTimeout(r, 50));

    expect(mockTracker.startGeneration).toHaveBeenCalledWith(
      expect.objectContaining({
        track: 'Drum Track',
        bars: 4,
      }),
    );

    errorSpy.mockRestore();
  });

  it('non-existent track fails synchronously via findTrackBySelector (no jobId)', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    const result = await dsl_generate_drums.handler({
      // Selector that does NOT tokenize to a role (so it can't latch onto
      // the lone drum-role track via the role dimension).
      track: 'Foobar Banana',
      style: 'rock',
    });

    expect(result.success).toBe(false);
    expect(result.changes?.jobId).toBeUndefined();

    errorSpy.mockRestore();
  });

  it('queues behind dependsOn jobs (status=queued)', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const mgr = JobManager.getInstance();
    const parentId = mgr.createJob('parent');

    const result = await dsl_generate_drums.handler({
      track: 'Drum Track',
      style: 'rock',
      dependsOn: [parentId],
    });

    expect(result.success).toBe(true);
    expect(result.changes?.status).toBe('queued');
    expect(result.changes?.dependsOn).toEqual([parentId]);
    // Workflow blocked — generator should not have been called.
    expect(mockTracker.startGeneration).not.toHaveBeenCalled();

    errorSpy.mockRestore();
  });
});

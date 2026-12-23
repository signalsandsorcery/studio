/**
 * S-040 (3, path iii): dsl_generate_midi's preset step (`selectAndApplyPreset`)
 * never loads a second Surge XT on a FAILED plugin-chain read (Steve, D-027:
 * "6 other doubling paths (Rec.)"). It used to take a failed read for "no
 * Surge XT" and load one (loadPlugin always inserts). Now the generation
 * fails with the typed `chain_unreadable` (+ retryable remediation) before any
 * MIDI is written; a successful read that lists none still loads it.
 *
 * Harness: generation-midi-tools.test.ts's (plugin-utils is the mocked engine
 * boundary; the LLM and preset library are mocked).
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

const mockGetPluginIndexSafe = jest.fn<any>();
jest.mock('../../../audio-engine/plugin-utils', () => ({
  getPluginIndexSafe: (...args: unknown[]) => mockGetPluginIndexSafe(...args),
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
    getRandomPreset: jest.fn<any>().mockResolvedValue({ name: 'Warm Lead', category: 'synths-hi', state: 'preset-state' }),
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

import { MidiProcessor } from '../../../services/midi/post-processing/midi-processor';
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { dsl_generate_midi, _resetActiveGenerationsForTests } from '../generation-midi-tools';
import { JobManager } from '../../services/job-manager';
import { wait_for_job } from '../job-tools';
import { RPC_TIMEOUT } from '../../../audio-engine/bridge-interface';

/** Reset the JobManager singleton between MIDI-generation tests. */
function resetJobMgr(): void {
  const mgr = JobManager.getInstance();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (mgr as any).jobs.clear();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (mgr as any).pendingWorkflows.clear();
}

async function driveGenerate(): Promise<{ status?: string; error?: string; remediation?: Record<string, unknown> }> {
  const queued = await dsl_generate_midi.handler({ track: 'Melody Track', description: 'soaring lead', bars: 4 });
  const jobId = (queued.changes as Record<string, unknown> | undefined)?.jobId as string;
  let waited;
  let stillWaiting = true;
  const deadline = Date.now() + 5000;
  while (stillWaiting && Date.now() < deadline) {
    waited = await wait_for_job.handler({ jobId, timeoutSeconds: 1 });
    stillWaiting = (waited.changes as Record<string, unknown> | undefined)?.stillWaiting === true;
  }
  const changes = (waited?.changes ?? {}) as Record<string, unknown>;
  return {
    status: changes.status as string | undefined,
    error: changes.error as string | undefined,
    remediation:
      (waited as { remediation?: Record<string, unknown> } | undefined)?.remediation ??
      (changes.remediation as Record<string, unknown> | undefined),
  };
}

describe('S-040: dsl_generate_midi never loads Surge XT on a failed chain read', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetJobMgr();
    _resetActiveGenerationsForTests();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    mockEngine.getTrackList.mockResolvedValue({
      ok: true,
      data: [{ id: 'guid-2', name: 'Melody Track', index: 1 }],
    });
    mockEngine.clearMidiClips.mockResolvedValue({ ok: true });
    mockEngine.transportGetBPM.mockResolvedValue({ ok: true, data: 120 });
    mockEngine.createMidiClip.mockResolvedValue({ ok: true, data: 8 });
    mockEngine.projectSave.mockResolvedValue({ ok: true });
    mockEngine.loadPlugin.mockResolvedValue({ ok: true, data: 0 });
    mockEngine.setPluginState.mockResolvedValue({ ok: true });
    mockLLMService.isAvailable.mockReturnValue(true);
    mockLLMService.generate.mockResolvedValue('Synths');
    mockLLMService.generateMIDI.mockResolvedValue({
      meta: { role: 'melody', key: 'C', mode: 'major', bars: 4, time_signature: '4/4', swing: 0 },
      notes: [
        { start_qn: 0, dur_qn: 1, pitch: 72, vel: 80 },
        { start_qn: 1, dur_qn: 1, pitch: 76, vel: 90 },
      ],
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('a timed-out read (retried once) → the job fails with chain_unreadable + retryable remediation; no load, no preset, no MIDI', async () => {
    mockGetPluginIndexSafe.mockResolvedValue({
      found: false,
      pluginIndex: -1,
      error: 'Failed to get plugin list for track guid-2: timed out',
      readFailed: true,
      errorCode: RPC_TIMEOUT,
    });

    const { status, error, remediation } = await driveGenerate();

    expect(status).toBe('failed');
    expect(error).toBe('chain_unreadable');
    expect(remediation).toMatchObject({ category: 'engine_unreachable', retryable: true });
    expect(String(remediation?.reason)).toMatch(/Could not read the plugin chain of "track guid-2" .*so Surge XT was not loaded/);
    expect(mockGetPluginIndexSafe).toHaveBeenCalledTimes(2);
    expect(mockEngine.loadPlugin).not.toHaveBeenCalled();
    expect(mockEngine.setPluginState).not.toHaveBeenCalled();
    expect(mockEngine.createMidiClip).not.toHaveBeenCalled();
  });

  it('without a note left it fails before the sound or the track is touched', async () => {
    jest.mocked(MidiProcessor.sortNotes).mockImplementationOnce((made) => ({ ...made, notes: [] }));
    expect(await driveGenerate()).toMatchObject({ status: 'failed', error: 'no_notes' });
    for (const call of [mockEngine.loadPlugin, mockEngine.setPluginState, mockEngine.clearMidiClips, mockEngine.createMidiClip]) expect(call).not.toHaveBeenCalled();
  });

  it('a SUCCESSFUL read listing no Surge XT still loads it, then applies the preset', async () => {
    mockGetPluginIndexSafe
      .mockResolvedValueOnce({ found: false, pluginIndex: -1, error: 'Plugin "Surge XT" not found' })
      .mockResolvedValue({ found: true, pluginIndex: 0 });

    const { status } = await driveGenerate();

    expect(status).toBe('completed');
    expect(mockEngine.loadPlugin).toHaveBeenCalledTimes(1);
    expect(mockEngine.setPluginState).toHaveBeenCalledWith('guid-2', 0, 'preset-state');
  });
});

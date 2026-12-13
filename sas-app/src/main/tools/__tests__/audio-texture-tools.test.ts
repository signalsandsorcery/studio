/**
 * audio-texture-tools (Phase 5) — async-job Lyria generation twin of the
 * audio-texture:generate IPC handler.
 *
 * Covers: the async-job envelope, musical-context defaulting (host-mixin
 * parity: engine BPM, scene key, scene bars, chords deliberately []),
 * explicit param mapping onto the gateway request, the gateway/auth failure
 * envelope, and the processing-failed-but-raw-saved warning path.
 */

const mockGetCurrentProject = jest.fn<any>();
const mockGetSceneMusicalContext = jest.fn<any>();
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: () => mockGetCurrentProject(),
  },
}));

const mockTransportGetBPM = jest.fn<any>();
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(async () => ({
    transportGetBPM: (...args: unknown[]) => mockTransportGetBPM(...args),
  })),
}));

const mockGenerateAndSave = jest.fn<any>();
jest.mock('../../services/audio-texture-service', () => ({
  generateAndSaveAudioTexture: (...args: unknown[]) => mockGenerateAndSave(...args),
}));

const mockEmitAll = jest.fn();
jest.mock('../../services/domain-event-bus', () => ({
  DomainEventBus: { getInstance: () => ({ emitAll: mockEmitAll }) },
}));

// Run the workflow inline so the test observes the terminal outcome
// directly instead of plumbing through JobManager (ableton-tools pattern).
type Outcome = { ok: boolean; data?: unknown; error?: string; remediation?: unknown };
const mockStartAsyncJob = jest.fn(
  async (
    _opts: unknown,
    workflow: (report: (p: number, m?: string) => void) => Promise<Outcome>,
  ) => {
    const outcome = await workflow(() => {});
    return {
      success: outcome.ok,
      action: 'test',
      message: 'inline',
      changes: { jobId: 'job-1', outcome },
    };
  },
);
jest.mock('../../services/async-job-helper', () => ({
  startAsyncJob: (...args: unknown[]) =>
    mockStartAsyncJob(...(args as Parameters<typeof mockStartAsyncJob>)),
}));

const mockRequireProjectAsync = jest.fn<any>();
jest.mock('../lib/prerequisites', () => ({
  requireProjectAsync: (...args: unknown[]) => mockRequireProjectAsync(...args),
}));

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { audio_texture_generate, audioTextureTools } from '../audio-texture-tools';

const SUCCESS_RESULT = {
  success: true,
  rawFilePath: './raw_audio/texture_p1_s1.wav',
  processedFilePath: './processed_audio/texture_p1_s1_processed.wav',
  fileName: 'texture_p1_s1_processed.wav',
  audio_usage_info: { tier: 'pro', daily_remaining: 9 },
  cuePoints: null,
  rawCuePoints: null,
  inputStartSample: null,
};

beforeEach(() => {
  jest.clearAllMocks();
  mockRequireProjectAsync.mockResolvedValue({
    ok: true,
    project: { id: 'p1', name: 'My Set', activeSceneId: 's1' },
  });
  mockGetCurrentProject.mockReturnValue({
    id: 'p1',
    projectPath: '/proj/my-set.sas',
    activeSceneId: 's1',
  });
  mockGetSceneMusicalContext.mockResolvedValue({
    key: 'F',
    mode: 'minor',
    genre: 'disco',
    chords: [{ root: 'F', quality: 'min', position: 0 }],
    barsPerChord: 1,
  });
  mockTransportGetBPM.mockResolvedValue({ ok: true, data: 124 });
  mockGenerateAndSave.mockResolvedValue({ ...SUCCESS_RESULT });
});

describe('registration metadata', () => {
  it('is scene-scoped, deferred, and declares the completion event', () => {
    expect(audioTextureTools).toEqual([audio_texture_generate]);
    expect(audio_texture_generate.scope).toBe('scene');
    expect(audio_texture_generate.deferLoading).toBe(true);
    expect(audio_texture_generate.emits).toEqual(['audio-texture:generated']);
    // Not consent-gated and not approval-gated: music-domain output,
    // auth-gated at the gateway.
    expect(audio_texture_generate.irreversible).toBeUndefined();
  });
});

describe('gates', () => {
  it('fails through requireProjectAsync when no project is bound', async () => {
    const errorResult = {
      success: false,
      action: 'audio_texture_generate',
      message: 'no project',
      error: 'No project bound',
    };
    mockRequireProjectAsync.mockResolvedValue({ ok: false, errorResult });
    const result = await audio_texture_generate.handler({ description: 'warm pad' });
    expect(result).toBe(errorResult);
    expect(mockStartAsyncJob).not.toHaveBeenCalled();
  });

  it('rejects a missing/empty description before starting a job', async () => {
    const result = await audio_texture_generate.handler({ description: '   ' });
    expect(result.success).toBe(false);
    expect(result.error).toBe('validation_failed');
    expect(mockStartAsyncJob).not.toHaveBeenCalled();
  });
});

describe('musical-context defaulting (host-mixin parity)', () => {

  it('starts the async job with the render_ensure-style envelope', async () => {
    await audio_texture_generate.handler({ description: 'airy choir swell' });
    expect(mockStartAsyncJob).toHaveBeenCalledWith(
      expect.objectContaining({
        toolName: 'audio_texture_generate',
        etaSeconds: { min: 15, max: 90 },
        metadata: expect.objectContaining({ projectId: 'p1', sceneId: 's1' }),
      }),
      expect.any(Function),
    );
  });

  it('survives an unreachable engine by falling back to 120 BPM', async () => {
    mockTransportGetBPM.mockRejectedValue(new Error('engine down'));
    await audio_texture_generate.handler({ description: 'riser' });
    expect(mockGenerateAndSave).toHaveBeenCalledWith(
      expect.objectContaining({ bpm: 120 }),
      expect.anything(),
      'p1',
      's1',
    );
  });

  it('falls back to C major / 4 bars when the scene context is empty', async () => {
    mockGetSceneMusicalContext.mockResolvedValue({
      key: null,
      mode: null,
      genre: null,
      chords: null,
      barsPerChord: null,
    });
    await audio_texture_generate.handler({ description: 'tape hiss' });
    expect(mockGenerateAndSave).toHaveBeenCalledWith(
      expect.objectContaining({ key: 'C major', bar_count: 4 }),
      expect.anything(),
      'p1',
      's1',
    );
  });
});

describe('explicit param mapping', () => {
  it('passes explicit bpm/key/chords/bar_count/negative_prompt through without touching context', async () => {
    await audio_texture_generate.handler({
      description: 'dusty keys',
      bpm: 90,
      key: 'D minor',
      chords: ['D:min', 'Bb:maj'],
      bar_count: 2,
      negative_prompt: 'vocals',
      sceneId: 'other-scene',
    });
    expect(mockGenerateAndSave).toHaveBeenCalledWith(
      {
        bpm: 90,
        key: 'D minor',
        chords: ['D:min', 'Bb:maj'],
        description: 'dusty keys',
        bar_count: 2,
        time_sig: '4/4',
        negative_prompt: 'vocals',
      },
      '/proj/my-set.sas',
      'p1',
      'other-scene',
    );
    // All three overridable defaults were supplied → no bpm/key context reads (time_sig stays '4/4': the scene row
    // that held the meter was the retired music DB's).
    expect(mockTransportGetBPM).not.toHaveBeenCalled();
    expect(mockGetSceneMusicalContext).not.toHaveBeenCalled();
  });
});

describe('outcomes', () => {

  it('maps auth/gateway login failures to a check-login remediation', async () => {
    mockGenerateAndSave.mockResolvedValue({
      success: false,
      error: 'No authentication token available. Please log in.',
    });
    const result = await audio_texture_generate.handler({ description: 'warm pad' });
    const outcome = (result.changes as { outcome: Outcome }).outcome;
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toMatch(/log in/i);
    expect(outcome.remediation).toMatchObject({
      fix: expect.stringMatching(/log in/i),
    });
    expect(mockEmitAll).not.toHaveBeenCalled();
  });

  it('surfaces non-auth gateway failures as plain errors', async () => {
    mockGenerateAndSave.mockResolvedValue({
      success: false,
      error: 'Audio generation failed: 500 - upstream exploded',
    });
    const result = await audio_texture_generate.handler({ description: 'warm pad' });
    const outcome = (result.changes as { outcome: Outcome }).outcome;
    expect(outcome.ok).toBe(false);
    expect(outcome.remediation).toBeUndefined();
  });

  it('keeps success with a warning when processing failed but the raw file saved', async () => {
    mockGenerateAndSave.mockResolvedValue({
      ...SUCCESS_RESULT,
      processedFilePath: undefined,
      fileName: undefined,
      error: 'Processing failed: trim exploded. Raw audio saved.',
    });
    const result = await audio_texture_generate.handler({ description: 'warm pad' });
    const outcome = (result.changes as { outcome: Outcome }).outcome;
    expect(outcome.ok).toBe(true);
    expect(outcome.data).toMatchObject({
      rawFilePath: SUCCESS_RESULT.rawFilePath,
      processedFilePath: null,
      warning: expect.stringMatching(/raw audio saved/i),
    });
  });
});

/**
 * Tests for `addSampleTrackWithAutoFit` — the single chokepoint that
 * decides whether a library sample needs to be chopped or loop-stitched
 * to match the active scene's bar length before being attached as a
 * sample track.
 *
 * These tests focus on the *policy* of the helper (when to fit, what
 * operation to record, fallback when bpm or engine bpm is missing). The
 * actual chop / loop-stitch math is covered by the underlying
 * `sample-bars-fit-service` tests; here we mock that service.
 */

const mockGetSampleById = jest.fn<any>();
const mockCreateSampleTrack = jest.fn<any>();
const mockGetSceneBars = jest.fn<any>();
const mockTransportGetBPM = jest.fn<any>();
const mockFitSampleToBars = jest.fn<any>();

jest.mock('../sample-library-service', () => ({
  getSampleLibraryService: () => ({
    getSampleById: (...a: unknown[]) => mockGetSampleById(...a),
    createSampleTrack: (...a: unknown[]) => mockCreateSampleTrack(...a),
  }),
}));

jest.mock('../scene-service', () => ({
  getSceneBars: (...a: unknown[]) => mockGetSceneBars(...a),
}));

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn<any>().mockResolvedValue({
    transportGetBPM: (...a: unknown[]) => mockTransportGetBPM(...a),
  }),
}));

jest.mock('../sample-bars-fit-service', () => ({
  fitSampleToBars: (...a: unknown[]) => mockFitSampleToBars(...a),
}));

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { addSampleTrackWithAutoFit } from '../sample-track-add-service';

const FOUR_BAR_SAMPLE = {
  id: 'smp-orig',
  filename: 'amen.wav',
  filePath: '/lib/amen.wav',
  bpm: 120,
  durationBars: 4,
  durationSeconds: 8,
};

function makeFittedSample(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    id: 'smp-fitted',
    filename: 'amen_fit.wav',
    filePath: '/lib/amen_fit.wav',
    bpm: 120,
    durationBars: 4,
    durationSeconds: 8,
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockGetSampleById.mockReturnValue(FOUR_BAR_SAMPLE);
  mockCreateSampleTrack.mockImplementation((p: any) => ({
    id: 'st-1',
    projectId: p.projectId,
    sceneId: p.sceneId,
    sampleId: p.sampleId,
    displayName: p.displayName,
    engineTrackId: null,
  }));
  mockTransportGetBPM.mockResolvedValue({ ok: true, data: 120 });
});

describe('addSampleTrackWithAutoFit — bar fit policy', () => {
  it('chops a 4-bar sample to 2 bars for a 2-bar scene', async () => {
    mockGetSceneBars.mockReturnValue({ success: true, bars: 2 });
    const fitted = makeFittedSample({ id: 'smp-2b', durationBars: 2, durationSeconds: 4 });
    mockFitSampleToBars.mockResolvedValue({ success: true, sample: fitted, operation: 'chop' });

    const result = await addSampleTrackWithAutoFit({
      projectId: 'p1', sceneId: 'db-scene-1', sampleId: 'smp-orig',
    });

    expect(mockFitSampleToBars).toHaveBeenCalledWith(FOUR_BAR_SAMPLE, 120, 2);
    expect(result.operation).toBe('chop');
    expect(result.attachedSample.id).toBe('smp-2b');
    expect(mockCreateSampleTrack).toHaveBeenCalledWith(
      expect.objectContaining({ sampleId: 'smp-2b' })
    );
  });

  it('passes through when sample already matches scene bars and bpm', async () => {
    mockGetSceneBars.mockReturnValue({ success: true, bars: 4 });

    const result = await addSampleTrackWithAutoFit({
      projectId: 'p1', sceneId: 'db-scene-1', sampleId: 'smp-orig',
    });

    expect(result.operation).toBe('passthrough');
    expect(mockFitSampleToBars).not.toHaveBeenCalled();
    expect(result.attachedSample.id).toBe('smp-orig');
  });

  it('loop-stitches a 4-bar sample to 8 bars for an 8-bar scene', async () => {
    mockGetSceneBars.mockReturnValue({ success: true, bars: 8 });
    const fitted = makeFittedSample({ id: 'smp-8b', durationBars: 8, durationSeconds: 16 });
    mockFitSampleToBars.mockResolvedValue({ success: true, sample: fitted, operation: 'loop-stitch' });

    const result = await addSampleTrackWithAutoFit({
      projectId: 'p1', sceneId: 'db-scene-1', sampleId: 'smp-orig',
    });

    expect(mockFitSampleToBars).toHaveBeenCalledWith(FOUR_BAR_SAMPLE, 120, 8);
    expect(result.operation).toBe('loop-stitch');
    expect(result.attachedSample.id).toBe('smp-8b');
  });

  it('loop-stitches a 4-bar sample to 16 bars for a 16-bar scene', async () => {
    mockGetSceneBars.mockReturnValue({ success: true, bars: 16 });
    const fitted = makeFittedSample({ id: 'smp-16b', durationBars: 16, durationSeconds: 32 });
    mockFitSampleToBars.mockResolvedValue({ success: true, sample: fitted, operation: 'loop-stitch' });

    const result = await addSampleTrackWithAutoFit({
      projectId: 'p1', sceneId: 'db-scene-1', sampleId: 'smp-orig',
    });

    expect(mockFitSampleToBars).toHaveBeenCalledWith(FOUR_BAR_SAMPLE, 120, 16);
    expect(result.operation).toBe('loop-stitch');
    expect(result.attachedSample.id).toBe('smp-16b');
  });

  it('time-stretches when project bpm differs from sample bpm', async () => {
    mockGetSceneBars.mockReturnValue({ success: true, bars: 4 });
    mockTransportGetBPM.mockResolvedValue({ ok: true, data: 140 });
    const fitted = makeFittedSample({ id: 'smp-stretched', bpm: 140 });
    mockFitSampleToBars.mockResolvedValue({ success: true, sample: fitted, operation: 'stretch+passthrough' });

    const result = await addSampleTrackWithAutoFit({
      projectId: 'p1', sceneId: 'db-scene-1', sampleId: 'smp-orig',
    });

    expect(mockFitSampleToBars).toHaveBeenCalledWith(FOUR_BAR_SAMPLE, 140, 4);
    expect(result.operation).toBe('stretch+passthrough');
    expect(result.attachedSample.id).toBe('smp-stretched');
  });
});

describe('addSampleTrackWithAutoFit — fallbacks', () => {
  it('attaches the original unfitted when sample has no BPM', async () => {
    mockGetSampleById.mockReturnValue({ ...FOUR_BAR_SAMPLE, bpm: null });
    mockGetSceneBars.mockReturnValue({ success: true, bars: 8 });

    const result = await addSampleTrackWithAutoFit({
      projectId: 'p1', sceneId: 'db-scene-1', sampleId: 'smp-orig',
    });

    expect(result.operation).toBe('no-bpm');
    expect(mockFitSampleToBars).not.toHaveBeenCalled();
    expect(result.attachedSample.id).toBe('smp-orig');
    expect(mockCreateSampleTrack).toHaveBeenCalledWith(
      expect.objectContaining({ sampleId: 'smp-orig' })
    );
  });

  it('falls back to sample bpm when engine returns no bpm (still fits if scene differs)', async () => {
    mockGetSceneBars.mockReturnValue({ success: true, bars: 8 });
    mockTransportGetBPM.mockResolvedValue({ ok: false, error: 'engine offline' });
    const fitted = makeFittedSample({ id: 'smp-8b', durationBars: 8 });
    mockFitSampleToBars.mockResolvedValue({ success: true, sample: fitted, operation: 'loop-stitch' });

    const result = await addSampleTrackWithAutoFit({
      projectId: 'p1', sceneId: 'db-scene-1', sampleId: 'smp-orig',
    });

    // Engine bpm unavailable — helper falls back to sample.bpm (120) so
    // a fit can still happen against the scene's bar length.
    expect(mockFitSampleToBars).toHaveBeenCalledWith(FOUR_BAR_SAMPLE, 120, 8);
    expect(result.operation).toBe('loop-stitch');
  });

  it('attaches the original unfitted when scene bars cannot be resolved', async () => {
    mockGetSceneBars.mockReturnValue({ success: false, error: 'scene gone' });

    const result = await addSampleTrackWithAutoFit({
      projectId: 'p1', sceneId: 'db-scene-1', sampleId: 'smp-orig',
    });

    expect(result.operation).toBe('passthrough');
    expect(mockFitSampleToBars).not.toHaveBeenCalled();
    expect(result.attachedSample.id).toBe('smp-orig');
  });

  it('attaches the original when fitSampleToBars itself fails', async () => {
    mockGetSceneBars.mockReturnValue({ success: true, bars: 8 });
    mockFitSampleToBars.mockResolvedValue({ success: false, error: 'WAV parse failed' });

    const result = await addSampleTrackWithAutoFit({
      projectId: 'p1', sceneId: 'db-scene-1', sampleId: 'smp-orig',
    });

    expect(result.operation).toBe('passthrough');
    expect(result.attachedSample.id).toBe('smp-orig');
    expect(mockCreateSampleTrack).toHaveBeenCalledWith(
      expect.objectContaining({ sampleId: 'smp-orig' })
    );
  });

  it('throws when the input sample id does not resolve', async () => {
    mockGetSampleById.mockReturnValue(null);

    await expect(
      addSampleTrackWithAutoFit({ projectId: 'p1', sceneId: 'db-scene-1', sampleId: 'missing' }),
    ).rejects.toThrow(/Sample not found/);
  });
});

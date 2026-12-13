/**
 * input-calibration-service (Phase 4) — extracted VERBATIM from the
 * audioDevice:autoSetInputGain / audioRouting:probeMicLatency IPC handlers.
 *
 * The load-bearing assertions:
 *   - autoCalibrateInputGain restores prevGainDb on EVERY failure path
 *     (the input not opening, no level read, silent input) and only
 *     persists to the store on a real adjustment. S-866 A1: it reads the
 *     input's level (no recording, no file), opening the input only if it
 *     was closed and closing it again, and refuses during a store take.
 *   - probeMicLatency (S-866 K4b) asks the engine's file-less onset probe
 *     (audio.probeInputOnset) with the window and threshold, and the
 *     measured offset is persisted via BOTH the engine setter and the store
 *     key (none crossing: 0); a refused or malformed probe persists nothing.
 */

const mockEngine = {
  getRecordingInputGainDb: jest.fn<any>(),
  setRecordingInputGainDb: jest.fn<any>(),
  startRecording: jest.fn<any>(),
  stopRecording: jest.fn<any>(),
  setRecordingLatencyOffsetSamples: jest.fn<any>(),
  getRecordingInputLevel: jest.fn<any>(),
  probeInputOnset: jest.fn<any>(),
  startInputMonitoring: jest.fn<any>(),
  stopInputMonitoring: jest.fn<any>(),
};
const mockLive = { sid: null as string | null };
jest.mock('../core-recording-store', () => ({ liveStoreSession: () => mockLive.sid }));
/** The level reads the gain probe sees, in order: the first is the read before the probe (is the input open?). */
let mockLevels: Array<{ ok: boolean; data?: { peakLinear: number; active: boolean } }> = [];
function levels(open: boolean, ...peaks: number[]): void {
  mockLevels = [{ ok: true, data: { peakLinear: 0, active: open } }, ...peaks.map((p) => ({ ok: true, data: { peakLinear: p, active: true } }))];
}
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn<any>(async () => mockEngine),
}));

jest.mock('electron', () => ({
  app: { getPath: jest.fn(() => '/tmp/userData') },
}));

const mockStoreSet = jest.fn<any>();
jest.mock('../../index', () => ({
  store: { set: (...args: unknown[]) => mockStoreSet(...args) },
}));
// The settings store moved to config-store (lazy init, D-660 WIP 9015d221); modules import it from there now.
jest.mock('../../config-store', () => jest.requireMock('../../index'));


import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { autoCalibrateInputGain, probeMicLatency } from '../input-calibration-service';

/** Small capture window so tests don't sleep the handler's 1500ms default. */
const FAST = { captureMs: 5 };


beforeEach(() => {
  jest.clearAllMocks();
  mockEngine.getRecordingInputGainDb.mockResolvedValue({ ok: true, data: { db: 4 } });
  mockEngine.setRecordingInputGainDb.mockResolvedValue({ ok: true });
  mockEngine.startRecording.mockResolvedValue({ ok: true });
  mockEngine.stopRecording.mockResolvedValue({
    ok: true,
    data: { finalChunkPath: '/tmp/userData/gain-probes/take.wav', durationMs: 5 },
  });
  mockEngine.setRecordingLatencyOffsetSamples.mockResolvedValue({ ok: true });
  mockLive.sid = null;
  levels(false, 0.25, 0.1);
  mockEngine.getRecordingInputLevel.mockImplementation(async () => mockLevels.length > 1 ? mockLevels.shift() : mockLevels[0]);
  mockEngine.startInputMonitoring.mockResolvedValue({ ok: true });
  mockEngine.stopInputMonitoring.mockResolvedValue({ ok: true });
});

describe('autoCalibrateInputGain', () => {
  it('measures the peak at unity gain from level reads and lands it at the target dBFS (no recording)', async () => {
    // peak 0.25 → -12.04 dBFS; target -6 → newGain = 6.04 → rounded 6.
    const result = await autoCalibrateInputGain(FAST);

    expect(result.adjusted).toBe(true);
    expect(result.db).toBe(6);
    expect(result.measuredPeakDb).toBeCloseTo(-12.04, 1);
    // Probe sequence: unity for the probe, then the chosen gain.
    expect(mockEngine.setRecordingInputGainDb.mock.calls).toEqual([[0], [6]]);
    // Persisted via the same key the setInputGain handler uses.
    expect(mockStoreSet).toHaveBeenCalledWith('audioDevice.recordingInputGainDb', 6);
    // S-866 A1: no take, no file; the closed input was opened (configured device) and closed again.
    expect(mockEngine.startRecording).not.toHaveBeenCalled();
    expect(mockEngine.stopRecording).not.toHaveBeenCalled();
    expect(mockEngine.startInputMonitoring.mock.calls).toEqual([['']]);
    expect(mockEngine.stopInputMonitoring).toHaveBeenCalledTimes(1);
  });

  it('a failed close of the input it opened is read: the gain goes back and the error says so (S-468 H7)', async () => {
    levels(false, 0.25);
    mockEngine.stopInputMonitoring.mockResolvedValue({ ok: false, error: 'device busy' });
    const result = await autoCalibrateInputGain(FAST);
    expect(result).toEqual({ db: 4, error: 'the input the probe opened could not be closed: device busy', adjusted: false });
    expect(mockEngine.setRecordingInputGainDb.mock.calls).toEqual([[0], [4]]);
    expect(mockStoreSet).not.toHaveBeenCalled();
  });

  it('leaves an input that was already open (monitoring) open', async () => {
    levels(true, 0.25);
    const result = await autoCalibrateInputGain(FAST);
    expect(result.db).toBe(6);
    expect(mockEngine.startInputMonitoring).not.toHaveBeenCalled();
    expect(mockEngine.stopInputMonitoring).not.toHaveBeenCalled();
  });

  it('takes the loudest read of the window, not the last', async () => {
    levels(false, 0.5, 0.01, 0.01, 0.01);
    const result = await autoCalibrateInputGain({ captureMs: 120 });
    expect(result.measuredPeakDb).toBeCloseTo(-6.02, 1);
  });

  it('refuses during a store take, touching nothing', async () => {
    mockLive.sid = 'a'.repeat(32);
    const result = await autoCalibrateInputGain(FAST);
    expect(result).toMatchObject({ adjusted: false, error: expect.stringContaining('recording is in progress') });
    expect(mockEngine.setRecordingInputGainDb).not.toHaveBeenCalled();
    expect(mockEngine.startInputMonitoring).not.toHaveBeenCalled();
  });

  it('clamps the chosen gain to the +24 dB slider ceiling and rounds to one decimal', async () => {
    // peak 0.01 → -40 dBFS; target -6 → raw newGain +34 → clamped 24.
    levels(false, 0.01);
    const result = await autoCalibrateInputGain({ ...FAST, noiseFloorDb: -50 });

    expect(result.adjusted).toBe(true);
    expect(result.db).toBe(24);
    expect(mockStoreSet).toHaveBeenCalledWith('audioDevice.recordingInputGainDb', 24);
  });

  it('restores the previous gain when the input does not open (nothing persisted)', async () => {
    mockEngine.startInputMonitoring.mockResolvedValue({ ok: false, error: 'device busy' });
    const result = await autoCalibrateInputGain(FAST);

    expect(result).toEqual({ db: 4, error: 'device busy', adjusted: false });
    expect(mockEngine.setRecordingInputGainDb.mock.calls).toEqual([[0], [4]]);
    expect(mockEngine.stopInputMonitoring).not.toHaveBeenCalled();
    expect(mockStoreSet).not.toHaveBeenCalled();
  });

  it('restores the previous gain when no level could be read (nothing persisted)', async () => {
    mockLevels = [{ ok: true, data: { peakLinear: 0, active: false } }, { ok: false }];
    const result = await autoCalibrateInputGain(FAST);

    expect(result).toEqual({ db: 4, error: 'the input level could not be read', adjusted: false });
    expect(mockEngine.setRecordingInputGainDb.mock.calls).toEqual([[0], [4]]);
    expect(mockEngine.stopInputMonitoring).toHaveBeenCalledTimes(1);
    expect(mockStoreSet).not.toHaveBeenCalled();
  });

  it('leaves the gain alone on silent input (peak below the noise floor)', async () => {
    levels(false, 0, 1e-9, 0);
    const result = await autoCalibrateInputGain(FAST);

    expect(result.adjusted).toBe(false);
    expect(result.reason).toBe('silent input');
    expect(result.db).toBe(4);
    expect(result.measuredPeakDb).toBe(-120);
    expect(mockEngine.setRecordingInputGainDb.mock.calls).toEqual([[0], [4]]);
    expect(mockStoreSet).not.toHaveBeenCalled();
  });

  it('honors a caller-supplied targetDb and noiseFloorDb', async () => {
    // peak 0.5 → -6.02 dBFS; target -12 → newGain = -5.98 → rounded -6.
    levels(false, 0.5);
    const result = await autoCalibrateInputGain({ ...FAST, targetDb: -12 });

    expect(result.adjusted).toBe(true);
    expect(result.db).toBe(-6);
  });

  it('falls back to prevGainDb=0 when the previous gain read fails', async () => {
    mockEngine.getRecordingInputGainDb.mockResolvedValue({ ok: false, error: 'nope' });
    mockEngine.startInputMonitoring.mockResolvedValue({ ok: false, error: 'busy' });
    const result = await autoCalibrateInputGain(FAST);

    expect(result.db).toBe(0);
    expect(mockEngine.setRecordingInputGainDb.mock.calls).toEqual([[0], [0]]);
  });

  it('returns a structured error (never throws) when the probe explodes, with the gain restored and the input closed', async () => {
    // S-472: the throw comes after the probe reset the gain to 0 dB, so the catch puts 4 dB back.
    let n = 0;
    mockEngine.getRecordingInputLevel.mockImplementation(async () => {
      if (n++ === 0) return { ok: true, data: { peakLinear: 0, active: false } };
      throw new Error('kaboom');
    });
    const result = await autoCalibrateInputGain(FAST);

    expect(result).toEqual({ db: 4, error: 'kaboom', adjusted: false });
    expect(mockEngine.setRecordingInputGainDb.mock.calls).toEqual([[0], [4]]);
    expect(mockEngine.stopInputMonitoring).toHaveBeenCalledTimes(1);
    expect(mockStoreSet).not.toHaveBeenCalled();
  });
});

describe('probeMicLatency', () => {
  beforeEach(() => {
    mockEngine.probeInputOnset.mockResolvedValue({
      ok: true,
      data: { onsetFrames: 384, sampleRate: 48000, channels: 2, frames: 12000, peakDb: -3 },
    });
  });

  it('asks the onset probe (no recording) and persists its onset (engine + store)', async () => {
    const result = await probeMicLatency(FAST);

    expect(result).toEqual({ samples: 384, sampleRate: 48000, channels: 2 });
    expect(mockEngine.probeInputOnset).toHaveBeenCalledWith({ captureMs: 5, threshold: 0.02 });
    expect(mockEngine.setRecordingLatencyOffsetSamples).toHaveBeenCalledWith(384);
    expect(mockStoreSet).toHaveBeenCalledWith('audioDevice.recordingLatencyOffsetSamples', 384);
    expect(mockEngine.startRecording).not.toHaveBeenCalled();
  });

  it('passes the defaults (250 ms, 0.02) and a caller-supplied threshold', async () => {
    await probeMicLatency();
    await probeMicLatency({ ...FAST, threshold: 0.6 });
    expect(mockEngine.probeInputOnset.mock.calls).toEqual([[{ captureMs: 250, threshold: 0.02 }], [{ captureMs: 5, threshold: 0.6 }]]);
  });

  it('persists 0 when nothing crosses the threshold (onsetFrames null)', async () => {
    mockEngine.probeInputOnset.mockResolvedValue({ ok: true, data: { onsetFrames: null, sampleRate: 48000, channels: 1, frames: 12000, peakDb: null } });
    const result = await probeMicLatency(FAST);

    expect(result.samples).toBe(0);
    expect(mockEngine.setRecordingLatencyOffsetSamples).toHaveBeenCalledWith(0);
    expect(mockStoreSet).toHaveBeenCalledWith('audioDevice.recordingLatencyOffsetSamples', 0);
  });

  it('fails without persisting when the probe is refused (a take is live: deviceBusy)', async () => {
    mockEngine.probeInputOnset.mockResolvedValue({ ok: false, error: 'the input is busy recording', errorCode: 'RECORDING_REFUSED' });
    const result = await probeMicLatency(FAST);

    expect(result).toEqual({ samples: 0, error: 'the input is busy recording' });
    expect(mockEngine.setRecordingLatencyOffsetSamples).not.toHaveBeenCalled();
    expect(mockStoreSet).not.toHaveBeenCalled();
  });

  it('fails without persisting on a malformed onset', async () => {
    for (const onsetFrames of [-1, 1.5, '3']) {
      mockEngine.probeInputOnset.mockResolvedValue({ ok: true, data: { onsetFrames, sampleRate: 48000, channels: 1, frames: 1, peakDb: null } });
      const result = await probeMicLatency(FAST);
      expect(result).toEqual({ samples: 0, error: 'the engine answered the probe with an invalid onset' });
    }
    expect(mockEngine.setRecordingLatencyOffsetSamples).not.toHaveBeenCalled();
  });

  it('returns a structured error (never throws) when the probe call explodes', async () => {
    mockEngine.probeInputOnset.mockRejectedValue(new Error('socket closed'));
    const result = await probeMicLatency(FAST);

    expect(result).toEqual({ samples: 0, error: 'socket closed' });
    expect(mockStoreSet).not.toHaveBeenCalled();
  });
});

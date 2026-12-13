/**
 * S-472 (S-468 leftover): autoCalibrateInputGain resets the input gain to 0 dB for the probe. Any throw after the
 * reset (S-866 A1: a failed level read; it used to be a take that could not be decoded) must put the user's
 * previous gain back, and the result must report the gain that is really in effect.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';

type R = { ok: boolean; data?: unknown; error?: string };
const mockEngine = {
  getRecordingInputGainDb: jest.fn<() => Promise<R>>(),
  setRecordingInputGainDb: jest.fn<(db: number) => Promise<R>>(),
  getRecordingInputLevel: jest.fn<() => Promise<R>>(),
  startInputMonitoring: jest.fn<() => Promise<R>>(),
  stopInputMonitoring: jest.fn<() => Promise<R>>(),
};
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: async (): Promise<typeof mockEngine> => mockEngine,
}));
const mockStoreSet = jest.fn();
jest.mock('../../index', () => ({ store: { set: (...a: unknown[]): unknown => mockStoreSet(...a) } }));
jest.mock('../../config-store', () => jest.requireMock('../../index'));

import { autoCalibrateInputGain } from '../input-calibration-service';

const FAST = { captureMs: 1 };

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  mockEngine.getRecordingInputGainDb.mockResolvedValue({ ok: true, data: { db: -3.5 } });
  mockEngine.setRecordingInputGainDb.mockResolvedValue({ ok: true });
  mockEngine.startInputMonitoring.mockResolvedValue({ ok: true });
  mockEngine.stopInputMonitoring.mockResolvedValue({ ok: true });
  let n = 0;
  mockEngine.getRecordingInputLevel.mockImplementation(async () => {
    if (n++ === 0) return { ok: true, data: { peakLinear: 0, active: false } };
    throw new Error('not a level');
  });
});

describe('autoCalibrateInputGain: a failed probe restores the gain (S-472)', () => {
  it('puts the previous gain back and reports it', async () => {
    const result = await autoCalibrateInputGain(FAST);
    expect(result).toEqual({ db: -3.5, error: 'not a level', adjusted: false });
    expect(mockEngine.setRecordingInputGainDb.mock.calls).toEqual([[0], [-3.5]]);
    expect(mockStoreSet).not.toHaveBeenCalled();
  });

  it('says so when the restore itself fails (0 dB is what is in effect)', async () => {
    mockEngine.setRecordingInputGainDb
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: false, error: 'engine gone' });
    const result = await autoCalibrateInputGain(FAST);
    expect(result.adjusted).toBe(false);
    expect(result.db).toBe(0);
    expect(result.error).toMatch(/not a level/);
    expect(result.error).toMatch(/could not be restored/);
  });

  it('does not touch the gain when the throw comes before the probe reset it', async () => {
    mockEngine.getRecordingInputGainDb.mockRejectedValue(new Error('socket closed'));
    const result = await autoCalibrateInputGain(FAST);
    expect(result).toEqual({ db: 0, error: 'socket closed', adjusted: false });
    expect(mockEngine.setRecordingInputGainDb).not.toHaveBeenCalled();
  });
});

/**
 * S-468 (S-462, ADR 0010): the calibration probes used to RECORD the microphone into <userData>/{gain,latency}-probes
 * and never deleted the take. The gain probe reads the input level now, and the delay is
 * measured by the engine alone (measure-recording-delay.test.ts), so no file appears under userData.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

let mockUserData = '';
const mockEngine = {
  getRecordingInputGainDb: jest.fn(async () => ({ ok: true, data: { db: 0 } })),
  setRecordingInputGainDb: jest.fn(async () => ({ ok: true })),
  startRecording: jest.fn(async () => ({ ok: true })),
  stopRecording: jest.fn(async () => ({ ok: true })),
  getRecordingInputLevel: jest.fn(async () => ({ ok: true, data: { peakLinear: 0.5, active: true } })),
  startInputMonitoring: jest.fn(async () => ({ ok: true })),
  stopInputMonitoring: jest.fn(async () => ({ ok: true })),
};
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: async () => mockEngine,
}));
jest.mock('electron', () => ({ app: { getPath: () => mockUserData } }));
jest.mock('../../index', () => ({ store: { set: () => undefined } }));
// The settings store moved to config-store (lazy init, D-660 WIP 9015d221); modules import it from there now.
jest.mock('../../config-store', () => jest.requireMock('../../index'));

import { autoCalibrateInputGain } from '../input-calibration-service';

describe('the gain probe records nothing', () => {
  beforeEach(() => {
    mockUserData = fs.mkdtempSync(path.join(os.tmpdir(), 's468-probe-'));
    jest.clearAllMocks();
  });
  afterEach(() => {
    fs.rmSync(mockUserData, { recursive: true, force: true });
  });

  it('gain probe: measured from level reads, no take and no file', async () => {
    const res = await autoCalibrateInputGain({ captureMs: 1 });
    expect(res.error).toBeUndefined();
    expect(res.adjusted).toBe(true);
    expect(mockEngine.startRecording).not.toHaveBeenCalled();
    expect(fs.readdirSync(mockUserData)).toEqual([]);
  });
});

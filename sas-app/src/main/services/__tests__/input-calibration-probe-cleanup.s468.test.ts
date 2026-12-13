/**
 * S-468 (S-462, ADR 0010): the calibration probes used to RECORD the microphone into <userData>/{gain,latency}-probes
 * and never deleted the take. S-866 (A1, K4b) goes further: neither probe records at all. The gain probe reads the
 * input level and the latency probe asks the engine's file-less onset probe, so no file appears under userData.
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
  setRecordingLatencyOffsetSamples: jest.fn(async () => ({ ok: true })),
  getRecordingInputLevel: jest.fn(async () => ({ ok: true, data: { peakLinear: 0.5, active: true } })),
  startInputMonitoring: jest.fn(async () => ({ ok: true })),
  stopInputMonitoring: jest.fn(async () => ({ ok: true })),
  probeInputOnset: jest.fn(async () => ({ ok: true, data: { onsetFrames: 3, sampleRate: 48000, channels: 1, frames: 12000, peakDb: -6 } })),
};
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: async () => mockEngine,
}));
jest.mock('electron', () => ({ app: { getPath: () => mockUserData } }));
jest.mock('../../index', () => ({ store: { set: () => undefined } }));
// The settings store moved to config-store (lazy init, D-660 WIP 9015d221); modules import it from there now.
jest.mock('../../config-store', () => jest.requireMock('../../index'));

import { autoCalibrateInputGain, probeMicLatency } from '../input-calibration-service';

describe('S-468 / S-866: the calibration probes record nothing', () => {
  beforeEach(() => {
    mockUserData = fs.mkdtempSync(path.join(os.tmpdir(), 's468-probe-'));
    jest.clearAllMocks();
  });
  afterEach(() => {
    fs.rmSync(mockUserData, { recursive: true, force: true });
  });

  it('latency probe: measured by the engine, no take and no file', async () => {
    const res = await probeMicLatency({ captureMs: 1 });
    expect(res.error).toBeUndefined();
    expect(res.samples).toBe(3);
    expect(mockEngine.startRecording).not.toHaveBeenCalled();
    expect(fs.readdirSync(mockUserData)).toEqual([]);
  });

  it('gain probe: measured from level reads, no take and no file', async () => {
    const res = await autoCalibrateInputGain({ captureMs: 1 });
    expect(res.error).toBeUndefined();
    expect(res.adjusted).toBe(true);
    expect(mockEngine.startRecording).not.toHaveBeenCalled();
    expect(fs.readdirSync(mockUserData)).toEqual([]);
  });
});

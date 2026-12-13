/**
 * S-468 (S-462, L5 audit §3): `audio_set_input_gain` called `engine.setInputGain`,
 * which does not exist, so it ALWAYS failed with "not available on this engine
 * build". It now calls the real wrapper (`setRecordingInputGainDb` →
 * audio.setInputGain) and, like the settings panel's IPC path, remembers the
 * value in the store key the panel writes.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';

const mockSetRecordingInputGainDb = jest.fn<(db: number) => Promise<{ ok: boolean; data?: unknown; error?: string; errorCode?: string }>>();
const mockStoreSet = jest.fn();

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: () => ({ id: 'p1', name: 'P', activeSceneId: 's1' }) },
}));
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: async () => ({
    setRecordingInputGainDb: (db: number) => mockSetRecordingInputGainDb(db),
    getSceneList: async () => ({ ok: false }),
    getTrackList: async () => ({ ok: false }),
  }),
}));
jest.mock('../../index', () => ({ store: { set: (...a: unknown[]) => mockStoreSet(...a), get: jest.fn() } }));
// The settings store moved to config-store (lazy init, D-660 WIP 9015d221); modules import it from there now.
jest.mock('../../config-store', () => jest.requireMock('../../index'));
jest.mock('../../services/master-monitor-service', () => ({ syncMonitorChannels: jest.fn() }));
jest.mock('../../services/engine-sample-rate', () => ({ invalidateEngineSampleRateCache: jest.fn() }));

import { audio_set_input_gain } from '../audio-routing-tools';

beforeEach(() => {
  jest.clearAllMocks();
});

describe('audio_set_input_gain (S-468)', () => {
  it('sets the gain through the real engine wrapper and stores it', async () => {
    mockSetRecordingInputGainDb.mockResolvedValue({ ok: true, data: { success: true, db: 6 } });
    const res = await audio_set_input_gain.handler({ db: 6 });
    expect(res.success).toBe(true);
    expect(mockSetRecordingInputGainDb).toHaveBeenCalledWith(6);
    expect(mockStoreSet).toHaveBeenCalledWith('audioDevice.recordingInputGainDb', 6);
  });

  it('reports an engine refusal with the engine-failure remediation and stores nothing', async () => {
    mockSetRecordingInputGainDb.mockResolvedValue({ ok: false, error: 'Method not found', errorCode: 'METHOD_NOT_FOUND' });
    const res = await audio_set_input_gain.handler({ db: 3 });
    expect(res.success).toBe(false);
    expect(res.remediation?.category).toBe('engine_feature_unavailable');
    expect(res.remediation?.retryable).toBe(false);
    expect(mockStoreSet).not.toHaveBeenCalled();
  });

  it('treats an ok reply with {success:false} as a refusal', async () => {
    mockSetRecordingInputGainDb.mockResolvedValue({ ok: true, data: { success: false } });
    const res = await audio_set_input_gain.handler({ db: 3 });
    expect(res.success).toBe(false);
    expect(mockStoreSet).not.toHaveBeenCalled();
  });
});

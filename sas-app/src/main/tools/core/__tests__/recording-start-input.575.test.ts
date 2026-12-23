/**
 * @jest-environment node
 *
 * #575 prep, D-872: recording_start on the store path answers a missing or unopenable input as the user's device to
 * fix (remediation `audio_device_unavailable`, with the requirement and the remedy), never "restart the engine".
 */
import { describe, it, expect, jest } from '@jest/globals';

const start = jest.fn<(projectId: string, deviceId: string) => Promise<Record<string, unknown>>>();
jest.mock('../../../services/core-recording-store', () => ({
  // A start is admitted first (one start at a time); these cases are about what happens after admission.
  reserveStoreStart: (projectId: string) => ({ projectId, current: (): boolean => true, release: (): void => undefined }),
  startStoreTake: (projectId: string, deviceId: string) => start(projectId, deviceId),
  stopStoreTake: jest.fn(), attachStoreChunk: jest.fn(), liveStoreSession: () => null, storeTakeTiming: jest.fn(),
}));
jest.mock('../../../services/core-project-state', () => ({ getCurrentCoreProject: () => ({ id: 'p' }) }));
jest.mock('../../../services/transition-render-lock', () => ({ isTransitionRenderInProgress: () => false, describeActiveRender: () => '', getActiveRenderKind: () => null }));
jest.mock('../../../../audio-engine/engine-client', () => ({ getSharedEngine: async () => ({ getEngineSampleRate: async () => ({ ok: true, data: { sampleRate: 48000 } }) }) }));

import { CORE_STORE_RECORDING_TOOL_HANDLERS } from '../core-recording-store-handlers';

describe('#575/D-872: recording_start with an input problem', () => {
  it('NO_INPUT_DEVICE and INPUT_DEVICE_UNAVAILABLE carry the message and the device remediation', async () => {
    for (const errorCode of ['NO_INPUT_DEVICE', 'INPUT_DEVICE_UNAVAILABLE']) {
      start.mockResolvedValueOnce({ ok: false, error: `the message for ${errorCode}`, errorCode, retryable: true });
      const r = await CORE_STORE_RECORDING_TOOL_HANDLERS.recording_start({});
      expect(r.success).toBe(false);
      expect(r.error).toBe(errorCode);
      expect(r.message).toBe(`the message for ${errorCode}`);
      expect(r.remediation?.category).toBe('audio_device_unavailable');
      expect(r.remediation?.fix).toContain('Restarting the engine does not help');
    }
  });
  it('another engine refusal keeps the engine remediation', async () => {
    start.mockResolvedValueOnce({ ok: false, error: 'the recording store is opening; retry', errorCode: 'RECORDING_REFUSED' });
    const r = await CORE_STORE_RECORDING_TOOL_HANDLERS.recording_start({});
    expect(r.remediation?.category).toBe('engine_unreachable');
  });
});

/**
 * @jest-environment node
 *
 * #575: a store take that stops emits recording:stopped (once, with its length), so the recorded-takes list shows it
 * without Refresh, whoever stopped it (the Recorder, an agent, the CLI); a refused stop emits nothing.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';

const emitted: Array<{ type: string; payload: unknown }> = [];
jest.mock('../domain-event-bus', () => ({ DomainEventBus: { getInstance: () => ({ emit: (e: { type: string; payload: unknown }) => emitted.push({ type: e.type, payload: e.payload }) }) } }));
const engine = {
  listInputDevices: async () => ({ ok: true, data: { devices: [{ deviceId: 'alsa:default' }] } }),
  startStoreRecording: async () => ({ ok: true, data: { sessionId: 'a'.repeat(32) } }),
  stopRecording: jest.fn<() => Promise<Record<string, unknown>>>(),
  recStoreCall: async () => ({ ok: true, data: {} }),
};
jest.mock('../../../audio-engine/engine-client', () => ({ getSharedEngine: async () => engine, onSharedEngineEvent: () => () => undefined }));

import { _resetCoreRecordingStoreForTesting, startStoreTake, stopStoreTake } from '../core-recording-store';

beforeEach(() => {
  _resetCoreRecordingStoreForTesting();
  emitted.length = 0;
});

describe('#575: a store take that stops tells the UI', () => {
  it("emits recording:stopped once, with the take's length", async () => {
    engine.stopRecording.mockResolvedValueOnce({ ok: true, data: { chunkIndex: 1, durationMs: 4100 } });
    await startStoreTake('p', 'alsa:default', {});
    await stopStoreTake();
    expect(emitted).toEqual([{ type: 'recording:stopped', payload: { durationMs: 4100 } }]);
  });
  it('a refused stop emits nothing', async () => {
    // NOT_RECORDING: the core says no take is live (this process's take ends, but nothing new is in the store)
    engine.stopRecording.mockResolvedValueOnce({ ok: false, error: 'not recording', errorCode: 'NOT_RECORDING' });
    await startStoreTake('p', 'alsa:default', {});
    await stopStoreTake();
    expect(emitted).toEqual([]);
  });
});

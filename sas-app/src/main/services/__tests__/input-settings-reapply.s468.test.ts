/**
 * S-468 (S-462 / doc 12 R15): the stored input device, gain and latency offset are put back on a fresh
 * engine (boot and every restart). They were written to electron-store and never read back.
 */
import { describe, it, expect, jest, afterEach } from '@jest/globals';

import {
  reapplyStoredInputSettings,
  INPUT_DEVICE_KEY,
  INPUT_GAIN_KEY,
  LATENCY_OFFSET_KEY,
  type InputReapplyEngine,
} from '../input-settings-reapply';
import {
  onSharedEngineConnected,
  _runSharedEngineConnectHooksForTests,
} from '../../../audio-engine/engine-client';

type Calls = Array<[string, unknown]>;

function fakeEngine(devices: string[] | null, refuse: string[] = []): { eng: InputReapplyEngine; calls: Calls } {
  const calls: Calls = [];
  const answer = (method: string, v: unknown): { ok: boolean; error?: string; data?: unknown } => {
    calls.push([method, v]);
    return refuse.includes(method) ? { ok: true, data: { success: false } } : { ok: true, data: { success: true } };
  };
  const eng: InputReapplyEngine = {
    listInputDevices: async () =>
      devices ? { ok: true, data: { devices: devices.map((deviceId) => ({ deviceId })) } } : { ok: false, error: 'Method not found' },
    setAudioInputDevice: async (id: string) => answer('setAudioInputDevice', id),
    setRecordingInputGainDb: async (db: number) => answer('setRecordingInputGainDb', db),
    setRecordingLatencyOffsetSamples: async (s: number) => answer('setRecordingLatencyOffsetSamples', s),
  };
  return { eng, calls };
}

const stored = (m: Record<string, unknown>) => (k: string): unknown => m[k];

describe('S-468: reapplyStoredInputSettings', () => {
  it('applies all three stored settings when the device is still connected', async () => {
    const { eng, calls } = fakeEngine(['mic-1', 'iface-2']);
    const out = await reapplyStoredInputSettings(
      eng,
      stored({ [INPUT_DEVICE_KEY]: 'iface-2', [INPUT_GAIN_KEY]: 6.5, [LATENCY_OFFSET_KEY]: 512 })
    );
    expect(calls).toEqual([
      ['setAudioInputDevice', 'iface-2'],
      ['setRecordingInputGainDb', 6.5],
      ['setRecordingLatencyOffsetSamples', 512],
    ]);
    expect(out.applied).toEqual([INPUT_DEVICE_KEY, INPUT_GAIN_KEY, LATENCY_OFFSET_KEY]);
    expect(out.skipped).toEqual([]);
  });

  it('an unplugged device is skipped, never forced; gain and offset still apply', async () => {
    const { eng, calls } = fakeEngine(['mic-1']);
    const out = await reapplyStoredInputSettings(
      eng,
      stored({ [INPUT_DEVICE_KEY]: 'iface-2', [INPUT_GAIN_KEY]: -3, [LATENCY_OFFSET_KEY]: 0 })
    );
    expect(calls.map((c) => c[0])).toEqual(['setRecordingInputGainDb', 'setRecordingLatencyOffsetSamples']);
    expect(out.skipped.map((s) => s.key)).toEqual([INPUT_DEVICE_KEY]);
  });

  it('nothing stored → nothing sent; bad stored values are ignored', async () => {
    const { eng, calls } = fakeEngine(['mic-1']);
    expect(await reapplyStoredInputSettings(eng, stored({}))).toEqual({ applied: [], skipped: [] });
    await reapplyStoredInputSettings(
      eng,
      stored({ [INPUT_DEVICE_KEY]: '', [INPUT_GAIN_KEY]: Number.NaN, [LATENCY_OFFSET_KEY]: -5 })
    );
    expect(calls).toEqual([]);
  });

  it('failures never throw: an unlistable device and a {success:false} are reported as skipped', async () => {
    const { eng } = fakeEngine(null, ['setRecordingInputGainDb']);
    const out = await reapplyStoredInputSettings(
      eng,
      stored({ [INPUT_DEVICE_KEY]: 'iface-2', [INPUT_GAIN_KEY]: 2, [LATENCY_OFFSET_KEY]: 64 })
    );
    expect(out.applied).toEqual([LATENCY_OFFSET_KEY]);
    expect(out.skipped.map((s) => s.key)).toEqual([INPUT_DEVICE_KEY, INPUT_GAIN_KEY]);
  });
});

describe('S-468: connect hooks run for each new shared engine and never throw into the connect', () => {
  const offs: Array<() => void> = [];
  afterEach(() => {
    while (offs.length) offs.pop()?.();
  });

  it('a registered hook receives the engine; a throwing hook does not stop the others', async () => {
    const seen: unknown[] = [];
    offs.push(onSharedEngineConnected(() => { throw new Error('boom'); }));
    offs.push(onSharedEngineConnected(async () => { throw new Error('async boom'); }));
    offs.push(onSharedEngineConnected((e) => { seen.push(e); }));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const engine = { tag: 'fresh' };
    await _runSharedEngineConnectHooksForTests(engine as never);
    expect(seen).toEqual([engine]);
    warn.mockRestore();
  });

  it('unsubscribed hooks do not run', async () => {
    const seen: unknown[] = [];
    const off = onSharedEngineConnected((e) => { seen.push(e); });
    off();
    await _runSharedEngineConnectHooksForTests({} as never);
    expect(seen).toEqual([]);
  });
});

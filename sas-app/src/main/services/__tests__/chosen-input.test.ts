/** Each new engine is told the audio input that was chosen; the engine itself forgets it when it ends. */
import { describe, it, expect, jest, afterEach, beforeEach } from '@jest/globals';

const kept = new Map<string, unknown>();
const sent: unknown[] = [];
jest.mock('../../config-store', () => ({ store: { get: (key: string) => kept.get(key), set: (key: string, value: unknown) => { kept.set(key, value); } } }));
jest.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: (channel: string, payload: unknown) => { sent.push([channel, payload]); } } }] },
}));

import { CHOSEN_INPUT_KEY, restoreChosenInput } from '../chosen-input';
import { rememberInputDevice } from '../input-device-requirements';
import {
  onSharedEngineConnected,
  _runSharedEngineConnectHooksForTests,
} from '../../../audio-engine/engine-client';

/** An engine as it is after its start: without an input, with these connected. */
const engineWith = (...connected: string[]) => {
  const engine = {
    input: null as string | null,
    listInputDevices: async () => ({ ok: true, data: { devices: connected.map((deviceId) => ({ deviceId })) } }),
    setAudioInputDevice: async (deviceId: string) => { engine.input = deviceId; return { ok: true }; },
  };
  return engine;
};

describe('the chosen input after a start of the engine', () => {
  const before = process.env.SAS_STORE_RECORDING;
  beforeEach(() => { kept.clear(); sent.length = 0; process.env.SAS_STORE_RECORDING = '1'; });
  afterEach(() => { process.env.SAS_STORE_RECORDING = before; });

  it('is there again, and the windows are told', async () => {
    rememberInputDevice('mic-2');
    sent.length = 0;
    const engine = engineWith('mic-1', 'mic-2');
    await restoreChosenInput(engine);
    expect(engine.input).toBe('mic-2');
    expect(sent).toEqual([['audioDevice:input-changed', { deviceId: 'mic-2' }]]);
  });

  it('is left out while it is not connected, and stays the choice', async () => {
    rememberInputDevice('mic-2');
    sent.length = 0;
    const engine = engineWith('mic-1');
    await restoreChosenInput(engine);
    expect([engine.input, sent, kept.get(CHOSEN_INPUT_KEY)]).toEqual([null, [], 'mic-2']);
  });

  it('is nothing where none was chosen, or where recording is off', async () => {
    const engine = engineWith('mic-1');
    await restoreChosenInput(engine);
    expect(engine.input).toBeNull();
    rememberInputDevice('mic-1');
    process.env.SAS_STORE_RECORDING = '0';
    await restoreChosenInput(engine);
    expect(engine.input).toBeNull();
  });

  it('never throws into the start of the engine', async () => {
    rememberInputDevice('mic-1');
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await restoreChosenInput({ ...engineWith('mic-1'), listInputDevices: async () => ({ ok: false, error: 'gone' }) });
    await restoreChosenInput({ ...engineWith('mic-1'), setAudioInputDevice: async () => { throw new Error('gone'); } });
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });
});

describe('connect hooks run for each new shared engine and never throw into the connect', () => {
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

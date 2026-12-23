/**
 * @jest-environment node
 *
 * #575 prep, D-872 (store recording path, SAS_STORE_RECORDING=1): no usable input refuses a take before it starts with
 * the remedy (NO_INPUT_DEVICE); an input the core can't open says which, why and what to check
 * (INPUT_DEVICE_UNAVAILABLE); ALSA's null device is never offered as an input; with the lab switch off, nothing
 * changes.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import type { BridgeResult } from '../../../audio-engine/bridge-interface';

const engine: {
  inputs: () => BridgeResult<{ devices: Array<{ deviceId: string }> }>;
  start: () => BridgeResult<{ sessionId: string }>;
  status: () => BridgeResult<{ state: string }>;
  started: string[];
  listed: number;
} = { inputs: () => ({ ok: true, data: { devices: [] } }), start: () => ({ ok: true, data: { sessionId: '0'.repeat(32) } }), status: () => ({ ok: true, data: { state: 'ready' } }), started: [], listed: 0 };

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: async () => ({
    captureStoreRecordingPeer() { return this; },
    listInputDevices: async () => { engine.listed++; return engine.inputs(); },
    startStoreRecording: async (deviceId: string) => { engine.started.push(deviceId); return engine.start(); },
    recStoreCall: async () => engine.status(),
  }),
  onSharedEngineEvent: () => () => undefined,
}));

import {
  NOT_AN_INPUT,
  inputOpenFailure,
  inputUnavailableMessage,
  noInputDeviceMessage,
  offeredInputDevices,
} from '../input-device-requirements';
import { _resetCoreRecordingStoreForTesting, _setStoreOpenWaitForTesting, STORE_OPEN_WAIT_MS, startStoreTake, stopStoreTake } from '../core-recording-store';

const OPEN_FAILED = 'Failed to open input device: the device backend refused it: backend error 0: The requested audio device is not available. It may have been disconnected.';

beforeEach(() => {
  _resetCoreRecordingStoreForTesting();
  engine.started = [];
  engine.listed = 0;
  engine.inputs = () => ({ ok: true, data: { devices: [{ deviceId: 'alsa:default' }] } });
  engine.start = () => ({ ok: true, data: { sessionId: '0'.repeat(32) } });
});

describe('#575/D-872: the inputs offered', () => {
  const list = [{ deviceId: 'alsa:null' }, { deviceId: 'alsa:default' }, { deviceId: 'jack:input' }];
  it('with the lab switch on, ALSA\'s null device (it records silence) is not offered; off, the list is unchanged', () => {
    expect(NOT_AN_INPUT.has('alsa:null')).toBe(true);
    expect(offeredInputDevices(list, () => true).map((d) => d.deviceId)).toEqual(['alsa:default', 'jack:input']);
    expect(offeredInputDevices(list, () => false)).toBe(list);
  });
});

describe('#575/D-872: the messages name the requirement and the remedy', () => {
  it('no input: connect one and choose it; on Linux check the sound server; on macOS the microphone permission', () => {
    const linux = noInputDeviceMessage('linux');
    expect(linux).toContain('No audio input was found');
    expect(linux).toContain('Settings → Audio');
    expect(linux).toContain('PipeWire or PulseAudio');
    expect(noInputDeviceMessage('darwin')).toContain('Privacy & Security → Microphone');
    expect(noInputDeviceMessage('win32')).toContain('Microphone');
  });
  it('an input that will not open: which one, why, and what to check', () => {
    const m = inputUnavailableMessage('jack:input', 'busy', 'linux');
    expect(m).toContain('“jack:input”');
    expect(m).toContain('(busy)');
    expect(m).toContain('not in use by another app');
    expect(inputUnavailableMessage('', 'busy', 'linux')).toContain('The default audio input');
  });
  it('only the core\'s open failure is mapped', () => {
    expect(inputOpenFailure(OPEN_FAILED, '', 'linux')).toEqual({
      errorCode: 'INPUT_DEVICE_UNAVAILABLE',
      error: inputUnavailableMessage('', 'the device backend refused it: backend error 0: The requested audio device is not available. It may have been disconnected.', 'linux'),
    });
    expect(inputOpenFailure('the recording store is opening; retry', '', 'linux')).toBeNull();
    expect(inputOpenFailure(undefined, '', 'linux')).toBeNull();
  });
});

describe('#575/D-872: a store take', () => {
  it('with no real input (only ALSA\'s null device), the default take is refused before it starts', async () => {
    engine.inputs = () => ({ ok: true, data: { devices: [{ deviceId: 'alsa:null' }] } });
    const r = await startStoreTake('p', '', {});
    expect(r).toEqual({ ok: false, error: noInputDeviceMessage(), errorCode: 'NO_INPUT_DEVICE', retryable: true });
    expect(engine.started).toEqual([]);
  });
  it('with a real input, the take starts; a named device skips the list', async () => {
    expect((await startStoreTake('p', '', {})).ok).toBe(true);
    expect(engine.listed).toBe(1);
    _resetCoreRecordingStoreForTesting();
    expect((await startStoreTake('p', 'jack:input', {})).ok).toBe(true);
    expect(engine.listed).toBe(1);
    expect(engine.started).toEqual(['', 'jack:input']);
  });
  it('a list the engine could not give is not a refusal', async () => {
    engine.inputs = () => ({ ok: false, error: 'busy' });
    expect((await startStoreTake('p', '', {})).ok).toBe(true);
  });
  it('the core\'s open failure becomes INPUT_DEVICE_UNAVAILABLE with the device and the remedy', async () => {
    engine.start = () => ({ ok: false, error: OPEN_FAILED, errorCode: 'INTERNAL_ERROR' });
    const r = await startStoreTake('p', 'alsa:hw:1', {});
    expect(r.ok).toBe(false);
    expect(r.errorCode).toBe('INPUT_DEVICE_UNAVAILABLE');
    expect(r.error).toContain('“alsa:hw:1”');
    expect(r.error).toContain('couldn’t be opened');
  });
  it('any other refusal keeps its code and its cause, in words of the app where the engine names its own parts', async () => {
    engine.start = () => ({ ok: false, error: 'the recording store is opening; retry', errorCode: 'RECORDING_REFUSED', details: { why: 'storeBlocked' } });
    expect(await startStoreTake('p', 'x', {})).toEqual({ ok: false, error: 'The place for recordings could not be opened. Check the disk, then record again.', errorCode: 'RECORDING_REFUSED', retryable: undefined, details: { why: 'storeBlocked' } });
  });
});

describe('#575: a take asked for while the store is still opening', () => {
  const blocked: BridgeResult<{ sessionId: string }> = { ok: false, error: 'the recording store is opening; retry', errorCode: 'RECORDING_REFUSED', details: { why: 'storeBlocked' } };
  let now = 0;
  beforeEach(() => {
    now = 1_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    _setStoreOpenWaitForTesting(async (ms: number) => { now += ms; });
  });
  afterEach(() => {
    jest.restoreAllMocks();
    _setStoreOpenWaitForTesting(null);
  });

  it('waits for the store to open, then starts (Record pressed right after the project opened)', async () => {
    let n = 0;
    engine.start = () => (++n < 3 ? blocked : { ok: true, data: { sessionId: '1'.repeat(32) } });
    engine.status = () => ({ ok: true, data: { state: 'opening' } });
    const r = await startStoreTake('p', 'alsa:default', {});
    expect(r).toEqual({ ok: true, data: { sessionId: '1'.repeat(32) } });
    expect(engine.started).toHaveLength(3);
  });

  it('a store blocked for another reason refuses at once', async () => {
    engine.start = () => blocked;
    engine.status = () => ({ ok: true, data: { state: 'blocked' } });
    const r = await startStoreTake('p', 'alsa:default', {});
    expect(r.ok).toBe(false);
    expect(r.details).toEqual({ why: 'storeBlocked' });
    expect(engine.started).toHaveLength(1);
  });

  it('Stop cancels an opening-store retry without replaying the request', async () => {
    engine.start = () => blocked;
    engine.status = () => ({ ok: true, data: { state: 'opening' } });
    let waiting!: () => void;
    const entered = new Promise<void>(resolve => { waiting = resolve; });
    let resume!: () => void;
    _setStoreOpenWaitForTesting(() => new Promise<void>(resolve => { resume = resolve; waiting(); }));
    const start = startStoreTake('p', 'fake-input', {});
    await entered;
    const stop = stopStoreTake();
    resume();
    expect(await start).toMatchObject({ ok: false, errorCode: 'RECORDING_START_CANCELLED' });
    expect(await stop).toMatchObject({ ok: false, errorCode: 'RECORDING_START_CANCELLED' });
    expect(engine.started).toHaveLength(1);
  });

  it('a store that never opens is refused once the wait is over', async () => {
    engine.start = () => blocked;
    engine.status = () => ({ ok: true, data: { state: 'opening' } });
    const r = await startStoreTake('p', 'alsa:default', {});
    expect(r.ok).toBe(false);
    expect(now - 1_000).toBeGreaterThanOrEqual(STORE_OPEN_WAIT_MS);
    expect(now - 1_000).toBeLessThan(STORE_OPEN_WAIT_MS + 1_000);
  });
});

describe('#591 census / D-872: Settings\' input meter with no input at all', () => {
  it('input_monitoring_start is refused up front in the user\'s words (NO_INPUT_DEVICE), never an internal error', async () => {
    const { CORE_STORE_RECORDING_TOOL_HANDLERS } = await import('../../tools/core/core-recording-store-handlers');
    engine.inputs = () => ({ ok: true, data: { devices: [] } });
    const r = await CORE_STORE_RECORDING_TOOL_HANDLERS.input_monitoring_start({});
    expect(r).toMatchObject({ success: false, error: 'NO_INPUT_DEVICE', message: noInputDeviceMessage() });
    expect(r.remediation).toMatchObject({ category: 'audio_device_unavailable' });
  });

  it('with a real input, or a named device, the meter request goes on to the engine path', async () => {
    const { CORE_STORE_RECORDING_TOOL_HANDLERS } = await import('../../tools/core/core-recording-store-handlers');
    const before = engine.listed;
    // no core project is open in this suite: past the input check the request answers NO_PROJECT, not NO_INPUT_DEVICE
    expect((await CORE_STORE_RECORDING_TOOL_HANDLERS.input_monitoring_start({})).error).not.toBe('NO_INPUT_DEVICE');
    expect(engine.listed).toBe(before + 1);
    engine.inputs = () => ({ ok: true, data: { devices: [] } });
    expect((await CORE_STORE_RECORDING_TOOL_HANDLERS.input_monitoring_start({ deviceId: 'jack:input' })).error).not.toBe('NO_INPUT_DEVICE');
    expect(engine.listed).toBe(before + 1);
  });
});


/**
 * @jest-environment node
 *
 * #575 (store recording, SAS_STORE_RECORDING=1): the input choice reaches the store path on a core project, so the
 * Recorder gets its input and its record button.
 * - The Settings → Audio door (audioDevice:setInput) is served with the switch on, refused in the preview's words
 *   with it off; the other input doors stay refused.
 * - Its agent twin (audio_set_input_device) is routed to the store path only with the switch on; there it refuses
 *   ALSA's null device, says which input could not open and why (D-872), and on success keeps the choice and tells
 *   the windows, as the Settings door does (D-499).
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

const sent: Array<{ channel: string; payload: unknown }> = [];
jest.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: (channel: string, payload: unknown) => sent.push({ channel, payload }) } }] },
}));
const kept = new Map<string, unknown>();
jest.mock('../../config-store', () => ({ store: { get: (k: string) => kept.get(k), set: (k: string, v: unknown) => kept.set(k, v) } }));
const engine = { setAudioInputDevice: jest.fn<(id: string) => Promise<{ ok: boolean; error?: string; errorCode?: string }>>() };
jest.mock('../../../audio-engine/engine-client', () => ({ getSharedEngine: async () => engine, onSharedEngineEvent: () => () => undefined }));
const monitor = jest.fn<(action: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>>();
jest.mock('../../tools/core/core-recording-monitoring-handlers', () => ({
  recordingMonitoringResult: (action: string, params: Record<string, unknown>) => monitor(action, params),
}));

import { coreIpcRefusal } from '../project-write-gate';
import { setCurrentCoreProject } from '../core-project-state';
import { coreState } from './fixtures/core-s4-fake-core';
import { storeRecordingToolRouted } from '../../tools/tool-core-classification';
import { CORE_STORE_RECORDING_TOOL_HANDLERS } from '../../tools/core/core-recording-store-handlers';
import { RECORDING_PREVIEW_MESSAGE } from '../../../shared/preview/preview-limitations';
import { labInputLevel } from '../input-device-requirements';

const lab = (on: boolean): void => {
  if (on) { process.env.SAS_STORE_RECORDING = '1'; process.env.SAS_REQUIRE_ISOLATED_HOME = '1'; }
  else { process.env.SAS_STORE_RECORDING = '0'; delete process.env.SAS_REQUIRE_ISOLATED_HOME; }
};

beforeEach(() => {
  setCurrentCoreProject(coreState());
  sent.length = 0;
  kept.clear();
  engine.setAudioInputDevice.mockReset();
});
afterEach(() => {
  lab(false);
  setCurrentCoreProject(null);
});

describe('#575: the Settings input door', () => {
  it('is served on a core project with the switch on, refused in the preview\'s words with it off', () => {
    lab(true);
    expect(coreIpcRefusal('audioDevice:setInput')).toBeNull();
    lab(false);
    expect(coreIpcRefusal('audioDevice:setInput')?.message ?? JSON.stringify(coreIpcRefusal('audioDevice:setInput'))).toContain(RECORDING_PREVIEW_MESSAGE);
  });
  it('the other input doors stay refused with the switch on', () => {
    lab(true);
    expect(coreIpcRefusal('audioRouting:probeMicLatency')).toBeNull();
    for (const door of ['audioDevice:setInputGain', 'audioDevice:autoSetInputGain']) {
      expect(coreIpcRefusal(door)).not.toBeNull();
    }
  });
});

describe('#575: audio_set_input_device on the store path', () => {
  const set = CORE_STORE_RECORDING_TOOL_HANDLERS.audio_set_input_device;
  it('is routed only with the switch on', () => {
    lab(true);
    expect(storeRecordingToolRouted('audio_set_input_device')).toBe(true);
    lab(false);
    expect(storeRecordingToolRouted('audio_set_input_device')).toBe(false);
  });
  it('sets the input, keeps the choice and tells the windows (the Recorder refetches)', async () => {
    engine.setAudioInputDevice.mockResolvedValue({ ok: true });
    const r = await set({ deviceId: 'alsa:default' });
    expect(r.success).toBe(true);
    expect(engine.setAudioInputDevice).toHaveBeenCalledWith('alsa:default');
    expect(kept.get('audioDevice.selectedInputId')).toBe('alsa:default');
    expect(sent).toEqual([{ channel: 'audioDevice:input-changed', payload: { deviceId: 'alsa:default' } }]);
  });
  it('refuses ALSA\'s null device and a missing id without touching the engine', async () => {
    expect((await set({ deviceId: 'alsa:null' })).success).toBe(false);
    expect((await set({})).success).toBe(false);
    expect(engine.setAudioInputDevice).not.toHaveBeenCalled();
    expect(kept.size).toBe(0);
  });
  it('an input that will not open says which and why, as the device\'s problem (D-872); nothing is kept', async () => {
    engine.setAudioInputDevice.mockResolvedValue({ ok: false, error: 'Failed to open input device: busy', errorCode: 'INTERNAL_ERROR' });
    const r = await set({ deviceId: 'alsa:hw:1' });
    expect(r.success).toBe(false);
    expect(r.error).toBe('INPUT_DEVICE_UNAVAILABLE');
    expect(r.message).toContain('“alsa:hw:1”');
    expect(r.remediation?.category).toBe('audio_device_unavailable');
    expect(kept.size).toBe(0);
    expect(sent).toEqual([]);
  });
});

describe('#575: Settings\' input meter under the switch', () => {
  it('the metering doors are served with the switch on, refused with it off', () => {
    lab(true);
    expect(coreIpcRefusal('audioDevice:startInputMonitoring')).toBeNull();
    expect(coreIpcRefusal('audioDevice:stopInputMonitoring')).toBeNull();
    lab(false);
    expect(coreIpcRefusal('audioDevice:startInputMonitoring')).not.toBeNull();
  });
  it('the metering tools are routed only with the switch on', () => {
    lab(true);
    expect(storeRecordingToolRouted('input_monitoring_start')).toBe(true);
    expect(storeRecordingToolRouted('input_monitoring_stop')).toBe(true);
    lab(false);
    expect(storeRecordingToolRouted('input_monitoring_start')).toBe(false);
  });
  it('the level: the core\'s with the switch on and a core project; null otherwise (the preview\'s answer)', async () => {
    const read = async () => ({ ok: true, data: { peakDb: -12.5, peakLinear: 0.24, clipped: false, active: true } });
    expect(await labInputLevel(true, read, () => true)).toEqual({ peakDb: -12.5, peakLinear: 0.24, clipped: false, active: true });
    expect(await labInputLevel(true, read, () => false)).toBeNull();
    expect(await labInputLevel(false, read, () => true)).toBeNull();
    expect(await labInputLevel(true, async () => { throw new Error('down'); }, () => true)).toEqual({ peakDb: -120, peakLinear: 0, clipped: false, active: false });
  });
  it('start refuses ALSA\'s null device; an input that will not open is the device\'s problem (D-872)', async () => {
    const start = CORE_STORE_RECORDING_TOOL_HANDLERS.input_monitoring_start;
    monitor.mockReset();
    expect((await start({ deviceId: 'alsa:null' })).success).toBe(false);
    expect(monitor).not.toHaveBeenCalled();
    monitor.mockResolvedValueOnce({ success: false, action: 'input_monitoring_start', message: 'Failed to open input device: busy', error: 'ENGINE_ERROR' });
    const r = await start({ deviceId: 'alsa:hw:1' });
    expect(r.error).toBe('INPUT_DEVICE_UNAVAILABLE');
    expect(r.remediation?.category).toBe('audio_device_unavailable');
    monitor.mockResolvedValueOnce({ success: true, action: 'input_monitoring_start', message: 'ok', changes: { acknowledged: true } });
    expect((await start({ deviceId: 'alsa:default' })).success).toBe(true);
  });
});


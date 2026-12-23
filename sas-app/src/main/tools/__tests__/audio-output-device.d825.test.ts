/**
 * D-825 (3): the hardware output device, listed and picked through the engine core (`audio.listOutputDevices`,
 * `audio.useDevice`; both device paths, macOS and Linux).
 *
 * - The list adds the saved choice and whether it is connected.
 * - A pick is saved only once the engine took it and stops follow-system-default; "default" forgets it through the
 *   system-default switch and follows again.
 * - An unknown id, a refusal and the classic engine (METHOD_NOT_FOUND) save nothing.
 */
const mockListOutputDevices = jest.fn<any>();
const mockUseOutputDevice = jest.fn<any>();
const mockUseSystemDefaultAudioDevice = jest.fn<any>();
const mockInvalidate = jest.fn<any>();
const mockStore = new Map<string, unknown>();
const mockMainStore = new Map<string, unknown>();

jest.mock('../../services/core-project-state', () => ({
  getCurrentCoreProject: () => null,
  isCoreProjectOpen: () => false,
  isCoreProjectClosing: () => false,
  isCoreProjectOpening: () => false,
}));
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: () => ({ id: 'p1' }) },
}));
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: async () => ({
    listOutputDevices: (...a: unknown[]) => mockListOutputDevices(...a),
    useOutputDevice: (...a: unknown[]) => mockUseOutputDevice(...a),
    useSystemDefaultAudioDevice: (...a: unknown[]) => mockUseSystemDefaultAudioDevice(...a),
  }),
}));
jest.mock('../../services/master-monitor-service', () => ({ syncMonitorChannels: jest.fn() }));
jest.mock('../../index', () => ({
  store: {
    get: (k: string) => mockMainStore.get(k),
    set: (k: string, v: unknown) => void mockMainStore.set(k, v),
  },
}));
jest.mock('../../services/engine-sample-rate', () => ({
  invalidateEngineSampleRateCache: (...a: unknown[]) => mockInvalidate(...a),
}));
jest.mock('electron-store', () => ({
  __esModule: true,
  default: function MockStore() {
    return {
      get: (k: string) => mockStore.get(k),
      set: (k: string, v: unknown) => void mockStore.set(k, v),
      delete: (k: string) => void mockStore.delete(k),
    };
  },
}));

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { audio_list_output_devices, audio_use_output_device } from '../audio-routing-tools';
import { OUTPUT_DEVICE_STORE_KEY } from '../../../shared/constants/audio-buffer';

const SPEAKERS = { id: 'alsa:default', name: 'Default', isDefault: true, channels: 2, rates: [44100, 48000], transport: 'virtual' };
const USB = { id: 'alsa:hw:CARD=USB,DEV=0', name: 'USB Audio', isDefault: false, channels: 2, rates: [48000], transport: 'usb' };

beforeEach(() => {
  jest.clearAllMocks();
  mockStore.clear();
  mockMainStore.clear();
  mockListOutputDevices.mockResolvedValue({ ok: true, data: { devices: [SPEAKERS, USB], current: SPEAKERS.id } });
  mockUseOutputDevice.mockResolvedValue({ ok: true, data: { success: true, switched: true, deviceName: 'USB Audio' } });
  mockUseSystemDefaultAudioDevice.mockResolvedValue({ ok: true, data: { success: true, switched: true, deviceName: 'Default' } });
});

describe('audio_list_output_devices', () => {
  it('lists the devices, the one played on and no saved choice', async () => {
    const r = await audio_list_output_devices.handler({});
    expect(r.success).toBe(true);
    expect(r.changes).toEqual({ devices: [SPEAKERS, USB], current: SPEAKERS.id, saved: null, savedMissing: false });
    expect(r.message).toContain("playing on 'Default'");
    expect(audio_list_output_devices.readOnly).toBe(true);
  });

  it('says when the saved device is not connected', async () => {
    mockStore.set(OUTPUT_DEVICE_STORE_KEY, 'alsa:hw:CARD=Gone,DEV=0');
    const r = await audio_list_output_devices.handler({});
    expect(r.changes).toMatchObject({ saved: 'alsa:hw:CARD=Gone,DEV=0', savedMissing: true });
    expect(r.message).toContain('is not connected');
  });

  it('a pick keeps its name for the day it is unplugged, also one that was saved without a name', async () => {
    mockStore.set(OUTPUT_DEVICE_STORE_KEY, USB.id); // saved by an earlier version: the id alone
    expect((await audio_list_output_devices.handler({})).changes).toMatchObject({ savedMissing: false, savedName: USB.name });
    mockListOutputDevices.mockResolvedValue({ ok: true, data: { devices: [SPEAKERS], current: null } });
    const gone = await audio_list_output_devices.handler({});
    expect(gone.changes).toMatchObject({ saved: USB.id, savedMissing: true, savedName: USB.name });
    expect(gone.message).toContain(`the saved device '${USB.name}' is not connected`);
    mockUseOutputDevice.mockResolvedValue({ ok: true, data: { success: false, error: `No output device "${USB.id}"`, reason: 'noSuchDevice' } });
    expect((await audio_use_output_device.handler({ id: USB.id })).error).toBe(`"${USB.name}" is not connected`);
  });

  it('tells the classic engine apart (METHOD_NOT_FOUND)', async () => {
    mockListOutputDevices.mockResolvedValue({ ok: false, error: 'Method not found', errorCode: 'METHOD_NOT_FOUND' });
    const r = await audio_list_output_devices.handler({});
    expect(r.success).toBe(false);
    expect(r.message).toContain('cannot list or pick an output device');
  });
});

describe('audio_use_output_device', () => {
  it('switches, saves the choice and invalidates the rate cache', async () => {
    const r = await audio_use_output_device.handler({ id: USB.id });
    expect(r.success).toBe(true);
    expect(mockUseOutputDevice).toHaveBeenCalledWith(USB.id);
    expect(mockStore.get(OUTPUT_DEVICE_STORE_KEY)).toBe(USB.id);
    expect((mockMainStore.get('audioRouting') as { followSystemDefault: boolean }).followSystemDefault).toBe(false);
    expect(mockInvalidate).toHaveBeenCalledTimes(1);
    expect(r.changes).toEqual({ id: USB.id, switched: true, deviceName: 'USB Audio', saved: USB.id });
    expect(r.events?.map((e) => e.type)).toEqual(['audio-device:changed', 'settings:changed']);
  });

  it('"default" forgets the choice through the system-default switch', async () => {
    mockStore.set(OUTPUT_DEVICE_STORE_KEY, USB.id);
    const r = await audio_use_output_device.handler({ id: 'default' });
    expect(r.success).toBe(true);
    expect(mockUseSystemDefaultAudioDevice).toHaveBeenCalledTimes(1);
    expect(mockUseOutputDevice).not.toHaveBeenCalled();
    expect(mockStore.has(OUTPUT_DEVICE_STORE_KEY)).toBe(false);
    expect((mockMainStore.get('audioRouting') as { followSystemDefault: boolean }).followSystemDefault).toBe(true);
  });

  it('saves nothing for an unknown id and points at the list', async () => {
    mockStore.set(OUTPUT_DEVICE_STORE_KEY, USB.id);
    mockUseOutputDevice.mockResolvedValue({ ok: true, data: { success: false, error: 'No output device "x"', reason: 'noSuchDevice' } });
    const r = await audio_use_output_device.handler({ id: 'x' });
    expect(r.success).toBe(false);
    expect(r.error).toBe('No output device "x"');
    expect(r.suggestion).toContain('audio_list_output_devices');
    expect(mockStore.get(OUTPUT_DEVICE_STORE_KEY)).toBe(USB.id);
  });

  it('saves nothing on the classic engine or a refusal', async () => {
    mockUseOutputDevice.mockResolvedValue({ ok: false, error: 'Method not found', errorCode: 'METHOD_NOT_FOUND' });
    expect((await audio_use_output_device.handler({ id: USB.id })).message).toContain('cannot list or pick');
    mockUseOutputDevice.mockResolvedValue({ ok: true, data: { success: false, error: 'busy' } });
    expect((await audio_use_output_device.handler({ id: USB.id })).error).toBe('busy');
    expect(mockStore.has(OUTPUT_DEVICE_STORE_KEY)).toBe(false);
  });

  it('refuses an id that could not be passed at launch', async () => {
    for (const id of ['', '-x', 'dummy', 42]) {
      const r = await audio_use_output_device.handler({ id });
      expect(r.success).toBe(false);
      expect(r.message).toBe('Invalid output device id');
    }
    expect(mockUseOutputDevice).not.toHaveBeenCalled();
  });
});

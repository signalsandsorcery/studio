/**
 * D-825: a picked output device and follow-system-default are one rule. A pick stops following; a move to the default
 * forgets the pick; a follow switch is skipped only while a pick stands and follow is stored off.
 */
const mockDeviceStore = new Map<string, unknown>();
const mockMainStore = new Map<string, unknown>();

jest.mock('electron-store', () => ({
  __esModule: true,
  default: function MockStore() {
    return {
      get: (k: string) => mockDeviceStore.get(k),
      set: (k: string, v: unknown) => void mockDeviceStore.set(k, v),
      delete: (k: string) => void mockDeviceStore.delete(k),
    };
  },
}));
jest.mock('../../index', () => ({
  store: {
    get: (k: string) => mockMainStore.get(k),
    set: (k: string, v: unknown) => void mockMainStore.set(k, v),
  },
}));

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import {
  followBlockedByPick,
  forgetPickedOutputDevice,
  readPickedOutputDevice,
  readPickedOutputDeviceName,
  savePickedOutputDevice,
} from '../output-device-choice';
import { AUDIO_ROUTING_STORE_KEY } from '../audio-routing-service';
import { OUTPUT_DEVICE_STORE_KEY } from '../../../shared/constants/audio-buffer';

const follow = (): unknown => (mockMainStore.get(AUDIO_ROUTING_STORE_KEY) as { followSystemDefault?: boolean } | undefined)?.followSystemDefault;

beforeEach(() => {
  mockDeviceStore.clear();
  mockMainStore.clear();
});

describe('the picked output device and follow-system-default', () => {
  it('a pick is kept and stops following; the follow switch is then skipped', async () => {
    mockMainStore.set(AUDIO_ROUTING_STORE_KEY, { outputDeviceId: 'x', outputPair: 1, followSystemDefault: true });
    await savePickedOutputDevice('alsa:hw:CARD=USB,DEV=0');
    expect(await readPickedOutputDevice()).toBe('alsa:hw:CARD=USB,DEV=0');
    expect(follow()).toBe(false);
    expect((mockMainStore.get(AUDIO_ROUTING_STORE_KEY) as { outputDeviceId: string }).outputDeviceId).toBe('x');
    expect(await followBlockedByPick()).toBe(true);
  });

  it('turning follow back on (stored first, as the toggle does) lets the switch run', async () => {
    await savePickedOutputDevice('usb');
    mockMainStore.set(AUDIO_ROUTING_STORE_KEY, { ...(mockMainStore.get(AUDIO_ROUTING_STORE_KEY) as object), followSystemDefault: true });
    expect(await followBlockedByPick()).toBe(false);
  });

  it('the name goes with its pick, never with the next one', async () => {
    await savePickedOutputDevice('usb', 'USB Audio');
    expect(await readPickedOutputDeviceName()).toBe('USB Audio');
    await savePickedOutputDevice('other');
    expect(await readPickedOutputDeviceName()).toBeNull();
    await savePickedOutputDevice('usb', 'USB Audio');
    await forgetPickedOutputDevice();
    expect(await readPickedOutputDeviceName()).toBeNull();
  });

  it('forgetting the pick follows the default again', async () => {
    await savePickedOutputDevice('usb');
    await forgetPickedOutputDevice();
    expect(await readPickedOutputDevice()).toBeNull();
    expect(mockDeviceStore.has(OUTPUT_DEVICE_STORE_KEY)).toBe(false);
    expect(follow()).toBe(true);
    expect(await followBlockedByPick()).toBe(false);
  });

  it('with no pick nothing is blocked, follow stored off or not', async () => {
    mockMainStore.set(AUDIO_ROUTING_STORE_KEY, { outputDeviceId: 'x', outputPair: 1, followSystemDefault: false });
    expect(await followBlockedByPick()).toBe(false);
  });

  it('an unusable stored id is no pick', async () => {
    mockDeviceStore.set(OUTPUT_DEVICE_STORE_KEY, '-x');
    expect(await readPickedOutputDevice()).toBeNull();
    expect(await followBlockedByPick()).toBe(false);
  });
});

/**
 * D-825: the hardware output device the user picked, and its one rule with follow-system-default.
 *
 * - The pick is a machine setting (electron-store `audioDevice.outputDeviceId`), passed to a production core as
 *   `--audio-device` at launch (AudioEngineManager) and applied live through `audio.useDevice`.
 * - A pick and following the system default exclude each other: picking a device stores `followSystemDefault: false`,
 *   and a successful move to the system default (the follow toggle, the OS default changing while following, or the
 *   tools) forgets the pick. So the renderer's follow logic can never move the engine off a picked device, even with
 *   stale state: `audioRouting:useSystemDefault` asks {@link followBlockedByPick} first.
 * - A picked device missing at launch is kept (the core plays on the default and says so); it is forgotten only by an
 *   explicit move to the default.
 */
import { OUTPUT_DEVICE_NAME_STORE_KEY, OUTPUT_DEVICE_STORE_KEY, isUsableOutputDeviceId } from '../../shared/constants/audio-buffer';
import { readStoredAudioRoutingConfig, setStoredFollowSystemDefault } from './audio-routing-service';

interface DeviceStore {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
  delete(key: string): void;
}

async function deviceStore(): Promise<DeviceStore> {
  // Lazy and Jest-safe, as the buffer size's store (audio_set_buffer_size).
  const { default: Store } = await import('electron-store');
  return new Store() as unknown as DeviceStore;
}

/** The picked output device id, or null (the system default). Never throws. */
export async function readPickedOutputDevice(): Promise<string | null> {
  try {
    const v = (await deviceStore()).get(OUTPUT_DEVICE_STORE_KEY);
    return isUsableOutputDeviceId(v) ? v : null;
  } catch {
    return null;
  }
}

/** The picked output's name when it was last connected, or null. Never throws. */
export async function readPickedOutputDeviceName(): Promise<string | null> {
  try {
    const v = (await deviceStore()).get(OUTPUT_DEVICE_NAME_STORE_KEY);
    return typeof v === 'string' && v !== '' ? v : null;
  } catch {
    return null;
  }
}

/** Keep the picked output's name: said when it is not connected. */
export async function notePickedOutputDeviceName(name: string): Promise<void> {
  if (name !== '' && (await readPickedOutputDeviceName()) !== name) (await deviceStore()).set(OUTPUT_DEVICE_NAME_STORE_KEY, name);
}

/** Keep `id` as the pick (the engine has taken it) and stop following the system default. */
export async function savePickedOutputDevice(id: string, name?: string): Promise<void> {
  const store = await deviceStore();
  store.set(OUTPUT_DEVICE_STORE_KEY, id);
  if (name) store.set(OUTPUT_DEVICE_NAME_STORE_KEY, name);
  else store.delete(OUTPUT_DEVICE_NAME_STORE_KEY); // never the name of the pick before
  await setStoredFollowSystemDefault(false);
}

/** The engine is on the system default by the user's choice: forget the pick and follow the default again. */
export async function forgetPickedOutputDevice(): Promise<void> {
  const store = await deviceStore();
  store.delete(OUTPUT_DEVICE_STORE_KEY);
  store.delete(OUTPUT_DEVICE_NAME_STORE_KEY);
  await setStoredFollowSystemDefault(true);
}

/**
 * True when a follow-system-default switch must not run: a device is picked and the stored config says not to follow
 * (the user's latest choice). A renderer that turned follow back on stored `true` first, so its switch runs.
 */
export async function followBlockedByPick(): Promise<boolean> {
  if ((await readPickedOutputDevice()) === null) return false;
  const stored = await readStoredAudioRoutingConfig();
  return stored?.followSystemDefault === false;
}

/**
 * #575 prep (D-872: "if the user does not met the system requirements we inform them why something isn't working"):
 * the audio input requirements of a take, said in the user's terms with the remedy.
 *
 * - An id that is never a real input is not offered: ALSA's `null` device "records" silence, so picking it would
 *   record nothing and say nothing.
 * - No usable input at all refuses the take before it starts (`NO_INPUT_DEVICE`).
 * - An input the core cannot open (its error starts `Failed to open input device:`, pinned by the core's own test)
 *   becomes `INPUT_DEVICE_UNAVAILABLE` with the device, the reason and what to check.
 *
 * Applied on the store recording path only (on by default, D-878; store-recording-lab.ts): with it off, nothing changes.
 */
import { storeRecordingLab } from './store-recording-lab';

/** Device ids that are never a real input. */
export const NOT_AN_INPUT: ReadonlySet<string> = new Set(['alsa:null']);

/** The core's prefix for an input it could not open. */
export const INPUT_OPEN_FAILED = 'Failed to open input device:';

/** The devices to offer as inputs (the lab switch on: real inputs only; off: as the engine lists them). */
export function offeredInputDevices<T extends { deviceId: string }>(devices: T[], lab: () => boolean = storeRecordingLab): T[] {
  return lab() ? devices.filter((d) => !NOT_AN_INPUT.has(d.deviceId)) : devices;
}

function soundServerHint(platform: NodeJS.Platform): string {
  if (platform === 'linux') return ' Check that your sound server (PipeWire or PulseAudio, or JACK if you use it) is running.';
  if (platform === 'darwin') return ' If macOS asked whether Signals & Sorcery may use the microphone, allow it in System Settings → Privacy & Security → Microphone.';
  if (platform === 'win32') return ' Check Windows Settings → Privacy & security → Microphone allows apps to use it.';
  return '';
}

export function noInputDeviceMessage(platform: NodeJS.Platform = process.platform): string {
  return (
    'No audio input was found, so recording can’t start. Connect a microphone or audio interface, then choose it in ' +
    `Settings → Audio.${soundServerHint(platform)}`
  );
}

export function inputUnavailableMessage(deviceId: string, why: string, platform: NodeJS.Platform = process.platform): string {
  const which = deviceId ? `The audio input “${deviceId}”` : 'The default audio input';
  return (
    `${which} couldn’t be opened (${why}), so recording can’t start. Check that it is connected and not in use by ` +
    `another app, or choose another input in Settings → Audio.${soundServerHint(platform)}`
  );
}

/**
 * Keep the chosen input and tell the windows (the Recorder refetches its input on `audioDevice:input-changed`), as the
 * Settings → Audio door does after a successful choice.
 */
export function rememberInputDevice(deviceId: string): void {
  // Required here, not at the top: this module is on the plugin host's import chain (offeredInputDevices), and
  // loading the settings store there pulls electron-store into every suite that imports the host.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { store } = require('../config-store') as typeof import('../config-store');
  store.set('audioDevice.selectedInputId', deviceId);
  tellInputChanged(deviceId);
}

/** Tell the windows which input is in use. */
export function tellInputChanged(deviceId: string): void {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { BrowserWindow } = require('electron') as typeof import('electron');
    for (const w of BrowserWindow.getAllWindows()) {
      if (!w.isDestroyed()) w.webContents.send('audioDevice:input-changed', { deviceId });
    }
  } catch {
    // No window (headless, tests).
  }
}

export interface InputLevel { peakDb: number; peakLinear: number; clipped: boolean; active: boolean; error?: string; errorCode?: string }

/**
 * #575: Settings' input meter. With the store-recording lab switch on and a core project open, the core's input level;
 * otherwise null (the caller answers the preview's silent, refused level). A level the engine cannot give reads as
 * the quiet inactive meter.
 */
export async function labInputLevel(
  coreOpen: boolean,
  read: () => Promise<{ ok: boolean; data?: InputLevel }>,
  lab: () => boolean = storeRecordingLab
): Promise<InputLevel | null> {
  if (!lab() || !coreOpen) return null;
  try {
    const r = await read();
    if (r.ok && r.data && Number.isFinite(r.data.peakDb)) return { peakDb: r.data.peakDb, peakLinear: r.data.peakLinear, clipped: r.data.clipped === true, active: r.data.active === true };
  } catch {
    // the meter idles
  }
  return { peakDb: -120, peakLinear: 0, clipped: false, active: false };
}

/** The core's open failure mapped to the requirement, or null for any other error. */
export function inputOpenFailure(
  error: string | undefined,
  deviceId: string,
  platform: NodeJS.Platform = process.platform
): { errorCode: 'INPUT_DEVICE_UNAVAILABLE'; error: string } | null {
  if (typeof error !== 'string' || !error.startsWith(INPUT_OPEN_FAILED)) return null;
  const why = error.slice(INPUT_OPEN_FAILED.length).trim() || 'the device refused';
  return { errorCode: 'INPUT_DEVICE_UNAVAILABLE', error: inputUnavailableMessage(deviceId, why, platform) };
}

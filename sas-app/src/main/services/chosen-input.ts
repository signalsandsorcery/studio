/**
 * The engine forgets the chosen audio input when it ends, and starts without one: the Recorder had no record button
 * after every start of the app and of the engine, until the input was chosen again. The choice is kept in the app's
 * settings, and each new engine is told it here. That names the input only: it does not open the microphone.
 *
 * Not told here: the recording offset, which the engine keeps itself, and the input gain, which cannot be set yet (one
 * that an older version left in the settings would change every recording with nothing to change it back).
 */
import { NOT_AN_INPUT, tellInputChanged } from './input-device-requirements';
import { storeRecordingLab } from './store-recording-lab';

export const CHOSEN_INPUT_KEY = 'audioDevice.selectedInputId';

interface Reply { ok: boolean; error?: string }

export interface InputEngine {
  listInputDevices(): Promise<Reply & { data?: { devices?: Array<{ deviceId: string }> } }>;
  setAudioInputDevice(deviceId: string): Promise<Reply>;
}

/** Tell a new engine which input was chosen. One that is not connected is left out, and stays the choice. */
export async function restoreChosenInput(engine: InputEngine): Promise<void> {
  if (!storeRecordingLab()) return;
  try {
    const { store } = await import('../config-store');
    const deviceId: unknown = store.get(CHOSEN_INPUT_KEY);
    if (typeof deviceId !== 'string' || deviceId === '' || NOT_AN_INPUT.has(deviceId)) return;
    const list = await engine.listInputDevices();
    if (!list.ok) throw new Error(list.error ?? 'the inputs could not be listed');
    if (!list.data?.devices?.some((one) => one.deviceId === deviceId)) {
      console.log('[ChosenInput] the chosen audio input is not connected');
      return;
    }
    const set = await engine.setAudioInputDevice(deviceId);
    if (!set.ok) throw new Error(set.error ?? 'the engine refused it');
    tellInputChanged(deviceId);
  } catch (err) {
    console.warn('[ChosenInput] the chosen audio input could not be restored:', err instanceof Error ? err.message : String(err));
  }
}

import {
  RECORDING_EXTRAS_MESSAGE,
  RECORDING_NO_PROJECT_MESSAGE,
  RECORDING_PREVIEW_MESSAGE,
  RECORDING_WINDOWS_MESSAGE,
} from '../../shared/preview/preview-limitations';
import { LATENCY_CALIBRATION_OFF } from '../../shared/latency-calibration';

/**
 * S-866 A1+A2, D-878 (Steve: "Turn it on"): the store-backed recording path on core projects. ON by default on macOS
 * and Linux: the recorder's host methods, the recording_* tools and Settings' input doors record into the core's
 * recording store (core-recording-store.ts). Off, every recording surface answers RECORDING_PREVIEW_MESSAGE as the
 * 6.0.x previews did.
 *
 * - `SAS_STORE_RECORDING=0`: the opt-out (lab runs and jest: jest.setup.js sets it unless a run names a value).
 * - Windows (win32): off, answering RECORDING_WINDOWS_MESSAGE (D-872: it says why), until its input backend lands
 *   (#556). `SAS_STORE_RECORDING=1` turns it on there for that work.
 *
 * The renderer reads the same switch through the preload (`__SAS_STORE_RECORDING_LAB__`,
 * `__SAS_RECORDING_REFUSAL__`): the preload is sandboxed and cannot import this file, so it repeats the rule
 * (guard: store-recording-on.d878.test.ts).
 */
export const STORE_RECORDING_ENV = 'SAS_STORE_RECORDING';

/** The recorder host methods the switch routes to the store (refused in the preview's words otherwise). */
export const STORE_RECORDING_HOST_METHODS: readonly string[] = [
  'getRecordingInputLevel',
  'markRecordingChunkBoundary',
  'startTrackRecording',
  'stopTrackRecording',
];

/** The agent tools the switch routes to the store on a core project (core-recording-store-handlers.ts). */
export const STORE_RECORDING_TOOLS: readonly string[] = [
  'recording_attach',
  'recording_audio_delete',
  'recording_session_retire',
  'recording_sessions',
  'recording_start',
  'recording_stop',
  'recording_store_resolve',
  'recording_store_status',
  'recording_tracks',
  // #575: choosing the input (Settings → Audio's twin), or the Recorder never gets an input and shows no record button
  'audio_set_input_device',
  // #575: Settings' input meter (metering only: it routes no input to the output)
  'input_monitoring_start',
  'input_monitoring_stop',
  // the same meter, read: it opens nothing
  'recording_get_input_level',
];

/** Those that only read. They answer on a read-only project too: a take that the project could not take is looked for there. */
export const STORE_RECORDING_READS: ReadonlySet<string> = new Set([
  'recording_get_input_level',
  'recording_sessions',
  'recording_store_status',
  'recording_tracks',
]);

/** The Settings IPC doors the switch serves on a core project (refused in the preview's words otherwise). */
export const STORE_RECORDING_IPC_CHANNELS: readonly string[] = [
  'audioDevice:setInput',
  'audioDevice:startInputMonitoring',
  'audioDevice:stopInputMonitoring',
];

/** Whether store recording is on (D-878): see the file comment. */
export function storeRecordingLab(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): boolean {
  const v = env[STORE_RECORDING_ENV];
  if (v === '1') return true;
  if (v === '0') return false;
  return platform !== 'win32';
}

/** The input meter's read channel (served on a core project while the switch is on: audio-device.ts labInputLevel). */
const STORE_RECORDING_METER_CHANNEL = 'audioDevice:getInputLevel';

/** Whether the switch serves `name` (a tool, host method or IPC channel) on an open core project. */
export function servedByStoreRecording(name: string): boolean {
  return (
    STORE_RECORDING_TOOLS.includes(name) ||
    STORE_RECORDING_HOST_METHODS.includes(name) ||
    STORE_RECORDING_IPC_CHANNELS.includes(name) ||
    name === STORE_RECORDING_METER_CHANNEL
  );
}

/**
 * What a refused recording surface says (D-872: the user is told why): on Windows that recording comes in a later
 * build; opted out, the previews' words. On, a surface the switch serves is refused only with no project open (open
 * one); any other is a control that is still off (input gain, auto-set gain, calibration).
 */
export function recordingRefusalMessage(
  name?: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string {
  if (name === 'audioRouting:probeMicLatency') return LATENCY_CALIBRATION_OFF;
  if (storeRecordingLab(env, platform)) {
    return name !== undefined && servedByStoreRecording(name) ? RECORDING_NO_PROJECT_MESSAGE : RECORDING_EXTRAS_MESSAGE;
  }
  if (platform === 'win32' && env[STORE_RECORDING_ENV] !== '0') return RECORDING_WINDOWS_MESSAGE;
  return RECORDING_PREVIEW_MESSAGE;
}

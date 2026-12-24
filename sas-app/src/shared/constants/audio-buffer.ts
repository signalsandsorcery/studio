/**
 * Audio buffer (block) size options exposed in Settings → Audio In / Out.
 *
 * The app is playback-only, so output latency is irrelevant; a larger buffer trades
 * that (inaudible) latency for CPU-spike headroom that prevents xruns/crackle on
 * synth-heavy projects. Applied at engine boot via the `--buffer-size` flag (see
 * AudioEngineManager) and clamped engine-side to the nearest device-supported size.
 * Persisted under BUFFER_SIZE_STORE_KEY in electron-store; when unset the app applies
 * DEFAULT_BUFFER_SIZE below (a deliberately large default for this playback-only app).
 *
 * Shared by the IPC handler (audioDevice:setBufferSize), the agent tool
 * (audio_set_buffer_size), and the renderer dropdown (AudioRoutingPanel) so all three
 * agree on the valid set.
 */
export const ALLOWED_BUFFER_SIZES = [128, 256, 512, 1024, 2048, 4096] as const;

export type AudioBufferSize = (typeof ALLOWED_BUFFER_SIZES)[number];

/**
 * The size we steer users toward (dropdown marker, agent tool description). 2048 captures
 * nearly all the xrun headroom while deck/transport/mute actions still respond within one
 * ~43ms buffer; 4096 doubles the headroom but pushes control response past ~85ms, which
 * reads as sluggish on the performance deck. Must be a member of ALLOWED_BUFFER_SIZES.
 */
export const RECOMMENDED_BUFFER_SIZE: AudioBufferSize = 2048;

/**
 * Default buffer size when the user hasn't chosen one. This app is playback-only, so a
 * large buffer is the right default — it maximizes dropout headroom on heavy projects and
 * the added latency is inaudible. Must be a member of ALLOWED_BUFFER_SIZES.
 */
export const DEFAULT_BUFFER_SIZE: AudioBufferSize = 1024;

/** electron-store key holding the user's chosen buffer size in samples. */
export const BUFFER_SIZE_STORE_KEY = 'audioDevice.bufferSizeSamples';

/**
 * D-825: electron-store key holding the user's chosen hardware output device (the engine core's
 * `audio.listOutputDevices` id: a CoreAudio UID on macOS, an audio-system id on Linux). Absent = the system default.
 * Passed to a production core as `--audio-device <id>` at launch; a device missing then is played around (the core
 * falls back to the default and says so) and the choice is kept, never overwritten.
 */
export const OUTPUT_DEVICE_STORE_KEY = 'audioDevice.outputDeviceId';
/** The picked output's name as the engine last listed it: an unplugged device has only its id left, and on Windows that is no name. */
export const OUTPUT_DEVICE_NAME_STORE_KEY = 'audioDevice.outputDeviceName';

/** An id a musician cannot read (Windows: `wasapi:{0.0.0.00000000}.{…}`), never shown as a device's name. */
export function isOpaqueDeviceId(id: string): boolean {
  return id.startsWith('wasapi:');
}

/** True for a stored output device id the launch may pass: a non-empty string that is not a flag or a reserved word. */
export function isUsableOutputDeviceId(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= 512 && !v.startsWith('-') && v !== 'dummy' && v !== 'default';
}

/** Runtime guard for untrusted input (IPC / tool params). */
export function isAllowedBufferSize(n: unknown): n is AudioBufferSize {
  return typeof n === 'number' && (ALLOWED_BUFFER_SIZES as readonly number[]).includes(n);
}

/** Settings and the refusal of a change say the same. */
export const BUFFER_SIZE_NOT_YET = 'The buffer size cannot be changed in this preview yet.';

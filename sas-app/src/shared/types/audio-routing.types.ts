/**
 * Audio Routing Types - single stereo output
 *
 * S&S plays everything on ONE stereo pair of ONE output device: both decks
 * (loop-a composition, loop-b baked loop player), the sample preview and the
 * monitor-only master FX chain. There is no cue/main (headphones/speakers)
 * split and no Solo/Performance playback mode — the two decks are always
 * mutually exclusive because they share the output.
 */

/**
 * Stereo channel pair (1-based channel numbers)
 * e.g., { left: 1, right: 2 } for first stereo pair
 */
export interface ChannelPair {
  /** Left channel number (1-based) */
  left: number;
  /** Right channel number (1-based) */
  right: number;
}

/**
 * Audio routing configuration
 * Stored globally in electron-store, matches physical hardware setup
 */
export interface AudioRoutingConfig {
  /** Selected output device ID ('' = the engine's current/default device) */
  outputDeviceId: string;
  /**
   * The one stereo pair everything plays on (1-based). Anything other than
   * 1-2 only makes sense on a multi-channel interface (e.g. speakers wired
   * to outputs 3-4).
   */
  outputPair: ChannelPair;
  /**
   * Selected audio input device ID, or empty string for "no input
   * configured". Phase 8 (SDK 2.2.0): input device lives at the platform
   * layer alongside output, so multiple plugins (recorder + future
   * tuner / vocoder / live-feedback) share a single configuration.
   */
  inputDeviceId: string;
  /**
   * Round-trip mic-to-output latency offset in samples. Measured by the
   * platform's "Calibrate" probe and applied per-track via
   * `host.setAudioOffsetSamples` so recorded takes line up with the
   * source loop. 0 = uncalibrated (no offset applied).
   */
  recordingLatencyOffsetSamples: number;
  /**
   * Recording input gain in dB. Applied to the input signal before the
   * always-on -1dBFS hard limiter. 0dB = unity. Slider range -24 to
   * +24 dB. Default 0; the auto-set probe can choose a value to land
   * the measured peak at -6dBFS.
   */
  recordingInputGainDb: number;
  /**
   * When true (default), the engine's hardware output follows the macOS
   * system-default output device: switching the interface in System
   * Settings (or the menu-bar sound picker) switches S&S too. The engine
   * broadcasts `systemDefaultDeviceChanged`; the renderer reacts by
   * calling `audioRouting:useSystemDefault`. Turn off to pin whatever
   * device the engine opened at boot (e.g. a dedicated interface that
   * must not follow the laptop's default).
   *
   * Optional so configs persisted before this field existed (and test
   * literals) stay valid; absent means "follow" (check `!== false`).
   */
  followSystemDefault?: boolean;
}

/**
 * Audio input device exposed by the engine. Mirrors the JSON shape
 * returned by `audio.listInputDevices` and the SDK's `AudioInputDevice`
 * type. Lives in the audio-routing types module so the platform's
 * routing context can consume it without importing from the plugin SDK.
 */
export interface AudioInputDeviceInfo {
  deviceId: string;
  label: string;
  isDefault: boolean;
  channelCount: number;
}

/**
 * Audio device capabilities (returned from C++ engine)
 */
export interface AudioDeviceCapabilities {
  /** Device identifier */
  deviceId: string;
  /** Display name */
  name: string;
  /** Total number of output channels */
  channelCount: number;
  /** Available stereo pairs */
  availablePairs: ChannelPair[];
}

/** The first stereo pair — what every 2-channel device has. */
export const DEFAULT_OUTPUT_PAIR: ChannelPair = { left: 1, right: 2 };

/**
 * Default audio routing configuration
 */
export const DEFAULT_AUDIO_ROUTING_CONFIG: AudioRoutingConfig = {
  outputDeviceId: '',
  outputPair: { ...DEFAULT_OUTPUT_PAIR },
  inputDeviceId: '',
  recordingLatencyOffsetSamples: 0,
  recordingInputGainDb: 0,
  followSystemDefault: true,
};

/**
 * Helper to create a channel pair from a 0-based pair index
 */
export function channelPairFromIndex(pairIndex: number): ChannelPair {
  const left = pairIndex * 2 + 1;
  return { left, right: left + 1 };
}

/**
 * Helper to get pair index from a channel pair (0-based)
 */
export function channelPairToIndex(pair: ChannelPair): number {
  return Math.floor((pair.left - 1) / 2);
}

/**
 * Format a channel pair for display (e.g., "1-2" or "3-4")
 */
export function formatChannelPair(pair: ChannelPair): string {
  return `${pair.left}-${pair.right}`;
}

/** True when `value` is a `{ left, right }` pair of 1-based integer channels. */
export function isChannelPair(value: unknown): value is ChannelPair {
  if (typeof value !== 'object' || value === null) return false;
  const p = value as Record<string, unknown>;
  return (
    typeof p.left === 'number' &&
    Number.isInteger(p.left) &&
    p.left >= 1 &&
    typeof p.right === 'number' &&
    Number.isInteger(p.right) &&
    p.right >= 1
  );
}

/** Value equality for channel pairs (objects crossing IPC never share identity). */
export function channelPairsEqual(a: ChannelPair, b: ChannelPair): boolean {
  return a.left === b.left && a.right === b.right;
}

/**
 * Normalize a persisted/received routing config into the single-output shape.
 *
 * Configs saved before the collapse carried `mode` + `soloOutputPair` /
 * `cueOutputPair` / `masterOutputPair` + `deckAssignments`. Migration keeps
 * what the user was actually hearing composition on:
 *   1. a valid `outputPair` (already the new shape);
 *   2. legacy `mode: 'solo'` → `soloOutputPair` (the engine's solo branch
 *      played everything there);
 *   3. otherwise → `cueOutputPair` (loop-a / composition played on cue);
 *   4. otherwise → 1-2.
 * Legacy keys are dropped; missing scalar fields fall back to defaults.
 */
export function normalizeAudioRoutingConfig(raw: unknown): AudioRoutingConfig {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ...DEFAULT_AUDIO_ROUTING_CONFIG, outputPair: { ...DEFAULT_OUTPUT_PAIR } };
  }
  const c = raw as Record<string, unknown>;

  let outputPair: ChannelPair = { ...DEFAULT_OUTPUT_PAIR };
  if (isChannelPair(c.outputPair)) {
    outputPair = { left: c.outputPair.left, right: c.outputPair.right };
  } else if (c.mode === 'solo' && isChannelPair(c.soloOutputPair)) {
    outputPair = { left: c.soloOutputPair.left, right: c.soloOutputPair.right };
  } else if (isChannelPair(c.cueOutputPair)) {
    outputPair = { left: c.cueOutputPair.left, right: c.cueOutputPair.right };
  }

  const config: AudioRoutingConfig = {
    outputDeviceId:
      typeof c.outputDeviceId === 'string' ? c.outputDeviceId : DEFAULT_AUDIO_ROUTING_CONFIG.outputDeviceId,
    outputPair,
    inputDeviceId:
      typeof c.inputDeviceId === 'string' ? c.inputDeviceId : DEFAULT_AUDIO_ROUTING_CONFIG.inputDeviceId,
    recordingLatencyOffsetSamples:
      typeof c.recordingLatencyOffsetSamples === 'number' &&
      Number.isFinite(c.recordingLatencyOffsetSamples) &&
      c.recordingLatencyOffsetSamples >= 0
        ? c.recordingLatencyOffsetSamples
        : DEFAULT_AUDIO_ROUTING_CONFIG.recordingLatencyOffsetSamples,
    recordingInputGainDb:
      typeof c.recordingInputGainDb === 'number' && Number.isFinite(c.recordingInputGainDb)
        ? c.recordingInputGainDb
        : DEFAULT_AUDIO_ROUTING_CONFIG.recordingInputGainDb,
  };
  if (typeof c.followSystemDefault === 'boolean') {
    config.followSystemDefault = c.followSystemDefault;
  } else {
    config.followSystemDefault = DEFAULT_AUDIO_ROUTING_CONFIG.followSystemDefault;
  }
  return config;
}

/**
 * The pair actually in effect on a device: `pair` when the device has it,
 * otherwise 1-2 (or the device's first pair when it somehow lacks 1-2) —
 * mirroring the engine's runtime fallback. DISPLAY ONLY: the stored
 * `outputPair` is a preference and is never rewritten to this value, so a
 * 3-4 choice survives a trip to laptop speakers and back to the interface.
 */
export function resolveOutputPairForDevice(
  pair: ChannelPair,
  availablePairs: readonly ChannelPair[]
): ChannelPair {
  if (availablePairs.length === 0) return { left: pair.left, right: pair.right };
  const match = availablePairs.find((p: ChannelPair): boolean => channelPairsEqual(p, pair));
  if (match) return { left: pair.left, right: pair.right };
  const first = availablePairs.find((p: ChannelPair): boolean => channelPairsEqual(p, DEFAULT_OUTPUT_PAIR));
  if (first) return { ...DEFAULT_OUTPUT_PAIR };
  return { left: availablePairs[0].left, right: availablePairs[0].right };
}

/** D-825: one hardware output device as `audio_list_output_devices` lists it (the engine core's `audio.listOutputDevices`). */
export interface OutputDeviceEntry {
  id: string;
  name: string;
  isDefault: boolean;
  channels: number;
  transport: string;
}

/** D-825: `audio_list_output_devices`'s `changes`: the devices, the one played on, the pick and whether it is connected. */
export interface OutputDeviceListing {
  devices: OutputDeviceEntry[];
  current: string | null;
  saved: string | null;
  savedMissing: boolean;
  /** The pick's name, also while it is not connected; absent when it was never seen connected. */
  savedName?: string;
}

function isRecordValue(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * D-825: the listing in a tool reply's `changes`, or null (the tool failed, an engine with no device list, or a shape
 * this build does not know). A device with no string id or name is left out; a listing with none is still a listing.
 */
export function parseOutputDeviceListing(changes: unknown): OutputDeviceListing | null {
  if (!isRecordValue(changes) || !Array.isArray(changes.devices)) return null;
  const devices: OutputDeviceEntry[] = [];
  for (const d of changes.devices) {
    if (!isRecordValue(d) || typeof d.id !== 'string' || typeof d.name !== 'string' || d.id === '') continue;
    devices.push({
      id: d.id,
      name: d.name,
      isDefault: d.isDefault === true,
      channels: typeof d.channels === 'number' ? d.channels : 0,
      transport: typeof d.transport === 'string' ? d.transport : 'unknown',
    });
  }
  return {
    devices,
    current: typeof changes.current === 'string' ? changes.current : null,
    saved: typeof changes.saved === 'string' ? changes.saved : null,
    savedMissing: changes.savedMissing === true,
    ...(typeof changes.savedName === 'string' && changes.savedName !== '' ? { savedName: changes.savedName } : {}),
  };
}

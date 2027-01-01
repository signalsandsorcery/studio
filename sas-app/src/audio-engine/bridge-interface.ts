/**
 * AudioEngineBridge Interface
 *
 * The engine client's method surface, implemented by EngineClient (the JSON-RPC client to the engine core).
 */

import type { DeckInfo, DeckListResult, DeckPhase } from '../shared/types/deck.types';

/**
 * The engine's stable itemID - persists across save/load cycles.
 * Use this for all engine communication after initial creation.
 * Format: Numeric string (e.g., "1025", "1095")
 *
 * This is the SINGLE SOURCE OF TRUTH for identifying engine objects.
 * - Assigned by the engine on object creation
 * - Stored in Edit ValueTree - survives save/load
 * - Never changes after creation
 * - Use this instead of name-based lookups
 */
export type EngineItemId = string;

/**
 * Track information returned by the engine
 */
export interface TrackInfo {
  /**
   * Engine-specific track identifier.
   * This is the engine's stable itemID (e.g., "1025") that persists
   * across save/load cycles. Store this in the database for reliable lookups.
   */
  id: EngineItemId;
  index: number; // Position in track list
  name: string; // Display name
  muted: boolean;
  solo: boolean;
  volume: number; // slider position 0-1 (via getSliderPos())
  pan: number; // -1.0 to 1.0
  /**
   * DIRECT parent folder track ID (empty/undefined = ROOT). This is the
   * immediate parent only — today that is a scene folder, but once panel
   * buses exist it can be a submix folder nested UNDER the scene. Do NOT
   * treat this as "the scene id"; resolve scene membership via
   * `SceneInfo.trackIds` (ancestor-derived engine-side) instead.
   */
  parentId?: string;
  /**
   * App-owned stable id (the DB UUID) stamped onto the track's ValueTree at
   * creation, so it survives save/reload. UNLIKE `id` (the engine itemID,
   * which is reassigned on every reopen) and `name` (display-only, truncated to
   * 64 chars), this is the durable key the app re-links DB rows against.
   * Empty/undefined for legacy tracks created before this existed and for
   * ephemeral perf_* deck clones.
   */
  sasTrackId?: string;
}

/**
 * Transport state information
 */
export interface TransportState {
  isPlaying: boolean;
  isRecording: boolean;
  isPaused: boolean;
  position: number; // Seconds from start
  bpm: number;
  timeSignatureNumerator: number;
  timeSignatureDenominator: number;
}

/**
 * Audio input device exposed by the engine's recorder. Returned by
 * `audio.listInputDevices`. (SDK 2.1.0)
 */
export interface AudioInputDevice {
  /** Stable engine-side device id; pass to `audio.startRecording`. */
  deviceId: string;
  /** Human-readable label. */
  label: string;
  /** True for the system default input device. */
  isDefault: boolean;
  /** Number of input channels supported (1 = mono, 2 = stereo, ...). */
  channelCount: number;
}

/**
 * Payload of the `recording.chunkFinalized` engine event. Fires once per
 * chunk after the engine atomically renames the .tmp WAV file to .wav.
 * (SDK 2.1.0)
 */
export interface RecordingChunkFinalizedEvent {
  /** Absolute path to the finalized WAV file. */
  filePath: string;
  /** Zero-based chunk index in the active recording session. */
  chunkIndex: number;
  /** Duration of this chunk in milliseconds. */
  durationMs: number;
  /** WAV sample rate (matches the input device's rate). */
  sampleRate: number;
  /** WAV channel count (1 = mono, 2 = stereo). */
  channels: number;
  /**
   * Sample-perfect-recording metadata (Path 2). When the chunk was
   * closed via a host-time-anchored `markRecordingChunkBoundary` call,
   * these fields carry the recorder-local sample positions that
   * bound the chunk plus the host-time at which the boundary fired.
   * `-1` from the engine signals "no host-time anchor was supplied"
   * (legacy `markBoundary()` or stop-driven finalize) — the recorder
   * plugin should fall back to non-sample-perfect concatenation.
   */
  recorderSampleStart?: number;
  recorderSampleEnd?: number;
  boundaryHostTimeNs?: number;
}

/**
 * Plugin type enumeration
 */
export type PluginType = 'vst3' | 'vst' | 'au' | 'internal';

/**
 * Plugin information returned by the engine
 */
export interface PluginInfo {
  index: number; // Position in FX chain
  name: string; // Display name
  type: PluginType; // Plugin format
  pluginId: string; // Per-instance engine itemID — NOT stable across machines/imports
  /**
   * Stable scan identity (the plugin scan's identifier string — same namespace as
   * PluginDescriptor.pluginId), present for external plugins on engines that
   * emit it. This is the ONLY id that round-trips through loadPlugin() on a
   * different machine; pluginId (itemID) does not.
   */
  identifier?: string;
  enabled: boolean;
  hasState: boolean; // Whether state can be saved/restored
  /**
   * S-140 (engine L1, S-139): a frozen track's plugin kept as a `sasDormant`
   * placeholder — no instance yet, same index / name / type / identifier.
   * Reads answer from its saved node; it loads for real on unfreeze, an
   * editor, a parameter or a render. Not a user bypass, not a missing plugin.
   */
  dormant?: boolean;
  /**
   * S-153 (engine L1.2): the instance has not finished applying its FIRST restored state (some
   * plugins — Massive X — apply a patch asynchronously, reporting the INIT patch for seconds). Its
   * live state must not be saved or captured yet. Absent from an engine before L1.2 = not pending.
   */
  restorePending?: boolean;
}

/** S-140: a frozen track to load dormant — matched by its stamped sasTrackId first, then the engine id. */
export interface DormantTrackRequest {
  sasTrackId: string;
  /** Last session's engine id; the engine refuses it when that track is stamped with a DIFFERENT sasTrackId. */
  engineTrackId?: string;
}

/**
 * S-148 (engine L1, D-064): a frozen track's plugin the engine kept LIVE instead of dormant.
 * `reason`: 'enabled' (the plugin was on) or 'typeLiveElsewhere' (its type also plays live
 * elsewhere in the project — never made dormant); a newer engine may send its own word.
 */
export interface KeptLivePlugin {
  pluginId: string;
  name: string;
  reason: string;
}

/**
 * S-140: one frozen track the engine matched (the load echo). `plugins: 0` = nothing on it was
 * made dormant (D-064: every plugin stayed live) — that track is NOT dormant.
 */
export interface DormantTrackEcho {
  sasTrackId: string;
  /** The engine track id now. */
  trackId: string;
  /** How many of its plugins are placeholders. */
  plugins: number;
  /** S-148: its plugins the engine kept live, and why. Absent from an engine before D-064. */
  keptLive?: KeptLivePlugin[];
}

/**
 * S-151 (engine L1.1): `track.materializeChain {trackId}` — wake a track's dormant plugins while
 * the chain stays DISABLED (a frozen track keeps playing its stem). One plugin per message-loop
 * task; `trackChainMaterialized {…, reason: 'prefetch'}` follows the last. A chain with nothing
 * dormant answers at once.
 */
export type MaterializeChainOutcome =
  /** S-164: `deferred` — the main transport plays, so the wakes wait for stop (the event comes after it). */
  | { status: 'materializing'; deferred?: boolean }
  | { status: 'live' }
  /** The running engine binary predates it (METHOD_NOT_FOUND). */
  | { status: 'unsupported' }
  | { status: 'failed'; error: string; errorCode?: string };

/**
 * S-151 (engine L1.1): `plugin.setWarm {trackId, pluginIndex, warm}` — a DISABLED plugin that
 * still runs: it gets the block + MIDI (an instrument plays and preloads its samples) while its
 * output is discarded for the latency-delayed input, so a frozen track's stem stays bit-exact.
 * A transient engine flag, never saved.
 */
export type SetWarmOutcome =
  | { status: 'warm'; stats?: WarmStats }
  | { status: 'cleared'; stats?: WarmStats }
  /** The engine can't warm this plugin ('in-process' | 'dormant' | 'not external' | 'not found', or a newer word). */
  | { status: 'not-warm'; reason: string }
  /** The running engine binary predates it (METHOD_NOT_FOUND). */
  | { status: 'unsupported' }
  | { status: 'failed'; error: string; errorCode?: string };

/**
 * S-161 (engine L1.1): what a warm plugin did since the previous `setWarm` call — the engine's warm
 * blocks and the plugin's output peak, and the plugin host's own cumulative block count / peak
 * (`childBlocks` -1 = the host did not answer). Diagnostics: proof the instrument really ran.
 */
export interface WarmStats {
  warmBlocks: number;
  warmPeak: number;
  childBlocks: number;
  childPeak: number;
}

/**
 * `track.setSoundChainEnabled`'s reply. S-161 (engine L1.1): `materializing` > 0 = that many plugins
 * were still dormant — the reply came at once, they wake one per message-loop task, and the chain
 * switches on only with `trackChainMaterialized {…, reason: 'unfreeze'}`. 0 / absent = switched on now.
 */
export interface SoundChainToggleResult {
  success: boolean;
  toggled: number;
  materializing?: number;
  /**
   * S-164: the main transport plays — no wake (a wake stops the whole transport for the instance
   * creation). The stem keeps playing; the wakes run after stop, then `trackChainMaterialized`.
   */
  deferredUntilStop?: boolean;
}

/** `project.load`'s result (the fields the app reads). */
export interface ProjectLoadResult {
  /** S-140 (engine L1): the frozen tracks the engine matched (`plugins: 0` = all kept live, S-148). Absent on older engines. */
  dormant?: { tracks: DormantTrackEcho[]; plugins: number };
}

/**
 * Available plugin descriptor (from plugin scan)
 */
export interface PluginDescriptor {
  pluginId: string; // Unique identifier for loading
  name: string;
  manufacturer: string;
  type: PluginType;
  category: string;
  numInputs: number;
  numOutputs: number;
  isSynth: boolean;
}

/**
 * A plugin installed on this machine but EXCLUDED from scan results because
 * its binary cannot run in this process (wrong CPU architecture — e.g. an
 * Intel-only build on an Apple Silicon host). Reported by
 * `plugin.getUnsupported` so the app can tell the user the actual remedy
 * (install a native build) instead of the plugin silently not appearing —
 * or, worse, half-loading via Rosetta and SIGTRAP-crashing the engine (the
 * 2026-08-31 Vital crash).
 */
export interface UnsupportedPluginDescriptor {
  name: string;
  manufacturer: string;
  /** Engine format name, e.g. "VST3" / "AudioUnit" */
  format: string;
  /** Known-list identifier when known, else '' */
  pluginId: string;
  /** Bundle path when known, else '' */
  path: string;
  /** Architectures found in the binary, e.g. "x86_64" */
  archesFound: string;
  /** Human-readable remedy, ready to show a user */
  reason: string;
}

/**
 * Scene information returned by the engine
 * A scene is a submix track that groups multiple audio tracks
 */
export interface SceneInfo {
  /**
   * Engine-specific scene identifier.
   * This is the engine's stable itemID (e.g., "1095") that persists
   * across save/load cycles. Store this in the database for reliable lookups.
   */
  id: EngineItemId;
  name: string; // Display name
  muted: boolean;
  solo: boolean;
  trackIds: EngineItemId[]; // IDs of tracks routed to this scene
}

/**
 * A per-panel mix bus: a submix FolderTrack nested inside a scene, identified
 * by the app-derived `sasPanelBusId` marker (stable across reopen — engine
 * folder itemIDs are NOT). See docs/panel-bus.md.
 */
export interface PanelBusInfo {
  /** App-derived stable id (`bus:<pluginId>:<sceneId>` marker property). */
  panelBusId: string;
  /** Engine folder itemID — session-scoped, never persist. */
  engineFolderId: EngineItemId;
  /** Owning panel's generator type (informational marker). */
  generatorType: string;
  /** AudioTrack leaves currently routed through the bus. */
  trackIds: EngineItemId[];
}

/**
 * Stereo peak levels of a panel bus's OUTPUT (post-FX, post-fader — the bus
 * folder's Level Meter is pinned last in the chain). dBFS, floored at -120.
 */
export interface PanelBusLevels {
  leftDb: number;
  rightDb: number;
  /** Latched overload since the last read. */
  clipped: boolean;
}

/**
 * One bus's entry in the engine's batched `panelBusLevels` event (~15 Hz,
 * change-suppressed, pushed while panelBus.setLevelStreaming is enabled).
 * Keyed by the stable marker id (`bus:<pluginId>:<sceneId>`).
 */
export interface PanelBusLevelEntry extends PanelBusLevels {
  panelBusId: string;
}

/**
 * S-374: stereo peak levels of a scene folder's OUTPUT — post its Volume & Pan (the scene level).
 * dBFS, floored at -120.
 */
export interface SceneLevels {
  leftDb: number;
  rightDb: number;
  /** Latched overload since the last read. */
  clipped: boolean;
}

/**
 * One scene's entry in the engine's batched `sceneLevels` event (S-374; ~15 Hz, change-suppressed,
 * pushed while scene.setLevelStreaming is enabled). `sceneId` is the ENGINE scene id.
 */
export interface SceneLevelEntry extends SceneLevels {
  sceneId: string;
}

/**
 * Sidechain ducker config pushed to a panel bus (kick→bass ducking).
 * Onsets/lengths are QUARTER-NOTES, scene-relative; onsets are derived from
 * kick MIDI app-side and never persisted (see kick-onset-service.ts).
 */
export interface PanelBusSidechainConfig {
  /** 0..1, 0 = off (plugin stays but idles). */
  amount: number;
  presetId: 'subtle' | 'classic' | 'hard';
  /** Sorted kick-onset positions in quarter-notes from scene start. */
  onsetsQn: number[];
  /**
   * Optional, parallel to `onsetsQn`: each hit's velocity relative to the
   * loudest hit in the set (0..1). Omitted or short → the remaining hits duck
   * at full depth, which is the pre-velocity behaviour.
   */
  onsetVels?: number[];
  /** 0 = the preset's own hold+release span. */
  duckLengthQn?: number;
  /** Scene loop span for envelope wrap; 0 = never wrap. */
  loopLengthQn?: number;
}

/** Engine read-back of a bus's ducker state (panelBus.getSidechain). */
export interface PanelBusSidechainInfo {
  present: boolean;
  amount?: number;
  presetId?: string;
  duckLengthQn?: number;
  loopLengthQn?: number;
  onsetCount?: number;
}

/**
 * Motion Filter config pushed to a panel bus or track (tempo-locked filter
 * motion: wobble LFO / build sweep — MotionFilterPlugin in the engine).
 * Rate/pattern periods and lengths are QUARTER-NOTES, scene-relative;
 * barQn + loopLengthQn are derived app-side from the scene's bars + meter
 * at push time and never persisted (self-healing, like duck onsets).
 */
export interface PanelBusMotionConfig {
  /** 0..1 motion depth, 0 = off (plugin stays but idles). */
  amount: number;
  /** What the envelope drives: the filter cutoff, or GAIN (trance gate /
   *  level ride) with no filter in circuit. Default 'filter'. */
  target?: 'filter' | 'amp' | 'pan';
  mode: 'lfo' | 'sweep';
  filter: 'lp' | 'hp' | 'bp';
  /** LFO waveform — every shape starts OPEN at the cycle boundary. */
  shape: 'sine' | 'triangle' | 'saw' | 'square' | 'random';
  /** LFO period in quarter-notes (1 = 1/4-note wobble, 0.5 = 1/8). */
  rateQn: number;
  /** Per-bar periods (qn); overrides rateQn, phase restarts each bar. */
  patternQn?: number[];
  /** Cycle phase offset, fraction of a cycle. */
  phase01?: number;
  /** LFO fully-open cutoff (Hz). */
  baseHz?: number;
  /** LFO octave span below baseHz at amount = 1. */
  depthOct?: number;
  /** 0..1 -> filter Q 0.707..~8. */
  resonance01?: number;
  sweepFromHz?: number;
  sweepToHz?: number;
  sweepCurve?: 'lin' | 'exp';
  /** Quarter-notes per bar (meter-derived; 4/4 -> 4). */
  barQn?: number;
  /** Scene loop span for wrap; 0 = never wrap. */
  loopLengthQn?: number;
}

/** Engine read-back of a motion filter's state (panelBus.getMotion / plugin.getMotion). */
export interface PanelBusMotionInfo {
  present: boolean;
  amount?: number;
  target?: string;
  mode?: string;
  filter?: string;
  shape?: string;
  rateQn?: number;
  patternQn?: number[];
  phase01?: number;
  baseHz?: number;
  depthOct?: number;
  resonance01?: number;
  sweepFromHz?: number;
  sweepToHz?: number;
  sweepCurve?: string;
  barQn?: number;
  loopLengthQn?: number;
}

/**
 * Project information returned by the engine
 */
export interface ProjectInfo {
  name: string; // Project name
  filePath: string | null; // File path (null if not saved)
  modified: boolean; // Whether project has unsaved changes
  bpm: number; // Project tempo
  sampleRate: number; // Audio sample rate
  trackCount: number; // Number of tracks
}

/**
 * Result of a bridge operation
 */
/**
 * project.save response payload. The engine times each save phase because
 * save runs synchronously on its message thread — a slow phase there is a
 * direct IPC-unresponsiveness window (2026-07-26 audit: the plugin-state
 * flush colliding with a busy sandbox child stalled the engine 5.0s right
 * after play-start). All fields optional so older engine binaries parse fine.
 */
export interface ProjectSaveResult {
  success: boolean;
  /**
   * S-289 (engine S-265): why a save failed — 'SAVE_WRITE_FAILED' (the atomic write failed: a read-only
   * or missing folder, a full disk; the previous file is untouched) or 'SAVE_NOTHING_TO_SAVE' (an
   * untitled project with no path). Older engines send `success: false` with no code.
   */
  errorCode?: string;
  /** S-289: the engine's own words for a failure, when it sends them. */
  error?: string;
  flushMs?: number;
  xmlMs?: number;
  writeMs?: number;
  pluginsFlushed?: number;
}

/**
 * The engine rejected a curated time-sensitive mutation without queueing it,
 * because the engine's message thread has not drained IPC for
 * `kStallFailFastThresholdMs` (see StallPolicy.h). Always paired with
 * `retryable: true` — the same call succeeds once the thread yields.
 *
 * Exported so callers branch on the constant rather than repeating the
 * literal (or, worse, substring-matching the human message).
 */
export const ENGINE_BUSY_PLUGIN_LOADING = 'ENGINE_BUSY_PLUGIN_LOADING';

/**
 * Client-side RPC timeout: the TS transport stopped waiting for the engine's
 * reply. This is NOT an engine failure — the engine may still complete the
 * request (a Kontakt-class `plugin.load` blocks the message thread for
 * seconds), so a caller that re-issues a MUTATION on this code can
 * double-apply it (2026-09-04: two Kontakt 8 instances on one track, the
 * empty duplicate silencing the patched one). Branch on this code; never
 * substring-match the "Request timeout" message.
 */
export const RPC_TIMEOUT = 'RPC_TIMEOUT';

/**
 * JSON-RPC 2.0 "Method not found" (spec code). The engine answers it, with no
 * `error.data`, for any method its binary does not serve
 * (IPCServer::executeRequest): the structured sign of an app running ahead of
 * its engine binary.
 */
export const JSON_RPC_METHOD_NOT_FOUND = -32601;

/**
 * Client-side errorCode for a JSON-RPC -32601 reply that carries no typed code
 * of its own. Callers feature-detect a new RPC on this code (S-046:
 * plugin.closeAllEditors on an older engine), never by substring-matching the
 * "Method not found" message.
 */
export const METHOD_NOT_FOUND = 'METHOD_NOT_FOUND';

/**
 * S-164 (engine): an op that needs a DORMANT plugin's instance (editor, parameters, programs,
 * presets…) was refused because the main transport plays — waking it would stop the transport for
 * the instance creation. Nothing is queued; the plugin stays dormant. Stopped, it works as before.
 */
export const DEFERRED_UNTIL_STOP = 'DEFERRED_UNTIL_STOP';

/**
 * S-241 / S-333: a start (transport / deck / performance deck / preview `.play`, a test tone, a clip-launcher
 * scene, `arrangement.play`) was refused AT ONCE because a scene render (scene.renderOnly and the renders inside
 * freezes, layer cuts and passes) runs. Nothing started; the same call works once the render finishes. Stops
 * are never refused. `error.data.details`: `{ kind: 'scene-render', renderingForMs }`.
 */
export const RENDER_IN_PROGRESS = 'RENDER_IN_PROGRESS';

/**
 * What `plugin.closeAllEditors` did, as the engine client reports it (S-046,
 * D-031). Never a throw: every caller is a lifecycle path (window hide,
 * project switch, quit) that carries on regardless.
 */
export type CloseAllEditorsOutcome =
  | { status: 'closed'; closed: number }
  /** The running engine binary predates plugin.closeAllEditors (METHOD_NOT_FOUND): a no-op. */
  | { status: 'unsupported' }
  /** No reply inside the budget (RPC_TIMEOUT, or the caller's wall-clock bound). */
  | { status: 'timeout' }
  | { status: 'failed'; error: string; errorCode?: string };

/** D-825: one hardware output device of `audio.listOutputDevices`. */
export interface OutputDeviceInfo {
  id: string;
  name: string;
  isDefault: boolean;
  channels: number;
  rates: number[];
  /** builtIn, usb, bluetooth, hdmi, pci, virtual, … or unknown. */
  transport: string;
}

/** D-825: `audio.listOutputDevices`'s answer. */
export interface OutputDeviceList {
  devices: OutputDeviceInfo[];
  /** The id of the device the engine plays on, or null (the virtual device). */
  current: string | null;
}

export interface BridgeResult<T = unknown> {
  ok: boolean;
  data?: T;
  error?: string;
  /**
   * Stable, machine-readable error code from the engine's JSON-RPC
   * `error.data.errorCode` (see sas-audio-engine/src/ErrorCodes.h). Lets
   * callers branch on the failure kind without substring-matching `error`.
   * e.g. 'ENGINE_BUSY_PLUGIN_LOADING' when a mutation was rejected fast
   * because a plugin editor has the message thread wedged.
   */
  errorCode?: string;
  /**
   * True when the engine signalled the failure is transient and the same call
   * can be retried shortly (carried in `error.data.retryable`).
   */
  retryable?: boolean;
  /**
   * The engine's structured `error.data.details` when it sends them — e.g.
   * the arrangement's STEMS_MISSING [{trackKey, stemPath}] or
   * ARRANGEMENT_INCOMPLETE [{busKey, fxIndex, reason}]. Untyped: narrow it at
   * the call site.
   */
  details?: unknown;
  /**
   * Set when a request ended WITHOUT an answer from the engine: `notSent` it never left this process (nothing was
   * applied), `unknown` it may have been applied. Absent on every answer, a refusal without a code included.
   */
  unanswered?: 'notSent' | 'unknown';
}

/**
 * Audio Engine Bridge Interface
 *
 * Milestone 1: Transport control (play/stop/BPM)
 * Milestone 2: Track creation/deletion
 * Milestone 3: Plugin loading
 * Milestone 4: Scene/folder management
 */
/** One plugin's state digests (`plugin.getStateDigests`, S-090). */
export interface PluginStateDigest {
  index: number;
  /** The plugin's engine itemID (`plugin.list`'s pluginId). */
  pluginId: string;
  name: string;
  type: string;
  enabled: boolean;
  hosting: 'built-in' | 'in-process' | 'sandbox' | 'unloaded';
  /** sha256 of the raw state + the engine's wrapper (third-party), or of the ValueTree XML (built-in). */
  digest: string;
  /** sha256 of the plugin's getStateInformation bytes (third-party only). */
  rawDigest?: string;
  /** S-109: the engine's Dry/Wet around it (third-party only). */
  host?: { dry: number; wet: number };
  /** S-109: sha256(rawDigest + "|dry:<ppm>;wet:<ppm>") — comparable to a stored {state, host} recipe (pluginRecipeDigest). */
  fullDigest?: string;
  /** S-153 (engine L1.2): its first restored state is still applying — the digest is not comparable yet. */
  restorePending?: boolean;
  /**
   * S-275 (SANDBOXED plugins only): the engine's deferred verdict on the latest host state write —
   * true (the plugin holds it), false (it ignored it), 'pending' (still deciding), null (no host
   * apply yet). In-process / built-in plugins carry neither field.
   */
  applyVerified?: boolean | 'pending' | null;
  applyVerdict?: {
    applyId: number;
    state: 'pending' | 'verified' | 'notApplied';
    basis?: string;
    appliedBytes?: number;
    liveBytes?: number;
    waitedMs?: number;
  } | null;
  bytes: number;
  source: 'live' | 'child-snapshot' | 'host-cache' | 'saved';
}

export interface PluginStateDigests {
  algorithm: 'sha256';
  tracks: Array<{ trackId: string; plugins: PluginStateDigest[] } | { trackId: string; error: string }>;
}

export interface AudioEngineBridge {
  // ============================================
  // Connection Management
  // ============================================

  /**
   * Initialize the engine connection
   */
  initialize(): Promise<void>;

  /**
   * Check if the engine is connected and responding
   */
  ping(): Promise<boolean>;

  /**
   * Check if currently connected
   */
  isConnected(): boolean;

  /**
   * Shutdown the engine connection
   */
  shutdown(): Promise<void>;

  // ============================================
  // Transport Control (Milestone 1)
  // ============================================

  /**
   * Start playback
   */
  transportPlay(): Promise<BridgeResult<void>>;

  /**
   * Stop playback
   */
  transportStop(): Promise<BridgeResult<void>>;

  /**
   * Get current playback position in seconds
   */
  transportGetPosition(): Promise<BridgeResult<number>>;

  /**
   * Set playback position in seconds
   */
  transportSetPosition(seconds: number): Promise<BridgeResult<void>>;

  /**
   * Get current BPM/tempo
   */
  transportGetBPM(): Promise<BridgeResult<number>>;

  /**
   * Set BPM/tempo (20-960 range)
   */
  transportSetBPM(bpm: number): Promise<BridgeResult<void>>;

  /**
   * Get full transport state
   */
  transportGetState(): Promise<BridgeResult<TransportState>>;

  /**
   * Prepare the audio graph for playback without starting.
   * Pre-warms plugins and allocates buffers so play() is instant.
   */
  transportPrepare(): Promise<BridgeResult<{ graphReady: boolean }>>;

  /**
   * Check if the audio graph is allocated and ready for instant playback.
   */
  transportIsGraphReady(): Promise<BridgeResult<{ graphReady: boolean }>>;

  // ============================================
  // Track Operations (Milestone 2)
  // ============================================

  /**
   * Create a new audio track
   * @param name Display name for the track
   * @param index Optional position (appends to end if not specified)
   * @returns Track ID (a UUID)
   */
  createTrack(name: string, index?: number): Promise<BridgeResult<string>>;

  /**
   * Delete a track by ID
   * @returns BridgeResult with boolean indicating if track was actually deleted from engine
   */
  deleteTrack(trackId: string): Promise<BridgeResult<boolean>>;

  /**
   * Get list of all tracks
   */
  getTrackList(): Promise<BridgeResult<TrackInfo[]>>;

  /**
   * Get info for a specific track
   */
  getTrackInfo(trackId: string): Promise<BridgeResult<TrackInfo>>;

  /**
   * Rename a track
   */
  setTrackName(trackId: string, name: string): Promise<BridgeResult<void>>;

  /**
   * Set track mute state
   */
  setTrackMute(trackId: string, muted: boolean): Promise<BridgeResult<void>>;

  /**
   * Set track solo state
   */
  setTrackSolo(trackId: string, solo: boolean): Promise<BridgeResult<void>>;

  /**
   * Set track volume in dB
   */
  setTrackVolume(trackId: string, volumeDb: number): Promise<BridgeResult<void>>;
  /** Set/replace a track's volume automation curve (fade envelope); empty clears it. Points are {time:seconds, db}. */
  setTrackVolumeAutomation(trackId: string, points: Array<{ time: number; db: number }>): Promise<BridgeResult<void>>;

  /**
   * Set track pan (-1.0 = left, 0 = center, 1.0 = right)
   */
  setTrackPan(trackId: string, pan: number): Promise<BridgeResult<void>>;

  // ============================================
  // Plugin Operations (Milestone 3)
  // ============================================

  /**
   * Scan for available plugins
   * @returns List of available plugin descriptors
   */
  scanPlugins(): Promise<BridgeResult<PluginDescriptor[]>>;

  /**
   * Load a plugin onto a track
   * @param trackId Track to add plugin to
   * @param pluginId Plugin identifier (from scanPlugins or known VST3 ID)
   * @param index Optional position in FX chain (appends if not specified)
   * @returns Index of the loaded plugin in the FX chain
   */
  loadPlugin(
    trackId: string,
    pluginId: string,
    index?: number
  ): Promise<BridgeResult<number>>;

  /**
   * Remove a plugin from a track
   * @param trackId Track containing the plugin
   * @param pluginIndex Position of plugin in FX chain
   */
  removePlugin(
    trackId: string,
    pluginIndex: number
  ): Promise<BridgeResult<void>>;

  /**
   * Move a plugin within a track's FX chain (splice semantics — the plugin
   * lands AT toIndex). The engine closes any open editors for the track
   * first and re-forces Volume & Pan to the chain tail.
   * @param trackId Track containing the plugin
   * @param fromIndex Current position of the plugin in the chain
   * @param toIndex Position the plugin lands at
   */
  movePlugin(
    trackId: string,
    fromIndex: number,
    toIndex: number
  ): Promise<BridgeResult<void>>;

  /**
   * Get list of plugins on a track
   * @param trackId Track to query
   */
  getPluginList(trackId: string): Promise<BridgeResult<PluginInfo[]>>;

  /**
   * S-090 `plugin.getStateDigests`: sha256 digests of every plugin's CURRENT
   * state on these tracks — change detection without fetching the states.
   * Compare `digest` (raw state + the engine's wrapper) over time; `rawDigest`
   * is the plugin's own getStateInformation bytes. Optional: older bridges
   * don't answer it (callers fall back to raw state reads).
   */
  getPluginStateDigests?(trackIds: string[]): Promise<BridgeResult<PluginStateDigests>>;

  /**
   * Get plugin state as base64-encoded string
   * @param trackId Track containing the plugin
   * @param pluginIndex Position of plugin in FX chain
   * @returns Base64-encoded plugin state
   */
  getPluginState(
    trackId: string,
    pluginIndex: number
  ): Promise<BridgeResult<string>>;

  /**
   * Set plugin state from base64-encoded string
   * @param trackId Track containing the plugin
   * @param pluginIndex Position of plugin in FX chain
   * @param state Base64-encoded plugin state
   */
  setPluginState(
    trackId: string,
    pluginIndex: number,
    state: string
  ): Promise<BridgeResult<void>>;

  /**
   * Enable or disable a plugin (bypass)
   * @param trackId Track containing the plugin
   * @param pluginIndex Position of plugin in FX chain
   * @param enabled Whether plugin should be active
   */
  setPluginEnabled(
    trackId: string,
    pluginIndex: number,
    enabled: boolean
  ): Promise<BridgeResult<void>>;

  // ============================================
  // Panel Bus Operations (docs/panel-bus.md §7-8)
  // ============================================
  // A panel bus is a marker-identified submix folder between a scene and a
  // panel's tracks. All addressing is by the stable `panelBusId` marker
  // (never engine folder ids), except restampPanelBus (scene-dup flow).
  // The generic plugin.* methods above ALSO accept a bus's engine folder id
  // as `trackId` (marker-gated engine-side) — that is how raw-VST3 state
  // replay reaches bus FX.

  /** Create (or idempotently adopt) the bus under a scene. */
  createPanelBus(
    sceneId: string,
    generatorType: string,
    panelBusId: string
  ): Promise<BridgeResult<{ panelBusId: string; engineFolderId: string }>>;

  /** Destroy the bus; its tracks are reparented back under the scene. */
  destroyPanelBus(panelBusId: string): Promise<BridgeResult<void>>;

  /** All marked buses in a scene's subtree, with their leaf track ids. */
  listPanelBuses(sceneId: string): Promise<BridgeResult<PanelBusInfo[]>>;

  /** Move a track under the bus (idempotent). */
  routePanelBusTrack(panelBusId: string, trackId: string): Promise<BridgeResult<void>>;

  /** Move a track back out of the bus to its scene (idempotent). */
  unroutePanelBusTrack(panelBusId: string, trackId: string): Promise<BridgeResult<void>>;

  /** Rewrite an existing bus folder's marker (scene-duplicate flow only). */
  restampPanelBus(engineFolderId: string, panelBusId: string): Promise<BridgeResult<void>>;

  /** Load an FX plugin onto the bus chain. Instruments are rejected. */
  loadPanelBusFx(
    panelBusId: string,
    pluginId: string,
    index?: number
  ): Promise<BridgeResult<{ index: number }>>;

  /** Remove the FX at an index from the bus chain. */
  removePanelBusFx(panelBusId: string, pluginIndex: number): Promise<BridgeResult<void>>;

  /** Reorder the bus chain; Volume & Pan stays pinned last. */
  reorderPanelBusFx(
    panelBusId: string,
    fromIndex: number,
    toIndex: number
  ): Promise<BridgeResult<void>>;

  /** Bypass toggle for a bus FX. */
  setPanelBusFxEnabled(
    panelBusId: string,
    pluginIndex: number,
    enabled: boolean
  ): Promise<BridgeResult<void>>;

  /** List the bus's FX chain (includes the Volume & Pan master section). */
  listPanelBusFx(panelBusId: string): Promise<BridgeResult<PluginInfo[]>>;

  /** Open the native editor window for a bus FX. */
  showPanelBusFxEditor(panelBusId: string, pluginIndex: number): Promise<BridgeResult<void>>;

  /** Master fader (clamped [-60, +6] dB engine-side). */
  setPanelBusVolume(panelBusId: string, volumeDb: number): Promise<BridgeResult<void>>;

  /** Parent-folder mute — multiplies with child mutes. */
  setPanelBusMute(panelBusId: string, muted: boolean): Promise<BridgeResult<void>>;

  /** Deck-scoped panel solo; leaves derived at apply time engine-side. */
  setPanelBusSolo(panelBusId: string, solo: boolean): Promise<BridgeResult<void>>;

  /** Stereo output levels of the bus (meter poll — read-only, ~30 Hz). */
  getPanelBusLevels(panelBusId: string): Promise<BridgeResult<PanelBusLevels>>;
  setPanelBusLevelStreaming(
    enabled: boolean,
    intervalMs?: number
  ): Promise<BridgeResult<{ enabled: boolean; intervalMs: number }>>;

  // ============================================
  // Scene/Folder Operations (Milestone 4)
  // ============================================
  // Scenes are implemented as submix tracks that group audio tracks.
  // Muting a scene mutes all tracks routed to it.

  /**
   * Create a new scene (submix track)
   * @param name Display name for the scene
   * @returns Scene ID
   */
  createScene(name: string): Promise<BridgeResult<string>>;

  /**
   * Delete a scene
   * @param sceneId Scene to delete
   */
  deleteScene(sceneId: string): Promise<BridgeResult<void>>;

  /**
   * Get list of all scenes
   */
  getSceneList(): Promise<BridgeResult<SceneInfo[]>>;

  /**
   * Get info for a specific scene
   */
  getSceneInfo(sceneId: string): Promise<BridgeResult<SceneInfo>>;

  /**
   * Add a track to a scene (route audio to submix)
   * @param trackId Track to add
   * @param sceneId Scene to add track to
   */
  addTrackToScene(trackId: string, sceneId: string): Promise<BridgeResult<void>>;

  /**
   * Remove a track from its scene (reset audio routing)
   * @param trackId Track to remove from scene
   */
  removeTrackFromScene(trackId: string): Promise<BridgeResult<void>>;

  /**
   * Set scene mute state
   * @param sceneId Scene to mute/unmute
   * @param muted Whether scene should be muted
   * @param opts.deckLoad S-512 (D-383): this is a deck load's mute of a clone's SOURCE scene (or its unmute before
   *   `deck.deleteClone`). The engine core makes it a `core:deck` line, off the undo stack, and refuses it with
   *   -32602 `{reason: 'deckLoadWithoutClone'}` when no marked clone of that scene exists; C++ ignores the param.
   */
  setSceneMute(sceneId: string, muted: boolean, opts?: { deckLoad?: boolean }): Promise<BridgeResult<void>>;

  /**
   * S-374: set a scene's level — the scene folder's own Volume & Pan (every scene is a submix
   * folder). The engine clamps to −60..+6 dB and answers the applied value; SCENE_NOT_FOUND for an
   * unknown scene, METHOD_NOT_FOUND on an engine from before S-374.
   */
  sceneSetVolume(sceneId: string, volumeDb: number): Promise<BridgeResult<{ success: boolean; volumeDb: number }>>;

  /** S-374: a scene's level as the engine holds it. */
  sceneGetVolume(sceneId: string): Promise<BridgeResult<{ volumeDb: number }>>;

  /** S-374: the batched `sceneLevels` event stream (~15 Hz, change-suppressed), on or off. */
  sceneSetLevelStreaming(
    enabled: boolean,
    intervalMs?: number
  ): Promise<BridgeResult<{ enabled: boolean; intervalMs: number }>>;

  /**
   * Activate a scene (unmute this scene, mute all others)
   * This is the primary scene-switching operation
   * @param sceneId Scene to activate
   */
  activateScene(sceneId: string): Promise<BridgeResult<void>>;

  // ============================================
  // Project Operations (Milestone 5)
  // ============================================

  /**
   * Create a new empty project
   * @param name Project name
   * @returns true if project was created
   */
  projectNew(name: string): Promise<BridgeResult<void>>;

  /**
   * Load a project from file
   * @param filePath Path to engine project file (.sasproj or .RPP)
   */
  projectLoad(filePath: string, opts?: { dormantTracks?: readonly DormantTrackRequest[] }): Promise<BridgeResult<ProjectLoadResult>>;

  /**
   * Save the current project
   * @param filePath Optional path (uses existing path if not specified)
   */
  projectSave(filePath?: string): Promise<BridgeResult<ProjectSaveResult>>;

  /**
   * Get information about the current project
   */
  projectGetInfo(): Promise<BridgeResult<ProjectInfo>>;

  /**
   * Close the current project
   * @param saveChanges Whether to save before closing
   */
  projectClose(saveChanges: boolean): Promise<BridgeResult<void>>;

  // ============================================
  // Deck Operations (Multi-Deck Support)
  // ============================================

  /**
   * Get list of all decks
   */
  deckList(): Promise<BridgeResult<DeckListResult>>;

  /**
   * Get state of a specific deck
   * @param deckId Deck identifier
   */
  deckGetState(deckId: string): Promise<BridgeResult<DeckInfo>>;

  /**
   * Start playback on a deck
   * @param deckId Deck to play
   */
  deckPlay(deckId: string): Promise<BridgeResult<void>>;

  /**
   * Stop playback on a deck
   * @param deckId Deck to stop
   */
  deckStop(deckId: string): Promise<BridgeResult<void>>;

  /**
   * Stop all decks
   */
  deckStopAll(): Promise<BridgeResult<void>>;

  /**
   * Set loop length in bars for a deck
   * @param deckId Deck to configure
   * @param bars Loop length in bars (1, 2, 4, 8, 16)
   */
  deckSetLoopBars(deckId: string, bars: number): Promise<BridgeResult<void>>;

  /**
   * Get current phase within deck's loop
   * @param deckId Deck to query
   * @returns Phase info (0.0-1.0 within loop)
   */
  deckGetPhase(deckId: string): Promise<BridgeResult<DeckPhase>>;

  /**
   * Set BPM for a specific deck
   * @param deckId Deck to configure
   * @param bpm Beats per minute
   */
  deckSetBPM(deckId: string, bpm: number): Promise<BridgeResult<void>>;

  /**
   * Set global BPM (all decks)
   * @param bpm Beats per minute
   */
  deckSetGlobalBPM(bpm: number): Promise<BridgeResult<void>>;

  /**
   * Add a track to a deck
   * @param trackId Track to add
   * @param deckId Deck to add track to
   */
  deckAddTrack(trackId: string, deckId: string): Promise<BridgeResult<void>>;

  /**
   * Set output device for a deck
   * @param deckId Deck to configure
   * @param deviceId Output device ID
   */
  deckSetOutputDevice(deckId: string, deviceId: string): Promise<BridgeResult<void>>;

  /**
   * Mute a deck
   * @param deckId Deck to mute
   */
  deckMute(deckId: string): Promise<BridgeResult<void>>;

  /**
   * Unmute a deck
   * @param deckId Deck to unmute
   */
  deckUnmute(deckId: string): Promise<BridgeResult<void>>;
}

/**
 * Plugin parameter info returned by plugin.listParameters / plugin.getParameter
 */
/**
 * One automation-curve point for a plugin parameter
 * (plugin.setParameterAutomation — the transition-fade mechanism generalized
 * to any automatable param). `value` is in the parameter's OWN range (the
 * setPluginParameter domain); times are seconds from edit start; `curve` is
 * bezier tension toward the next point, -1..1 (0/omitted = linear).
 */
export interface PluginParamAutomationPoint {
  timeSeconds: number;
  value: number;
  curve?: number;
}

export interface PluginParameterInfo {
  name: string;
  index: number;
  currentValue: number;
  rangeMin: number;
  rangeMax: number;
}

/**
 * Engine connection configuration: the JSON-RPC port the client connects to.
 */
export interface EngineConfig {
  enginePort?: number;
}

/**
 * Bridge types for the engine's Arrangement Edit RPC (`arrangement.*`) —
 * sas-audio-engine/docs/arrangement-rpc.md, spec v2 (S-052): integer-frame
 * geometry (J15), clip roles cold | loop | tail (J14), the D-039 output gate.
 *
 * Everything the app sends or receives over `arrangement.*` is typed HERE and
 * nowhere else, so spec movement is absorbed in one file (S-059). Where the
 * spec marks a field P2/P3 it is optional here and the engine may answer
 * NOT_IMPLEMENTED / -32601.
 */

import type { SandboxSilencedEntry } from './render-sandbox-silenced';

/** Every timeline position is an integer frame at `plan.sampleRate` (bar 1 = frame 0). */
export type Frame = number;

export type ArrangementClipRole = 'cold' | 'loop' | 'tail';

/**
 * One clip of a layer track.
 * - `loop`: the CYCLIC stem, looped: frame t plays (sourceOffsetFrames + (t − startFrame)) mod N,
 *   N = the file's frame count (`loopFrames`, when given, MUST equal it).
 * - `cold` / `tail`: that stem once, file frames [sourceOffsetFrames, +lengthFrames).
 * Tails may overlap anything (overlapping clips SUM); cold/loop clips of one track never overlap.
 */
export interface ArrangementClipPlan {
  role: ArrangementClipRole;
  /** The file to play; absent = the track's `stems[role]`. */
  file?: string;
  startFrame: Frame;
  lengthFrames: number;
  sourceOffsetFrames?: number;
  /** loop only; if given, must equal the file's frame count. */
  loopFrames?: number;
  /** Linear fades, capped at half the clip; absent = the spec's continuity defaults. */
  fadeInFrames?: number;
  fadeOutFrames?: number;
}

/** A lane-envelope point: dB RELATIVE TO THE FADER, ≤ +6 (≤ −96 = silence). */
export interface ArrangementCurvePoint {
  frame: Frame;
  db: number;
}

/**
 * S-104 (engine S-114, arrangement-rpc.md §3.2a): one point of a track's
 * exact lane gain — LINEAR gain relative to the fader (0 … 251.19 = +48 dB),
 * evaluated per sample, linear in gain between points, ends held.
 */
export interface ArrangementGainPoint {
  frame: Frame;
  gain: number;
}

export interface ArrangementTrackPlan {
  /** `${sceneId}|${trackId}` by convention; opaque to the engine. */
  trackKey: string;
  /** The layer's HOME bus (`${sceneId}|${pluginId}`); absent/null = unbussed. */
  busKey?: string | null;
  /**
   * S-374b: an UNBUSSED layer's scene folder (`plan.scenes[].sceneKey` — its HOME scene, a guest
   * included). A bussed layer follows its bus (setting a different one is INVALID_PLAN).
   */
  sceneKey?: string;
  name?: string;
  /** Per-role default files; a clip's own `file` wins. */
  stems?: Partial<Record<ArrangementClipRole, string>>;
  /** Clip gain, e.g. −appliedTrimDb of the stem, [−60, +24]. */
  clipGainDb: number;
  /** Live fader, [−60, +6]. */
  faderDb: number;
  /** Live pan, [−1, +1], linear law. */
  pan: number;
  /** EFFECTIVE mute (solo resolved app-side). */
  muted: boolean;
  clips: ArrangementClipPlan[];
  /** The V&P lane curve (dB, capped at +6): what an engine without `laneGain` plays. */
  volumeCurve?: ArrangementCurvePoint[];
  /**
   * S-104: the exact lane gain (engine S-114). An engine that has it plays this
   * and ignores `volumeCurve`; an older one ignores this key. `[]` = unity.
   */
  laneGain?: ArrangementGainPoint[];
}

/**
 * The engine's Dry / Wet Level around an external plugin (S-109/S-110): kept
 * OUTSIDE the plugin's own chunk (`rawState`), so a recipe of `rawState` alone
 * loses them. Values 0..1; the engine's defaults are dry 0 / wet 1.
 */
export interface PluginHostMix {
  dry: number;
  wet: number;
}

export interface ArrangementBusFxPlan {
  pluginId: string;
  name: string;
  enabled: boolean;
  /** RFC 4648 base64 of the plugin's raw state (getStateInformation). */
  rawState?: string;
  /** S-110: its Dry/Wet (absent: the engine's defaults). */
  host?: PluginHostMix;
}

export interface ArrangementBusPlan {
  /** `${sceneId}|${pluginId}` by convention. */
  busKey: string;
  /** S-374b: the scene folder it plays through (`plan.scenes[].sceneKey`). */
  sceneKey?: string;
  name?: string;
  /** Bus fader, [−60, +6]. */
  volumeDb: number;
  /** EFFECTIVE mute. */
  muted: boolean;
  /** The panelBus blob's fx[] (the user chain), top → bottom. */
  fx: ArrangementBusFxPlan[];
  /** P3 (S-060). */
  sidechain?: unknown | null;
  /** P3 (S-060): MotionConfig as panelBus.setMotion, phase in arrangement time. */
  motion?: unknown | null;
}

/**
 * S-374b: one scene's submix folder in the Arrangement Edit — its buses and unbussed layers play
 * through it: gate → [Volume & Pan] [post-fader Level Meter]. The scene LEVEL lives on its V&P.
 */
export interface ArrangementScenePlan {
  /** Unique; the DB scene id (loop_sections.id). */
  sceneKey: string;
  name?: string;
  /** [−60, +6], default 0. Live (arrangement.setSceneMix), like a bus volume. */
  volumeDb?: number;
  /** Default false. */
  muted?: boolean;
}

/** The most scene folders one plan may hold (S-374b). */
export const ARRANGEMENT_MAX_SCENES = 128;

export interface ArrangementMeter {
  startFrame: Frame;
  bar: number;
  numerator: number;
  denominator: number;
}

export interface ArrangementInstanceMarker {
  instanceId: string;
  startFrame: Frame;
  lengthFrames: number;
  sceneId: string;
  label?: string;
}

/** P3 (S-060): the arrangement-time Duck onset map for one ducked bus. */
export interface ArrangementDuckPlan {
  busKey: string;
  amount: number;
  presetId: string;
  duckLengthQn: number;
  onsetsQn: number[];
  onsetVels: number[];
}

export const ENGINE_TIMELINE_SCHEMA = 'sas-engine-timeline/1';

/** `arrangement.build`'s plan: the whole arrangement (spec §3). */
export interface EngineTimelinePlan {
  schema: typeof ENGINE_TIMELINE_SCHEMA;
  /** Opaque, non-empty; echoed by getState, required by patch (CAS). */
  planId: string;
  /** The stems' rate = the device rate for live play. Nothing is resampled. */
  sampleRate: number;
  /** Song end, tails included. */
  lengthFrames: number;
  declickFrames?: number;
  tempo: { bpm: number; meters: ArrangementMeter[] };
  instances: ArrangementInstanceMarker[];
  /** S-374b: the scene folders (absent = none: the scene level is folded into bus volumes / faders). */
  scenes?: ArrangementScenePlan[];
  buses: ArrangementBusPlan[];
  tracks: ArrangementTrackPlan[];
  duck?: ArrangementDuckPlan[];
}

/** `arrangement.patch` (spec §4.3): whole-object replace per key; CAS on basePlanId. */
export interface ArrangementPatch {
  basePlanId: string;
  planId: string;
  lengthFrames?: number;
  /** P2. */
  tempo?: EngineTimelinePlan['tempo'];
  /** P2. */
  instances?: ArrangementInstanceMarker[];
  /** P2. */
  upsertBuses?: ArrangementBusPlan[];
  /** P2. */
  removeBusKeys?: string[];
  /** S-374b: a name change is in place; a new folder (or regrouping) restarts the graph. */
  upsertScenes?: ArrangementScenePlan[];
  removeSceneKeys?: string[];
  upsertTracks?: ArrangementTrackPlan[];
  removeTrackKeys?: string[];
  /** P3. */
  duck?: ArrangementDuckPlan[];
  /** v3. */
  declickFrames?: number;
}

export interface ArrangementPluginReport {
  loaded: number;
  sandbox: number;
  inProcess: number;
  /** v3 async build: bus FX still loading (arrangementBuildProgress / arrangementBuilt follow). */
  pending?: number;
  total?: number;
  failed: Array<{ busKey: string; fxIndex: number; pluginId: string; reason: string }>;
}

export interface ArrangementBuildResult {
  planId: string;
  /**
   * v3: true while bus FX are still loading. The arrangement is NOT playable
   * yet (play / patch / render answer ARRANGEMENT_BUILDING) until the engine
   * sends `arrangementBuilt` for this planId.
   */
  pending?: boolean;
  lengthFrames?: number;
  buildMs: number;
  tracks: number;
  buses: number;
  clips: number;
  lengthSeconds: number;
  plugins: ArrangementPluginReport;
  missingStems: Array<{ trackKey: string; stemPath: string; role?: ArrangementClipRole }>;
  resampledStems: unknown[];
  frameExact?: boolean;
  stoppedPlayback: boolean;
  warnings: string[];
}

export interface ArrangementPatchResult {
  planId: string;
  patchMs: number;
  /** v3: whether the patch restarted the playback graph. */
  graphRestart?: boolean;
  changed: { tracks: number; buses: number; tempo?: boolean; instances?: boolean; duck?: boolean };
  reloadedBusKeys: string[];
  missingStems: Array<{ trackKey: string; stemPath: string; role?: ArrangementClipRole }>;
  plugins?: ArrangementPluginReport;
}

/** What a D-039 handoff stopped. */
export interface ArrangementStoppedSources {
  transport: boolean;
  loopA: boolean;
  loopB: boolean;
  preview: boolean;
  arrangement?: boolean;
}

export interface ArrangementPlayResult {
  playing: true;
  positionSeconds: number;
  handoffMs?: number;
  gateWaitMs?: number;
  gateSettled?: boolean;
  stopped: ArrangementStoppedSources;
}

export interface ArrangementPosition {
  positionSeconds: number;
  positionFrame?: number;
  playing: boolean;
  lengthSeconds: number;
  lengthFrames?: number;
  bar: number;
  beat: number;
  instanceId: string | null;
  /** v3: a loop range is set (setLoopRange). */
  looping?: boolean;
}

export type PlaybackOwner = 'arrangement' | 'composition' | 'none';

export interface ArrangementState {
  /** Feature flags the engine reports (S-224: `seekRollIn`). Absent on older engines. */
  capabilities?: { seekRollIn?: boolean; [feature: string]: unknown };
  built: boolean;
  planId: string | null;
  playing: boolean;
  positionSeconds: number;
  lengthSeconds: number;
  owner: PlaybackOwner;
  renderLock: { held: boolean; holders: number; kinds: string[] };
  outputPair?: { left: number; right: number };
  tracks: Array<{
    trackKey: string;
    busKey?: string | null;
    clips: number;
    missingStem: boolean;
    faderDb: number;
    pan: number;
    muted: boolean;
    clipGainDb: number;
  }>;
  buses: Array<{
    busKey: string;
    volumeDb: number;
    muted: boolean;
    fx: Array<{
      pluginId: string;
      name: string;
      enabled: boolean;
      hosting: 'sandbox' | 'in-process' | 'failed' | 'pending';
      createMs?: number;
      error?: string;
    }>;
    /** v3: the bus has Duck / Motion furniture. */
    duck?: boolean;
    motion?: boolean;
  }>;
  /** 'not-applied' from P0 engines; v3 applies Duck ('none' | 'applied'). */
  duck?: 'not-applied' | 'none' | 'applied';
  cpu?: { deviceCpuPercent: number };
  /** v3 */
  building?: boolean;
  buildProgress?: { done: number; total: number };
  lengthFrames?: number;
  sampleRate?: number;
  deviceSampleRate?: number;
  loopRange?: { startFrame: number; endFrame: number } | null;
  render?: { jobId: string; output: number; outputs: number; progress: number } | null;
  outputGateClosed?: boolean;
  contextAllocated?: boolean;
  busFxHosting?: 'in-process' | 'sandbox-policy';
  compositionGate?: { closed: boolean; gatedTracks: number };
}

/** One file of a render: the master (no filter), bus stems, or unbussed / pre-bus layers. */
export interface ArrangementRenderOutput {
  path: string;
  busKeys?: string[];
  trackKeys?: string[];
  /** v3: render `trackKeys` BEFORE their bus (fader + pan, no bus FX / furniture). */
  preBus?: boolean;
}

export interface ArrangementRenderParams {
  /** Single-output form (or use `outputs`). */
  path?: string;
  busKeys?: string[];
  trackKeys?: string[];
  /** v3 multi-output form: 1–256 unique absolute paths. */
  outputs?: ArrangementRenderOutput[];
  sampleRate?: number;
  bitDepth?: 16 | 24 | 32;
  startSeconds?: number;
  endSeconds?: number;
  tailSeconds?: number;
  allowIncomplete?: boolean;
  /** 64..8192, default 512. */
  blockFrames?: number;
}

/** `arrangement.renderStart` (v3). */
export interface ArrangementRenderStartResult {
  jobId: string;
  outputs: number;
}

export type ArrangementRenderJobStatus = 'running' | 'done' | 'failed' | 'cancelled';

/** `arrangement.renderStatus` (v3): running, or the completion payload. */
export type ArrangementRenderStatusResult =
  | { jobId: string; status: 'running'; output: number; outputs: number; progress: number }
  | ArrangementRenderCompleteEvent;

export interface ArrangementRenderResult {
  outputPath: string;
  durationSeconds: number;
  sampleRate: number;
  bitDepth: number;
  peakDb: number;
  rmsDb: number;
  renderMs: number;
  realtimeFactor: number;
  missingSourceFiles: string[];
  /** v3 */
  frames?: number;
}

export interface ArrangementTrackMix {
  faderDb?: number;
  pan?: number;
  muted?: boolean;
  clipGainDb?: number;
}

export interface ArrangementBusMix {
  volumeDb?: number;
  muted?: boolean;
}

/** S-374b: `arrangement.setSceneMix` — a scene folder's live level / mute (ramped). */
export interface ArrangementSceneMix {
  volumeDb?: number;
  muted?: boolean;
}

export interface ArrangementSceneMixResult {
  ok: true;
  volumeDb: number;
  muted: boolean;
}

export interface ArrangementLevels {
  master: { leftDb: number; rightDb: number };
  tracks: Record<string, { peakDb: number; clipped: boolean; leftDb?: number; rightDb?: number }>;
  buses: Record<string, { leftDb: number; rightDb: number; clipped: boolean }>;
  /** S-374b: each scene folder's post-fader meter, by sceneKey (the DB scene id). */
  scenes?: Record<string, { leftDb: number; rightDb: number; clipped: boolean }>;
  /** Present on the streamed `arrangementLevels` event. */
  positionSeconds?: number;
}

export interface ArrangementRenderLockResult {
  held: boolean;
  holders: number;
  kinds?: string[];
  stoppedPlayback: boolean;
}

/** `arrangement.setLoopRange` (v3: integer PLAN FRAMES; seconds are not accepted). */
export type ArrangementLoopRange = { startFrame: number; endFrame: number } | { clear: true };

export type ArrangementLoopRangeResult =
  | { looping: true; startFrame: number; endFrame: number; startSeconds: number; endSeconds: number }
  | { looping: false };

export interface ArrangementBusFxHosting {
  hosting?: 'sandbox' | 'in-process';
}

// ---------------------------------------------------------------------------
// Events (engine → app; JSON-RPC `event.<name>`)
// ---------------------------------------------------------------------------

export interface PlaybackOwnerChangedEvent {
  owner: 'arrangement' | 'composition';
  previous: PlaybackOwner;
  stopped: ArrangementStoppedSources;
  reason: string;
  waitedMs?: number;
  settled?: boolean;
}

export interface ArrangementStateChangedEvent {
  property: 'playing' | 'built' | 'cleared' | 'renderLock';
  value: unknown;
  /** Absent on 'cleared' and 'renderLock'. */
  planId?: string | null;
  /** 'stopped-by-engine' (device-list change) | 'ended' (reached the end). */
  reason?: string;
  /** renderLock */
  holders?: number;
  kind?: string;
}

/** v3 async build: one per loaded bus FX (the first, `done: 0`, inside the build RPC). */
export interface ArrangementBuildProgressEvent {
  planId: string;
  done: number;
  total: number;
  busKey?: string;
  fxIndex?: number;
  hosting?: 'sandbox' | 'in-process' | 'failed';
  createMs?: number;
}

/** v3: the build finished (`pending: false`); the arrangement is playable. */
export type ArrangementBuiltEvent = ArrangementBuildResult;

export interface ArrangementRenderProgressEvent {
  jobId: string;
  /** 0-based index of the output being rendered. */
  output: number;
  outputs: number;
  /** 0..1 of the current output. */
  progress: number;
}

export interface ArrangementRenderCompleteEvent {
  jobId: string;
  status: 'done' | 'failed' | 'cancelled';
  /** Completed outputs (a failed output's file is deleted). */
  results: ArrangementRenderResult[];
  errorCode: string | null;
  error: string | null;
  renderMs: number;
  /** S-262: sandboxed plugins silenced in the job (also when it succeeded, below the threshold); absent when clean. */
  sandboxSilenced?: SandboxSilencedEntry[];
  /** #579 (core S-579): with `errorCode: "RENDER_DISK_SPACE"`, `{why: "noSpace"}` (a write hit a full disk). */
  details?: unknown;
}

/** The user closed an arrangement bus FX editor window (never sent for hide/build/clear). */
export interface ArrangementBusFxEditorClosedEvent {
  busKey: string;
  fxIndex: number;
  /** The FX state at close (base64), or null when unreadable. */
  rawState: string | null;
  /** S-110: its Dry/Wet at close (engine S-109). */
  host?: PluginHostMix | null;
}

export interface ArrangementEndedEvent {
  positionSeconds: number;
}

/** Runtime guard for the owner-change payload (engine events are untyped JSON). */
export function isPlaybackOwnerChangedEvent(value: unknown): value is PlaybackOwnerChangedEvent {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (v.owner === 'arrangement' || v.owner === 'composition') && typeof v.stopped === 'object' && v.stopped !== null;
}

/** Runtime guard for arrangementStateChanged. */
export function isArrangementStateChangedEvent(value: unknown): value is ArrangementStateChangedEvent {
  if (!value || typeof value !== 'object') return false;
  const p = (value as Record<string, unknown>).property;
  return p === 'playing' || p === 'built' || p === 'cleared' || p === 'renderLock';
}

// ---------------------------------------------------------------------------
// Error codes (spec §7) — branch on these, never on message text.
// ---------------------------------------------------------------------------

export const ARRANGEMENT_ERROR_CODES = [
  'INVALID_PLAN',
  'INVALID_PARAMS',
  'PLAN_MISMATCH',
  'ARRANGEMENT_EMPTY',
  'ARRANGEMENT_AT_END',
  'ARRANGEMENT_PLAYING',
  'ARRANGEMENT_RENDER_LOCKED',
  'RENDER_IN_PROGRESS',
  'ARRANGEMENT_INCOMPLETE',
  'STEMS_MISSING',
  'STEM_MISMATCH',
  'SAMPLE_RATE_MISMATCH',
  'ARRANGEMENT_TRACK_NOT_FOUND',
  'ARRANGEMENT_BUS_NOT_FOUND',
  'ARRANGEMENT_FX_NOT_FOUND',
  'WRITE_FAILED',
  'RENDER_FAILED',
  'NOT_IMPLEMENTED',
  'NOT_AVAILABLE',
  // v3 (engine C++; the spec doc still reads v2):
  /** play / patch / render while bus FX are still loading (async build). */
  'ARRANGEMENT_BUILDING',
  /** setBusFxParam on a sandboxed FX — use setBusFxState. */
  'FX_PARAMS_NOT_BRIDGED',
  /** renderCancel / renderStatus on an unknown job id. */
  'JOB_NOT_FOUND',
  /** A cancelled render (renderComplete / a cancelled sync render). */
  'JOB_CANCELLED',
  /** The sandbox host refused setBusFxState / showBusFxEditor. */
  'PLUGIN_LOAD_FAILED',
] as const;

export type ArrangementErrorCode = (typeof ARRANGEMENT_ERROR_CODES)[number];

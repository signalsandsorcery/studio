/**
 * The local arrangement editor's renderer ↔ main contract (S-061): the view
 * the editor renders, edit results, and the push-event payloads. Produced by
 * the core pane (src/main/services/core-arrangement-pane.ts; S-591C removed the
 * legacy ArrangementController), carried by `window.electronAPI.arrangement`.
 */
import type { ArrangementClipboard, ArrangementDoc, SceneCatalog } from '@signalsandsorcery/arranger-contract';

export type ViewStemStatus = 'fresh' | 'stale' | 'rendering' | 'missing';

export interface ArrangementUndoState {
  canUndo: boolean;
  canRedo: boolean;
  /** What Undo / Redo would do ("Insert Chorus"); null when unlabelled or empty. */
  undoLabel: string | null;
  redoLabel: string | null;
}

/** S-217: the engine's real arrangement position — the playhead's resync read. */
export interface ArrangementPlayheadSample {
  positionSeconds: number;
  playing: boolean;
}

export interface ArrangementViewState {
  projectId: string;
  arrangements: Array<{ id: string; name: string; instanceCount: number; updatedAt: string }>;
  /** The arrangement the editor shows (and plays in arrange mode). */
  selectedId: string | null;
  doc: ArrangementDoc | null;
  catalog: SceneCatalog;
  undo: ArrangementUndoState;
  /** Per layer (track id); a failed render shows as stale (its old stem, if any, still plays). */
  stems: Record<string, ViewStemStatus>;
  /**
   * `renders`: exact-edge renders and placed-treatment jobs still to make
   * (S-063b; those layers play approximate edges / no treatments meanwhile).
   */
  stemCounts: { total: number; stale: number; rendering: number; upToDate: boolean; busy: boolean; renders?: number };
  /** Layers added to the composition since last reviewed (J4). */
  newLayers: string[];
  buildProgress: { planId: string; done: number; total: number } | null;
  arrangeMode: boolean;
  /** The selected arrangement is the one built in the engine. */
  built: boolean;
  owner: 'arrangement' | 'composition' | null;
  playing: boolean;
  positionSeconds: number;
  bpm: number;
  loopInstanceId: string | null;
  /** S-167: the main process applies the arranger rows' M/S live (absent = an older main: buttons stay off). */
  rowMuteLive?: boolean;
  /**
   * S-210 (D-090): the one-time switch-over's note ("Muted 9 rows that were silent because of
   * Compose …"), once; `undoLabel` = its batch's undo label (the notice's Undo while it's on top).
   */
  muteSplitNotice?: { message: string; undoLabel: string };
  /**
   * S-178: the ruler loop (beats from the start; looping the whole arrangement by default). Absent
   * = an older main (no markers); null = loop-this-section holds the engine.
   */
  loop?: { startBeat: number; endBeat: number; enabled: boolean } | null;
  /** S-169: the engine's sample rate, for frame-based playheads / times. */
  sampleRate?: number;
  /** How long after the engine's position the sound is heard, where it is known. */
  latencySeconds?: number;
}

export interface ArrangementEditResult {
  ok: boolean;
  doc: ArrangementDoc | null;
  dropped: Array<{ op: string; reason: string; detail?: string }>;
  undo: ArrangementUndoState;
  label?: string;
  error?: string;
  /** S-199 (D-081): an undo left out this many fields a later change from another device wrote (kept). */
  keptRemote?: number;
}

/** One resolution of a stem's waveform (S-101): min / max per `samplesPerPeak` frames, channels merged, in [-1, 1]. */
export interface ArrangementPeakLevel {
  samplesPerPeak: number;
  min: Float32Array;
  max: Float32Array;
}

/** A layer's waveform: ONE pass of its cyclic stem (the arranger-ui `StemPeaks` shape) plus its cache key. */
export interface ArrangementStemPeaks {
  /** Changes whenever the stem file does (hot-swap) or the level set does. */
  key: string;
  loopFrames: number;
  sampleRate: number;
  levels: ArrangementPeakLevel[];
}

/** `arrangement:getPeaks` request. */
export interface ArrangementPeaksRequest {
  /** Keys the renderer already holds, by track: those come back as `{ key, same: true }`. */
  have?: Record<string, string>;
  /** Only these tracks (default: every layer the arrangement can play). */
  trackIds?: string[];
  /** Also the 16-frame level (the wave editor's zoom); the lanes stop at 64. */
  fine?: boolean;
}

/** `arrangement:getPeaks` reply: every requested layer with a stem; a track absent here has none (yet). */
export interface ArrangementPeaksReply {
  tracks: Record<string, ArrangementStemPeaks | { key: string; same: true }>;
}

/** S-167 / S-198: why the COMPOSER silences a row — its own mute, another track's solo, or its muted panel bus. */
export type ComposerSilenceReason = 'muted' | 'solo' | 'bus';

export type ArrangementIpcReply<T> =
  /** S-525: `userMessage` on success too: a sentence the person should read (a core Play with silent layers). */
  | { ok: true; data: T; userMessage?: string }
  /** S-176: `userMessage` — the plain-words sentence for a person (prefer it over `error`). */
  | { ok: false; error: string; errorCode?: string; userMessage?: string };

/** `arrangement:doc-changed` */
export interface ArrangementDocChangedEvent {
  projectId: string;
  arrangementId: string;
  source: string;
  doc: ArrangementDoc | null;
  undo: ArrangementUndoState;
}

/** `arrangement:mode-changed` */
export interface ArrangementModeChangedEvent {
  projectId: string | null;
  arrangeMode: boolean;
}

/** `arrangement:stems-status` (the stem pipeline's status). */
export interface ArrangementStemsStatusEvent {
  projectId: string;
  layers: Array<{ trackId: string; sceneId: string; name: string; state: 'fresh' | 'stale' | 'missing' | 'rendering' | 'failed'; message?: string }>;
  staleCount: number;
  renderingCount: number;
  /** Exact-edge renders and treatment jobs the current plan lacks (S-063b). */
  edgesPending?: number;
  treatmentsPending?: number;
  upToDate: boolean;
  rendering: boolean;
}

/**
 * `arrangement:prep-progress` (the stem pipeline's PrepEvent, S-115's busy
 * indicator): a render plan, each layer starting / done / failed, the
 * exact-edge and treatment passes, and the end (cancelled when it stepped
 * aside for the user).
 */
export type ArrangementPrepProgressEvent =
  | { type: 'plan'; total: number; alreadyFresh: number; toRender: number }
  | { type: 'track-start'; index: number; total: number; sceneId: string; trackId: string; name: string }
  | { type: 'track-done'; index: number; total: number; sceneId: string; trackId: string; stemPath: string }
  | { type: 'track-failed'; index: number; total: number; sceneId: string; trackId: string; reason: string; message: string }
  | { type: 'edge-progress'; done: number; total: number; failed: number }
  | { type: 'treatment-progress'; done: number; total: number; failed: number }
  | { type: 'done'; rendered: number; failed: number; cancelled: boolean };

/** `arrangement:playback-event` (the playback service). */
export type ArrangementPlaybackEventPayload =
  | { type: 'built'; projectId: string; arrangementId: string; planId: string }
  | { type: 'build-progress'; planId: string; done: number; total: number }
  | { type: 'patched'; planId: string; tracks: number }
  | { type: 'rebuild-pending'; reasons: string[] }
  | { type: 'new-layers'; trackIds: string[] }
  | { type: 'offer-fit'; sceneId: string; fromBars: number; toBars: number; variantIds: string[] }
  | { type: 'tempo-changed'; fromBpm: number; toBpm: number }
  /** The arrangement got shorter than its loop (the looped section was deleted): it loops no more. */
  | { type: 'loop-cleared' }
  /** S-168: `userMessage` — the calm sentence for the banner; `silentTrackIds` — layers left silent. */
  | { type: 'error'; stage: string; errorCode?: string; message: string; userMessage?: string; silentTrackIds?: string[] }
  /** S-167: an arranger M/S edit changed live mutes; a composer mute / solo changed (re-read the view). */
  | { type: 'mutes-changed'; trackKeys: string[] }
  /** The ruler's loop was set or cleared (null), by the ruler, an agent or the command line: nothing else changed. */
  | { type: 'loop-changed'; loop: { startBeat: number; endBeat: number } | null }
  /** S-176: Play waits for the arrangement's prep and starts by itself — `message` in plain words. */
  | { type: 'play-pending'; message: string }
  /** S-176: a queued Play was cancelled (Stop) or gave up (`message` when it did). */
  | { type: 'play-cancelled'; message?: string }
  /** The audio really started moving: it began at `startSeconds` and is at `positionSeconds`; `latencySeconds` — the heard delay (output latency + half a buffer). */
  | { type: 'advancing'; startSeconds: number; positionSeconds: number; latencySeconds: number }
  /** The position was set, by the ruler, an agent or the command line: the line stands there. */
  | { type: 'moved'; positionSeconds: number }
  /** That delay is another now: measured only after Play, or the device changed. */
  | { type: 'latency'; latencySeconds: number };

/** `engine:arrangementLevels` (streamed while the editor meters are on). */
export interface ArrangementLevelsEvent {
  master: { leftDb: number; rightDb: number };
  tracks: Record<string, { peakDb: number; clipped: boolean; leftDb?: number; rightDb?: number }>;
  buses: Record<string, { leftDb: number; rightDb: number; clipped: boolean }>;
  /** S-374b: each scene folder's post-fader meter, by DB scene id (an engine with scene folders). */
  scenes?: Record<string, { leftDb: number; rightDb: number; clipped: boolean }>;
  positionSeconds?: number;
}

/** `engine:arrangementStateChanged` */
export interface ArrangementEngineStateEvent {
  property: 'playing' | 'built' | 'cleared' | 'renderLock';
  value: unknown;
  planId?: string | null;
  reason?: string;
}

/** The Export dialog's context (S-062): where exports go and whether one runs. */
export interface ArrangementExportContext {
  defaultFolder: string;
  /** The running export's job id (the dialog re-attaches to it). */
  runningJobId: string | null;
  /**
   * S-167: the rows the export leaves out because you don't hear them — muted / soloed out in the
   * arranger, in Compose, or both. The Mix is what you hear; they get no stems.
   */
  /** The rows the arranger's own M / S leaves out (S-210: Compose's mute / solo don't apply here). */
  silencedRows?: Array<{ name: string }>;
  /** The rows whose Solo silences the others, and the scenes of which nothing is heard (shared/left-out.ts). */
  soloedRows?: Array<{ name: string }>;
  silentScenes?: Array<{ name: string }>;
  /** Muted in Compose, and exported all the same. */
  heardAnyway?: Array<{ name: string }>;
  /** Web: the export goes to the browser's downloads. There is no folder to choose, and there are no editable stems. */
  download?: true;
  /** S-243: the Name field's prefill — this project's last export name, else "<Project> Bounce". */
  defaultName?: string;
}

/** One side of the master's loudness report (null = not measurable, e.g. silence). */
export interface ArrangementLoudnessSummary {
  lufsI: number | null;
  lra: number | null;
  truePeakDbtp: number | null;
  plrDb: number | null;
}

/** The master of an export, as main reports it and the page shows it: declared here only. */
export interface ArrangementExportMaster {
  preset: string;
  targetLufs: number;
  ceilingDbtp: number;
  input: ArrangementLoudnessSummary;
  output: ArrangementLoudnessSummary & { bitDepth: number; sampleRate: number };
  gainReduction: { peakDb: number | null; meanDb: number | null };
  dither: 'tpdf' | 'none';
  resampled: { fromRate: number; toRate: number; resampler: string } | null;
  warnings: Array<{ code: string; message: string }>;
}

/** An arrangement_export job's result (`job.result.changes`). */
export interface ArrangementExportSummary {
  folder: string;
  files: Array<{
    /** A stem package's files are `stempack-manifest`, `stempack-stem` (24-bit FLAC) and `stempack-mix`; `sasplay` is the song for the player. */
    kind: 'mix' | 'master' | 'stem' | 'editable' | 'stempack-manifest' | 'stempack-stem' | 'stempack-mix' | 'sasplay';
    label: string;
    path: string;
    /** Null for a file that is not audio (the stem package's manifest). */
    bitDepth: number | null;
    sampleRate: number | null;
    peakDbfs: number | null;
  }>;
  lengthSeconds: number | null;
  sampleRate: number;
  master: ArrangementExportMaster | null;
  nullTest: { pass: boolean; residualPeakDbfs: number | null; residualRelativeDb: number | null; thresholdDb: number } | null;
  /** Null: not looked at. */
  monoContent: boolean | null;
  abletonBundle: string | null;
  /** The song for the player, when it was asked for: its size, and the scenes and transitions in it. */
  sasplay?: { path: string; bytes: number; scenes: number; frames: number; transitions: number };
  /** export.json; null when the export has none. */
  metadataPath: string | null;
  /** Absent: not counted. */
  staleStemsRendered?: number;
  warnings: string[];
}

/** `arrangement:clipboard-changed` (S-097): the session clipboard, set by the editor or an agent's tool. */
export interface ArrangementClipboardChangedEvent {
  projectId: string;
  clipboard: ArrangementClipboard | null;
  source: 'editor' | 'agent';
}

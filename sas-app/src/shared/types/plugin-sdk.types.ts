/**
 * Plugin SDK Type Definitions
 *
 * Complete type system for the generator plugin architecture.
 * Plugins implement GeneratorPlugin and interact with the host via PluginHost.
 * All plugin output flows through EngineClient (MIDI or audio clips).
 */

import type { ComponentType, ReactNode } from 'react';
import type { AgentSkillManifest, AgentSkillMetadata, LLMModelRole, PluginAgentSkill } from '@signalsandsorcery/plugin-sdk';

// ============================================================================
// Core Plugin Interface
// ============================================================================

/** What kind of engine content this plugin creates */
export type GeneratorType = 'midi' | 'audio' | 'sample' | 'hybrid';

/**
 * Drum-kit configuration for `host.setTrackDrumKit`. Prototype shape carries
 * a single sample; future multi-slot kits will extend this with a `notes`
 * map (`Record<midiNote, samplePath>`) for GM-style drum maps.
 */
export interface DrumKit {
  /** Absolute path to the sample (WAV, AIFF, FLAC). Triggered on every note-on. */
  samplePath: string;
  /**
   * Set true when REPLAYING an already-persisted sample (e.g. re-arming the
   * sampler on scene/project load), as opposed to a user changing the kit.
   * A restore only re-arms the engine sampler: it must not count as a sound
   * edit (a frozen track stays frozen) and skips re-persisting state that is
   * already on disk.
   */
  restore?: boolean;
}

/**
 * One key-mapped sample zone in a pitched, polyphonic instrument.
 * Used by `host.setTrackInstrumentSampler`.
 *
 * Zones in an InstrumentSampler MUST be disjoint and ordered low to
 * high by rootKey — the engine rejects overlap because the legacy engine would
 * otherwise double-trigger every matching sound on each note-on.
 */
export interface InstrumentZone {
  /** Absolute path to the zone's sample (WAV, FLAC, AIFF). */
  samplePath: string;
  /** MIDI note this sample sounds at unshifted (0-127). */
  rootKey: number;
  /** Inclusive low end of the key range that triggers this zone (0-127). */
  minKey: number;
  /** Inclusive high end of the key range that triggers this zone (0-127). */
  maxKey: number;
  /**
   * If true, the sampler plays the sample for the duration the note is
   * held and stops on note-off (good for sustaining pads, organs, etc.,
   * whose source has been pre-trimmed to a steady-state region).
   * If false, the sampler plays the sample through to its end ignoring
   * note-off (good for plucks, mallets, percussion).
   */
  openEnded: boolean;
}

/**
 * Pitched instrument configuration for `host.setTrackInstrumentSampler`.
 * Parallel to `DrumKit` but multi-zone and pitch-aware. A manifest
 * authored by the pitched-sample pipeline reduces to one of these.
 *
 * NOTE: This is distinct from `host.setTrackInstrument(trackId, pluginId)`
 * which loads a VST3/AU synth plugin. `setTrackInstrumentSampler` loads
 * the built-in legacy-engine sampler with N pre-rendered zones.
 */
export interface InstrumentSampler {
  /** Display name (e.g. "Bright Warm Pluck"). Used for diagnostics. */
  name: string;
  /** Disjoint zones, ordered low->high by rootKey. At least one required. */
  zones: ReadonlyArray<InstrumentZone>;
  /**
   * Set true when REPLAYING an already-persisted sound (e.g. re-arming the
   * sampler on scene/project load), as opposed to a user changing the
   * instrument. A restore only re-arms the engine sampler: it must not count
   * as a sound edit (a frozen track stays frozen) and skips re-persisting
   * state that is already on disk. Mirrors `DrumKit.restore`.
   */
  restore?: boolean;
}

/** Options for `host.listAudioFiles`. */
export interface ListAudioFilesOptions {
  /**
   * File extensions to include (dot-prefixed, lowercase). Defaults to
   * `['.wav']`. Other audio formats (`.aif`, `.flac`, `.mp3`) are passed
   * through verbatim; the host does not transcode.
   */
  extensions?: string[];
  /** Walk subdirectories. Defaults to `false`. */
  recursive?: boolean;
}

/** Options for `host.scanInstrumentLibrary`. @since SDK 3.21.0 */
/** The engine's code for a state the plugin ignored (`host.awaitStateApplied`). @since SDK 3.22.0 */
export const STATE_NOT_APPLIED = 'STATE_NOT_APPLIED' as const;

/** Options for `host.awaitStateApplied`. @since SDK 3.22.0 */
export interface AwaitStateAppliedOptions {
  /** The plugin slot written. Default: the track's instrument (the slot a sound broadcast writes). */
  pluginIndex?: number;
  /**
   * Give up after this long with `timeout`. Default 45 000 ms. The engine decides ~20 s after
   * the write, but in a serial broadcast each write waits for the ones before it (~0.55 s per
   * 2 MB Kontakt part), so the last part of a 15-voice ensemble is judged at ~28 s.
   */
  timeoutMs?: number;
}

/** `host.awaitStateApplied`'s verdict. @since SDK 3.22.0 */
export type StateApplyVerdict =
  | { status: 'verified' }
  | {
      status: 'not_applied';
      errorCode: typeof STATE_NOT_APPLIED;
      /** Size of the state the host gave the plugin. */
      appliedBytes?: number;
      /** Size the plugin itself reported at the last re-read. */
      liveBytes?: number;
    }
  | { status: 'timeout' }
  | { status: 'unsupported' };

export interface ScanInstrumentLibraryOptions {
  /**
   * Drop the host's cached scan of this root and walk it again (e.g. after a
   * re-install at the same pack version). Defaults to `false`.
   */
  refresh?: boolean;
}

/**
 * One zone of an instrument manifest, as the manifest spells it (snake_case,
 * `sample` relative to the manifest's folder). @since SDK 3.21.0
 */
export interface InstrumentManifestZone {
  sample: string;
  root_midi: number;
  min_midi: number;
  max_midi: number;
}

/**
 * The fields of a pitched-instrument `manifest.json` that the instrument
 * plugin uses, trimmed by the host (about 910 B per manifest instead of
 * ~3.1 KB on disk). The host trims but does NOT validate: a manifest that
 * parses can still carry another `schema_version` or no zones, so callers
 * keep their own validation. @since SDK 3.21.0
 */
export interface InstrumentManifestFields {
  schema_version: number;
  instrument_id: string;
  category_display?: string;
  open_ended?: boolean;
  prompt: string;
  zones: InstrumentManifestZone[];
}

/**
 * A flat instrument: a `<category>/<file>.wav|.flac` sample directly under a
 * category. @since SDK 3.21.0
 */
export interface InstrumentLibraryFlatEntry {
  categoryId: string;
  /** The sample's file name, extension included. */
  filename: string;
  /** The sibling `<name>.txt` prompt's contents as read (callers trim); null: none or unreadable. */
  prompt: string | null;
}

/**
 * A manifest folder: `<category>/<subdir>/manifest.json`. @since SDK 3.21.0
 */
export interface InstrumentLibraryFolderEntry {
  categoryId: string;
  subdir: string;
  /** The trimmed manifest; null when `manifest.json` is missing, unreadable or invalid JSON. */
  manifest: InstrumentManifestFields | null;
  /** Why `manifest` is null (for the caller's log). One bad folder never fails the scan. */
  error?: string;
}

/**
 * The host's scan of an instrument pack root (`host.scanInstrumentLibrary`):
 * exactly what a `listAudioFiles(root, { recursive: true, extensions:
 * ['.wav', '.flac'] })` walk plus one `readTextFile` per flat prompt and per
 * manifest would read, classified the same way:
 * - paths relative to `root`; fewer than 2 segments are ignored;
 * - any `_`-prefixed segment is skipped (e.g. `_failures/`);
 * - 2 segments → `flat`; 3 or more → a `<category>/<subdir>` entry in `folders`.
 * @since SDK 3.21.0
 */
export interface InstrumentLibraryScan {
  root: string;
  /** `_pack-version.json`'s version ('' when the root has none). */
  version: string;
  flat: InstrumentLibraryFlatEntry[];
  folders: InstrumentLibraryFolderEntry[];
}

/**
 * Exact media properties of one audio file on disk, as reported by
 * `host.getAudioFileInfo`.
 * @since SDK 2.65.0
 */
export interface PluginAudioFileInfo {
  /** Exact duration in seconds (from the decoded stream, not the header). */
  durationSeconds: number;
  /** Sample rate in Hz. */
  sampleRate: number;
  /** Channel count (1 = mono, 2 = stereo). */
  channels: number;
}

/** Describes an available instrument plugin (VST3/AU synth) on the system. */
export interface InstrumentDescriptor {
  /** Stable plugin identifier for loading (VST3 TUID or AU component ID) */
  pluginId: string;
  /** Display name */
  name: string;
  /** Plugin manufacturer */
  manufacturer: string;
  /** Plugin format */
  type: 'vst3' | 'au' | 'vst' | 'internal';
  /** Plugin category (from scan) */
  category: string;
  /** Plugin version string (from scan; empty/undefined if unknown) */
  version?: string;
  /** Whether this plugin is currently installed/available */
  missing?: boolean;
  /** What a track plays when no instrument is chosen for it. When no instrument says so, that is Surge XT. */
  isDefault?: boolean;
  /** Runtime execution format on Web hosts (`'wasm'` | `'web-audio'`); external desktop plugins omit or use native formats. */
  format?: string;
}

/**
 * One FX plugin in a panel bus's chain, as shown to the panel UI. The
 * engine's Volume & Pan master section and level meter are filtered OUT —
 * they are the strip's fader/meter, not user FX chips.
 * @since SDK 2.34.0
 */
export interface PanelBusFxEntry {
  /**
   * ENGINE chain index — pass this back to remove/bypass/editor calls.
   * Not necessarily contiguous from 0: hidden master-section plugins share
   * the same chain.
   */
  index: number;
  /** Scanned plugin id (the picker's `InstrumentDescriptor.pluginId`). */
  pluginId: string;
  /** Display name. */
  name: string;
  /** False when bypassed. */
  enabled: boolean;
}

/**
 * A panel's mix-bus state for one scene (docs/panel-bus.md §9).
 * @since SDK 2.34.0
 */
export interface PanelBusState {
  /** False = the panel has no bus in this scene (flat routing). */
  engaged: boolean;
  /** Master fader in dB (0 = unity). */
  volume: number;
  muted: boolean;
  soloed: boolean;
  /** User FX chain, top-to-bottom (master section excluded). */
  fx: PanelBusFxEntry[];
}


/**
 * One third-party (VST3/AU) FX insert on a TRACK's plugin chain, as shown to
 * the panel UI. The track's instrument, the built-in FX-toggle plugins
 * (reverb/delay/eq/…) and the Volume & Pan master section are filtered OUT —
 * this list is only the user's external inserts. Same shape as
 * `PanelBusFxEntry` by design: the drawer and the bus strip share UI idioms.
 * @since SDK 2.39.0
 */
/** One plugin a freeze depends on (missing-deps reporting). @since SDK 2.46.0 */
export interface FreezeDep {
  /** Stable scan identity when known; null on legacy external-FX entries. */
  identifier: string | null;
  name: string;
  kind: 'instrument' | 'fx';
}

/** A track's freeze state — the drawer Freeze tab's model. @since SDK 2.46.0 */
export interface TrackFreezeState {
  frozen: boolean;
  /** Only meaningful when frozen: sound inputs changed since the stem rendered. */
  stale: boolean;
  /**
   * Which inputs changed. The new engine: 'midi' | 'chain' | 'role', and for the timing 'tempo' | 'length' | 'meter' |
   * 'rate', or 'timing' for a freeze that does not say which of those four moved (every freeze before 2026-12-22).
   * The previous engine: 'midi' | 'preset' | 'instrument' | 'external-fx' | 'role'.
   */
  staleReasons: string[];
  /** PROVEN-missing plugins (blocks unfreeze; never populated on rumor). */
  missingDeps: FreezeDep[];
  /** Every plugin the active freeze recorded (empty when live). */
  deps: FreezeDep[];
  freezeId?: string;
  frozenAt?: string;
  wavPath?: string;
  /** A fresh inactive freeze exists — re-freezing is instant. */
  latentFreshFreeze: boolean;
  /**
   * False when this track can NEVER be frozen however it is edited — today
   * only tracks in a transition scene (their live volume-automation fades
   * would bake into the stem and then apply twice). The row's ❄ toggle hides
   * rather than offering a button that is certain to fail. @since SDK 3.3.0
   */
  freezable?: boolean;
}

export interface TrackExternalFxEntry {
  /**
   * ENGINE chain index — pass this back to remove/bypass/editor calls.
   * Not contiguous from 0: the instrument and built-in FX share the chain.
   */
  index: number;
  /** Scanned plugin id (the picker's `InstrumentDescriptor.pluginId`). */
  pluginId: string;
  /** Display name. */
  name: string;
  /** False when bypassed. */
  enabled: boolean;
}

/**
 * Outcome of copying a source track's FX chain onto another track
 * (`copyTrackFxFrom`). Partial success is normal — a third-party plugin
 * missing from this machine lands in `externalMissing` while everything else
 * still copies. @since SDK 2.41.0
 */
export interface TrackFxCopyResult {
  /**
   * Always empty since SDK 3.0.0 (built-in FX were removed from the product);
   * retained for wire-shape compatibility.
   */
  builtIn: string[];
  /** External inserts successfully rebuilt on the dest. */
  externalCopied: number;
  /** External plugin names that failed to load (missing from this machine). */
  externalMissing: string[];
}

/**
 * Stereo peak levels of a panel bus's OUTPUT (post-FX, post-fader). dBFS,
 * floored at -120 ("no signal"). Drives the strip's stereo meter.
 * @since SDK 2.38.0
 */
export interface PanelBusLevels {
  leftDb: number;
  rightDb: number;
  /** Latched overload since the last read. */
  clipped: boolean;
}

/**
 * One scene's bus levels in an `onPanelBusLevels` update — the engine-pushed
 * replacement for polling `getPanelBusLevels` (~15 Hz, change-suppressed;
 * no update means "unchanged", an update missing your scene means that bus
 * is gone/unrealized — floor the meter). @since SDK 2.70.0
 */
export interface PanelBusLevelsUpdate extends PanelBusLevels {
  sceneId: string;
}

/**
 * The panel bus's sidechain (kick→bass ducking) state — the "Duck" control's
 * model. The duck envelope is derived from the scene's kick MIDI onsets
 * (mute-independent, auto-follows new/regenerated kicks); the user's only
 * inputs are `amount` and `presetId`. @since SDK 2.52.0
 */
/**
 * How long one duck dip lasts, as a musical division — the tempo-synced
 * "length" knob every trigger-shaper ships. 'preset' keeps the preset
 * curve's own hold+release span; the rest rescale it to fit, and 'bar'
 * follows the scene's meter. @since SDK 3.2.0
 */
export type PanelBusDuckLength = 'preset' | '1/8' | '1/4' | '1/2' | 'bar';

export interface PanelBusSidechainState {
  /** True once the user has touched the control (config persisted). */
  engaged: boolean;
  /** 0..1, 0 = off. */
  amount: number;
  presetId: 'subtle' | 'classic' | 'hard';
  /** Onset source: real kick MIDI (default), or a synthetic ghost grid for
   *  kick-free pumping. @since SDK 2.54.0 */
  source: 'kicks' | 'four-floor' | 'eighths';
  /** How long each dip lasts, as a musical division. 'preset' keeps the
   *  preset curve's own span. Absent on pre-3.2.0 hosts — read it as
   *  'preset'. @since SDK 3.2.0 */
  length?: PanelBusDuckLength;
  /** Trigger tracks found in the scene (the "no kicks" hint when 0 and
   *  source is 'kicks'). */
  kickTrackCount: number;
  /** Distinct kick onsets driving the pump. */
  kickOnsetCount: number;
}

/**
 * The panel bus's motion (tempo-locked filter wobble/sweep) state — the
 * "Motion" control's model. The motion envelope is rendered per-sample in
 * the engine against the scene's tempo/meter (identical live and in
 * bounces); the scene's bar length and loop span are derived host-side and
 * re-push automatically when scene bars or meter change. @since SDK 2.54.0
 */
export interface PanelBusMotionState {
  /** True once the user has touched the control (config persisted). */
  engaged: boolean;
  /** 0..1 motion depth, 0 = off. */
  amount: number;
  /** 'filter' drives the cutoff; 'amp' drives GAIN (trance gate / level
   *  ride, no filter in circuit); 'pan' swings a balance-law pan (auto-pan —
   *  unity at center, far side attenuates; 'pan' @since SDK 2.55.0).
   *  @since SDK 2.54.0 */
  target: 'filter' | 'amp' | 'pan';
  mode: 'lfo' | 'sweep';
  filter: 'lp' | 'hp' | 'bp';
  /** LFO waveform — every shape starts OPEN at the cycle boundary, except
   *  'random': a sample-and-hold level per cycle, hashed from the cycle index
   *  (deterministic — repeats with the loop; @since SDK 2.55.0). */
  shape: 'sine' | 'triangle' | 'saw' | 'square' | 'random';
  /** LFO period in quarter-notes (1 = 1/4-note wobble, 0.5 = 1/8, 1/3 = 1/8T). */
  rateQn: number;
  /** Per-bar periods (qn); empty = single rateQn. Phase restarts each bar. */
  patternQn: number[];
  /** Cycle phase offset, fraction of a cycle. */
  phase01: number;
  /** LFO fully-open cutoff (Hz). */
  baseHz: number;
  /** LFO octave span below baseHz at amount = 1. */
  depthOct: number;
  /** 0..1 -> filter Q 0.707..~8. */
  resonance01: number;
  sweepFromHz: number;
  sweepToHz: number;
  sweepCurve: 'lin' | 'exp';
}

/** Partial update for setPanelBusMotion — merge semantics, so a debounced
 *  amount slider can send `{ amount }` alone. @since SDK 2.54.0 */
export type PanelBusMotionUpdate = Partial<Omit<PanelBusMotionState, 'engaged'>>;

// ============================================================================
// Animate — cross-track animation surface (since SDK 2.64.0)
// ============================================================================

/**
 * The animation menu vocabulary. This union is the WIRE vocabulary — it is a
 * superset of what any given host can compile; the host rejects types whose
 * mechanism hasn't shipped yet with `VALIDATION_ERROR` naming the type, so a
 * newer panel degrades legibly on an older host. @since SDK 2.64.0
 */
export type AnimationType =
  // Cyclic — tempo-synced LFO-style, loops with the scene
  | 'pumper'
  | 'autopan'
  | 'tremolo'
  | 'trance-gate'
  // Phrase — one arc over the scene loop
  | 'fade-in'
  | 'fade-out'
  | 'dj-filter'
  | 'riser'
  | 'reverb-tail'
  | 'delay-throw'
  | 'washout'
  // Reactive — driven by "listen" sources
  | 'duck'
  | 'sidechain-filter'
  | 'keyed-gate'
  | 'gap-filler'
  // Lab — experimental (deterministic, but wilder defaults)
  | 'stutter'
  | 'drunk-walk'
  | 'breathe';

/**
 * How a reactive animation derives its trigger envelope from its sources.
 * All derivations are deterministic (render-parity-safe): MIDI onsets and
 * ghost grids read the DB; the audio derivations analyze a cached offline
 * render of the source stem — never live audio. @since SDK 2.64.0
 */
export type AnimationListenDerive =
  | 'midi-onsets'
  | 'ghost-four-floor'
  | 'ghost-eighths'
  | 'audio-onsets'
  | 'audio-envelope';

/**
 * Per-animation parameters. Only `amount` is universal; which optional
 * fields apply is defined per {@link AnimationType} (unknown fields for a
 * type are rejected by the host). All musical quantities are quarter-note
 * or bar denominated — never seconds. @since SDK 2.64.0
 */
export interface AnimationParams {
  /** 0..1 depth; 0 = idle (config survives, mechanism idles). */
  amount: number;
  /** Cycle period in quarter-notes (cyclic types). */
  rateQn?: number;
  /** Per-bar periods (qn); empty/absent = single rateQn. */
  patternQn?: number[];
  /** LFO waveform (cyclic types). 'random' is deterministic per-cycle S&H. */
  shape?: 'sine' | 'triangle' | 'saw' | 'square' | 'random';
  /** Filter topology for filter-target types. */
  filter?: 'lp' | 'hp' | 'bp';
  /** Octave span below baseHz at amount = 1 (filter types). */
  depthOct?: number;
  /** Fully-open cutoff (Hz) for filter types. */
  baseHz?: number;
  /** 0..1 -> filter Q 0.707..~8. */
  resonance01?: number;
  /** Phrase types: arc length in bars (of the scene's meter). */
  lengthBars?: number;
  /** Phrase types: which end of the loop the arc anchors to. */
  anchor?: 'loop-start' | 'loop-end';
  /** Named curve preset (e.g. duck 'subtle' | 'classic' | 'hard'). */
  presetId?: string;
  /** Multi-target cyclic types: offset each target's phase for movement. */
  phaseSpread?: boolean;
}

/** Reactive-animation trigger sources. @since SDK 2.64.0 */
export interface AnimationListen {
  /** Source track DB ids (`SceneTrackSummary.dbId`). Never names. */
  sources: string[];
  derive: AnimationListenDerive;
}

/**
 * One animation: a type + target tracks + params (+ listen sources for
 * reactive types). Targets/sources are track DB ids — stable across engine
 * reloads, resolved and re-validated host-side on every push. The spec is
 * the persisted user intent; everything derivable (onsets, loop shape,
 * engine ids) is re-derived on every push and never stored.
 * @since SDK 2.64.0
 */
export interface AnimationSpec {
  /** Stable identity (uuid) — upsert key and arbitration handle. */
  id: string;
  type: AnimationType;
  enabled: boolean;
  /** Target track DB ids. */
  targets: string[];
  params: AnimationParams;
  /** Required for reactive types, rejected otherwise. */
  listen?: AnimationListen;
}

/** A resolved track reference in the animate census. @since SDK 2.64.0 */
export interface AnimateTrackRef {
  dbId: string;
  /** Display name at read time (display only — never an identity). */
  name: string;
  /** True when the dbId no longer resolves in the scene (stale target). */
  missing: boolean;
}

/** One animation + its host-derived census. @since SDK 2.64.0 */
export interface AnimationInfo {
  spec: AnimationSpec;
  /** Resolved targets, order matching `spec.targets`. */
  targets: AnimateTrackRef[];
  /** Resolved listen sources, order matching `spec.listen.sources`. */
  sources: AnimateTrackRef[];
  /** Reactive types: trigger onsets derived at the last push. */
  onsetCount?: number;
}

/** The animate surface's full per-scene state. @since SDK 2.64.0 */
export interface AnimateState {
  animations: AnimationInfo[];
}

/** Every generator plugin must implement this interface. */
export interface GeneratorPlugin {
  /** Unique ID, npm-style scope: '@signalsandsorcery/synth-generator', '@user/my-plugin' */
  readonly id: string;
  /** Human-readable name shown in accordion header */
  readonly displayName: string;
  /** Semver version string */
  readonly version: string;
  /** Short description for settings/marketplace */
  readonly description: string;
  /** 24x24 icon — data URL, relative path from plugin dir, or undefined */
  readonly icon?: string;
  /** What kind of engine content this plugin creates */
  readonly generatorType: GeneratorType;
  /** Minimum host SDK version this plugin requires */
  readonly minHostVersion?: string;
  /**
   * If true, tracks this plugin owns cannot produce sound without the plugin
   * loaded at runtime (e.g. live audio generators that don't bake to disk).
   * On project open, if the plugin is missing, the host auto-mutes its tracks
   * and surfaces a "requires plugin" badge rather than playing silence.
   * Default: false — content is assumed to be baked (audio clips, MIDI, samples).
   */
  readonly requiresRuntime?: boolean;

  /**
   * Called once when plugin is loaded. Receives the PluginHost API.
   * If this throws, plugin is marked as failed and not rendered.
   */
  activate(host: PluginHost): Promise<void>;

  /**
   * Called when plugin is being unloaded (disable, uninstall, app quit).
   * Must complete within 5 seconds or host force-kills.
   */
  deactivate(): Promise<void>;

  /**
   * Return the React component rendered inside the accordion section.
   * Component receives PluginUIProps from the host.
   */
  getUIComponent(): ComponentType<PluginUIProps>;

  /**
   * Return JSON Schema for plugin-specific settings.
   * Host auto-renders a settings form. Return null if no settings.
   */
  getSettingsSchema(): PluginSettingsSchema | null;

  /**
   * Optional: Called when the active scene changes.
   */
  onSceneChanged?(sceneId: string | null): Promise<void>;

  /**
   * Optional: Called when the generation context changes
   * (chords updated, tracks added/removed, BPM changed).
   */
  onContextChanged?(context: MusicalContext): void;

  /**
   * Optional: Declare LLM-callable skills this plugin provides.
   * Skills are registered as namespaced tools (plugin:<pluginId>:<skillId>)
   * and become available to AI agents for orchestration.
   */
  getSkills?(): PluginSkill[];

  /** Know-how for agents that this plugin brings (SDK 3.20.0): listed and loaded beside the built-in skills. */
  getAgentSkills?(): PluginAgentSkill[];
}

// ============================================================================
// Plugin Skills (AI Harness)
// ============================================================================

/** An LLM-callable action declared by a plugin */
export interface PluginSkill {
  /** Unique skill ID within this plugin (e.g., 'generate_bassline') */
  id: string;
  /** Human-readable description for LLM tool selection */
  description: string;
  /** JSON Schema for the skill's input parameters */
  inputSchema: PluginSkillInputSchema;
  /** Whether this skill only reads state (no mutations) */
  isReadOnly?: boolean;
}

/** JSON Schema for skill input parameters */
export interface PluginSkillInputSchema {
  type: 'object';
  properties?: Record<string, unknown>;
  required?: string[];
}

// ============================================================================
// Plugin UI Props
// ============================================================================

/** Props passed to every plugin's React component by the host */
export interface PluginUIProps {
  /** The scoped PluginHost API instance for this plugin */
  host: PluginHost;
  /** Currently active scene ID (null if none selected) */
  activeSceneId: string | null;
  /** Whether the user is authenticated (for LLM access) */
  isAuthenticated: boolean;
  /** Whether all systems are connected (engine, gateway) */
  isConnected: boolean;
  /** Which workstation deck this is rendered in */
  deckId?: 'left' | 'right';
  /** Plugin calls this to set/clear header buttons. Pass null to clear. */
  onHeaderContent?: (content: ReactNode | null) => void;
  /** Plugin calls this to show/hide the loading spinner in the header. */
  onLoading?: (loading: boolean) => void;
  /** Scene-level context: contract state, chords, BPM, etc. Null if no scene. */
  sceneContext?: PluginSceneContext | null;
  /** Callback to open the scene selector (Scenes accordion section). */
  onSelectScene?: (() => void) | null;
  /** Callback to open the contract/chords section (for "First, create a chord progression" CTA). */
  onOpenContract?: (() => void) | null;
  /** Callback to expand this plugin's own accordion section. */
  onExpandSelf?: (() => void) | null;
  /**
   * Whether the host's accordion section for this plugin is currently expanded.
   * Plugin UIs can watch transitions to take focus, refresh data, etc. The host
   * keeps the plugin mounted across collapse/expand to preserve state, so this
   * prop (not mount/unmount) is the signal that the user is actively viewing.
   */
  isExpanded?: boolean;
}

// ============================================================================
// PluginHost API
// ============================================================================

/**
 * Canonical display metadata for a distributable sample pack, sourced from the
 * HOST's pack registry (the same source it uses to download + version-check the
 * bundle). Returned by `host.getSamplePackInfo` so a plugin's download CTA can
 * show the live name / description / size instead of a hardcoded copy that
 * drifts when a new pack version ships. Structurally compatible with
 * `SamplePackCardInfo` (the CTA card prop).
 *
 * @since SDK 2.12.0
 */
export interface SamplePackPublicInfo {
  /** Stable pack identifier, e.g. `'sas-instrument-pack'`. */
  packId: string;
  /** Human-readable pack name for the CTA headline. */
  displayName: string;
  /** One-line description of the pack's contents. */
  description: string;
  /** Size in bytes of the default download variant. */
  sizeBytes: number;
  /** Bytes on disk once installed (default/complete variant), when known. @since SDK 2.49.0 */
  installedSizeBytes?: number;
  /**
   * Published size variants for the CTA to offer. `large` mirrors the
   * top-level sizes; `small` (the compact sampled subset) is present only
   * when actually published. @since SDK 2.49.0
   */
  variants?: {
    small?: { sizeBytes: number; installedSizeBytes?: number };
    large?: { sizeBytes: number; installedSizeBytes?: number };
  };
}

/** Scoped API surface that plugins interact with. Plugins NEVER get direct EngineClient access. */
export interface PluginHost {
  // --- Track Management (ownership-scoped) ---

  /** Create a new track in the active scene. Host enforces ownership and scene routing. */
  createTrack(options: CreateTrackOptions): Promise<PluginTrackHandle>;

  /** Delete a track previously created by THIS plugin. */
  deleteTrack(trackId: string): Promise<void>;

  /** Get all tracks this plugin owns in the active scene. */
  getPluginTracks(): Promise<PluginTrackHandle[]>;

  /** Adopt unowned tracks in the active scene matching this plugin's generator type. */
  adoptSceneTracks(): Promise<PluginTrackHandle[]>;

  /** Get info about a specific owned track. */
  getTrackInfo(trackId: string): Promise<PluginTrackInfo>;

  /** Whether a panel says so when a part it has just made is muted. Optional: the page of a newcomer needs it (Web). */
  readonly tellsMutedPart?: boolean;

  /** Whether Create waits in every panel while one of them makes something (Web). Optional: without it panels create side by side. */
  readonly oneCreationAtATime?: boolean;

  /**
   * The same host for the scene that is active now, also after the musician has gone to another one: what is made for a
   * scene goes into that scene. Optional: without it every call is for the scene that is active then.
   */
  inThisScene?(): PluginHost;

  /** Set track mute state. Only works on owned tracks. */
  setTrackMute(trackId: string, muted: boolean): Promise<void>;

  /** Set track volume (linear 0.0 - 1.0). Only works on owned tracks. */
  setTrackVolume(trackId: string, volume: number): Promise<void>;
  /**
   * This host, with every write through the returned object in one Undo step: for an edit that writes through several
   * methods, or a moment after the change (a debounced slider). Call it in the change handler and keep the result
   * for the write. For all values of one press of a slider it names the same step, however long the press lasts;
   * otherwise each call names a new one. Optional: without it, write through the host itself.
   */
  asOneUndoStep?(): PluginHost;
  /** Notes an edit the panel stores a moment later, for a page that is gone before then. Web only. */
  noteEdit?(method: string, args: unknown[]): () => void;

  /**
   * Set/replace a time-based volume automation curve (a fade envelope) on a track,
   * or clear it with an empty array. Points are {time: seconds, db}; linear between
   * points. Used by crossfade tracks to fade origin↔target across the looped
   * transition. Optional — callers MUST null-check. @since SDK 2.25.0
   */
  setTrackVolumeAutomation?(trackId: string, points: Array<{ time: number; db: number }>): Promise<void>;

  /** Set track pan (-1.0 left to 1.0 right). Only works on owned tracks. */
  setTrackPan(trackId: string, pan: number): Promise<void>;

  /** Set track solo state. Only works on owned tracks. */
  setTrackSolo(trackId: string, solo: boolean): Promise<void>;

  /** Whether ANY track in the project is currently soloed (across all panels).
   *  Lets a panel dim its non-soloed rows (the engine silences them via the
   *  effective-mute model). Read-only; not ownership-scoped. */
  isAnySoloActive(): Promise<boolean>;

  /** Rename a track. Only works on owned tracks. */
  setTrackName(trackId: string, name: string): Promise<void>;

  /**
   * Persist a track's musical role to the `tracks.role` column. Call this
   * after an LLM generation classifies the track (e.g. `'bass'`, `'lead'`,
   * `'pad'`, `'fx'`, `'kicks'`) so downstream features — especially the v1
   * transition generator's layer classifier — can see the role.
   *
   * Canonical values understood by the transition classifier include
   * `bass`, `drums`, `lead`, `chords`, `pad`, `arp`, `fx`, `kicks`,
   * `snares`, `hats`, `clap`, `perc`, `riser`, `impact`. Anything else is
   * stored verbatim but won't match the neutral-role set.
   *
   * Only works on owned tracks.
   */
  setTrackRole(trackId: string, role: string): Promise<void>;

  /**
   * Shuffle preset: keep MIDI, apply a random preset from the same category.
   * Only works on owned tracks.
   *
   * `excludeNames` (since SDK 1.5.0) — preset names to filter out of the
   * random pool. The current preset is always excluded; pass additional
   * names to implement a "no repeat until full cycle" pattern (panel
   * accumulates the history and resets when shuffle throws "no presets
   * available", then retries with the empty list).
   *
   * `options.description` (since SDK 2.44.0) — the user's sound description
   * for semantic (vector-proximity) retrieval against the local patch index.
   * Pass the live prompt from panel state; when omitted the host falls back
   * to the prompt stored in scene plugin_data, then tracks.prompt, and with
   * no description at all uses the legacy random-within-category pick.
   */
  shufflePreset(trackId: string, excludeNames?: readonly string[], options?: ShufflePresetOptions): Promise<ShufflePresetResult>;

  /**
   * Pre-embed several `shufflePreset` descriptions in ONE network round-trip
   * (since SDK 2.56.0).
   *
   * Multi-voice panels that give each voice its own `options.description`
   * otherwise pay a separate embed per voice, serialized behind the
   * per-plugin lock. Call this once with every description you are about to
   * shuffle with, then shuffle as usual — the per-voice calls hit a warm
   * cache. Panels that reuse ONE description across voices need not call it.
   *
   * Best-effort and never throws: on failure each shuffle just embeds its own
   * description as before. Descriptions beyond the gateway's 16-text cap are
   * ignored (they simply stay cold).
   */
  prewarmPresetDescriptions?(descriptions: readonly string[]): Promise<void>;

  /** Duplicate track: copy MIDI + role to a new track with a different preset. Only works on owned tracks. */
  duplicateTrack(trackId: string): Promise<PluginTrackHandle>;

  /**
   * Persist this plugin's track row order for the active scene. Pass the stable
   * track dbIds ({@link PluginTrackHandle.dbId}) in the desired top-to-bottom
   * order. Reload-safe ({@link getPluginTracks} returns tracks in this order);
   * per-panel and decoupled from the engine-synced global track order. Tracks
   * omitted from the list keep their natural order at the end.
   *
   * @since SDK 2.16.0
   */
  reorderTracks(orderedTrackIds: readonly string[]): Promise<void>;

  /**
   * Group owned tracks of the active scene as ALTERNATIVES: n interchangeable
   * variants of one part (e.g. two Lead presets) that must never play
   * simultaneously. During loop-a playback the host rotates the group
   * round-robin — one member per loop cycle — and the arranger receives the
   * grouping to stagger members across the arrangement for variety.
   *
   * Pass ≥2 members. Each member is an engine track id
   * ({@link PluginTrackHandle.id}) — a 1-track alternative — or an ARRAY of
   * engine track ids forming a UNIT: tracks that sound TOGETHER as one
   * alternative (the kick + tom layers of one drum fill; every track in a
   * unit gets the same `altGroupOrder`, and rotation steps between distinct
   * orders). When no input is grouped yet, a fresh group is created in the
   * given order (needs ≥2 units). When the inputs include members of exactly
   * ONE existing group, all-new units join that group (appended to its
   * order) and a unit mixing new tracks with existing members of one order
   * GROWS that unit. Inputs spanning two existing groups, a unit spanning
   * two orders, or a track appearing in two units are rejected with
   * VALIDATION_ERROR.
   *
   * v1 scope: all members must belong to this plugin (same-panel groups).
   * Membership lands on the track rows (`altGroupId`/`altGroupOrder` on
   * {@link PluginTrackHandle}) — refresh via {@link getPluginTracks}.
   * @since SDK 2.66.0 (flat form) / 3.10.0 (unit form)
   */
  groupTrackAlternatives?(members: ReadonlyArray<string | readonly string[]>): Promise<void>;

  /**
   * Remove one owned track from its alt group — or, with `{ unit: true }`,
   * the track's WHOLE unit (every member sharing its `altGroupOrder`; how a
   * drum fill leaves the rotation as one piece; SDK 3.10.0). If a single
   * distinct order remains afterwards the group dissolves (one unit is not a
   * group — nothing rotates). No-op when the track is not grouped.
   * @since SDK 2.66.0
   */
  removeTrackAlternative?(trackId: string, options?: { unit?: boolean }): Promise<void>;

  /**
   * Pin/unpin an alt group: while pinned, round-robin rotation holds the
   * currently-active member while the full mix keeps playing (unlike solo,
   * which both pauses rotation AND isolates what you hear). Transient
   * playback state — resets on app restart; does not affect renders (loop-b
   * bakes always capture the lowest-order non-muted member).
   * @since SDK 2.66.0
   */
  setAltGroupPinned?(groupId: string, pinned: boolean): Promise<void>;

  /**
   * Pin states for the active scene's alt groups (groupId → pinned). Groups
   * that were never pinned are absent.
   * @since SDK 2.66.0
   */
  getAltGroupPinStates?(): Promise<Record<string, boolean>>;

  /**
   * Return the canonical list of valid role tokens that the host's
   * classifier and UI understand. Plugins should use this list when
   * building LLM prompts or validating role values before calling
   * {@link setTrackRole}.
   *
   * The assistant owns the canonical taxonomy — plugins MUST NOT ship
   * their own hardcoded list, which would drift from the host. Pair with
   * {@link setTrackRole} to persist a classified role.
   *
   * @since SDK 2.0.0
   */
  getValidRoles(): readonly string[];

  // --- FX Operations (ownership-scoped) ---
  // Built-in legacy-engine FX (the category toggle/preset/dry-wet surface) were
  // REMOVED in SDK 3.0.0 — the product is 3rd-party-FX-only. Per-track FX go
  // through the external-FX surface (getTrackExternalFx & friends) below.

  /**
   * Apply a host-managed FX preset by INTENT rather than by category — the
   * only surviving use of engine built-ins, kept internal to the host. The
   * intent set is closed; panels cannot reach arbitrary built-in FX through
   * it. Today: 'safety-limiter' arms a brickwall limiter (used by coupled
   * sound-design panels whose patches can scream).
   *
   * Optional — panels MUST feature-gate on
   * `typeof host.applyManagedFxPreset === 'function'`.
   * @since SDK 3.0.0
   */
  applyManagedFxPreset?(trackId: string, intent: ManagedFxIntent): Promise<void>;

  // --- Real-time Track State ---

  /** Subscribe to real-time track state changes (mute, solo, volume, pan). Returns unsubscribe fn. */
  onTrackStateChange(listener: TrackStateChangeListener): UnsubscribeFn;

  // --- MIDI Operations ---

  /** Write MIDI notes to a track this plugin owns. Replaces existing MIDI. */
  writeMidiClip(trackId: string, clip: MidiClipData): Promise<MidiWriteResult>;

  /** Clear all MIDI from a track this plugin owns. */
  clearMidi(trackId: string): Promise<void>;

  /**
   * Export all tracks owned by this plugin in the active scene as a ZIP bundle
   * of Standard MIDI Files (one .mid per track, named after each track with
   * collision-avoidance suffixes). Prompts the user for a save location.
   *
   * Tracks with no MIDI data are skipped. Returns the path written, or
   * `{ canceled: true }` if the user dismissed the save dialog.
   *
   * @since SDK 1.1.0
   */
  exportTracksAsMidiBundle(
    options?: ExportMidiBundleOptions
  ): Promise<ExportMidiBundleResult>;

  /**
   * Run the host's MIDI post-processing pipeline on raw notes.
   * Wraps MidiProcessor: quantize -> swing -> scale -> register -> overlaps -> humanize.
   */
  postProcessMidi(notes: PluginMidiNote[], options: PostProcessOptions): Promise<PluginMidiNote[]>;

  /**
   * Read a track's current MIDI notes for in-place editing (e.g. a piano
   * roll). Returns the track's clips with beat-based notes; an empty `clips`
   * array means the track has no MIDI. Reads LIVE engine state (NOT the DB),
   * so it reflects unsaved generator output too and needs no project_id
   * scoping — do not "fix" this into a DB query.
   *
   * Ownership-gated like {@link writeMidiClip}. Optional so a plugin built
   * against this SDK still loads on an older host — callers MUST null-check.
   * @since SDK 2.15.0
   */
  readMidiNotes?(trackId: string): Promise<ReadMidiResult>;

  // --- Audio Operations ---

  /** Place an audio file on a track this plugin owns. */
  writeAudioClip(trackId: string, filePath: string, position?: number): Promise<void>;

  /**
   * Render a single track to a temporary WAV file and return its path.
   *
   * The host renders exactly that one track, as heard, offline: from the
   * track's OWN scene (not the active one), with that scene's bars and meter,
   * at the device sample rate, with no normalising or limiting. It never mutes
   * anything live. (Before sas-app S-258 it muted the siblings live and
   * rendered the active scene.)
   *
   * Renders are serialised: while another render holds the host's render lock
   * it throws `PluginError('ENGINE_ERROR', …)` with
   * `details: { reason: 'TRANSITION_RENDER_IN_PROGRESS', retryable: true }` —
   * busy, not broken; try again once that render finishes.
   *
   * The temp path lives under `userData/temp/track-exports/` and is the
   * caller's responsibility to read (it will be cleaned up by the host
   * on a rolling basis — don't retain it past the current call chain).
   *
   * Only works on owned tracks.
   *
   * @since SDK 1.2.0
   */
  exportTrackAudio?(trackId: string): Promise<ExportTrackAudioResult>;

  /**
   * Run a chain of audio operations on an input WAV via the bundled
   * `sas-audio-tool` binary. Each op is one spawn; outputs feed into
   * the next. Intermediate files are cleaned up automatically.
   *
   * The set of ops actually implemented by the current binary may be
   * smaller than `AudioProcessingOp` — unsupported ops throw
   * NOT_IMPLEMENTED so callers can degrade gracefully.
   *
   * @since SDK 1.2.0
   */
  processAudio?(
    inputPath: string,
    operations: AudioProcessingOp[]
  ): Promise<ProcessAudioResult>;

  /**
   * Replace a track's audio content with processed audio at `audioPath`.
   *
   * For an audio/sample track, this clears the existing clips and adds
   * the new audio. For a MIDI/synth track, the original `tracks` row is
   * archived (stashed as JSON in scoped plugin_data under
   * `undo:track-replace:<newTrackId>`) and a new `audio_tracks` row is
   * created — "MIDI is lost" in the sense that the track is no longer
   * a synth track going forward, though the archived row can be restored
   * from the plugin_data stash if the plugin implements undo.
   *
   * Only works on owned tracks.
   *
   * @since SDK 1.2.0
   */
  replaceTrackAudio?(trackId: string, audioPath: string): Promise<void>;

  // --- Vocal rendering (speech forced onto MIDI pitches, @since SDK 3.4.0) ---

  /**
   * Speak each syllable with a system speech voice and force its pitch to the
   * MIDI note it was given, returning one rendered WAV for the whole line.
   * Offline: the result is a normal audio file, so freeze/export behave
   * normally. Optional — callers probe with `typeof host.renderVocalLine`.
   */
  renderVocalLine?(request: RenderVocalLineRequest): Promise<RenderVocalLineResult>;

  /** Speech voices installed on this machine (OS roster; never hardcoded). */
  listSystemVoices?(): Promise<PluginSystemVoice[]>;

  // --- Downloadable vocal models (@since SDK 3.6.0) --------------------------

  /**
   * Catalogue of downloadable third-party voice models with live install
   * state. Optional — probe with `typeof`. Voices of installed models appear
   * in `listSystemVoices` automatically; the system voices remain the default.
   */
  listVocalModels?(): Promise<VocalModelStatusInfo[]>;

  /** Download+verify+install a model; resolves when done. Poll listVocalModels for progress. */
  installVocalModel?(modelId: string): Promise<void>;

  /** Remove an installed model. Configs referencing it fall back to the system default. */
  uninstallVocalModel?(modelId: string): Promise<void>;

  // --- Plugin/Synth Operations ---

  /**
   * Set several of a synth's parameters BY NAME in one call. Names are
   * resolved host-side against the live parameter list; unknown names reject
   * the whole call rather than half-applying a snapshot. @since SDK 2.57.0
   */
  setSynthParameters?(
    trackId: string,
    params: Record<string, number>,
    pluginIndex?: number,
    options?: { relative?: boolean }
  ): Promise<void>;

  /**
   * Apply a Surge XT .fxp preset file to a track's instrument, by path.
   * Converted host-side (surge-state-wrapper) and persisted as the track's
   * durable sound identity. @since SDK 2.58.0
   */
  applySurgeFxpPreset?(
    trackId: string,
    fxpPath: string,
    pluginIndex?: number
  ): Promise<void>;

  /** Load a VST3/AU plugin onto a track this plugin owns. */
  loadSynthPlugin(trackId: string, pluginName: string): Promise<number>;

  /** Set plugin state (base64-encoded preset data). */
  setPluginState(trackId: string, pluginIndex: number, stateBase64: string): Promise<void>;

  /** Get current plugin state (base64-encoded). */
  getPluginState(trackId: string, pluginIndex: number): Promise<string>;

  /**
   * Set a plugin's RAW VST3/AU state — the plugin's own getStateInformation
   * format, bypassing the legacy engine's ValueTree wrapper. Use for third-party
   * instruments (u-he Diva, Serum, …) whose patches the ValueTree round-trip
   * does not faithfully preserve. Default Surge XT presets use setPluginState.
   * @since SDK 2.15.0
   */
  setRawPluginState(trackId: string, pluginIndex: number, stateBase64: string): Promise<void>;

  /** Get a plugin's RAW VST3/AU state (see setRawPluginState). @since SDK 2.15.0 */
  getRawPluginState(trackId: string, pluginIndex: number): Promise<string>;

  /**
   * Persist a preset as the track's durable sound identity (DB `preset_state`,
   * the shape getTrackSound reads back). setPluginState/setRawPluginState are
   * engine-only — a copied sound that is never persisted has no identity, so
   * drift checks (e.g. the transition-designer preset re-sync) can never
   * observe convergence. Call after applying a copied state to a layer track.
   * @since SDK 2.34.0
   */
  persistTrackPresetState?(
    trackId: string,
    preset: { state: string; stateType: 'raw' | 'valuetree'; name?: string }
  ): Promise<void>;

  /** List plugins currently loaded on a track. */
  getTrackPlugins(trackId: string): Promise<PluginSynthInfo[]>;

  /** Remove a plugin from a track. */
  removePlugin(trackId: string, pluginIndex: number): Promise<void>;

  /** Check if a specific VST/AU plugin is available on the system. */
  isPluginAvailable(pluginName: string): Promise<boolean>;

  // --- Instrument Plugin Selection ---

  /** Get available instrument plugins (VST3/AU synths) scanned by the engine. */
  getAvailableInstruments(): Promise<InstrumentDescriptor[]>;

  /** Get the instrument plugin currently loaded on a track. Null = default (Surge XT). */
  getTrackInstrument(trackId: string): Promise<InstrumentDescriptor | null>;

  /** Change the instrument plugin on a track. Preserves MIDI data. */
  setTrackInstrument(trackId: string, pluginId: string): Promise<void>;

  /** Open the instrument plugin's native editor GUI as a floating window. */
  showInstrumentEditor(trackId: string): Promise<void>;

  /** Close the instrument plugin's editor window. */
  hideInstrumentEditor(trackId: string): Promise<void>;

  // --- Drum Sampler ---

  /**
   * Load the engine's built-in sampler on the track (if not already
   * present) and configure it with a single one-shot sound. Every MIDI
   * note triggers the loaded sample regardless of pitch — used by the
   * drum-generator plugin where the LLM's emitted pitch is advisory.
   *
   * Idempotent: calling repeatedly on the same track swaps the loaded
   * sample without stacking more sampler instances. The sampler counts
   * as the track's instrument; mixing it with `setTrackInstrument` on
   * the same track is undefined behaviour for now.
   *
   * @since SDK 1.2.0
   */
  setTrackDrumKit(trackId: string, kit: DrumKit): Promise<void>;

  /**
   * Load the engine's built-in sampler on the track (if not already
   * present) and configure it with a pitched, polyphonic, multi-zone
   * instrument. Each MIDI note triggers the zone whose [minKey,maxKey]
   * range contains it; the zone is played back pitch-shifted relative
   * to its rootKey. Polyphony is handled by the legacy-engine sampler's
   * voice allocator.
   *
   * Used by the instrument-generator plugin to load a pre-rendered
   * pitched-sample manifest. Mutually exclusive with `setTrackDrumKit`
   * on the same track (both occupy the sampler slot) and with
   * `setTrackInstrument(pluginId)` (which loads a VST synth instead).
   *
   * Idempotent: calling repeatedly on the same track swaps the loaded
   * zones without stacking sampler instances.
   *
   * @since SDK 1.3.0
   */
  setTrackInstrumentSampler(trackId: string, instrument: InstrumentSampler): Promise<void>;

  // --- Filesystem (sample library scanning) ---

  /**
   * List audio files (by default `.wav`) under `rootPath`. Returns
   * absolute file paths. `recursive` defaults to false; pass `true` to
   * walk subdirectories. The drum-generator plugin uses this to
   * lazily discover available samples without round-tripping each
   * folder through `getSamples`.
   *
   * An installed plugin may read the sample packs, its own data directory and
   * what the user picked in its `showOpenDialog` since the app started; any
   * other path throws `VALIDATION_ERROR`.
   *
   * @since SDK 1.2.0
   */
  listAudioFiles(rootPath: string, options?: ListAudioFilesOptions): Promise<string[]>;

  /**
   * Read a text file's contents from the host filesystem (UTF-8). Returns
   * `null` on any read error (missing file, permission, etc.) — the
   * caller does not need to wrap the call in try/catch.
   *
   * Intended for plugin sample-library metadata: instrument manifest
   * JSON (`<instrument-id>/manifest.json`) and prompt-sibling text
   * (`<id>.txt`). Plugins parse the returned string themselves so the
   * host stays content-agnostic.
   *
   * An installed plugin may read the sample packs, its own data directory and
   * what the user picked in its `showOpenDialog` since the app started; any
   * other path throws `VALIDATION_ERROR`, as does a file above 16 MB.
   *
   * @since SDK 1.4.0
   */
  readTextFile(absolutePath: string): Promise<string | null>;

  /**
   * The instrument pack's scan, done (and cached) by the host: one call
   * instead of a `listAudioFiles` walk plus one `readTextFile` per prompt and
   * manifest (a v3 pack is ~68K audio paths and ~5.5K manifests). See
   * `InstrumentLibraryScan` for the classification, which matches that walk.
   *
   * The host caches per `root`, keyed by `_pack-version.json`'s version (or
   * the category dirs' mtimes when the root has none), so the result
   * survives renderer reloads; concurrent first calls share one scan.
   * `refresh: true` forces a rescan.
   *
   * Optional: absent on hosts older than 3.21.0. Feature-detect it and fall
   * back to `listAudioFiles` + `readTextFile`.
   *
   * @since SDK 3.21.0
   */
  scanInstrumentLibrary?(root: string, opts?: ScanInstrumentLibraryOptions): Promise<InstrumentLibraryScan>;

  /**
   * Did the plugin actually take the state the host gave it? Resolves with the
   * engine's verdict for the most recent host state write on that plugin
   * (setPluginState / setRawPluginState / a copy) — call it after the write
   * resolves. The engine re-reads the plugin's LIVE state at +1 / +3 / +10 / +20 s:
   * `verified`; `not_applied` (`STATE_NOT_APPLIED`: a large state still near-empty
   * after ~20 s — the plugin ignored it); `timeout` (`timeoutMs`, default 45 s);
   * `unsupported` (the engine can't verify this plugin). Never rejects.
   *
   * @since SDK 3.22.0
   */
  awaitStateApplied?(trackId: string, opts?: AwaitStateAppliedOptions): Promise<StateApplyVerdict>;

  // --- Scene Context (read-only) ---

  /**
   * Get the FULL generation context for the active scene. Pass
   * `opts.pinTrackDbIds` to pin reference tracks past the note budget
   * (see `PluginGenerationContextOptions`). @since SDK 2.42.0 (opts)
   */
  getGenerationContext(
    excludeTrackId?: string,
    opts?: PluginGenerationContextOptions
  ): Promise<PluginGenerationContext>;

  /** Get lightweight musical context (no concurrent track MIDI data). */
  getMusicalContext(): Promise<MusicalContext>;

  /** Get the active scene ID. Null if no scene is active. */
  getActiveSceneId(): string | null;

  /**
   * Get the bound project's DB id. Null when no project is bound.
   * Optional — older hosts and the renderer-side host proxy may omit it;
   * callers MUST feature-check. @since SDK 2.18.0
   */
  getProjectId?(): string | null;

  /** Get list of all scenes in the project. */
  getSceneList(): Promise<PluginSceneInfo[]>;

  /**
   * The song order: the project's arrangement as a list of sections, in play
   * order, each one an occurrence of a scene. A plugin writing for one scene
   * learns where it sits in the song ("the second chorus, after the bridge").
   *
   * Bars are SONG bars, 1-based: the first section's downbeat is bar 1. Pickup
   * bars (arrangement contract 0.14.0) come before it, are not a section, and
   * are counted in `pickupBars`; they play the last bars of the first section's
   * scene.
   *
   * Resolves `null` when no project is bound or the project has no
   * arrangement yet, and `{ sections: [] }` for an arrangement with nothing
   * placed. Read-only; no capability needed. Optional: feature-check.
   * @since SDK 3.23.0
   */
  getArrangementOutline?(): Promise<ArrangementOutline | null>;

  // --- Song lyrics (since SDK 3.24.0; all optional, feature-check with `hasSongLyrics`) ---

  /**
   * The song's words: the bound arrangement's lyric document, one section per
   * placement keyed by `instanceId` (the outline's id), plus the song
   * description and the verses that lost their placement (`spare`). The host
   * owns the document; the tab in the arrangement row, the agent and plugins
   * all read and write this one copy.
   *
   * Sections have no order of their own: walk `getArrangementOutline()` for the
   * song order (`songLyricsInOrder`). A placed section the document doesn't
   * hold yet reads as empty. A section with `sameAs` sings that section's
   * words; the host keeps its `lines` a copy of them.
   *
   * Resolves `null` when no project is bound, the project has no arrangement,
   * or nothing has been written yet. Read-only; no capability needed.
   * @since SDK 3.24.0
   */
  getSongLyrics?(): Promise<SongLyrics | null>;

  /**
   * Write one section's words, locks, hints, role, repeat, take or vocal
   * reading. Only the fields present in `patch` change; `null` clears an
   * optional field. Creates the document, and the section, on first write.
   * Rules (the pure half is `applySongLyricsPatch`, which hosts run too):
   * - `instanceId` must be placed in the bound arrangement.
   * - `lines`: one string per phrase, no line breaks, within
   *   `SONG_LYRICS_LIMITS`. Refused while the section has `sameAs`, unless
   *   the same patch clears it.
   * - `locks`: line indexes; out-of-range ones are dropped.
   * - `hints`: the whole thread. The host keeps the latest
   *   `maxHintsPerSection` and cuts each text to `maxHintChars`.
   * - `role`: free text, stored lower-case and trimmed (see `SongRole`).
   * - `sameAs`: another placement of the SAME scene, with no cycle. The
   *   section then mirrors its lines.
   * - `voiceTrackDbId`: must be a track this plugin owns (`NOT_OWNED`
   *   otherwise). A section already claimed by another plugin's track,
   *   while that track exists, can't be written at all (`NOT_OWNED`).
   *
   * Rejects with `PluginError('NOT_OWNED')` for an ownership refusal and with
   * `PluginError('VALIDATION_ERROR', …, { reason })` for anything else, where
   * `reason` is a `SongLyricsWriteFailure`. Fires `onSongLyricsChanged` on success.
   * @since SDK 3.24.0
   */
  setSectionLyrics?(instanceId: string, patch: SongLyricsSectionPatch): Promise<void>;

  /**
   * Set the song's one description ("a late-night confession, hopeful by the
   * end"); `''` clears it. At most `SONG_LYRICS_LIMITS.maxDescriptionChars`,
   * trimmed. Rejects like `setSectionLyrics` (`no-arrangement`, `too-long`).
   * @since SDK 3.24.0
   */
  setSongDescription?(description: string): Promise<void>;

  /**
   * Called after ANY writer changes the document: the Lyrics tab, the agent,
   * another plugin, or this one. `doc` is the whole new document. It is
   * `null` when the bound project changes to one without a document.
   * `change` says what moved, when the host knows it; every field is optional.
   * Returns an unsubscribe function.
   * @since SDK 3.24.0
   */
  onSongLyricsChanged?(listener: (doc: SongLyrics | null, change?: SongLyricsChange) => void): UnsubscribeFn;

  /**
   * Enumerate importable track candidates from OTHER scenes, scoped to this
   * plugin's track type (derived from the plugin id). Each candidate is
   * annotated with `importable` + `disabledReason` — the host computes the
   * harmonic/length/tempo gate so the UI only renders it. By default the active
   * scene is excluded; pass `includeSameScene` to also surface the active
   * scene's MIDI tracks owned by OTHER panels (the cross-panel re-sound source).
   * Scenes with no candidate of this type are omitted.
   *
   * Optional so a plugin built against this SDK still loads on an older host —
   * callers MUST null-check and hide the affordance when absent.
   * @since SDK 2.13.0
   */
  listImportableTracks?(opts?: ListImportableTracksOptions): Promise<ImportCandidateScene[]>;

  /**
   * Import a source track (from another scene) into the active scene as a
   * faithful, independent copy, delegating to the `import_track_from_scene`
   * tool. Returns the new track's handle so the panel can append a row.
   * Throws on a gate violation — call only for candidates with `importable`.
   * Optional — callers MUST null-check (see `listImportableTracks`).
   * @since SDK 2.13.0
   */
  importTrack?(opts: { sourceSceneId: string; sourceTrackId: string }): Promise<PluginTrackHandle>;

  /**
   * Read a source track's CURRENT sound — sample path (drums), sampler zones
   * (instruments), or Surge preset state (synths) — so a panel can copy just
   * the sound onto another track, IGNORING the contract gate that `importTrack`
   * enforces ("different contract, same preset"). Read-only: applies nothing.
   * The selector is the source track's DB row id (`ImportCandidateTrack.dbId`).
   * Returns null when the track has no stored sound. Optional — callers MUST
   * null-check (see `listImportableTracks`).
   * @since SDK 2.14.0
   */
  getTrackSound?(sourceTrackDbId: string): Promise<TrackSoundSnapshot | null>;

  /**
   * Read a source track's persisted MIDI by its DB row id — the cross-panel
   * READ half of "re-sound a part on a different instrument". Unlike
   * `readMidiNotes` (engine-read, ownership-gated), this reads the DB and is
   * NOT ownership-gated, so a panel can pull a part out of a track owned by a
   * DIFFERENT panel in the same scene (the selector is
   * `ImportCandidateTrack.dbId`, e.g. a `sameScene` candidate). Notes are
   * beat-based, identical shape to `readMidiNotes`; the loop span comes from the
   * source scene. Returns `{ clips: [] }` when the track has no MIDI. Optional —
   * callers MUST null-check (see `listImportableTracks`).
   * @since SDK 2.20.0
   */
  readImportableTrackMidi?(sourceTrackDbId: string): Promise<ReadMidiResult>;

  /**
   * Where a track's hits land: onsets measured from the track's AUDIO as heard
   * in its scene (an audio loop, a frozen track, a rendered drum lane), for a
   * plugin that needs the groove a MIDI read can't see, e.g. the backbeat of a
   * drum loop. The selector is any track DB id in the bound project
   * (`SceneTrackSummary.dbId`, `SceneAudioTrackSummary.dbId`,
   * `ImportCandidateTrack.dbId`).
   *
   * One pass of the track's scene loop: `timeSec` 0 is the scene's first
   * downbeat, `beat` counts quarter-notes from there at `bpm`, and clip
   * offset, stretch and the loop span are already applied. `strength` is
   * relative, 0..1, with the loudest hit of this reading at 1. Onsets come in
   * time order; past `maxCount` the strongest are kept (`truncated`).
   *
   * Like `readImportableTrackMidi`, read-only and NOT ownership-gated: no
   * capability needed. Resolves `null` when no project is bound, the id is
   * not a track of this project, or the track has no sound to measure. A
   * silent track reads as `onsets: []`. Rejects with
   * `PluginError('VALIDATION_ERROR')` for a bad `maxCount`, or with
   * `TIMEOUT` / `ENGINE_ERROR` when the measurement fails.
   *
   * Cost and busy: the host caches a reading until the track's sound changes,
   * and reads a fresh freeze stem directly, without a render. Any other
   * uncached read bounces the track. When it can't bounce now, an uncached
   * read takes no lock and rejects with `PluginError('ENGINE_ERROR', …)` and
   * `details: { retryable: true, reason }`, where `reason` is a
   * `TrackOnsetsBusyReason`. This means busy, not broken:
   * - `'TRANSPORT_PLAYING'`: the transport is playing. Retry once it stops.
   * - `'TRANSITION_RENDER_IN_PROGRESS'`: another render holds the render
   *   lock. Retry once it finishes.
   * Key on `retryable` in general, and on `reason` to wait for the right
   * moment. Otherwise go on without this track's evidence.
   *
   * Reading the hits: one drum hit can yield more than one onset. Synth kicks,
   * for example, give a secondary onset about 0.25 beat after each hit (the
   * body or tail) at a lower strength. Weight onsets by `strength` and merge
   * near-duplicates before counting hits. Optional: feature-check with
   * `hasTrackOnsets`.
   * @since SDK 3.24.0
   */
  readTrackOnsets?(trackDbId: string, opts?: ReadTrackOnsetsOptions): Promise<TrackOnsets | null>;

  /**
   * List THIS panel's family tracks in a specific scene (by DB id), WITHOUT the
   * import key/length/tempo gate that `listImportableTracks` applies. Powers the
   * crossfade picker: the origin (from) and target (to) scenes of a transition
   * deliberately differ in key, so gating would wrongly hide valid candidates.
   * Project-scoped, read-only. Returns [] for an unknown/empty scene. Optional —
   * callers MUST null-check (see `listImportableTracks`).
   * @since SDK 2.22.0
   */
  listSceneFamilyTracks?(sceneDbId: string): Promise<SceneFamilyTrack[]>;

  /**
   * Enumerate ALL tracks in the ACTIVE scene — unfiltered by plugin family or
   * ownership (unlike `listSceneFamilyTracks`). Read-only; names are
   * display-only per the Track Identity rule (use `dbId` for any lookup).
   * Powers reference-track pickers ("write in counterpoint against these") —
   * the returned `dbId`s feed `PluginGenerationContextOptions.pinTrackDbIds`.
   * Returns [] when no project/scene is bound. Optional — callers MUST
   * null-check (see `listImportableTracks`). @since SDK 2.42.0
   *
   * Lists the scene's MIDI/instrument tracks (the `tracks` table) only. For
   * its sample and audio tracks (loops, imported or recorded audio), see
   * `listSceneAudioTracks`.
   *
   * `sceneId` (@since SDK 3.25.0): the tracks of that scene instead, active or
   * not; [] for a scene that is not there. An older host ignores it and lists
   * the active scene, so a plugin that relies on it asks for 3.25.0.
   */
  listSceneTracks?(sceneId?: string): Promise<SceneTrackSummary[]>;

  /**
   * The ACTIVE scene's sample and audio tracks: loops from the sample
   * library (`kind: 'sample'`) and imported or recorded audio
   * (`kind: 'audio'`). These are the tracks `listSceneTracks` leaves out.
   * Together the two calls list every track in the scene.
   *
   * Unfiltered by plugin family or ownership, and read-only. `name` is for
   * display only; use `dbId` for any lookup. A `dbId` feeds
   * `readTrackOnsets`, which reads where the track's hits land. There is no
   * MIDI to read: `readImportableTrackMidi` doesn't apply to these tracks.
   *
   * Returns [] when no project or scene is bound. Optional: feature-check
   * with `hasSceneAudioTracks`. `sceneId` (@since SDK 3.25.0): as in
   * `listSceneTracks`.
   * @since SDK 3.24.0
   */
  listSceneAudioTracks?(sceneId?: string): Promise<SceneAudioTrackSummary[]>;

  /**
   * Read a specific scene's musical key (tonic + mode) by db id. Labels the
   * SOURCE keys of a crossfade's origin/target patterns — the active-scene
   * musical context only carries the transition scene's key. Optional — callers
   * MUST null-check. @since SDK 2.24.0
   */
  getSceneKey?(sceneDbId: string): Promise<{ key: string; mode: string } | null>;
  /**
   * Read a scene's human display name by db id (for labelling a crossfade's
   * origin/target scenes). Optional — callers MUST null-check. @since SDK 2.26.0
   */
  getSceneName?(sceneDbId: string): Promise<string | null>;

  // -------------------------------------------------------------------------
  // Panel mix bus (docs/panel-bus.md §9) — volume/mute/solo + an FX chain on
  // the panel's SUMMED output, realized as a marker-identified submix folder
  // between the scene and the panel's tracks. All methods are scoped to
  // (this plugin, the active scene); a panel can never address another
  // panel's bus. Everything is optional — panels MUST feature-gate on
  // `typeof host.getPanelBusState === 'function'` so they still run on
  // older hosts. @since SDK 2.34.0
  // -------------------------------------------------------------------------

  /**
   * FX plugins available for the bus picker (scanned, non-instrument).
   * Same descriptor shape as `getAvailableInstruments` by design — the SDK
   * picker components consume one type.
   */
  getAvailableFx?(): Promise<InstrumentDescriptor[]>;

  /**
   * Force a plugin re-scan and return the refreshed FX list. Unlike
   * `getAvailableFx` (served from a cache), this re-walks the plugin
   * directories AND clears the engine's failed-probe blacklist, so a plugin
   * installed mid-session, or one that crashed a previous scan and was
   * blacklisted, reappears without an app restart. Backs the FX picker's
   * "Rescan" button. Slow (20-60s). Absent on pre-2.40 hosts — callers should
   * fall back to `getAvailableFx`. @since SDK 2.40.0
   */
  rescanAvailableFx?(): Promise<InstrumentDescriptor[]>;

  /**
   * The panel's bus state for a scene. `{ engaged: false, … }` when the
   * panel has no bus there — reading NEVER creates one. When engaged, this
   * also (re)realizes the bus in the engine (adopt-by-marker; rebuild from
   * the persisted blob only after a `.sasproj` import) and routes any
   * not-yet-routed panel tracks through it, so calling it from `loadTracks`
   * is the panel's whole reload story.
   */
  getPanelBusState?(sceneId: string): Promise<PanelBusState>;

  /**
   * Stereo output levels for the strip's bus meter (~30 Hz poll). Null when
   * the bus is disengaged/unrealized or the engine is unavailable — render
   * the meter floored. Never engages a bus. @since SDK 2.38.0
   */
  getPanelBusLevels?(sceneId: string): Promise<PanelBusLevels | null>;
  /**
   * Engine-pushed bus levels for THIS plugin's buses, re-keyed by sceneId.
   * Preferred over polling `getPanelBusLevels` when present — the hook
   * feature-detects. Updates arrive only while ≥1 subscriber exists and the
   * window is visible (the host turns the engine stream off otherwise).
   * @since SDK 2.70.0
   */
  onPanelBusLevels?(listener: (updates: PanelBusLevelsUpdate[]) => void): UnsubscribeFn;

  /** Master fader in dB (engages the bus on first use). */
  setPanelBusVolume?(sceneId: string, volumeDb: number): Promise<void>;

  /** Bus mute — silences the whole panel (multiplies with per-track mutes). */
  setPanelBusMute?(sceneId: string, muted: boolean): Promise<void>;

  /** Panel solo — composes with track solo via the engine's solo rules. */
  setPanelBusSolo?(sceneId: string, soloed: boolean): Promise<void>;

  /**
   * Add an FX plugin (by scanned pluginId) to the bus chain, engaging the
   * bus if needed. Instruments are rejected engine-side.
   */
  loadPanelBusFx?(sceneId: string, pluginId: string): Promise<PanelBusFxEntry>;

  /** Remove a bus FX by its `PanelBusFxEntry.index`. */
  removePanelBusFx?(sceneId: string, fxIndex: number): Promise<void>;

  /** Bypass toggle for a bus FX by its `PanelBusFxEntry.index`. */
  setPanelBusFxEnabled?(sceneId: string, fxIndex: number, enabled: boolean): Promise<void>;

  /**
   * Move a bus FX to another slot in the chain (drag-to-reorder). Both
   * indices are `PanelBusFxEntry.index` values; splice semantics — the FX
   * lands AT `toFxIndex`. Volume & Pan and the bus level meter stay pinned
   * to the chain tail. Feature-gate on
   * `typeof host.movePanelBusFx === 'function'`. @since SDK 2.53.0
   */
  movePanelBusFx?(sceneId: string, fromFxIndex: number, toFxIndex: number): Promise<void>;

  /** Open the native editor window for a bus FX. */
  showPanelBusFxEditor?(sceneId: string, fxIndex: number): Promise<void>;

  /**
   * Disengage the bus: FX chain removed, tracks reparented back under the
   * scene, persisted state deleted. The panel returns to flat routing.
   */
  disengagePanelBus?(sceneId: string): Promise<void>;

  /**
   * Sidechain (kick→bass ducking) state for the bus. Cheap read: persisted
   * config + a kick census; never engages the bus. @since SDK 2.52.0
   */
  getPanelBusSidechain?(sceneId: string): Promise<PanelBusSidechainState>;

  /**
   * Set the bus's sidechain: `amount` 0..1 (0 = off) and a preset curve.
   * Engages the bus on first touch; the duck envelope is derived from the
   * scene's current kick MIDI and re-derives automatically as kicks change.
   * @since SDK 2.52.0
   */
  setPanelBusSidechain?(
    sceneId: string,
    amount: number,
    presetId: 'subtle' | 'classic' | 'hard',
    source?: 'kicks' | 'four-floor' | 'eighths',
    length?: PanelBusDuckLength
  ): Promise<void>;

  /**
   * Motion (tempo-locked filter wobble/sweep) state for the bus. Cheap read:
   * persisted config only; never engages the bus. @since SDK 2.54.0
   */
  getPanelBusMotion?(sceneId: string): Promise<PanelBusMotionState>;

  /**
   * Update the bus's motion config (merge semantics — send only the fields
   * that changed). Engages the bus on first touch; the engine renders the
   * envelope per-sample against the scene's tempo, and scene bars/meter
   * re-derive automatically on change. Panels MUST feature-gate on
   * `typeof host.setPanelBusMotion === 'function'`. @since SDK 2.54.0
   */
  setPanelBusMotion?(sceneId: string, update: PanelBusMotionUpdate): Promise<void>;

  // -------------------------------------------------------------------------
  // Animate — cross-track animation surface. THE deliberate, single,
  // capability-gated exception to the ownership model: a plugin declaring
  // `capabilities.crossTrackAutomation` may animate tracks it does not own,
  // but ONLY through these declarative methods — the host validates every
  // spec (targets in-project, param ranges, slot conflicts) and compiles it
  // to deterministic engine configs (track motion / track ducker / volume
  // curves) that render identically live and offline. Calls from plugins
  // without the capability throw CAPABILITY_DENIED. Everything optional —
  // feature-gate on `typeof host.setAnimation === 'function'`.
  // @since SDK 2.64.0
  // -------------------------------------------------------------------------

  /**
   * The scene's animations + resolved census (target/source names, stale
   * flags, onset counts). Cheap read: persisted specs + DB lookups; never
   * pushes to the engine. @since SDK 2.64.0
   */
  getAnimateState?(sceneId: string): Promise<AnimateState>;

  /**
   * Upsert one animation by `spec.id` (full-spec replace — the panel always
   * sends the whole spec) and push its compiled configs to the engine.
   * Rejects with `VALIDATION_ERROR` on: unknown/unsupported type, empty or
   * unresolvable targets, params outside their documented ranges, a reactive
   * type without `listen`, `targets ∩ listen.sources`, or a (target, slot)
   * already claimed by another enabled animation (the error names it).
   * Frozen targets auto-unfreeze (sound-edit gate). Returns the new state.
   * @since SDK 2.64.0
   */
  setAnimation?(sceneId: string, spec: AnimationSpec): Promise<AnimateState>;

  /**
   * Remove one animation and clear every engine slot it had pushed (motion
   * config idled, curves cleared). Returns the new state. @since SDK 2.64.0
   */
  removeAnimation?(sceneId: string, animationId: string): Promise<AnimateState>;

  /**
   * System-facing re-push: re-derive everything (loop shape, onsets, target
   * resolution) and push all enabled animations for the scene. The host
   * calls this automatically on MIDI/track/scene mutations; panels normally
   * never need it. @since SDK 2.64.0
   */
  refreshAnimations?(sceneId: string): Promise<void>;

  /**
   * System-facing: the panel bus's sidechain derived again from the scene's
   * kicks as they are now. The host calls this by itself after note, track and
   * scene changes and after Undo and Redo; panels never need it.
   */
  refreshPanelBusSidechain?(sceneId: string): Promise<void>;

  // -------------------------------------------------------------------------
  // Track external FX (third-party VST3/AU inserts on ONE track) — the track
  // analogue of the panel-bus FX chain, and since SDK 3.0.0 the ONLY
  // user-facing per-track FX surface. These methods manage
  // scanned-plugin inserts, placed before the track's
  // Volume & Pan. Ownership-scoped like every track method. States persist
  // per track (raw VST3/AU blobs) and are re-applied on reopen / rebuilt
  // after a `.sasproj` import. Everything optional — panels MUST feature-gate
  // on `typeof host.getTrackExternalFx === 'function'`. @since SDK 2.39.0
  // -------------------------------------------------------------------------

  /**
   * The track's external FX inserts (instrument + built-ins filtered out).
   * Reading also converges persisted state: on the first read of a session
   * the host re-applies saved raw plugin states, and after a `.sasproj`
   * import it rebuilds missing inserts from the persisted blob.
   */
  getTrackExternalFx?(trackId: string): Promise<TrackExternalFxEntry[]>;

  /**
   * Add an FX plugin (by scanned pluginId, from `getAvailableFx`) to the
   * track's chain, inserted before Volume & Pan. Instruments are rejected.
   */
  loadTrackExternalFx?(trackId: string, pluginId: string): Promise<TrackExternalFxEntry>;

  /** Remove an external FX by its `TrackExternalFxEntry.index`. */
  removeTrackExternalFx?(trackId: string, fxIndex: number): Promise<void>;

  /** Bypass toggle for an external FX by its `TrackExternalFxEntry.index`. */
  setTrackExternalFxEnabled?(trackId: string, fxIndex: number, enabled: boolean): Promise<void>;

  /**
   * Move an external FX to another slot in the chain (drag-to-reorder).
   * Both indices are `TrackExternalFxEntry.index` values; splice semantics —
   * the FX lands AT `toFxIndex`. Only external inserts are movable or valid
   * landing slots (never the instrument or built-ins). Feature-gate on
   * `typeof host.moveTrackExternalFx === 'function'`. @since SDK 2.51.0
   */
  moveTrackExternalFx?(trackId: string, fromFxIndex: number, toFxIndex: number): Promise<void>;

  /** Open the native editor window for an external FX. */
  showTrackExternalFxEditor?(trackId: string, fxIndex: number): Promise<void>;

  /**
   * Copy a SOURCE track's whole FX chain (external inserts with their
   * states) onto an owned track. The source is
   * addressed by DB row id and may live in ANOTHER scene (transition
   * crossfade/fade layers copy from the from/to scenes) — only the DEST is
   * ownership-asserted, mirroring `getTrackSound`. Partial success is normal:
   * missing third-party plugins land in `externalMissing` and everything else
   * still copies. Feature-gate on `typeof host.copyTrackFxFrom === 'function'`.
   * @since SDK 2.41.0
   */
  copyTrackFxFrom?(destTrackId: string, sourceTrackDbId: string): Promise<TrackFxCopyResult>;

  // -------------------------------------------------------------------------
  // Track freeze (deep-freeze-and-export.md §9 — the drawer's Freeze tab).
  // Freezing renders the track's sound chain to a FADER-NEUTRAL stem on the
  // SAME track and disables the plugins; volume/pan/mute/solo stay live in
  // both states, and mixing never marks a freeze stale. Ownership-scoped.
  // Everything optional — panels MUST feature-gate on
  // `typeof host.getTrackFreezeState === 'function'`. @since SDK 2.46.0
  // -------------------------------------------------------------------------

  /** The track's freeze state (frozen / stale + reasons / missing plugins). */
  getTrackFreezeState?(trackId: string): Promise<TrackFreezeState>;

  /**
   * Freeze the track (renders take seconds — resolve = frozen). Idempotent
   * while fresh; re-freezing a stale track re-renders the stem. Refused for
   * sample/audio tracks and transition scenes (typed message explains why).
   */
  freezeTrack?(
    trackId: string,
    /**
     * `force: true` renders a NEW stem even when the freeze hash is
     * unchanged (@since SDK 2.67.0). The hash only sees what reaches the
     * DB, so a third-party instrument's patch edited in its OWN editor is
     * invisible to it — this is the user's "I know it changed" override.
     */
    options?: { force?: boolean }
  ): Promise<TrackFreezeState>;

  /**
   * Unfreeze: stem out, plugin chain (incl. per-FX bypass flags) restored.
   * The stem is kept for instant re-freeze. Refuses while the track's
   * plugins are provably missing — the message names them and the remedy.
   */
  unfreezeTrack?(trackId: string): Promise<TrackFreezeState>;

  // --- Transport & Playback Events ---

  /** Subscribe to transport state changes. Returns unsubscribe function. */
  onTransportEvent(listener: TransportEventListener): UnsubscribeFn;

  /** Subscribe to deck boundary events. Returns unsubscribe function. */
  onDeckBoundary(listener: DeckBoundaryListener): UnsubscribeFn;

  /** Subscribe to scene change events. Returns unsubscribe function. */
  onSceneChange(listener: SceneChangeListener): UnsubscribeFn;

  /** Get current transport state (one-shot). */
  getTransportState(): Promise<PluginTransportState>;

  /**
   * One-shot mono peak level for every track this plugin owns. Drives the
   * cosmetic per-track strip meters; poll at ~30Hz while the transport is
   * playing. The host scopes the result to this plugin's tracks and coalesces
   * the underlying engine read, so a busy engine yields a STALE meter rather
   * than a backlog (playback always wins over the GUI). Optional: guard with
   * `typeof host.getTrackLevels === 'function'` for older hosts.
   * @since SDK 2.21.0
   */
  getTrackLevels?(): Promise<PluginTrackLevel[]>;

  // --- LLM Access (metered, authenticated) ---

  /** Generate text/JSON via the host's authenticated LLM service. */
  generateWithLLM(request: LLMGenerationRequest, options?: GenerationOptions): Promise<LLMGenerationResult>;

  /**
   * Generate with native tool-use (function calling). Used by agentic plugins
   * (chat panel, etc.) to drive an iterative loop where the model calls tools,
   * observes results, and decides next steps — the same loop class as Claude
   * Code or VS Code agent mode.
   *
   * Shape mirrors Gemini's `generateContent` REST surface; the host forwards
   * verbatim to the gateway's Gemini-native passthrough endpoint, which adds
   * the central Google API key. Plugins never see provider credentials.
   *
   * Available since SDK 2.4.0.
   */
  generateWithLLMTools(request: LLMToolUseRequest, options?: GenerationOptions): Promise<LLMToolUseResponse>;

  /**
   * Resolve absolute paths for spawning the bundled `sas` CLI as a subprocess.
   * Used by agentic plugins that drive the CLI as their tool surface (chat
   * panel, etc.). Returns `null` when called from a renderer-side host or
   * when the CLI isn't built/accessible.
   *
   * The CLI is invoked with `<appExe> <cliEntry> <args...>` and the env var
   * `ELECTRON_RUN_AS_NODE=1`, mirroring the install pattern in
   * `cli-installer.ts`. Plugins should not assume the user has `sas` on
   * PATH.
   *
   * Available since SDK 2.4.0.
   */
  getCliPaths(): { appExe: string; cliEntry: string } | null;

  /**
   * Resolve the absolute path to a resource directory by name. In packaged
   * builds, use the directory name configured in that build's `extraResources`.
   * In dev, this resolves to
   * `<projectRoot>/resources/<name>`. In packaged builds, resolves to
   * `<process.resourcesPath>/<name>`.
   *
   * Returns `null` if the host cannot resolve paths in this context
   * (e.g. Electron mocked out in unit tests). Plugins MUST null-check and
   * either degrade gracefully or fall back to a known dev path.
   *
   * Async by design: the renderer-side host proxy round-trips through IPC.
   *
   * @since SDK 2.7.0
   */
  getBundledResourcePath(name: string): Promise<string | null>;

  /** Check if LLM access is available (user authenticated + gateway reachable). */
  isLLMAvailable(): Promise<boolean>;

  // --- App Tool Bridge (since SDK 1.3.0) ---

  /**
   * List the host's registered app tools. Used by plugins (e.g. the chat
   * panel) that want to expose the same surface external AI agents have.
   * Filter by `opts.scope` to hide project-level tools from scene-scoped
   * consumers.
   *
   * `opts.includeDeferred` (since SDK 2.18.0) opts in to tools flagged with
   * `deferLoading` (progressive disclosure). Default `false` mirrors
   * `/api/v1/actions`.
   */
  listAppTools(opts?: {
    scope?: 'scene' | 'project';
    includeDeferred?: boolean;
  }): Promise<PluginAppTool[]>;

  /**
   * Execute a host app tool by name. Delegates to the in-process
   * ToolRegistry — every mutation broadcasts to the UI automatically.
   * For scene-scoped tools tagged with `autoBindSceneId`, the host
   * overrides the caller's `sceneId` with the currently-active scene.
   *
   * `opts.provenance` (since SDK 2.18.0) stamps the originating actor onto
   * every domain event this call emits — `'agent'` from autonomous agent
   * loops, `'user'` when proxying a direct user gesture. Omitted = `'system'`.
   *
   * `opts.runId` names the agent's turn: every change of the calls that carry the same one is ONE step for the
   * musician's Undo. `run_` and at most 64 letters, digits or dashes; another shape is ignored. `opts.request` is what
   * the musician asked for, in their words: the step is called by it. `opts.askedAt` is when they did (`Date.now()`):
   * asked to undo, the turn never takes back what somebody changed after that.
   */
  executeAppTool(
    name: string,
    params: Record<string, unknown>,
    opts?: { provenance?: 'agent' | 'user'; runId?: string; request?: string; askedAt?: number }
  ): Promise<PluginAppToolResult>;

  // --- Host capabilities (SDK 3.26.0, mirrored ahead of the bump: S-522) ---

  /**
   * Whether `method` can run on the project that is open now; `false` = a call would be refused with
   * `PluginError('NOT_IMPLEMENTED')`. Synchronous, from the snapshot the host keeps current (optimistic `true` until
   * the first snapshot arrives).
   * @since SDK 3.26.0
   */
  isSupported?(method: PluginHostMethodName): boolean;

  /** The current capability snapshot. @since SDK 3.26.0 */
  getHostCapabilities?(): HostCapabilities;

  /** Fires with the new snapshot whenever the capability set changes. @since SDK 3.26.0 */
  onHostCapabilitiesChanged?(listener: (capabilities: HostCapabilities) => void): UnsubscribeFn;

  /**
   * Monotonic counter that increments on every state mutation
   * (`broadcastMutation('tool-executed', ...)`). Use as a cache key for
   * derived state that depends on the project: when the counter changes,
   * something mutated; when it doesn't, your cache is still valid.
   *
   * Mostly aimed at performance-sensitive callers like ambient-context
   * builders that want to skip re-querying state when nothing has
   * changed. Process-local; resets on app restart.
   *
   * @since SDK 2.6.0
   */
  getMutationSeq(): number;

  // --- Agent Skills (since SDK 2.5.0) ---

  /**
   * Level-1 listing of all installed agent skills — name + description only.
   * Designed to be injected into the agent's system prompt at startup so the
   * model knows when to call `readAgentSkill`. Bodies are NOT loaded.
   *
   * Optional — older hosts and renderer-side host proxies omit it. Plugins
   * that consume skills MUST null-check before calling.
   */
  listAgentSkills?(): Promise<AgentSkillMetadata[]>;

  /**
   * Level-2 read: returns the full SKILL.md body + filesystem paths for the
   * named skill, or null if no such skill is installed. The agent calls this
   * when it has decided a skill matches the current intent. Level-3 assets
   * (scripts, reference files inside `manifest.rootDir`) load on-demand via
   * `fs_read_file` / `shell_exec`.
   *
   * Optional — older hosts and renderer-side host proxies omit it.
   */
  readAgentSkill?(name: string): Promise<AgentSkillManifest | null>;

  // --- Preset System ---

  /** Get available preset categories for a synth plugin. */
  getPresetCategories(pluginName: string): Promise<string[]>;

  /** Get a random preset from a category. */
  getRandomPreset(category: string): Promise<PluginPresetData | null>;

  /** Get a specific preset by name from a category. */
  getPresetByName(category: string, name: string): Promise<PluginPresetData | null>;

  /** Use LLM to classify a text description into a preset category. */
  classifyPresetCategory(description: string): Promise<string>;

  // --- Storage & Settings ---

  /** Get absolute path to this plugin's isolated data directory. */
  getDataDirectory(): string;

  /** Persisted key-value settings store. */
  settings: PluginSettingsStore;

  // --- Sample Pack Distribution (since SDK 2.7.0) ---

  /** Absolute path to installed pack root, or null if missing/stale. */
  getSamplePackRoot(packId: string): Promise<string | null>;

  /** True iff installed pack version matches this build's expected version. */
  isSamplePackCurrent(packId: string): Promise<boolean>;

  /** Installed pack version string, or null if not installed. */
  getSamplePackInstalledVersion(packId: string): Promise<string | null>;

  /**
   * Trigger a download + install of `packId` via the host pack system.
   * `variant` picks a published size variant ('small' = compact subset,
   * 'large' = complete, the default) — @since SDK 2.49.0; older hosts
   * ignore the argument and download the default. @since SDK 2.8.0
   */
  startSamplePackDownload(
    packId: string,
    variant?: 'small' | 'large'
  ): Promise<{ success: boolean; error?: string }>;

  /** Subscribe to download/install progress for `packId`; returns unsubscribe. @since SDK 2.8.0 */
  onSamplePackProgress(
    packId: string,
    listener: (progress: {
      packId?: string;
      status: string;
      progress: number;
      message?: string;
    }) => void
  ): UnsubscribeFn;

  /**
   * Return the canonical display metadata (`displayName`, `description`,
   * `sizeBytes`) for `packId` from the host's pack registry — the SAME source
   * the host uses to download + version-check the pack. A plugin's download CTA
   * should prefer this over a hardcoded copy so the size/description stay in
   * sync with whatever bundle the host actually ships (no per-version drift).
   * Resolves `null` for an unknown packId.
   *
   * Optional so a plugin built against this SDK still runs on an older host:
   * callers should fall back to their own static copy when it is absent or
   * returns `null`.
   *
   * @since SDK 2.12.0
   */
  getSamplePackInfo?(packId: string): Promise<SamplePackPublicInfo | null>;

  /**
   * Per-pack roots of the USER's imported sample packs for `kind`. Each root
   * is laid out exactly like the corresponding stock pack (drums:
   * `<root>/<role>/<file>.wav` + `.txt` sidecars; instruments:
   * `<root>/<category>/<id>/manifest.json`), so resolvers scan them as
   * additional roots alongside `getSamplePackRoot`. `[]` when nothing is
   * imported. User content lives under `<userData>/user-samples/` — strictly
   * separate on disk; stock pack installs never touch it.
   *
   * Optional for older-host compat: feature-check
   * (`host.getUserSampleRoots?.(...)`) and treat absence as `[]`.
   *
   * @since SDK 2.20.0
   */
  getUserSampleRoots?(kind: 'drums' | 'instruments'): Promise<string[]>;

  /**
   * Ask the host app to open its sample-import wizard targeting `kind`.
   * Fire-and-forget; renderer-hosted plugins only (the wizard is an app-level
   * modal — the main-process host no-ops). Library changes land as
   * `onSamplePackProgress` events with packId `user:<kind>` and
   * `status: 'complete'`, so subscribe to that to refresh.
   *
   * @since SDK 2.20.0
   */
  openSampleImportWizard?(kind: 'drums' | 'instruments' | 'loops'): void;

  /** What {@link openSampleImportWizard} can import besides `drums` and `instruments`. A host that leaves it out imports only those. */
  readonly alsoImports?: readonly 'loops'[];

  /**
   * Exact duration / sample rate / channel count of an arbitrary audio file
   * on disk (any path the plugin can already reach — pack roots, user roots,
   * its own data dir). Backed by the bundled audio tool's `analyze`
   * subcommand (~50-100 ms process spawn per call — cache by path). Unlike
   * `PluginSampleInfo.durationSeconds` this works for raw files never
   * imported into the sample library. Rejects with `VALIDATION_ERROR`
   * (missing file) / `ENGINE_ERROR` (audio tool unavailable or undecodable);
   * treat failures as "duration unknown". Optional for older-host compat.
   *
   * @since SDK 2.65.0
   */
  getAudioFileInfo?(filePath: string): Promise<PluginAudioFileInfo>;

  // --- Deck playback (since SDK 2.9.0) ---
  // 'loop-a' = composition/cue, 'loop-b' = performance/main. Routes through the
  // same host path the UI uses, so PlaybackRuleEngine rules stay enforced.

  /** Start a deck playing a scene/transition (defaults to 'scene'). @since SDK 2.9.0 */
  deckPlay(
    deckId: string,
    contentId?: string,
    contentType?: 'scene' | 'transition'
  ): Promise<{ success: boolean; error?: string; code?: string }>;

  /** Stop a deck. @since SDK 2.9.0 */
  deckStop(deckId: string): Promise<{ success: boolean; error?: string }>;

  /** Subscribe to per-deck state changes ({ deckId, property, value }); returns unsubscribe. @since SDK 2.9.0 */
  onDeckStateChanged(
    listener: (event: { deckId: string; property: string; value: unknown }) => void
  ): UnsubscribeFn;

  /** Subscribe to the "all decks stopped" event; returns unsubscribe. @since SDK 2.9.0 */
  onAllDecksStopped(listener: () => void): UnsubscribeFn;

  // --- Surge XT availability (panel prerequisite gates) ---

  /**
   * Surge XT availability snapshot — the synth behind synth-layer tracks.
   * Panels that REQUIRE Surge (e.g. the livecode "Code" panel) gate their UI
   * on this and offer install. Optional — feature-check before calling.
   *
   * @since SDK 2.45.0
   */
  getSurgeXtStatus?(): Promise<SurgeXtStatus>;

  /**
   * Kick the bundled Surge XT installer (same flow as the setup wizard /
   * connection panel). Resolves when the install attempt finishes; progress
   * streams via {@link onSurgeXtStatus}.
   *
   * @since SDK 2.45.0
   */
  installSurgeXt?(): Promise<{ success: boolean; error?: string }>;

  /**
   * Subscribe to Surge XT status/progress changes (install started, progress
   * lines, completion). Returns an unsubscribe fn.
   *
   * @since SDK 2.45.0
   */
  onSurgeXtStatus?(listener: (status: SurgeXtStatus) => void): UnsubscribeFn;

  // --- Scoped Data API ---

  /** Get a value from scene-scoped plugin data. */
  getSceneData<T = unknown>(sceneId: string, key: string): Promise<T | null>;

  /** Set a value in scene-scoped plugin data. */
  setSceneData(sceneId: string, key: string, value: unknown): Promise<void>;

  /** Get all key-value pairs for a scene. */
  getAllSceneData(sceneId: string): Promise<Record<string, unknown>>;

  /** Delete a key from scene-scoped plugin data. */
  deleteSceneData(sceneId: string, key: string): Promise<void>;

  /** Get the full project-scoped state object. */
  getProjectData<T = unknown>(key: string): Promise<T | null>;

  /** Set a project-scoped data value. */
  setProjectData(key: string, value: unknown): Promise<void>;

  // --- Notifications & Progress ---

  /** Show a toast notification to the user. */
  showToast(type: 'info' | 'success' | 'warning' | 'error', title: string, message?: string): void;

  /**
   * Set progress indicator on a specific track. -1 to hide.
   * @deprecated Never wired to any UI (the `plugin:progress` channel has no
   * listener). Panel generation progress is renderer-local since SDK 3.11.0 —
   * use `GenerationServices.reportStep` from a panel-core generation strategy.
   */
  setProgress(trackId: string, progress: number): void;

  /**
   * Set a global status message in the plugin's accordion header.
   * @deprecated Never rendered anywhere (write-only host field). Use
   * `GenerationServices.reportStep` (per-row step labels) or `showToast`.
   */
  setStatusMessage(message: string | null): void;

  /**
   * Drive the **outer agent job's** progress bar — the JobManager-tracked
   * job whose workflow currently has this PluginHost in scope. The percent
   * is 0–100; `message` is a one-line status the agent surfaces via
   * `wait_for_job` / `get_job_status`.
   *
   * No-ops when the plugin is called outside an async-job context (e.g.
   * direct UI invocations, plugin lifecycle hooks). Plugins can rely on
   * the call being safe to make unconditionally.
   *
   * Available since SDK 2.6.0.
   */
  reportProgress?(percent: number, message?: string): void;

  /** Request user confirmation via a modal dialog. False also when the question could not be asked. */
  confirmAction(title: string, message: string): Promise<boolean>;

  // --- File System (Phase 2) ---

  /** Show a native file open dialog. Requires 'fileDialog' capability. */
  showOpenDialog(options: PluginFileDialogOptions): Promise<string[] | null>;

  /** Show a native file save dialog. Requires 'fileDialog' capability. */
  showSaveDialog(options: PluginFileDialogOptions): Promise<string | null>;

  /** Download a file to the plugin's data directory. */
  downloadFile(url: string, filename: string, options?: PluginDownloadOptions): Promise<string>;

  /** Copy a file into the plugin's data directory. */
  importFile(sourcePath: string, destFilename: string): Promise<string>;

  // --- Plugin data-directory files (@since SDK 3.14.0) ---
  //
  // Everything below is sandboxed to the plugin's own `getDataDirectory()`,
  // so a panel that hands files to an EXTERNAL application (the Synthesizer V
  // panel writes a project file and opens it in the editor) needs no back
  // door. All three are optional — probe with
  // `typeof host.writePluginFile === 'function'` and degrade on older hosts.

  /**
   * Write a file INSIDE the plugin's data directory (`getDataDirectory()`).
   * `relativePath` is data-dir-relative, may include subdirectories (created
   * as needed), and must not be absolute or contain `..` segments —
   * VALIDATION_ERROR otherwise (same rule as downloadFile). Returns the
   * absolute path written. Overwrites by default; `{ overwrite: false }` throws
   * VALIDATION_ERROR when the file exists.
   * @since SDK 3.14.0
   */
  writePluginFile?(relativePath: string, contents: string | Uint8Array, options?: PluginWriteFileOptions): Promise<string>;

  /**
   * List the entries of a directory INSIDE the plugin's data directory.
   * `relativeDir` follows writePluginFile's rules ('' or '.' = the data dir
   * itself). A missing directory returns [] (not an error). Non-recursive.
   * @since SDK 3.14.0
   */
  listPluginFiles?(relativeDir: string): Promise<PluginFileEntry[]>;

  /**
   * Open a path with the operating system's default application
   * (Electron `shell.openPath`). The path must resolve INSIDE the plugin's data
   * directory — VALIDATION_ERROR otherwise; FILE_NOT_FOUND when absent;
   * ENGINE_ERROR when the OS reports a failure (shell.openPath resolves to a
   * non-empty error string in that case).
   * @since SDK 3.14.0
   */
  openExternalPath?(absolutePath: string): Promise<void>;

  // --- External desktop automation (@since SDK 3.15.0, capability-gated) ---

  /**
   * Drive another desktop application through the operating system's
   * accessibility layer: read its window title, activate it, click a native
   * menu item, or send a keystroke. Gated by the manifest capability
   * `capabilities.externalApps` — a list of process names the plugin may drive
   * (`app` must be one of them exactly, else `capability-denied`). macOS only in
   * this release (System Events via osascript); other platforms return
   * `unsupported-platform`. Never throws for automation failures: read `ok` and
   * `reason`. Throws only on capability denial being impossible to express
   * (never) — i.e. always resolves.
   * @since SDK 3.15.0
   */
  automateExternalApp?(request: ExternalAppRequest): Promise<ExternalAppResult>;

  // --- Text from a link (@since SDK 3.23.0, capability- and consent-gated) ---

  /**
   * Fetch a web page or document the USER pasted and return it as readable
   * text: lore, lyrics notes, a story bible. Read-only and narrow on purpose:
   * one GET, no cookies or credentials, no request headers or body from the
   * plugin. For an API a plugin talks to, use `httpRequest` with
   * `capabilities.network.allowedHosts` instead.
   *
   * Gates, in order (each failure resolves `{ ok: false, reason }`):
   * - the manifest declares `capabilities.urlText: true`, else `capability-denied`;
   * - `url` parses (`invalid-url`) and is `https:`, or `http:` (`unsupported-scheme`
   *   for anything else; `http:` is consented separately and marked unencrypted);
   * - the host and every redirect target are public addresses: loopback, private,
   *   link-local and other non-public ranges are refused after DNS resolution
   *   (`blocked-address`);
   * - the user allows this plugin to read from this host. The host asks once per
   *   plugin and origin (scheme, hostname, port) and remembers the answer; a refusal
   *   or a dismissed prompt is `denied`. `purpose` is the plugin's one-line reason,
   *   shown in that prompt. A redirect to another origin needs its own consent.
   *
   * Then: at most `URL_TEXT_LIMITS.maxRedirects` redirects (`too-many-redirects`),
   * `URL_TEXT_LIMITS.maxBytes` of body (`too-large`), `URL_TEXT_LIMITS.timeoutMs`
   * overall (`timeout`); a non-2xx final status is `http-error` with `status`;
   * a body that is not text (`text/*`, HTML, XHTML, JSON, XML) is `not-text`.
   * HTML is reduced to its readable text (scripts, styles and page chrome
   * dropped, `<title>` returned as `title`); a Google Doc link
   * (`docs.google.com/document/d/<id>/…`) is fetched as its plain-text export
   * (see `googleDocsExportUrl`). `text` is capped at `min(maxChars, 200 000)`
   * characters with `truncated: true`.
   *
   * Never rejects for these outcomes: read `ok` and `reason`. Optional: probe it
   * (`hasUrlText(host)`) and hide the link affordance when absent.
   * @since SDK 3.23.0
   */
  fetchUrlText?(request: UrlTextRequest): Promise<UrlTextResult>;

  // --- Network (Phase 2, capability-gated) ---

  /** Make an HTTP request. Requires 'network' capability with allowedHosts. */
  httpRequest(options: PluginHttpRequestOptions): Promise<PluginHttpResponse>;

  // --- Secure Storage (Phase 2) ---

  /** Store a secret in the OS keychain (plugin-scoped). */
  storeSecret(key: string, value: string): Promise<void>;

  /** Retrieve a secret from the OS keychain (plugin-scoped). */
  getSecret(key: string): Promise<string | null>;

  /** Delete a secret from the OS keychain (plugin-scoped). */
  deleteSecret(key: string): Promise<void>;

  // --- Credential Management (SDK 3.7.0, capability-gated via network.allowedHosts) ---
  //
  // Generic BYO-credential surface for third-party integrations (Freesound,
  // …): per-provider credential profiles (API keys, client id/secret) plus a
  // host-run OAuth2 authorization-code flow (system browser + local loopback
  // callback). Everything persists under the plugin's own encrypted secrets;
  // refresh_token and client_secret never cross to the renderer — plugins get
  // only the short-lived access token, to pass as a header to the
  // equally-gated httpRequest/downloadFile. All methods optional:
  // feature-probe before use.

  /** Store (replace) a provider credential profile, e.g. { api_key, client_id, client_secret }. @since 3.7.0 */
  credentialSetProfile?(providerId: string, fields: Record<string, string>): Promise<void>;

  /** Read a provider credential profile (null when unset). @since 3.7.0 */
  credentialGetProfile?(providerId: string): Promise<Record<string, string> | null>;

  /** Delete a provider's profile AND its OAuth tokens. @since 3.7.0 */
  credentialDeleteProfile?(providerId: string): Promise<void>;

  /** Connection state for a provider — drives the panel's connect card. @since 3.7.0 */
  credentialGetStatus?(providerId: string): Promise<PluginCredentialStatus>;

  /**
   * Run the OAuth2 authorization-code flow: opens the system browser, catches
   * the redirect on a local loopback port (parsed from `redirectUri`),
   * exchanges the code, and persists the tokens plugin-scoped. Resolves when
   * the flow settles (success, cancel, timeout, error). @since 3.7.0
   */
  oauth2Authorize?(req: PluginOAuth2AuthorizeRequest): Promise<PluginCredentialStatus>;

  /**
   * Complete a pending authorization with a manually pasted code (providers
   * whose credential registers an out-of-band redirect that displays the code
   * instead of calling our loopback). Requires an in-flight oauth2Authorize.
   * @since 3.7.0
   */
  oauth2CompleteWithCode?(providerId: string, code: string): Promise<PluginCredentialStatus>;

  /**
   * The provider access token, transparently refreshed near expiry. Null when
   * no tokens exist or refresh failed (re-check credentialGetStatus).
   * @since 3.7.0
   */
  oauth2GetAccessToken?(providerId: string): Promise<string | null>;

  /** Drop OAuth tokens (back to 'key-only'); the profile survives. @since 3.7.0 */
  oauth2Disconnect?(providerId: string): Promise<void>;

  // --- Sample Library (Phase 2) ---

  /** Query the sample library with optional filters. */
  getSamples(filter?: PluginSampleFilter): Promise<PluginSampleInfo[]>;

  /** Get a single sample by ID. */
  getSampleById(id: string): Promise<PluginSampleInfo | null>;

  /**
   * Import audio files into the sample library.
   *
   * `imported` counts every file that resolved to a library sample,
   * duplicates included (a file whose content is already in the library is
   * not stored again but still counts; unchanged semantics). Since 3.18.0 the
   * result also carries `samples`: one {@link PluginImportedSample} per
   * resolved file, in input order, with its library `id` and a `duplicate`
   * flag that tells new rows from existing ones. Hosts older than 3.18.0 omit
   * `samples`, so feature-detect it (`result.samples !== undefined`) before
   * relying on it.
   */
  importSamples(filePaths: string[]): Promise<PluginSampleImportResult>;

  /** Create a sample track in the active scene. */
  createSampleTrack(sampleId: string, options?: { name?: string }): Promise<PluginTrackHandle>;

  /** Delete a sample track. */
  deleteSampleTrack(trackId: string): Promise<void>;

  /** Get all sample tracks in the active scene. Re-establishes ownership. */
  getPluginSampleTracks(): Promise<PluginSampleTrackInfo[]>;

  /** Resolve a sample-track row id to its library sampleId + metadata (for
   * re-creating a loop in a transition scene). Null if not a sample track. */
  getSampleTrackInfo?(dbId: string): Promise<{ sampleId: string; fileName?: string; bpm?: number; key?: string } | null>;

  /** Render an audio transition effect onto a sample → a NEW library
   * sample. `filter` (SDK 2.54.0) bakes a click-free cutoff sweep
   * (defaults: highpass 20 → 2400 Hz); `delay` (SDK 3.0.0) bakes a feedback
   * echo throw with a rung-out tail (default: dotted 8th at `bpm`).
   * @since SDK 2.32.0 */
  renderSampleEffect?(
    sampleId: string,
    spec: {
      effect: 'stutter' | 'chopped' | 'filter' | 'tape-stop' | 'delay';
      bars: number;
      bpm: number;
      repeats?: number;
      slices?: number;
      filterType?: 'highpass' | 'lowpass';
      startHz?: number;
      endHz?: number;
      tapeDirection?: 'stop' | 'start';
      tapeSpanSeconds?: number;
      /** delay effect only: delay time in beats (default 0.75 = dotted 8th). */
      delayBeats?: number;
      /** delay effect only: feedback 0..0.95 (default 0.45). */
      feedback?: number;
      /** delay effect only: wet mix 0..1 (default 0.5). */
      mix?: number;
    },
  ): Promise<PluginSampleInfo>;

  /**
   * @deprecated Retired. The host refuses every call with a `PluginError` (`NOT_IMPLEMENTED`) and changes nothing. Use
   * {@link PluginHost.fitSampleToScene}: it stretches a sample to the scene's tempo and length.
   */
  timeStretchSample(sampleId: string, targetBpm: number): Promise<PluginSampleInfo>;

  /**
   * Fit a sample to the active scene's `(bpm, length_bars)`. Composes:
   *   1. Time-stretch to scene BPM (no-op if already matching).
   *   2. Chop / loop-stitch / passthrough so the resulting clip's duration
   *      equals exactly `length_bars × 4 × (60 / bpm)` seconds.
   *
   * Required because the deck loops the clip at the scene's bar boundary —
   * a 4-bar sample dropped into a 2-bar scene used to over-run; a 4-bar
   * sample dropped into an 8-bar scene used to leave 4 bars of silence.
   *
   * The fitted sample is cached in the library by content hash, so
   * subsequent calls for the same `(sample, bpm, bars)` return instantly.
   *
   * 4/4 scenes only: the sample library's stored `duration_bars` are
   * 4/4-relative, so fitting into a non-4/4 scene is rejected with
   * `TIME_SIGNATURE_UNSUPPORTED`. @since SDK 2.50.0 for the meter gate.
   */
  fitSampleToScene(sampleId: string): Promise<PluginSampleInfo>;

  /**
   * Lightweight one-shot sample audition through the cue (headphone) output.
   *
   * Plays the file via a dedicated SimpleLoopPlayer instance in the audio
   * engine — no legacy-engine track or clip is created, no BPM matching, no
   * sync. Calling previewSample again with a different file replaces the
   * current preview cleanly. Independent of loop-b: starting/stopping a
   * preview never affects the performance deck and vice versa.
   */
  previewSample(filePath: string): Promise<void>;

  /**
   * Stop any in-flight sample preview started by previewSample(). Safe to
   * call when no preview is active — never throws.
   */
  stopPreview(): Promise<void>;

  // --- Audio Generation (Phase 2) ---

  /** Invoke the host's audio texture generation pipeline. */
  generateAudioTexture(request: PluginAudioTextureRequest, options?: GenerationOptions): Promise<PluginAudioTextureResult>;

  // --- Audio Cue Points + Offset (Migration 060) ---

  /**
   * Persist cue points (detected beat positions) for an audio track.
   * Called once after `writeAudioClip` to remember the trim metadata so the
   * UI can later draw beat ticks and snap-to-beat the manual offset.
   *
   * Pass `null` to clear cue points (e.g., after replacing the clip with
   * audio that wasn't run through detection).
   *
   * Throws OWNERSHIP_VIOLATION if the track wasn't created by this plugin.
   */
  setCuePoints(trackId: string, cues: PluginCuePoints | null): Promise<void>;

  /** Read cue points previously written by `setCuePoints`. Returns null when none stored. */
  getCuePoints(trackId: string): Promise<PluginCuePoints | null>;

  /**
   * Set the manual sample-offset (in frames of the clip's own file) applied to
   * the track's audio clip, counted from the scene's start, during
   * playback. Positive shifts later, negative shifts earlier with head
   * silence (clamped to 0 in playback for v1; the signed value persists).
   *
   * Throws OWNERSHIP_VIOLATION if the track wasn't created by this plugin.
   */
  setAudioOffsetSamples(trackId: string, offsetSamples: number): Promise<void>;

  /** Read the current manual offset (0 if never set). */
  getAudioOffsetSamples(trackId: string): Promise<number>;

  // --- Raw / pre-trim audio metadata (stems trim editor) ---

  /**
   * Read raw bytes of an audio file written by the host. The path may be
   * `~app/`-relative or project-relative — the host resolves it using the
   * same logic as `writeAudioClip`.
   *
   * Used by the stems trim-editor drawer to render a waveform of
   * the un-trimmed Lyria output. Throws FILE_NOT_FOUND if the path can't
   * be resolved or doesn't exist on disk.
   *
   * Readable: anything under `<userData>/audio`, or inside a project's
   * `raw_audio`, `processed_audio`, `stems`, `samples`, `audio-textures` or
   * `vocal_renders` folder (the last is where `renderVocalLine` writes;
   * hosts before S-451 refused it with a project open). Any other path
   * throws VALIDATION_ERROR.
   *
   * @since SDK 1.3.0
   */
  getAudioFileBytes(filePath: string): Promise<ArrayBuffer>;

  /** Persist the original (raw, un-trimmed) audio file path for a track. */
  setRawAudioFilePath(trackId: string, filePath: string | null): Promise<void>;

  /** Read the raw audio file path persisted via `setRawAudioFilePath`. */
  getRawAudioFilePath(trackId: string): Promise<string | null>;

  /**
   * Persist the cue-points detected in the raw (un-trimmed) audio file.
   * Sample positions are RAW-domain (input file coordinates). The trim
   * editor uses these as snap targets when dragging the trim window.
   */
  setRawCuePoints(trackId: string, cues: PluginCuePoints | null): Promise<void>;

  /** Read raw-domain cue points persisted via `setRawCuePoints`. */
  getRawCuePoints(trackId: string): Promise<PluginCuePoints | null>;

  /** Persist the current trim window inside the raw audio file. */
  setTrimWindow(trackId: string, window: PluginTrimWindow | null): Promise<void>;

  /** Read the current trim window persisted via `setTrimWindow`. */
  getTrimWindow(trackId: string): Promise<PluginTrimWindow | null>;

  /**
   * Re-trim the raw audio file at the given sample offset and replace the
   * track's audio clip with the new slice. Persists updated trimmed-domain
   * cue points and the new trim window. Used by the trim-editor "Commit"
   * button.
   *
   * Returns the new processed file path (relative form) and the derived
   * trimmed-domain cue points. Throws ENGINE_ERROR if the processor fails.
   */
  commitTrimWindow(
    trackId: string,
    startSample: number,
    durationSamples: number,
  ): Promise<{ filePath: string; cuePoints: PluginCuePoints | null }>;

  // --- Scene Composition ---

  /** Trigger bulk composition for the active scene (LLM plans arrangement, creates tracks, generates MIDI). */
  composeScene(options: ComposeSceneOptions): Promise<ComposeSceneResult>;

  /** Subscribe to composition progress events (planning, generating, complete, error). */
  onComposeProgress(listener: ComposeProgressListener): UnsubscribeFn;

  /** Subscribe to engine ready events (fires when the engine finishes loading tracks after a scene change). */
  onEngineReady(listener: () => void): UnsubscribeFn;

  /**
   * Subscribe to external state mutations (CLI, MCP, or HTTP-API tool calls
   * that bypass plugin-host methods). Fires after such a tool finishes,
   * signalling that scene/track DB state may have changed underneath the
   * plugin's local cache. Use it to refresh state that the plugin doesn't
   * own — e.g. re-running adoptSceneTracks() so AI-created tracks become
   * visible without requiring the user to switch scenes.
   *
   * Optional: only the renderer-side host implements this. Main-side
   * plugins should subscribe to the typed domain-event bus instead.
   *
   * It fires after Undo and Redo too. `change.undone` says so (@since SDK 3.25.0; absent on an older host).
   */
  onAfterAgentMutation?(listener: (change?: { undone?: boolean }) => void): UnsubscribeFn;

  /**
   * Subscribe to reveal requests: the host asking this panel to show one of
   * its tracks (an agent changed it, or the user selected it in the
   * arranger — S-216). The host opens the panel and scrolls to the row (it
   * finds the row via the `data-track-id` / `data-track-db-id` attributes
   * `TrackRow` renders); the panel applies only UI state it owns (opening a
   * collapsed group, a drawer tab). Requests for other panels' tracks are
   * ignored.
   *
   * Optional: renderer-side hosts that implement auto-reveal expose it.
   * Feature-detect before calling.
   *
   * @since SDK 3.20.0
   */
  onRevealRequest?(listener: (request: PluginRevealRequest) => void): UnsubscribeFn;

  // --- MIDI Extensions (Phase 2) ---

  /** Audition a single note on a track (fire-and-forget preview). */
  auditionNote(trackId: string, pitch: number, velocity: number, durationMs: number): Promise<void>;

  // --- Plugin Presets (Phase 2) ---

  /** Get presets for this plugin, optionally filtered by category. */
  getPluginPresets(category?: string): Promise<PluginPresetInfo[]>;

  /**
   * Save a preset for this plugin. A name is one preset: saving it again
   * replaces that preset, which keeps its id.
   */
  savePluginPreset(options: SavePluginPresetOptions): Promise<PluginPresetInfo>;

  /** Delete a plugin preset by ID. */
  deletePluginPreset(id: string): Promise<void>;

  /**
   * Give a preset of this plugin another name; it keeps its id and its data.
   * A name another preset has is refused. Absent on a host that keeps no
   * presets, so it is also the check for the saved sounds of a track.
   * @since SDK 3.25.0
   */
  renamePluginPreset?(id: string, name: string): Promise<PluginPresetInfo>;

  // --- Performance / Logging (Phase 2) ---

  /** Log a performance metric. */
  logMetric(name: string, durationMs: number, metadata?: Record<string, unknown>): void;

  /** Start a timer. Returns a stop function that logs the duration. */
  startTimer(name: string): () => void;

  // --- Stem Splitting ---

  /** Split an audio track into stems (vocals, drums, bass, other). Creates new muted tracks. */
  splitStems(trackId: string): Promise<PluginStemSplitResult>;

  /** Check if the stem splitter binary is available. */
  isStemSplitterAvailable(): Promise<boolean>;

  // --- Audio Recording (capability-gated, since SDK 2.1.0) ---

  /**
   * Enumerate audio input devices visible to the engine. Empty list means
   * no input device is available (or the OS denied permission). Requires
   * `audioCapture` capability.
   * @since SDK 2.1.0
   */
  getAudioInputDevices(): Promise<AudioInputDevice[]>;

  /**
   * Snapshot of engine state needed to start a recording session. Reads
   * the engine sample rate, the active scene id, the transition-render
   * lock state, and current BPM/bars. Requires `audioCapture`.
   * @since SDK 2.1.0
   */
  getRecordingTargetInfo(): Promise<RecordingTargetInfo>;

  /**
   * Opens the input for a recording that is about to start, and answers when it runs. Ask it first, start the scene when
   * the answer is `active`, then call `startTrackRecording`: an input that opens after the scene misses its first moment.
   * With `takeFirst` in the answer it is the other way round: the recording, then the scene.
   * Not open within a second, or refused: `active` is false, `reason` says why in words for the musician, and nothing
   * is left open.
   *
   * The input is the recording's from here on. If the recording will not start after all, call `stopTrackRecording`,
   * which gives it back; a host also takes it back by itself after some seconds.
   *
   * Absent on an older host: start the scene, then `startTrackRecording`, as before.
   * @since SDK 3.25.0
   */
  prepareTrackRecording?(deviceId?: string): Promise<RecordingInputReady>;

  /**
   * Begin a recording session. Engine writes integer-PCM WAV chunks to
   * disk; one chunk per call to `markRecordingChunkBoundary`. Each
   * finalized chunk fires a `RecordingChunkFinalizedEvent` to
   * subscribers of `onRecordingChunkFinalized`. Throws
   * AUDIO_CAPTURE_DENIED on permission failure or if no device is
   * available.
   *
   * Pass `deviceId` to override the platform-configured input (rare —
   * only useful for tests or workflows that need a specific device).
   * Omit it to use the platform's selected input from
   * `AudioRoutingConfig.inputDeviceId` — this is the recommended path
   * for plugins post-SDK-2.2.0.
   *
   * @since SDK 2.1.0 (deviceId required) — 2.2.0 made it optional.
   */
  startTrackRecording(deviceId?: string): Promise<void>;

  /**
   * Mark the boundary between two recording chunks. The engine closes the
   * currently-open WAV writer and opens a new one; the closed file fires
   * a `RecordingChunkFinalizedEvent` once flush completes. No-op if no
   * recording session is active.
   *
   * Pass `boundaryHostTimeNs` from `DeckBoundaryEvent.boundaryHostTimeNs`
   * for sample-perfect take alignment (Path 2). The engine then splits
   * the chunk at the EXACT recorder-sample that corresponds to that
   * host-time, eliminating the ~5–50 ms of jitter introduced by the
   * legacy "split wherever the writer is" path. Required for any
   * workflow that overlays multiple takes (vocalist comping, layered
   * dubs); optional for single-take captures.
   *
   * @since SDK 2.1.0 — 2.4.0 added optional boundaryHostTimeNs.
   */
  markRecordingChunkBoundary(boundaryHostTimeNs?: number): Promise<void>;

  /**
   * Stop the active recording session. The final chunk is closed and
   * finalized; its `RecordingChunkFinalizedEvent` fires before this
   * promise resolves. Returns the path of the final chunk (also delivered
   * via the event for symmetry).
   * @since SDK 2.1.0
   */
  stopTrackRecording(): Promise<{ finalChunkPath: string; durationMs: number }>;

  /**
   * Subscribe to chunk-finalized events for this plugin's active recording
   * session. Auto-unsubscribed on `deactivate`. Returns unsubscribe fn.
   * @since SDK 2.1.0
   */
  onRecordingChunkFinalized(
    listener: (event: RecordingChunkFinalizedEvent) => void
  ): UnsubscribeFn;

  /**
   * The recording ended and nobody asked it to (the input was unplugged, the disk is full, ...). It comes after the
   * session's last `RecordingChunkFinalizedEvent`. The host tells the user why; a panel ends its session as if Stop
   * had been pressed. Absent on a host that cannot tell.
   */
  onRecordingEnded?(listener: (event: RecordingEndedEvent) => void): UnsubscribeFn;

  /**
   * Get the platform-configured audio input device, or null when no
   * device is set. Read-only; configured via the assistant's
   * AudioRoutingPanel. Plugins use this to display the current input
   * to the user without exposing their own picker.
   *
   * Not capability-gated — discovering the platform config is an
   * informational read.
   *
   * @since SDK 2.2.0
   */
  getCurrentInputDevice(): Promise<AudioInputDevice | null>;

  /**
   * Subscribe to input-device changes (e.g. user picks a new mic in
   * Audio Routing). Fired AFTER the engine has switched. Plugins should
   * refetch via `getCurrentInputDevice()` from inside the listener.
   * Returns an unsubscribe fn.
   *
   * Not capability-gated — informational read of platform state.
   *
   * @since SDK 2.4.0
   */
  onInputDeviceChange(listener: () => void): UnsubscribeFn;

  /**
   * Get the platform's mic-to-output round-trip latency offset in
   * samples. 0 = uncalibrated. Plugins recording audio apply this via
   * `setAudioOffsetSamples` so takes line up with the source loop.
   *
   * Not capability-gated — same rationale as getCurrentInputDevice.
   *
   * @since SDK 2.2.0
   */
  getRecordingLatencyOffsetSamples(): Promise<number>;

  /**
   * Snapshot of the input level for the most recent audio block.
   * Renderer polls at ~30Hz to drive a level meter / scrolling
   * waveform without an event-channel subscription.
   *
   * `peakDb` is the post-gain peak in dBFS (-120 = silent, 0 = full
   * scale). `clipped` is a latching flag set when any sample after
   * the engine's hard limiter hit the ceiling — clear it via
   * `clearRecordingInputClipIndicator`. `active` is true when the
   * audio callback is firing (monitoring or recording).
   *
   * Not capability-gated — informational read.
   *
   * @since SDK 2.3.0
   */
  getRecordingInputLevel(): Promise<{
    peakDb: number;
    peakLinear: number;
    clipped: boolean;
    active: boolean;
  }>;

  /**
   * Reset the latched clip indicator (e.g. after the user dismisses
   * it). Safe to call regardless of whether monitoring or recording is
   * active.
   *
   * @since SDK 2.3.0
   */
  clearRecordingInputClipIndicator(): Promise<void>;

  /**
   * Read the audio engine's metronome / click-track state.
   * On Desktop, applies this computer's saved preference if the engine just started;
   * on Web, reads the browser audio engine's persisted metronome state.
   *
   * @since SDK 3.26.0
   */
  getMetronome?(): Promise<PluginMetronomeState>;

  /**
   * Enable or disable the audio engine's metronome / click track, persisting the user's
   * preference on this computer / browser (outside project undo history) and returning the
   * engine's confirmed state.
   *
   * @since SDK 3.26.0
   */
  setMetronome?(enabled: boolean): Promise<PluginMetronomeState>;

  /**
   * Subscribe to metronome / click-track state changes (e.g. from CLI/agent `metronome_set`
   * or engine restarts). Returns an unsubscribe callback.
   *
   * @since SDK 3.26.0
   */
  onMetronomeChange?(listener: () => void): UnsubscribeFn;
}

// ============================================================================
// Exported Plugin Data Types (for .sasproj portability)
// ============================================================================

export interface ExportedPluginData {
  pluginId: string;
  scope: 'project' | 'scene' | 'global';
  scopeId: string | null;
  key: string;
  value: string; // JSON-serialized
}

// ============================================================================
// Track Types
// ============================================================================

export interface CreateTrackOptions {
  /** Display name for the track. Auto-generated if omitted. */
  name?: string;
  /** Musical role hint: 'bass', 'drums', 'lead', 'chords', 'pad', 'arp', 'fx' */
  role?: string;
  /** Load a synth plugin immediately (default: false) */
  loadSynth?: boolean;
  /** Which synth to load (default: the host's built-in synth). Ignored if loadSynth=false. */
  synthName?: string;
  /**
   * Stable plugin identifier for a custom instrument (VST3 TUID or AU component ID).
   * If provided with loadSynth=true, loads this plugin instead of synthName.
   * Null/undefined = use default (Surge XT).
   */
  instrumentPluginId?: string | null;
  /** Metadata stored in DB. Plugins can use this for plugin-specific data. */
  metadata?: Record<string, unknown>;
  /**
   * Explicit track_index slot for stable display ordering. When omitted, the
   * host assigns MAX(track_index)+1 within the active scene. Normal plugins
   * don't need this — it's used internally by duplicate/clone flows to
   * insert the new track immediately after its source.
   */
  trackIndex?: number;
}

export interface PluginTrackHandle {
  /** the legacy engine track ID (stable, GUID-based) */
  id: string;
  /** Display name */
  name: string;
  /** Database row ID */
  dbId: string;
  /** Musical role (if set) */
  role?: string;
  /** Prompt from tracks table (fallback when plugin_data not yet populated) */
  prompt?: string;
  /** Custom instrument plugin ID (null = default Surge XT) */
  instrumentPluginId?: string | null;
  /** Custom instrument display name (null = Surge XT) */
  instrumentName?: string | null;
  /**
   * Alt-track group membership: opaque group id shared by all members, or
   * null/absent when not grouped. Grouped tracks are interchangeable
   * ALTERNATIVES — never played simultaneously; the host round-robins one
   * member per loop cycle and the arranger staggers members across the
   * arrangement. Members sharing an order form a UNIT that sounds together
   * (SDK 3.10.0). See {@link PluginHost.groupTrackAlternatives}.
   * @since SDK 2.66.0
   */
  altGroupId?: string | null;
  /**
   * Stable rotation/display order within the alt group (lowest = the member
   * that plays first and the one loop-b renders bake).
   * @since SDK 2.66.0
   */
  altGroupOrder?: number | null;
}

/**
 * One source track offered by `listImportableTracks`, already filtered to the
 * calling panel's type. The host computes the gate; the UI only renders it.
 * @since SDK 2.13.0
 */
export interface ImportCandidateTrack {
  /** Source track's engine track id (the selector passed back to importTrack). */
  trackId: string;
  /** Source track's DB row id (globally unique; good React key). */
  dbId: string;
  /** Display name shown in the modal row. */
  name: string;
  /** Musical role if set (drives the row icon). */
  role?: string;
  /** True when this track can be copied into the active scene as-is. */
  importable: boolean;
  /** Why the track is disabled (shown as a tooltip). Present iff `!importable`. */
  disabledReason?: string;
}

/**
 * One track in a specific scene, returned by `host.listSceneFamilyTracks`,
 * already narrowed to the calling panel's family. Unlike `ImportCandidateTrack`
 * it carries NO import gate — the crossfade picker lists every same-family track
 * in the origin/target scene regardless of key/length. @since SDK 2.22.0
 */
export interface SceneFamilyTrack {
  /** Track's DB row id — the selector for getTrackSound + crossfade metadata. */
  dbId: string;
  /** Display name shown in the picker. */
  name: string;
  /** Musical role if set — used to enforce same-role crossfade pairing. */
  role?: string;
  /** Generation prompt, when the track was AI-generated. The crossfade picker
   * shows this as the primary label (users recognise tracks by prompt, not id).
   * @since SDK 2.27.0 */
  prompt?: string;
}

/**
 * One track in the ACTIVE scene, returned by `host.listSceneTracks` —
 * unfiltered by family/ownership. `name` is display-only (Track Identity
 * rule); `dbId` is the stable selector for `pinTrackDbIds`.
 * @since SDK 2.42.0
 */
export interface SceneTrackSummary {
  /** Stable DB row id (`tracks.id`). */
  dbId: string;
  /** Display name — never use as an identifier. */
  name: string;
  /** Canonical role (`InstrumentType`) when stamped. */
  role?: string;
  /** User-typed prompt that produced the track, when stored. */
  prompt?: string;
  /** True when the track has saved MIDI (i.e. it can serve as a reference). */
  hasMidi: boolean;
}

/**
 * One sample or audio track in the ACTIVE scene, returned by
 * `host.listSceneAudioTracks`.
 * @since SDK 3.24.0
 */
export interface SceneAudioTrackSummary {
  /** Stable DB row id (`sample_tracks.id` or `audio_tracks.id`). */
  dbId: string;
  /** Display name. Never use it as an identifier. */
  name: string;
  /**
   * `'sample'`: a loop or one-shot from the sample library.
   * `'audio'`: imported, recorded or generated audio.
   */
  kind: 'sample' | 'audio';
  /** The panel that made the track, when stamped. */
  pluginId?: string;
  /** For a sample: its library category, as stored (e.g. a pack's folder). */
  category?: string;
  /** For a sample: its library tags, as stored. */
  tags?: string[];
  /** For audio: the stored description, when there is one. */
  description?: string;
  /**
   * Says whether what you kept about this track still holds. It changes when
   * the track's audio, effects, level or settings change, and when the scene's
   * length, its meter or the tempo does; while it is the same,
   * `readTrackOnsets` gives the same reading. Compare it for equality only:
   * the text means nothing else, and another version of the host may write it
   * differently. Absent when the host does not say: then read again.
   * @since SDK 3.25.0
   */
  soundSignature?: string;
  /**
   * How long the track's audio is, in seconds: from the start of its first
   * clip to the end of its last, at the speed it plays. It can be shorter or
   * longer than the scene. Absent when the host does not know it, or when the
   * track has no audio yet.
   * @since SDK 3.25.0
   */
  durationSec?: number;
}

/**
 * One OTHER scene and its candidate tracks (already type-filtered). Scenes with
 * zero candidates of the panel's type are omitted by the host.
 * @since SDK 2.13.0
 */
export interface ImportCandidateScene {
  /** Source scene's engine scene id. */
  sceneId: string;
  /** Source scene's display name. */
  sceneName: string;
  /** Candidate tracks of this panel's type (may include disabled ones). */
  tracks: ImportCandidateTrack[];
  /**
   * True for the synthetic "this scene — other panels" entry: the ACTIVE
   * scene's MIDI tracks owned by OTHER panels. Importing one re-sounds the part
   * on the calling panel's instrument (via `readImportableTrackMidi` +
   * `writeMidiClip`) rather than faithfully copying it. Absent/false for
   * ordinary cross-scene entries. @since SDK 2.20.0
   */
  sameScene?: boolean;
}

/**
 * A source track's current sound, as returned by `host.getTrackSound`. The
 * discriminant matches the panel that reads it: drums → 'sample', instruments →
 * 'instrument', synths → 'preset'. `label` is the human name for the History row.
 * @since SDK 2.14.0
 */
/**
 * How a synth `state` blob is serialized. `valuetree` is the legacy engine's wrapped
 * format (default Surge XT presets); `raw` is the plugin's own
 * getStateInformation format (third-party instruments). Absent ⇒ `valuetree`,
 * for backward compatibility with history recorded before SDK 2.15.0.
 * @since SDK 2.15.0
 */
export type SynthStateType = 'raw' | 'valuetree';

export type TrackSoundSnapshot =
  | { kind: 'sample'; samplePath: string; label: string }
  | { kind: 'instrument'; displayName: string; instrumentId: string | null; zones: InstrumentZone[]; label: string }
  | {
      kind: 'preset';
      state: string;
      label: string;
      stateType?: SynthStateType;
      /** Stable class identity for a Core preset snapshot. */
      instrumentId?: string;
      /**
       * Identity of the CUSTOM instrument the state belongs to (absent ⇒
       * default Surge XT). `pluginId` is the scan-catalog id (the picker's
       * `InstrumentDescriptor.pluginId`) — a product id for loading a FRESH
       * instance, never a reference to the source track's plugin instance.
       * Lets an apply side re-home a `raw` blob by loading the same plugin
       * first (`setTrackInstrument`) instead of refusing it. @since SDK 3.13.0
       */
      instrument?: { pluginId: string; name: string };
    };

/** Options for `PluginHost.listImportableTracks`. @since SDK 2.13.0 */
export interface ListImportableTracksOptions {
  /**
   * Coarse content family. 'midi' = synth/drum/instrument, 'audio' = stems,
   * 'sample' = loops. Defaults are derived from the calling plugin id, so
   * panels normally pass nothing.
   */
  family?: 'midi' | 'audio' | 'sample';
  /**
   * When true, prepend the active scene's MIDI tracks owned by OTHER panels as a
   * `sameScene` entry (the cross-panel re-sound source). Off by default so the
   * plain cross-scene import is unchanged. MIDI panels only. @since SDK 2.20.0
   */
  includeSameScene?: boolean;
}

export interface PluginTrackInfo extends PluginTrackHandle {
  /** Is track muted? */
  muted: boolean;
  /** As `PluginTrackRuntimeState.waiting`. */
  waiting?: boolean;
  /** As `PluginTrackRuntimeState.soundNotice`. */
  soundNotice?: TrackSoundNotice;
  /** Is track soloed? */
  soloed: boolean;
  /** Volume (linear 0-1) */
  volume: number;
  /** Pan (-1 to 1) */
  pan: number;
  /** Loaded plugins on this track */
  plugins: PluginSynthInfo[];
  /** Has MIDI clips? */
  hasMidi: boolean;
  /** Has audio clips? */
  hasAudio: boolean;
}

export interface PluginSynthInfo {
  index: number;
  name: string;
  type: string; // 'VST3' | 'AudioUnit' | 'Internal'
  enabled: boolean;
  /** Present on core host rows, including slots whose role cannot be resolved. */
  role?: 'instrument' | 'fx' | 'other' | 'unknown';
  /** Stable plugin class identity for state capture and recall. */
  instrumentId?: string;
}

// ============================================================================
// Real-time Track State Types
// ============================================================================

/** Real-time runtime state of a track (pushed from engine) */
export interface PluginTrackRuntimeState {
  id: string;
  muted: boolean;
  solo: boolean;
  volume: number;
  pan: number;
  /**
   * For a track in a group of alternatives: another alternative plays this loop, so the host keeps this one silent.
   * `muted` stays the musician's own Mute. Left out by a host that does not tell, and for a track in no group.
   */
  waiting?: boolean;
  /** Why this track makes no sound now, when the cause is not the musician's: its plugin stopped. Else left out. */
  soundNotice?: TrackSoundNotice;
}

/** A track's line about its own sound: a few words for the row, and what happened and what helps. */
export interface TrackSoundNotice {
  title: string;
  message: string;
}

/** Listener for real-time track state changes */
export type TrackStateChangeListener = (trackId: string, state: PluginTrackRuntimeState) => void;

// ============================================================================
// Managed FX
// ============================================================================

/**
 * Closed set of host-managed FX intents for
 * {@link PluginHost.applyManagedFxPreset}. The host maps each intent to a
 * concrete effect chain internally — panels never address FX categories or
 * presets directly.
 * @since SDK 3.0.0
 */
export type ManagedFxIntent = 'safety-limiter';

// ============================================================================
// Automation Types
// ============================================================================

/**
 * One breakpoint on a parameter's automation curve.
 * @since SDK 2.63.0
 */
export interface PluginAutomationPoint {
  /** Seconds from the start of the edit. */
  timeSeconds: number;
  /** Value in the PARAMETER's own range (the host clamps out-of-range). */
  value: number;
  /**
   * Curve tension into this point, -1..1. 0 (the default) is linear.
   * Leave unset unless you specifically want an eased segment.
   */
  curve?: number;
}

// ============================================================================
// MIDI Types
// ============================================================================

export interface MidiClipData {
  /** Start time in seconds */
  startTime: number;
  /** End time in seconds */
  endTime: number;
  /** BPM for beat<->time conversion */
  tempo: number;
  /** MIDI notes */
  notes: PluginMidiNote[];
}

export interface PluginMidiNote {
  /** MIDI pitch 0-127 */
  pitch: number;
  /** Start position in quarter-note beats (0 = beginning of clip) */
  startBeat: number;
  /** Duration in quarter-note beats */
  durationBeats: number;
  /** Velocity 1-127 */
  velocity: number;
  /** MIDI channel 0-15 (default: 0) */
  channel?: number;
  /**
   * 303-style slide: this note deliberately rings into the NEXT note (legato
   * overlap — mono/portamento synths glide between the pitches). Honored by
   * postProcessMidi's overlap removal, which preserves the overlap instead of
   * trimming it. Generation metadata only: the overlap itself is what reaches
   * the engine; the flag is not persisted. @since SDK 2.54.0
   */
  slide?: boolean;
  /**
   * Conditional trigger probability in `[0, 1]` (default `1`). Evaluated deterministically
   * per loop pass by `evaluateNotesForPass`. @since SDK 3.25.0
   */
  probability?: number;
  /**
   * Elektron-style `A:B` cycle rule (`pass` is 1-indexed in `1..=of`). When `invert` is true,
   * the note plays on every cycle pass EXCEPT `pass`. @since SDK 3.25.0
   */
  cycleCondition?: { pass: number; of: number; invert?: boolean };
  /**
   * High-level pass trigger mode (`'always'` by default). @since SDK 3.25.0
   */
  triggerMode?: 'always' | 'first-pass' | 'on-exit-fill';
}

export interface MidiWriteResult {
  /** Number of notes written */
  notesInserted: number;
  /** Actual bars covered */
  bars: number;
}

/**
 * One clip returned by {@link PluginHost.readMidiNotes}. `endTime - startTime`
 * (seconds) is the clip's loop span; round-trip it back into
 * {@link MidiClipData} on save so an edit never changes the clip length.
 * @since SDK 2.15.0
 */
export interface ReadMidiClip {
  /** Clip start in seconds (engine timeline). */
  startTime: number;
  /** Clip end in seconds. Loop span = endTime - startTime. */
  endTime: number;
  /** Beat-based notes, identical shape to {@link MidiClipData.notes}. */
  notes: PluginMidiNote[];
}

/**
 * Result of {@link PluginHost.readMidiNotes}: every clip on the track. Drum /
 * instrument / synth tracks are single-clip, so callers normally use
 * `clips[0]`; the array form mirrors the engine and is future-proof.
 * @since SDK 2.15.0
 */
export interface ReadMidiResult {
  clips: ReadMidiClip[];
}

/**
 * Options for {@link PluginHost.readTrackOnsets}.
 * @since SDK 3.24.0
 */
export interface ReadTrackOnsetsOptions {
  /**
   * Keep at most this many onsets (the strongest), an integer from 1 to
   * `TRACK_ONSETS_LIMITS.maxCount`. Default `TRACK_ONSETS_LIMITS.defaultMaxCount`.
   */
  maxCount?: number;
}

/** One hit in a {@link TrackOnsets} reading. @since SDK 3.24.0 */
export interface TrackOnset {
  /** Seconds from the scene's first downbeat. */
  timeSec: number;
  /** Quarter-notes from the scene's first downbeat (`timeSec * bpm / 60`). */
  beat: number;
  /** Relative strength, 0..1: the loudest hit of the reading is 1. */
  strength: number;
}

/**
 * Result of {@link PluginHost.readTrackOnsets}: one pass of the track's scene
 * loop, measured from audio.
 * @since SDK 3.24.0
 */
export interface TrackOnsets {
  /** How the onsets were found. Only `'audio'` today; a reader should ignore other values. */
  source: 'audio';
  /** Sample rate of the measured audio. */
  sampleRate: number;
  /** Length of the measured span (one scene loop), in seconds. */
  durationSec: number;
  /** The scene tempo `beat` was counted at. */
  bpm: number;
  /** In time order. */
  onsets: TrackOnset[];
  /** True when more than `maxCount` onsets were found and the weakest were dropped. */
  truncated: boolean;
}

/**
 * `details.reason` of a busy `readTrackOnsets` rejection
 * (`PluginError('ENGINE_ERROR')`, `details.retryable: true`). The list is
 * `TRACK_ONSETS_BUSY_REASONS`.
 * @since SDK 3.24.0
 */
export type TrackOnsetsBusyReason = 'TRANSPORT_PLAYING' | 'TRANSITION_RENDER_IN_PROGRESS';

/**
 * Every `TrackOnsetsBusyReason`, as a list (mirrors the SDK's `TRACK_ONSETS_BUSY_REASONS`, S-411).
 * @since SDK 3.24.0
 */
export const TRACK_ONSETS_BUSY_REASONS = [
  'TRANSPORT_PLAYING',
  'TRANSITION_RENDER_IN_PROGRESS',
] as const satisfies readonly TrackOnsetsBusyReason[];

/**
 * Options for {@link PluginHost.exportTracksAsMidiBundle}.
 * @since SDK 1.1.0
 */
export interface ExportMidiBundleOptions {
  /** Default ZIP filename suggested in the save dialog (without extension). */
  defaultName?: string;
}

/**
 * Result of {@link PluginHost.exportTracksAsMidiBundle}.
 * @since SDK 1.1.0
 */
export type ExportMidiBundleResult =
  | { success: true; filePath: string; trackCount: number; skippedCount: number }
  | { success: false; canceled: true }
  | { success: false; canceled?: false; error: string };

// ============================================================================
// Audio Processing Bridge (SDK 1.2.0 — design §16)
// ============================================================================

/**
 * Result from {@link PluginHost.exportTrackAudio}.
 * @since SDK 1.2.0
 */
export interface ExportTrackAudioResult {
  /** Absolute path to the temp WAV. */
  path: string;
  /** BPM used for the render (from project tempo or clip source). */
  bpm: number;
  /** Clip duration in milliseconds. */
  durationMs: number;
  /**
   * @deprecated Always undefined: the host no longer takes a copy-source fast
   * path (sas-app S-258 renders every export the same way). Kept so existing
   * readers still compile.
   */
  fromCopyFastPath?: boolean;
}

/**
 * Result from {@link PluginHost.processAudio}.
 * @since SDK 1.2.0
 */
// --- Vocal rendering (@since SDK 3.4.0) -------------------------------------

/** One syllable: what to say, at what pitch, when, and how coloured. */
export interface VocalSyllableSpec {
  text: string;
  /** Target MIDI note. The speaker's own intonation is discarded entirely. */
  midi: number;
  startSec: number;
  durSec: number;
  /** >1 shrinks the apparent head, <1 enlarges it. Range 0.25-4, default 1. */
  formantWarp?: number;
  /** 0-1, lerps aperiodicity toward fully noisy — breath. Default 0. */
  breath?: number;
  /** Semitones of seeded F0 random-walk. Range 0-12, default 0. */
  jitter?: number;
  /**
   * Pitch treatment (@since SDK 3.5.0) — Krims' flow taxonomy as a knob:
   * 'lock' sung (default) · 'natural' spoken, the analyzed contour kept and
   * only transposed · 'contour' between: the contour's SHAPE survives,
   * recentered on the note.
   */
  pitchMode?: 'lock' | 'natural' | 'contour';
  /** contour only: 0 = lock, 1 = full speech contour. Default 1. */
  contourDepth?: number;
  /** natural only: semitones the kept contour is shifted by. Default 0. */
  transposeSemitones?: number;
  /**
   * 'fill' stretches the vowel nucleus to the slot (sung, default);
   * 'natural' keeps the spoken rate placed at the slot onset (rap diction —
   * filling stair-steps a speech contour into a slow glide); 'vowel' is fill
   * whose deep compression keeps onset consonants and drops the tail instead
   * of chipmunking uniformly (@since SDK 3.8.0).
   */
  timeMode?: 'fill' | 'natural' | 'vowel';
  /**
   * Per-syllable accent, 0-4, applied after the edge fades. Relative WITHIN a
   * lane only — each rendered lane is peak-normalized, so lane loudness must
   * ride setTrackVolume instead.
   */
  gain?: number;
  /** Play the fragment reversed — an exhale becomes a credible inhale. */
  reverse?: boolean;
  /** 'inhale' renders the raw fragment as breath: no analysis, no pitch. */
  kind?: 'syllable' | 'inhale';
  // --- Expression engine (@since SDK 3.8.0, vox spec v3) ---------------------
  /**
   * Pitch approach time-constant in ms. 0 (default) is the hard autotune
   * lock; ~60 is a natural singer; small values are the T-Pain dial.
   */
  retuneMs?: number;
  /** Onset approach from this many cents below — phrase-entry scoops. */
  scoopCents?: number;
  /** How long the scoop takes to settle. Default 120. */
  scoopMs?: number;
  /**
   * Glide in from this previous note (legato). Senders set it when the gap to
   * the previous syllable on the lane is small; omit for a fresh entrance.
   */
  legatoFromMidi?: number;
  /** Slow seeded intonation wander in cents — human pitch instability. */
  driftCents?: number;
  /**
   * Vibrato. Onsets LATE into sustained notes (real singers do), with a
   * loudness wobble coupled to the pitch wobble via ampDepth.
   */
  vibrato?: {
    rateHz?: number;
    depthCents?: number;
    onsetMs?: number;
    riseMs?: number;
    ampDepth?: number;
    phaseDeg?: number;
  };
  /** Loudness shape over the syllable: swell in, fall away, or punch. */
  envelope?: 'none' | 'swell' | 'fall' | 'accent';
  /** Time-varying breathiness [start, end] — breathy onsets, aspirated tails. */
  breathiness?: [number, number];
  /**
   * Melisma: several pitch targets inside ONE syllable's vowel (gospel runs).
   * durSec shares are normalized across the slot; retuneMs glides the steps.
   */
  pitches?: Array<{ midi: number; durSec: number }>;
  /**
   * 'nucleus' places the VOWEL on the beat and lets onset consonants lean in
   * early — singers align vowels to the grid, not consonant starts.
   */
  align?: 'start' | 'nucleus';
  /** Trained-singer resonance (~2.9 kHz), 0..1 — applied to voiced frames. */
  singersFormant?: number;
  /** Spectral brightness tilt, -1..1 (±6 dB/oct about 1 kHz, clamped). */
  tilt?: number;
  /**
   * Whole word this syllable belongs to plus a per-instance id. Consecutive
   * syllables sharing a wordId are synthesized as ONE utterance and sliced at
   * f0 gaps, so within-word coarticulation survives instead of sounding
   * spelled out.
   */
  word?: string;
  wordId?: number;
}

export interface RenderVocalLineRequest {
  syllables: VocalSyllableSpec[];
  /** System voice name; the host picks a default when omitted. */
  ttsVoice?: string;
  durationSec: number;
  /**
   * Per-lane decorrelation (@since SDK 3.8.0): seeded pitch/timing/vibrato
   * offsets. Give each lane of a unison group a different seed and the clones
   * become a choir; identical seeds render bit-identically.
   */
  humanize?: {
    seed?: number;
    pitchCents?: number;
    timingMs?: number;
    vibratoJitter?: number;
  };
}

export interface RenderVocalLineResult {
  /** Absolute path to the rendered WAV, ready for `writeAudioClip`. */
  filePath: string;
  durationSec: number;
  /**
   * Syllables that carried no pitch. An almost-entirely-unvoiced voice
   * (macOS "Whisper") reports every one: it renders as breath, not melody.
   */
  unvoicedIndices: number[];
}

// --- Downloadable vocal models (@since SDK 3.6.0) ---------------------------

export interface VocalModelVoiceInfo {
  /** Voice id for `ttsVoice` configs: 'piper:en_US-lessac-medium', 'kokoro:af_bella'. */
  id: string;
  label: string;
}

export interface VocalModelStatusInfo {
  id: string;
  label: string;
  family: 'piper' | 'kokoro';
  sizeMB: number;
  license: string;
  state: 'not_installed' | 'downloading' | 'installed' | 'error';
  /** 0-100 while downloading — poll listVocalModels for live progress. */
  progressPct?: number;
  error?: string;
  voices: VocalModelVoiceInfo[];
}

export interface PluginSystemVoice {
  name: string;
  locale?: string;
}

export interface ProcessAudioResult {
  /** Absolute path to the final processed WAV. */
  outputPath: string;
}

/**
 * Discriminated union of operations that {@link PluginHost.processAudio}
 * understands. The bundled binary may implement a subset; unsupported ops
 * throw NOT_IMPLEMENTED at call time.
 *
 * @since SDK 1.2.0
 */
export type AudioProcessingOp =
  | { tool: 'normalize' }
  | { tool: 'compress'; params?: { threshold?: number; ratio?: number } }
  | { tool: 'eq'; params?: { low_gain?: number; mid_gain?: number; high_gain?: number } }
  | { tool: 'reverb'; params?: { room_size?: number; dry_wet?: number } }
  | { tool: 'pitch-shift'; params: { semitones: number } }
  | { tool: 'time-stretch'; params: { target_bpm: number; source_bpm?: number } }
  | { tool: 'filter'; params: { type: 'lowpass' | 'highpass'; cutoff: number } }
  | { tool: 'gain'; params: { db: number } }
  | { tool: 'limit' }
  | { tool: 'trim'; params?: { start?: number; end?: number } };

export interface PostProcessOptions {
  /** Snap notes to grid (default: true) */
  quantize?: boolean;
  /** Grid size: '1/4', '1/8', '1/16', '1/32', '1/8T', '1/16T' (default: '1/16') */
  quantizeGrid?: string;
  /** Quantize strength 0-100 (default: 75) */
  quantizeStrength?: number;
  /** Swing amount 0-100 (default: 0) */
  swing?: number;
  /** Humanize timing/velocity variation 0-100 (default: 0) */
  humanize?: number;
  /** Enforce diatonic scale (default: false). Uses scene key/mode. */
  enforceScale?: boolean;
  /** Clamp notes to pitch range [low, high] */
  clampRegister?: [number, number];
  /** Remove overlapping notes on the same channel (default: true). Notes
   *  flagged `slide: true` keep their overlap onto a DIFFERENT next pitch —
   *  the 303 legato glide. @see PluginMidiNote.slide */
  removeOverlaps?: boolean;
}

// ============================================================================
// Context Types
// ============================================================================

export interface MusicalContext {
  key: string;           // 'C', 'D', 'Eb', 'F#', etc.
  mode: string;          // 'major', 'minor', 'dorian', 'mixolydian', etc.
  bpm: number;           // 20-960
  bars: number;          // Scene length in bars
  genre: string | null;  // 'Drum & Bass', 'Lo-fi Hip Hop', etc.
  /**
   * The SCENE's time signature ("N/D", e.g. '4/4', '3/4', '6/8') on hosts
   * ≥ 2.50; earlier hosts returned the project-level value (which was
   * always '4/4' in practice).
   */
  timeSignature: string;
  chordProgression: PluginChordTiming[];
  /**
   * Scene's natural-language contract prompt (e.g. "dark psytrance, 130 BPM").
   * Null when no contract is set. Auto-prefixed to the LLM by
   * host.generateWithLLM. @since SDK 1.2.0
   */
  contractPrompt: string | null;
}

export interface PluginChordTiming {
  /** Chord symbol: 'Cm7', 'G', 'Fmaj7', etc. */
  symbol: string;
  /** Start position in quarter notes */
  startQn: number;
  /** End position in quarter notes */
  endQn: number;
}

/** Full generation context — includes concurrent track MIDI data */
export interface PluginGenerationContext {
  chordProgression: {
    key: { tonic: string; mode: string };
    chordsWithTiming: PluginChordTiming[];
    genre: string | null;
  };
  concurrentTracks: PluginConcurrentTrackInfo[];
  /**
   * Count of tracks dropped entirely because their notes would have
   * pushed the running total past the cross-track budget. @since SDK 1.2.0
   */
  truncatedTrackCount?: number;
}

export interface PluginConcurrentTrackInfo {
  trackId: string;
  role: string | undefined;
  presetCategory: string | null;
  /** Notes organized by which chord they fall under */
  notesByChord: PluginChordSegment[];
  /** User-typed prompt that produced this track's MIDI. @since SDK 1.2.0 */
  prompt?: string;
  /** True when the host capped this track's notes (per-track budget). */
  truncated?: boolean;
  /** Original note count before per-track truncation. */
  originalNoteCount?: number;
  /**
   * Track display name — CONTEXT/DISPLAY ONLY (prompts, pickers). Never an
   * identifier: names are non-unique and mutable; use `trackId`/`dbId` for
   * any lookup. @since SDK 2.42.0
   */
  name?: string;
  /** Stable DB row id (`tracks.id`) — correlates with `pinTrackDbIds` and
   *  `listSceneTracks()` entries. @since SDK 2.42.0 */
  dbId?: string;
  /**
   * True when this track was pinned via
   * `PluginGenerationContextOptions.pinTrackDbIds` — i.e. it is REFERENCE
   * material the caller explicitly asked to write against, exempt from the
   * note budget. Formatters render pinned tracks in a distinct REFERENCE
   * block. @since SDK 2.42.0
   */
  pinned?: boolean;
}

/**
 * Options for `getGenerationContext`. @since SDK 2.42.0
 */
export interface PluginGenerationContextOptions {
  /**
   * DB row ids (`tracks.id`) of reference tracks that must ALWAYS be included
   * whole — exempt from the cross-track note budget (ambient tracks fill the
   * remaining budget). Powers "write in counterpoint against THESE tracks".
   * Unknown ids and tracks without saved MIDI are ignored.
   */
  pinTrackDbIds?: readonly string[];
}

export interface PluginChordSegment {
  chord: string;
  chordRangeQn: [number, number];
  notes: PluginMidiNote[];
}

// ============================================================================
// Transport Types
// ============================================================================

export interface TransportEvent {
  type: 'play' | 'stop' | 'pause' | 'bpmChange' | 'positionChange';
  bpm?: number;
  position?: number;       // in seconds
  isPlaying?: boolean;
}

/**
 * Surge XT availability snapshot for panel prerequisite gates.
 * @since SDK 2.45.0
 */
export interface SurgeXtStatus {
  /** Surge XT is installed on this machine. */
  installed: boolean;
  /** An install kicked off via installSurgeXt (or the setup flow) is running. */
  installing: boolean;
  /** Human-readable progress line while installing. */
  progressMessage?: string;
}

export interface DeckBoundaryEvent {
  deckId: string;          // 'loop-a', 'loop-b'
  bar: number;             // Current bar number (1-based)
  beat: number;            // Current beat within bar (1-based)
  loopCount: number;       // How many loops completed
  /**
   * Stream-time sample index produced by the audio device at the moment
   * the loop wrapped, captured in the audio thread by the engine's
   * AudioBoundaryProbe. Pairs with `boundaryHostTimeNs` so the recorder
   * can split takes at the exact recorder-sample that corresponds to
   * this boundary. Optional: `undefined` (or `-1` from the engine) means
   * the audio-thread anchor was unavailable and the consumer should
   * fall back to non-sample-perfect alignment.
   */
  boundaryAudioSamplePosition?: number;
  /**
   * Monotonic host-time (nanoseconds) at the audio block in which the
   * loop wrap was detected. Same clock as
   * the audio callback context's `hostTimeNs`. Pairs with the
   * recorder's per-block host-time stamps to compute the recorder-sample
   * at this boundary. Optional, see `boundaryAudioSamplePosition`.
   */
  boundaryHostTimeNs?: number;
}

export interface PluginTransportState {
  isPlaying: boolean;
  isPaused: boolean;
  bpm: number;
  position: number;        // in seconds
  timeSignature: string;
}

/**
 * Mono peak level for a single track, as reported by `getTrackLevels()`.
 * Drives the cosmetic per-track strip meters. `peakDb` is the max of the
 * L/R channels, floored at -120 (the "no signal" sentinel).
 * @since SDK 2.21.0
 */
export interface PluginTrackLevel {
  /** the legacy engine track id — matches `PluginTrackHandle.id`. */
  trackId: string;
  /** Mono peak in dBFS (max of L/R), floored at -120. */
  peakDb: number;
  /** Latched overload since the last poll. */
  clipped: boolean;
}

export interface PluginSceneInfo {
  id: string;
  name: string;
  isMuted: boolean;
}

/** Scene-level contract/context state passed to plugin UIs as a prop */
export interface PluginSceneContext {
  /** Whether a contract has been generated (genre or contractPrompt exists AND chords exist) */
  hasContract: boolean;
  /** Original user prompt text (e.g., "dark psytrance"). Null if none. */
  contractPrompt: string | null;
  /** Extracted genre. Null if none. */
  genre: string | null;
  /** Musical key. Null if no chord progression. */
  key: { tonic: string; mode: string } | null;
  /** Chord symbols (e.g., ["Cm", "Fm", "G"]). Empty if no chords. */
  chords: string[];
  /** BPM from project tempo */
  bpm: number;
  /** Scene length in bars */
  bars: number;
  /** Whether any synth tracks exist in this scene */
  hasTracks: boolean;
  /** Whether bulk generation is currently in progress */
  isBulkGenerating: boolean;
  /**
   * Scene kind. A 'transition' scene bridges two other scenes (the
   * transition-as-scene feature) and unlocks the crossfade-track UI in the
   * instrument panels; ordinary scenes are 'scene'. Absent on older hosts.
   * @since SDK 2.22.0
   */
  sceneType?: 'scene' | 'transition';
  /** For a transition scene, the DB id of the scene it bridges FROM (origin). Null otherwise. @since SDK 2.22.0 */
  transitionFromSceneId?: string | null;
  /** For a transition scene, the DB id of the scene it bridges TO (target). Null otherwise. @since SDK 2.22.0 */
  transitionToSceneId?: string | null;
  /**
   * Collapsed chord segments with quarter-note timing — the display twin of
   * `chords` for panels that want to RENDER harmony against time (piano-roll
   * overlays, per-beat chord strips). Chords are stored one entry per beat
   * and may change at ANY integer beat (sub-bar harmonic rhythm), so a
   * segment's [startQn, endQn) is not necessarily bar-aligned. Absent on
   * older hosts. @since host 2.42.0
   */
  chordTiming?: PluginChordTiming[];
  /**
   * The scene's time signature as "N/D" (e.g. '3/4', '6/8'). Absent on
   * older hosts ⇒ treat as '4/4'. @since SDK 2.50.0
   */
  timeSignature?: string;
}

/** Placeholder track state for the progressive bulk-add UX */
export interface BulkAddPlaceholderTrack {
  id: string;
  planIndex: number;
  role: string;
  description: string;
  status: 'planned' | 'creating' | 'completed' | 'failed';
  error?: string;
}

export type TransportEventListener = (event: TransportEvent) => void;
export type DeckBoundaryListener = (event: DeckBoundaryEvent) => void;
export type SceneChangeListener = (sceneId: string | null) => void;
export type UnsubscribeFn = () => void;

/**
 * Drawer tab a reveal request may ask for. Mirrors the `DrawerTab` values
 * `TrackDrawer` supports; a panel that doesn't offer the tab ignores it.
 * @since SDK 3.20.0
 */
export type PluginRevealDrawerTab = 'fx' | 'history' | 'edit' | 'freeze' | 'pick' | 'import';

/**
 * A host request to reveal one track in its panel (see
 * `PluginHost.onRevealRequest`). At least one of `trackId` / `trackDbId` is
 * set. The host has already opened the panel and scrolls/highlights the row;
 * the panel only applies UI state it owns.
 * @since SDK 3.20.0
 */
export interface PluginRevealRequest {
  /** Engine track id (`PluginTrackHandle.id`). */
  trackId?: string;
  /** DB track id (`PluginTrackHandle.dbId`). */
  trackDbId?: string;
  /** Open the track's drawer to this tab. Omitted: leave the drawer as it is. */
  drawerTab?: PluginRevealDrawerTab;
  /** Correlates the request with the host's reveal/ack bookkeeping. */
  requestId?: string;
}

/**
 * What a panel says of a request to the AI service.
 *
 * @since SDK 3.25.0
 */
export interface GenerationOptions {
  /** The track it is for. When that track is deleted, the request ends by itself. */
  trackId?: string;
  /** Ends the request: it throws `CANCELLED`. */
  signal?: AbortSignal;
}

// ============================================================================
// LLM Types
// ============================================================================

export interface LLMGenerationRequest {
  /** System prompt (instructions, role, output format) */
  system: string;
  /** User prompt (the actual request) */
  user: string;
  /** Max tokens for response (host may cap this) */
  maxTokens?: number;
  /** Expected response format hint */
  responseFormat?: 'text' | 'json';
  /**
   * If true, the host will NOT auto-prefix the user prompt with musical
   * context (key, BPM, chords, genre, etc.). Default: false (context IS
   * prefixed automatically).
   */
  skipContextPrefix?: boolean;
  /**
   * Thinking depth for the reasoning model behind this call (SDK 3.17.0).
   * OMIT for the host policy default (`GEMINI_THINKING.GENERATION_DEFAULT`);
   * `'HIGH'` only for genuinely hard joint problems.
   */
  thinkingLevel?: 'LOW' | 'HIGH';
}

export interface LLMGenerationResult {
  /** Raw response text */
  content: string;
  /** Tokens consumed */
  tokensUsed: number;
  /** Model that generated the response */
  model: string;
}

// ----------------------------------------------------------------------------
// Tool-use LLM types (Gemini-native shape, since SDK 2.4.0)
// ----------------------------------------------------------------------------
//
// Plugins that want a Claude-Code / VS-Code-agent-mode loop call
// `host.generateWithLLMTools(...)` with these shapes. The host forwards to
// the gateway's Gemini-native passthrough endpoint, where Google's API key
// is added centrally — plugins never see the raw key. Token usage is
// tracked by the gateway just like `generateWithLLM`.
//
// The shapes here are a deliberate subset of Gemini's REST `generateContent`
// surface. We do not pull in `@google/genai` as a dependency: with the
// gateway acting as a passthrough and the host owning auth, an SDK adds no
// value over typed JSON, and we keep tighter control of breaking changes.

/** A single part of a Gemini-style content block. */
export interface LLMPart {
  /** Plain text. Mutually exclusive with functionCall / functionResponse. */
  text?: string;
  /** A tool/function the model is asking the host to invoke. */
  functionCall?: {
    name: string;
    args: Record<string, unknown>;
    /**
     * Opaque signature returned by Gemini 3+ tool-use models. Must be echoed
     * verbatim when the assistant turn is replayed on a later iteration, or
     * the API rejects the request with a 400 ("Function call is missing a
     * thought_signature in functionCall parts."). Pre-Gemini-3 models leave
     * this undefined; preserving it round-trip is safe across families.
     */
    thoughtSignature?: string;
  };
  /** The result of a tool call, fed back into the loop on the next turn. */
  functionResponse?: {
    name: string;
    response: Record<string, unknown>;
  };
}

export interface LLMContent {
  /** 'user' = user/tool-result; 'model' = assistant. */
  role: 'user' | 'model';
  parts: LLMPart[];
}

export interface LLMFunctionDeclaration {
  name: string;
  description: string;
  /** JSON Schema. Use `type: 'object'` with `properties` for any tool. */
  parameters: {
    type: 'object';
    properties?: Record<string, unknown>;
    required?: string[];
  };
}

export interface LLMTool {
  functionDeclarations: LLMFunctionDeclaration[];
}

export interface LLMGenerationConfig {
  temperature?: number;
  topP?: number;
  topK?: number;
  maxOutputTokens?: number;
  /**
   * Thinking depth for reasoning-capable Gemini models (3.x Pro/Flash).
   *
   * OMIT to get the model's own default, which on Pro is full dynamic
   * thinking — the right choice for genuinely hard joint composition (the
   * ensemble plugin's N-voice counterpoint call). Set `'LOW'` only when the
   * model's job is small and the heavy lifting is mechanical downstream (the
   * arp plugin designs one short cell; `expandPattern` does the rest).
   *
   * Ignored by non-reasoning models.
   */
  thinkingLevel?: 'LOW' | 'HIGH';
}

export interface LLMSystemInstruction {
  parts: { text: string }[];
}

export interface LLMToolUseRequest {
  /**
   * Model ROLE (`best` / `lightweight`, SDK 3.17.0 `LLM_MODEL`) or a raw
   * Gemini id; resolved by `LLMService` via `resolveModelId`.
   */
  model: LLMModelRole | string;
  /** Conversation so far, including any tool-result turns. */
  contents: LLMContent[];
  /** System prompt as Gemini-native systemInstruction. */
  systemInstruction?: LLMSystemInstruction;
  /** Tool declarations the model may call. */
  tools?: LLMTool[];
  /**
   * Optional tool-call mode override. AUTO (default): model decides. ANY:
   * model must call a tool. NONE: never call tools, text only.
   */
  toolConfig?: {
    functionCallingConfig?: {
      mode?: 'AUTO' | 'ANY' | 'NONE';
      allowedFunctionNames?: string[];
    };
  };
  generationConfig?: LLMGenerationConfig;
}

export interface LLMUsageMetadata {
  promptTokenCount: number;
  candidatesTokenCount: number;
  totalTokenCount: number;
}

export interface LLMCandidate {
  content: LLMContent;
  finishReason?: string;
  index?: number;
}

export interface LLMToolUseResponse {
  candidates: LLMCandidate[];
  usageMetadata?: LLMUsageMetadata;
}

// ============================================================================
// Preset Types
// ============================================================================

export interface PluginPresetData {
  name: string;
  category: string;
  /** Base64-encoded plugin state — pass to setPluginState() */
  state: string;
}

/**
 * Options for shufflePreset().
 * @since SDK 2.44.0
 */
export interface ShufflePresetOptions {
  /**
   * The user's sound description ("muted trumpet", "warm analog pads").
   * Enables semantic (vector-proximity) preset retrieval on hosts that ship a
   * patch index; hosts without one ignore it and pick random-within-category.
   */
  description?: string;
  /**
   * Shuffle strategy:
   * - `'random'` (default): pure uniform random across eligible presets in the category.
   * - `'similar'`: step through the closest acoustic cousins of the track's pinned anchor preset.
   */
  mode?: 'random' | 'similar';
}

/** Result of shufflePreset() — the new preset that was applied */
export interface ShufflePresetResult {
  presetName: string;
  presetCategory: string;
}

// ============================================================================
// Settings Types
// ============================================================================

export interface PluginSettingsSchema {
  type: 'object';
  properties: Record<string, SettingDefinition>;
}

export interface SettingDefinition {
  type: 'string' | 'number' | 'boolean' | 'select';
  label: string;
  description?: string;
  default?: unknown;
  /** For 'select' type */
  options?: Array<{ label: string; value: string }>;
  /** For 'number' type */
  min?: number;
  max?: number;
}

export interface PluginSettingsStore {
  get<T>(key: string, defaultValue: T): T;
  set(key: string, value: unknown): void;
  getAll(): Record<string, unknown>;
  /** Subscribe to settings changes. Returns unsubscribe fn. */
  onChange(listener: (key: string, value: unknown) => void): UnsubscribeFn;
}

// ============================================================================
// Error Types
// ============================================================================

export type PluginErrorCode =
  | 'NOT_OWNED'              // Tried to modify a track not owned by this plugin
  | 'TRACK_NOT_FOUND'        // Track ID doesn't exist in engine
  | 'TRACK_LIMIT_EXCEEDED'   // Plugin has too many tracks
  | 'NO_ACTIVE_SCENE'        // No scene selected
  | 'ENGINE_ERROR'           // The legacy engine call failed
  | 'INVALID_MIDI'           // Malformed MIDI data
  | 'FILE_NOT_FOUND'         // Audio file doesn't exist
  | 'INVALID_FORMAT'         // Unsupported audio format
  | 'PLUGIN_NOT_FOUND'       // VST/AU plugin not installed
  | 'PLUGIN_NOT_INSTALLED'   // S&S generator plugin referenced by a track is not registered on this machine
  | 'LLM_BUDGET_EXCEEDED'    // Over token limit
  | 'LLM_UNAVAILABLE'        // Gateway unreachable
  | 'NOT_AUTHENTICATED'      // User not logged in
  | 'TIMEOUT'                // Operation timed out
  | 'CANCELLED'              // User cancelled the operation
  | 'INCOMPATIBLE'           // Plugin requires newer SDK version
  | 'CAPABILITY_DENIED'      // Plugin lacks required capability
  | 'PERMISSION_DENIED'      // Plugin is not authorized to access a restricted host bridge
  | 'SECRET_NOT_FOUND'       // Secret key doesn't exist
  | 'NO_PROJECT'             // No project is currently bound
  | 'VALIDATION_ERROR'       // Inputs failed schema/format validation
  | 'AUDIO_CAPTURE_DENIED'   // OS-level mic permission denied or input device unavailable
  | 'NOT_IMPLEMENTED'        // Feature not yet implemented by host/binary
  | 'TIME_SIGNATURE_UNSUPPORTED'; // Scene meter outside the plugin's supportedTimeSignatures (since SDK 2.50.0)

export class PluginError extends Error {
  public readonly code: PluginErrorCode;
  public readonly details?: Record<string, unknown>;

  constructor(
    code: PluginErrorCode,
    message: string,
    details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'PluginError';
    this.code = code;
    this.details = details;
  }
}

// ============================================================================
// Audio Recording (since SDK 2.1.0)
// ============================================================================

/**
 * Audio input device exposed by the audio engine. The `deviceId` is the
 * stable identifier returned by the engine's device manager and accepted as
 * the device argument to `startTrackRecording`.
 * @since SDK 2.1.0
 */
export interface AudioInputDevice {
  /** Stable device identifier — passed back to startTrackRecording. */
  deviceId: string;
  /** Human-readable device name (e.g., "MacBook Pro Microphone", "USB Mic"). */
  label: string;
  /** True if this is the system default input device. */
  isDefault: boolean;
  /** Number of input channels the device supports (1 = mono, 2 = stereo). */
  channelCount: number;
}

/**
 * Engine state snapshot that an audio-recording plugin needs before
 * starting a session.
 * @since SDK 2.1.0
 */
export interface RecordingTargetInfo {
  /** Engine device sample rate, e.g. 44100 or 48000. */
  engineSampleRate: number;
  /** Active scene id, or null when no scene is selected. */
  sceneId: string | null;
  /** True when a transition render lock is held — recorder must refuse. */
  isRenderLocked: boolean;
  /** Current project BPM. */
  bpm: number;
  /** Active scene length in bars (of `timeSignature` — see that field), or null when no scene. */
  bars: number | null;
  /**
   * Active scene's time signature as "N/D". Absent on older hosts ⇒ treat
   * as '4/4' (which is what `bars` historically assumed). @since SDK 2.50.0
   */
  timeSignature?: string;
  /**
   * Sample-perfect-recording compatibility (Path 2 gate). When false,
   * the recorder must refuse to start a session and surface
   * `recordingCompatibilityReason` to the user — the input and output
   * devices cannot be sample-aligned.
   *
   * - true + reason `same_device_shared_clock`: safe; takes will overlay
   *   perfectly with the loop they were recorded against.
   * - false + reason `different_devices_unsynced_clocks`: input and
   *   output are different devices on independent crystal oscillators
   *   that drift relative to each other. No software fix.
   * - false + reason `bluetooth_unstable_clock`: BT in/out has variable
   *   latency from the BT stack and unstable clock recovery.
   * - false + reason `input_device_not_configured` /
   *   `output_device_not_configured`: routing is incomplete.
   *
   * @since SDK 2.4.0
   */
  canRecordSamplePerfect?: boolean;
  recordingCompatibilityReason?: string;
}

/**
 * Engine metronome / click-track state exposed to recording plugins.
 * @since SDK 3.26.0
 */
export interface PluginMetronomeState {
  /** Whether the click track is currently enabled in the audio engine. False whenever `supported` is false. */
  enabled: boolean;
  /** Whether the active audio engine supports a metronome click. */
  supported: boolean;
  /** Human-readable explanation when `supported` is false. */
  reason?: string;
}

/**
 * The answer of `prepareTrackRecording`: the input runs, or why not, in words for the musician. `takeFirst`: a take tells
 * where the scene began in it (`deckStart`), so start the take, then the scene, and nothing of the first beat is missing.
 * Without it start the scene, then the take. @since SDK 3.25.0
 */
export type RecordingInputReady = { active: true; takeFirst?: boolean } | { active: false; reason: string };

/** A recording that ended by itself: `empty` when it left no file at all. `reason` is open: new ones may come. */
export interface RecordingEndedEvent {
  reason: string;
  empty: boolean;
}

/**
 * Event payload fired when the engine finalizes a recording chunk WAV
 * file (either at a boundary mark or at session stop).
 * @since SDK 2.1.0
 */
export interface RecordingChunkFinalizedEvent {
  /** Absolute path to the finalized WAV file on disk. */
  filePath: string;
  /** Zero-based chunk index within the active session. */
  chunkIndex: number;
  /** Duration of this chunk in milliseconds. */
  durationMs: number;
  /** WAV sample rate. */
  sampleRate: number;
  /** WAV channel count. */
  channels: number;
  /**
   * Sample-perfect-recording metadata (Path 2). When the chunk was
   * closed via a host-time-anchored `markRecordingChunkBoundary` call,
   * these fields carry recorder-local sample positions plus the
   * host-time at which the boundary fired. Undefined (or `-1` from the
   * engine) means the boundary lacked a host-time anchor (legacy path
   * or `stop()` finalize) — the recorder plugin should fall back to
   * non-sample-perfect concatenation in that case.
   * @since SDK 2.4.0
   */
  recorderSampleStart?: number;
  recorderSampleEnd?: number;
  boundaryHostTimeNs?: number;
  /**
   * Where deck A was at the output when this chunk's own first frame was captured, in engine frames from the scene's
   * start (not from a loop range's). No latency is taken off. Undefined when the deck did not play, for a take that was
   * recovered after a crash, and on an engine that does not say it.
   */
  deckPositionFrames?: number;
  /**
   * Deck A did not play at this chunk's first frame, and began in it: the frame of this file at which its start was at
   * the output, and the deck's place there, counted as `deckPositionFrames` is. Undefined when it is not known.
   */
  deckStart?: { chunkFrame: number; deckPositionFrames: number };
}

// ============================================================================
// Plugin Manifest (on-disk plugin.json)
// ============================================================================

export interface PluginManifest {
  id: string;
  displayName: string;
  version: string;
  description: string;
  generatorType: GeneratorType;
  main: string;               // e.g., 'dist/index.js'
  renderer?: string;           // e.g., 'dist/ui.bundle.js' (UMD bundle for renderer)
  icon?: string;               // e.g., 'assets/icon.svg'
  author?: string;
  license?: string;
  minHostVersion?: string;
  capabilities?: PluginCapabilities;
  settings?: Record<string, SettingDefinition>;
  builtIn?: boolean;
  repository?: string;         // e.g., 'https://github.com/user/my-plugin'
  /** See GeneratorPlugin.requiresRuntime. Mirrored here so plugin-loader can
   *  act on it from disk without instantiating the plugin. Default: false. */
  requiresRuntime?: boolean;
  /**
   * Scene time signatures this plugin can author content for. Array entries
   * are exact meters ('3/4') or denominator-family wildcards ('*\/4', '*\/8'
   * — star-slash-denominator); the string '*' means fully meter-agnostic.
   * Absent ⇒ ['4/4'] (the safe back-compat default: every pre-2.50 plugin
   * keeps working exactly as today in 4/4 scenes). For scenes whose meter
   * falls outside the declaration the host DISABLES the panel chrome and
   * REFUSES content writes (createTrack, writeMidiClip, sample placement,
   * stems, recording) with `TIME_SIGNATURE_UNSUPPORTED`; read paths stay
   * open. @since SDK 2.50.0
   */
  supportedTimeSignatures?: string[] | '*';
}

export interface PluginCapabilities {
  requiresLLM?: boolean;
  requiresSurgeXT?: boolean;
  requiresNetwork?: boolean;
  /** Allowed network hosts for httpRequest (e.g., ['api.splice.com']) */
  network?: { allowedHosts?: string[] };
  /** Plugin needs native file dialog access */
  fileDialog?: boolean;
  /**
   * Plugin needs microphone / line-in capture. Gates the recording host
   * methods (getAudioInputDevices, startTrackRecording, etc).
   * @since SDK 2.1.0
   */
  audioCapture?: boolean;
  /**
   * Plugin animates tracks it does not own via the declarative animate
   * surface (getAnimateState / setAnimation / removeAnimation /
   * refreshAnimations). THE single sanctioned exception to the ownership
   * model — granted to the built-in Animate panel; treat any other request
   * for it as a design smell, not a template. Does NOT unlock any direct
   * per-track mutator (those stay `assertOwned`-gated).
   * @since SDK 2.64.0
   */
  crossTrackAutomation?: boolean;
  /**
   * Process names this plugin may drive via `automateExternalApp` (exact
   * match against `ExternalAppRequest.app`, e.g. ['Synthesizer V Studio 2
   * Pro']). Absent or empty = no desktop automation at all.
   * @since SDK 3.15.0
   */
  externalApps?: string[];
  /**
   * Plugin may call `fetchUrlText` to read a page or document the user links.
   * Every origin still needs the user's consent, per plugin, remembered by the
   * host; the declaration only lets the plugin ask.
   * @since SDK 3.23.0
   */
  urlText?: boolean;
}

// ============================================================================
// Phase 2: File System Types
// ============================================================================

export interface PluginFileDialogOptions {
  title?: string;
  defaultPath?: string;
  filters?: Array<{ name: string; extensions: string[] }>;
  /** For open dialog: allow selecting multiple files */
  multiSelections?: boolean;
  /** For open dialog: allow selecting directories */
  directories?: boolean;
}

export interface PluginDownloadOptions {
  /** HTTP headers to include */
  headers?: Record<string, string>;
  /** Overwrite if file exists (default: false) */
  overwrite?: boolean;
  /** Timeout in milliseconds (default: 120000 — original-quality audio is big) */
  timeoutMs?: number;
}

/** Options for `PluginHost.writePluginFile`. @since SDK 3.14.0 */
export interface PluginWriteFileOptions {
  /** Replace an existing file. Default true. */
  overwrite?: boolean;
}

/** A file inside the plugin's data directory. @since SDK 3.14.0 */
export interface PluginFileEntry {
  /** Base name. */
  name: string;
  /** Absolute path. */
  path: string;
  /** Path relative to the plugin's data directory (forward slashes). */
  relativePath: string;
  size: number;
  mtimeMs: number;
  isDirectory: boolean;
}

/** Which platform automation ran on. @since SDK 3.15.0 */
export type ExternalAppPlatform = 'darwin' | 'win32' | 'linux';

/**
 * One desktop-automation request for `PluginHost.automateExternalApp`. `app`
 * is the target's process name and must appear in the manifest's
 * `capabilities.externalApps`. @since SDK 3.15.0
 */
export type ExternalAppRequest =
  /** The title of the app's front window ('' when it has none). */
  | { app: string; action: 'windowTitle' }
  /** Bring the app to the front. */
  | { app: string; action: 'activate' }
  /** Click a native menu item by path, e.g. ['File','Save'] or ['File','Export','Export and Overwrite']. Reports `enabled`; a disabled item is NOT clicked. */
  | { app: string; action: 'menuClick'; menuPath: string[] }
  /** Send a keystroke to the app (it is activated first). `key` is a single character or a key name ('return','escape','space','tab'); modifiers as listed. */
  | { app: string; action: 'keystroke'; key: string; modifiers?: Array<'command' | 'shift' | 'option' | 'control'> };

/** Outcome of `PluginHost.automateExternalApp`. @since SDK 3.15.0 */
export interface ExternalAppResult {
  ok: boolean;
  platform: ExternalAppPlatform;
  /** windowTitle: the title. */
  title?: string;
  /** menuClick: whether the item was enabled (and therefore clicked). */
  enabled?: boolean;
  /** When !ok: 'unsupported-platform' | 'capability-denied' | 'accessibility-denied' | 'app-not-running' | 'not-found' | 'error'. */
  reason?: string;
  /** Human-readable detail for the reason. */
  detail?: string;
}

// ============================================================================
// Text from a link (since SDK 3.23.0)
// ============================================================================

/** One `PluginHost.fetchUrlText` request. @since SDK 3.23.0 */
export interface UrlTextRequest {
  /** The link the user gave: `https:` (or `http:`, consented separately). */
  url: string;
  /** Upper bound on returned characters; the host clamps it to 200 000. */
  maxChars?: number;
  /** One line shown in the host's consent prompt, e.g. "Use this page as the lyric context". */
  purpose: string;
}

/** Why `fetchUrlText` returned no text. @since SDK 3.23.0 */
export type UrlTextFailureReason =
  /** The manifest does not declare `capabilities.urlText`. */
  | 'capability-denied'
  /** The user refused, or dismissed, consent for this plugin and origin. */
  | 'denied'
  | 'invalid-url'
  /** Not `https:` or `http:`. */
  | 'unsupported-scheme'
  /** The host or a redirect resolves to a loopback, private, link-local or otherwise non-public address. */
  | 'blocked-address'
  | 'too-many-redirects'
  /** The body is not text (an image, a PDF, a binary). */
  | 'not-text'
  /** The body passed the byte cap. */
  | 'too-large'
  /** The final response was not 2xx; see `status`. */
  | 'http-error'
  | 'timeout'
  /** DNS, TLS or connection failure. */
  | 'network';

/** Outcome of `PluginHost.fetchUrlText`. @since SDK 3.23.0 */
export interface UrlTextResult {
  ok: boolean;
  /** When !ok. */
  reason?: UrlTextFailureReason;
  /** Human-readable detail for the reason (never needed to branch on). */
  detail?: string;
  /** The final HTTP status, when a response arrived. */
  status?: number;
  /** Readable text: HTML reduced to its text, a Google Doc as its plain-text export. */
  text?: string;
  /** The page's `<title>`, when it has one. */
  title?: string;
  /** The URL after redirects (and after the Google Docs export rewrite). */
  finalUrl?: string;
  /** The response's media type, without parameters (e.g. `text/html`). */
  contentType?: string;
  /** `text` was cut at the character cap. */
  truncated?: boolean;
}

// ============================================================================
// Arrangement outline (since SDK 3.23.0)
// ============================================================================

/** One section of the song: one occurrence of a scene. @since SDK 3.23.0 */
export interface ArrangementOutlineSection {
  /** This occurrence's id in the arrangement (stable while the section stays placed). */
  instanceId: string;
  sceneId: string;
  sceneName: string;
  /** The user's name for this section in the arrangement ("Chorus", "Verse 2"), when set. */
  label?: string;
  /** Its song-form role (intro, verse, chorus, bridge, drop …), lower-case, when the arrangement carries one; hosts never guess it from names. */
  role?: string;
  /** First song bar, 1-based (the first section starts at 1). */
  startBar: number;
  /** Length in bars. */
  bars: number;
  /** 1-based: which time this scene plays in the song (the 2nd chorus = 2). */
  occurrence: number;
}

/** The song order from `PluginHost.getArrangementOutline`. @since SDK 3.23.0 */
export interface ArrangementOutline {
  /** In play order. */
  sections: ArrangementOutlineSection[];
  /** Bars before bar 1 that lead in to the first section (contract 0.14.0); absent or 0 when none. */
  pickupBars?: number;
}

// ============================================================================
// Song lyrics (since SDK 3.24.0) — mirrored verbatim from the SDK (S-406; parity: song-lyrics-sdk-parity.s406.test.ts)
// ============================================================================

/**
 * A section's song-form role, the model's (or the user's) reading of its
 * label and position. Free text: the suggestions are the common forms, not a
 * closed list, and hosts and plugins never derive a role from a label in code.
 * Stored lower-case. @since SDK 3.24.0
 */
export type SongRole =
  | 'intro'
  | 'verse'
  | 'pre-chorus'
  | 'chorus'
  | 'post-chorus'
  | 'hook'
  | 'refrain'
  | 'bridge'
  | 'breakdown'
  | 'build'
  | 'drop'
  | 'interlude'
  | 'solo'
  | 'outro'
  // eslint-disable-next-line @typescript-eslint/ban-types -- the SDK's own spelling: free text that keeps the suggestions in autocomplete
  | (string & {});

/** One turn of a section's words chat. @since SDK 3.24.0 */
export interface SongLyricsHint {
  role: 'user' | 'model';
  text: string;
  /** Epoch ms. */
  at: number;
}

/** The words of one placement (one arrangement instance). @since SDK 3.24.0 */
export interface SongLyricsSection {
  sceneId: string;
  /** The vocal reading's anchor track (DB id) that sings here; `null` = instrumental or not claimed yet. */
  voiceTrackDbId: string | null;
  role?: SongRole;
  /** The words sung in THIS placement, one line per phrase. */
  lines: string[];
  /** Locked line indexes, ascending. */
  locks: number[];
  /** This section's words chat, oldest first. */
  hints: SongLyricsHint[];
  /** Sings the words of that placement (same scene); `lines` mirrors it. */
  sameAs?: string;
  /** 0-based take in the reading's alternatives group, once rendered. */
  take?: number;
  /** The plugin's signature of the lines its last render sang; `lines` moving past it = the take is stale. */
  renderedSig?: string;
  /** Epoch ms of the last change to `lines`. */
  writtenAt?: number;
}

/** Words with no placement: a section whose placement was removed, or an extra verse. @since SDK 3.24.0 */
export interface SongLyricsSpareVerse {
  sceneId: string;
  voiceTrackDbId: string | null;
  lines: string[];
  /** The removed placement's instanceId, when it came from one. */
  from?: string;
}

/** The song lyric document: one per arrangement, host-owned. @since SDK 3.24.0 */
export interface SongLyrics {
  version: 1;
  arrangementId: string;
  /** The one song description; '' when none. */
  description: string;
  /** By `instanceId`. Order comes from the arrangement outline. */
  sections: Record<string, SongLyricsSection>;
  spare: SongLyricsSpareVerse[];
  /** Epoch ms. */
  updatedAt: number;
}

/** `setSectionLyrics`' patch: present fields change, `null` clears. @since SDK 3.24.0 */
export interface SongLyricsSectionPatch {
  lines?: string[];
  locks?: number[];
  hints?: SongLyricsHint[];
  role?: SongRole | null;
  sameAs?: string | null;
  take?: number | null;
  renderedSig?: string | null;
  voiceTrackDbId?: string | null;
}

/** Why a song-lyrics write was refused (`PluginError` details `reason`). @since SDK 3.24.0 */
export type SongLyricsWriteFailure =
  | 'no-arrangement'      // no project bound, or it has no arrangement
  | 'unknown-section'     // instanceId not placed in the bound arrangement
  | 'invalid-patch'       // wrong type, unknown field, line break in a line
  | 'too-long'            // over a SONG_LYRICS_LIMITS cap that is not trimmed
  | 'same-as-lines'       // lines written to a section that repeats another
  | 'same-as-unknown'     // sameAs names no placement, or itself
  | 'same-as-other-scene' // sameAs names a placement of another scene
  | 'same-as-cycle'       // sameAs would loop
  | 'not-owned';          // voiceTrackDbId not this plugin's, or the section is claimed by another plugin (code NOT_OWNED)

/** What an `onSongLyricsChanged` call changed, when the host knows. @since SDK 3.24.0 */
export interface SongLyricsChange {
  /** The sections written (mirrors of a written section included). */
  instanceIds?: string[];
  /** The description changed. */
  description?: boolean;
  /** The writing plugin's id; absent for the host's own writers (the tab, the agent, arrangement edits). */
  byPluginId?: string;
}

// ============================================================================
// Phase 2: Network Types
// ============================================================================

export interface PluginHttpRequestOptions {
  url: string;
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH';
  headers?: Record<string, string>;
  body?: string | Record<string, unknown>;
  /** Timeout in milliseconds (default: 30000) */
  timeoutMs?: number;
}

export interface PluginHttpResponse {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  body: string;
}

// ============================================================================
// Credential Management Types (SDK 3.7.0)
// ============================================================================

export type PluginCredentialState =
  | 'unconfigured' // no profile stored
  | 'key-only'     // profile stored, no OAuth tokens
  | 'authorizing'  // browser flow in flight
  | 'connected'    // tokens present (valid or refreshable)
  | 'expired';     // tokens present but expired/refresh-failed

export interface PluginCredentialStatus {
  state: PluginCredentialState;
  /** Which profile FIELD NAMES exist (never values) — renders "API key saved". */
  profileFields: string[];
  /** Access-token expiry (epoch ms) when the provider reported one. */
  expiresAt?: number;
  /** While 'authorizing': the browser URL, for a "copy login link" fallback. */
  authorizeUrl?: string;
  error?: string;
}

export interface PluginOAuth2AuthorizeRequest {
  /** Plugin-chosen provider id, e.g. 'freesound'. Namespaces the stored secrets. */
  providerId: string;
  /** Provider authorize endpoint. Hostname must be in network.allowedHosts. */
  authorizeUrl: string;
  /** Provider token endpoint. Hostname must be in network.allowedHosts. */
  tokenUrl: string;
  /** Profile field holding the OAuth client id (default 'client_id'). */
  clientIdField?: string;
  /** Profile field holding the OAuth client secret (default 'client_secret'). */
  clientSecretField?: string;
  /** http://localhost:<port>/<path> or 127.0.0.1 — the port is parsed from here. */
  redirectUri: string;
  scopes?: string[];
  /** Extra query params for the authorize URL (provider quirks). */
  extraAuthParams?: Record<string, string>;
  /** Flow timeout in ms (default 300000). */
  timeoutMs?: number;
}

// ============================================================================
// Phase 2: Sample Library Types
// ============================================================================

export interface PluginSampleFilter {
  bpm?: number;
  key?: { tonic: string; mode?: string };
  category?: string;
  searchQuery?: string;
}

export interface PluginSampleInfo {
  id: string;
  filename: string;
  filePath: string;
  category: string | null;
  bpm: number | null;
  keyTonic: string | null;
  keyMode: string | null;
  durationSeconds: number | null;
  fileSizeBytes: number | null;
  tags: string[] | null;
  /**
   * When this sample entered the user's library, as an ISO-8601 timestamp
   * (e.g. `'2026-09-26T18:42:07.000Z'`). Parse it with `Date.parse`.
   *
   * Absent on hosts older than 3.18.0, so treat a missing value as "unknown",
   * never as "just now".
   * @since 3.18.0
   */
  importedAt?: string;
  /**
   * How this sample entered the library:
   * - `'import'`: the user brought the file in (the file dialog,
   *   `importSamples`, a tool call, drag and drop);
   * - `'pack'`: it arrived with a downloaded sample pack or the factory
   *   library.
   *
   * Absent on hosts older than 3.18.0. A "Recently imported" view should
   * keep only `origin === 'import'` (newest `importedAt` first) so that a
   * freshly downloaded pack, which lands hundreds of samples at once, does
   * not flood it. A sample with no `origin` is unknown: leave it out of that
   * view, and hide the view when nothing qualifies.
   *
   * (Host note, sas-app: variants the host derives from another library
   * sample — bar fits, stretches, effect renders — carry no `origin`; a
   * re-import of a file already in the library refreshes `importedAt`.)
   * @since 3.18.0
   */
  origin?: 'import' | 'pack';
}

/** One file's outcome from importSamples (SDK 3.18.0+). */
export interface PluginImportedSample {
  /** Library sample id — pass to fitSampleToScene / the add-sample flow. */
  id: string;
  /** The file path the caller passed in. */
  sourcePath: string;
  /** True when the file was already in the library (content match) — nothing new was stored. */
  duplicate: boolean;
}

export interface PluginSampleImportResult {
  /**
   * Files that resolved to a library sample. Duplicates count here too (a
   * file already in the library still counts as imported; semantics
   * unchanged from before 3.18.0). Use `samples[].duplicate` to tell newly
   * stored samples from existing ones.
   */
  imported: number;
  /** Files that did not resolve to a library sample (nothing stored, no id). */
  skipped: number;
  /** One message per file whose import threw. */
  errors: string[];
  /**
   * Per-file results for every file that resolved to a library sample, in
   * input order. Absent on hosts older than 3.18.0.
   * @since 3.18.0
   */
  samples?: PluginImportedSample[];
}

/** Sample track with associated sample metadata (returned by getPluginSampleTracks) */
export interface PluginSampleTrackInfo {
  track: PluginTrackHandle;
  sample: PluginSampleInfo;
  volume: number;
  pan: number;
}

// ============================================================================
// Phase 2: Audio Generation Types
// ============================================================================

export interface PluginAudioUsageInfo {
  dailyUsed: number;
  dailyLimit: number;
  dailyRemaining: number;
  monthlyUsed: number;
  monthlyLimit: number;
  monthlyRemaining: number;
  dailySongsUsed?: number | null;
  dailySongLimit?: number | null;
}

export interface PluginAudioTextureRequest {
  /** Text prompt describing the audio texture */
  prompt: string;
  /** Duration in seconds (default: scene length) */
  durationSeconds?: number;
  /** Target BPM (default: project BPM) */
  bpm?: number;
  /** 'clip' (Lyria 3, 30s) or 'song' (Lyria 4, 45s-5min). Defaults to 'clip' for legacy callers. */
  generation?: 'clip' | 'song';
  /** Optional negative prompt (what to avoid) */
  negativePrompt?: string;
  /** Song mode only: request instrumental output without vocals (default true) */
  instrumental?: boolean;
  /** Song mode only: optional explicit chord timeline in quarter notes */
  chordTimeline?: Array<{ symbol: string; start_qn: number; end_qn: number }>;
  /** Song mode only: optional labeled sections in bars */
  sections?: Array<{ label: string; bars: number }>;
  /** Optional explicit bar count override */
  barCount?: number;
  /** Web clip mode: when true on 4/4 scenes with 2/4/8/16 bars, fit returned WAV to exact scene tempo & bars. */
  fitToScene?: boolean;
}

export interface PluginAudioTextureResult {
  /** Path to the generated audio file */
  filePath: string;
  /** Duration of the generated audio in seconds */
  durationSeconds: number;
  /** Generation mode returned by the gateway */
  generation?: 'clip' | 'song';
  /** Model identifier used by the gateway */
  model?: string | null;
  /** Lyria 4 text song plan (sections/arrangement) when returned */
  songPlan?: string | null;
  /** Prompt text sent to Lyria */
  promptUsed?: string | null;
  /** Quota / usage snapshot returned by the gateway, when available */
  audioUsageInfo?: PluginAudioUsageInfo | null;
  /** Whether a clip was fitted to exact scene bars and tempo */
  fittedToScene?: boolean;
  /** Warning when scene fitting was skipped or tempo could not be confirmed */
  fitWarning?: string | null;
  /**
   * Beat positions inside the generated audio file plus the detected BPM.
   * Sample positions are relative to the file at `filePath`. Null when the
   * audio tool did not surface detection data (older binary, fallback
   * path, or processing failed). Persist via `host.setCuePoints` after the
   * clip is written so the OffsetScrubber UI can read them later.
   */
  cuePoints: PluginCuePoints | null;
  /**
   * Path to the un-trimmed (raw) Lyria output. This is the file the trim
   * editor renders waveform peaks from. Plugins persist it via
   * `host.setRawAudioFilePath` after the clip is written. Null on older
   * server paths that didn't surface a raw file.
   */
  rawFilePath?: string | null;
  /**
   * Same beats as `cuePoints` but in **raw**-file sample coordinates.
   * Used by the trim editor as snap targets. Persist via
   * `host.setRawCuePoints`.
   */
  rawCuePoints?: PluginCuePoints | null;
  /**
   * Auto-detected start of the trim window inside the raw file (sample
   * offset). Combined with the trim duration this seeds the initial
   * `trim_window` for the editor. Null when detection was skipped.
   */
  inputStartSample?: number | null;
}

/**
 * Cue-points sidecar surfaced by the audio tool `trim` command —
 * sample positions for each detected beat inside the generated WAV.
 * Mirrors the canonical `CuePoints` shape from
 * `src/shared/types/audio-cue-points.types.ts`; duplicated here so
 * external plugins don't reach into sas-app internals.
 */
export interface PluginCuePoints {
  /** Schema version (currently 1). */
  schema: 1;
  /** Sample rate the beat positions are expressed in. */
  sample_rate: number;
  /** Detected BPM (may differ from project BPM). Null when detection failed. */
  detected_bpm: number | null;
  /** Sample position of bar 1 / beat 1 inside the clip. */
  downbeat_sample: number;
  /** Monotone-increasing array of beat positions in samples. */
  beats: number[];
  /** ISO-8601 timestamp of when detection ran. */
  detected_at: string;
}

/**
 * A trim window inside a raw (un-trimmed) audio file. `start_sample` is
 * the offset from the start of the raw file; `duration_samples` is the
 * length of the trimmed slice. Both are in raw-file sample coordinates.
 */
export interface PluginTrimWindow {
  start_sample: number;
  duration_samples: number;
}

// ============================================================================
// Stem Splitting Types
// ============================================================================

/** Recognized stem types from Demucs htdemucs model */
export type StemType = 'vocals' | 'drums' | 'bass' | 'other';

/** Result of splitting an audio track into stems */
export interface PluginStemSplitResult {
  /** Created stem tracks with audio loaded (all auto-muted) */
  stems: PluginStemTrackInfo[];
}

/** Information about a single stem track created by stem splitting */
export interface PluginStemTrackInfo {
  /** The stem type (vocals, drums, bass, other) */
  stemType: StemType;
  /** Track handle for the new stem track */
  track: PluginTrackHandle;
}

// ============================================================================
// Scene Composition Types
// ============================================================================

/** Options for composing a full scene arrangement via LLM. */
export interface ComposeSceneOptions {
  /** The contract prompt / musical direction for the arrangement. */
  contractPrompt: string;
  /** Genre hint (e.g. 'techno', 'jazz'). Optional. */
  genre?: string | null;
}

/** Result from a scene composition. */
export interface ComposeSceneResult {
  /** Whether the composition completed successfully. */
  success: boolean;
  /** Number of tracks created. */
  tracksCreated: number;
  /** Error message if not successful. */
  error?: string;
}

/** Listener for composition progress events. */
export type ComposeProgressListener = (event: ComposeProgressEvent) => void;

/** Progress event emitted during scene composition. */
export interface ComposeProgressEvent {
  /** Current phase: 'planning' (LLM deciding tracks), 'generating' (creating MIDI), 'complete', 'error'. */
  phase: 'planning' | 'generating' | 'complete' | 'error';
  /** Per-track placeholder state (available once planning is done). */
  placeholders?: BulkAddPlaceholderTrack[];
  /** Error message when phase is 'error'. */
  error?: string;
  /** Scene ID this compose event belongs to (for scene-keyed UI state). */
  sceneId?: string;
}

// ============================================================================
// Phase 2: Plugin Preset Types
// ============================================================================

export interface PluginPresetInfo {
  id: string;
  name: string;
  category: string | null;
  isBuiltIn: boolean;
  data: Record<string, unknown>;
}

export interface SavePluginPresetOptions {
  name: string;
  category?: string;
  data: Record<string, unknown>;
}

// ============================================================================
// App Tool Bridge (since SDK 1.3.0)
// ============================================================================

export interface PluginAppToolInputSchema {
  type: 'object';
  properties?: Record<string, unknown>;
  required?: string[];
}

export interface PluginAppTool {
  name: string;
  description: string;
  inputSchema: PluginAppToolInputSchema;
  scope?: 'scene' | 'project';
  /**
   * `true` = cannot be undone via checkpoint/undo (project delete, disk
   * overwrite, external export, …). Gated behind user approval for
   * agent-provenance calls. @since SDK 2.18.0
   */
  irreversible?: boolean;
}

// ============================================================================
// Host capabilities (SDK 3.26.0; mirrored ahead of the version bump, S-522)
// ============================================================================

/** The name of a {@link PluginHost} method, for {@link PluginHost.isSupported}. @since SDK 3.26.0 */
export type PluginHostMethodName = {
  [K in keyof PluginHost]-?: NonNullable<PluginHost[K]> extends (...args: never[]) => unknown ? K : never;
}[keyof PluginHost] & string;

/** `'legacy'` = the original engine; `'core'` = the new engine; `'none'` = nothing bound yet (or still opening). */
export type HostProjectKind = 'legacy' | 'core' | 'none';

/** A snapshot of what the host can do on the current project. @since SDK 3.26.0 */
export interface HostCapabilities {
  projectKind: HostProjectKind;
  /** Host methods a call to which would be refused with `NOT_IMPLEMENTED` on this project. */
  unsupported: readonly string[];
  /** Optional one-line reason per unsupported method. */
  reasons?: Readonly<Record<string, string>>;
  /** Increases by one on every change. */
  revision: number;
}

export interface PluginAppToolResult {
  success: boolean;
  action: string;
  message?: string;
  error?: string;
  data?: unknown;
}

// ============================================================================
// Agent Skills (since SDK 2.5.0)
//
// Filesystem-backed knowledge packs for the agent. Pre-loads only `name` +
// `description` into the agent's context (Level 1); the agent calls
// `readAgentSkill` to pull the body when relevant (Level 2). Skill bodies may
// reference additional files (scripts, data) that the agent loads via
// `fs_read_file` / `shell_exec` (Level 3).
// ============================================================================

export type { AgentSkillCategory, AgentSkillManifest, AgentSkillMetadata, PluginAction, PluginAgentSkill, SoundHistoryEntry } from '@signalsandsorcery/plugin-sdk';

// ============================================================================
// Plugin Registry Types (used by host internals)
// ============================================================================

export type PluginStatus = 'pending' | 'active' | 'failed' | 'disabled' | 'incompatible';

export interface PluginRegistration {
  /** The loaded plugin instance */
  plugin: GeneratorPlugin;
  /** Current status */
  status: PluginStatus;
  /** Resolved manifest from disk */
  manifest: PluginManifest;
  /** The scoped PluginHost instance for this plugin */
  host: PluginHost | null;
  /** Sort order for accordion display */
  sortOrder: number;
  /** Whether the plugin is enabled */
  enabled: boolean;
  /** Error message if status is 'failed' */
  error?: string;
}


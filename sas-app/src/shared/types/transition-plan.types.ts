/**
 * Transition Plan v1 — shared types
 *
 * The full JSON shape produced by the v1 transition generator (per the proposal
 * at docs-ai-planning/signals_and_sorcery_transition_generator_proposal.md).
 *
 * Design principles (see proposal):
 *  - All chord strings use canonical "Root:type" form (e.g. "C#:min", "G:7",
 *    "A:maj7"). Parsed via parseChordString / buildChordString in
 *    music-engine/song-schema.ts. NEVER invent a new format.
 *  - A transition spans 2, 4, or 8 bars (matches destination scene B's
 *    `bars`). The bar grid is `bar_count × 4` quarter-bar slots.
 *  - Allowed chop lengths in v1: 1, 2, or 4 beats. No other durations.
 *  - Lanes are source-preserving: one lane per source layer actually used.
 *  - Within a lane, events MUST NOT overlap. Silence is legal.
 *  - Every event's `conforms_to` MUST equal the active destination chord,
 *    AND the event MUST NOT cross a chord change mid-span.
 */

import type { TrackFxDetailState } from './fx-toggle.types';
import {
  ALLOWED_CHOP_LENGTHS_BEATS,
  type AllowedChopLengthsTuple,
  type ChopDurationBeats,
} from '../constants/transition-constants';

export { ALLOWED_CHOP_LENGTHS_BEATS };
export type { ChopDurationBeats };

/**
 * Bar index inside a transition or scene. The runtime range is
 * `1..bar_count` (where bar_count ∈ {2, 4, 8}); the validator enforces
 * this against the plan's declared `bar_count`. Kept as `number` so
 * the same union of bar indices works for 2-bar and 8-bar transitions
 * without proliferating literal types.
 */
export type BarIndex = number;

/** 1, 2, 3, or 4 — quarter-bar beat position inside a bar (4/4 time). */
export type BeatIndex = 1 | 2 | 3 | 4;

/**
 * Allowed event chop length (beats). Re-exported from
 * `shared/constants/transition-constants` — change there to update the v1
 * contract end-to-end.
 */

/**
 * Quarter-bar chord grid. Each bar key maps to exactly 4 chord strings
 * (one per quarter-beat) in canonical "Root:type" form. The set of bar
 * keys is `'1'..String(bar_count)` — i.e. `{'1','2'}` for a 2-bar
 * transition, `{'1','2','3','4'}` for 4 bars, `{'1'..'8'}` for 8 bars.
 * The validator asserts the key set matches `bar_count` exactly.
 */
export type QuarterBarChordGrid = Record<string, [string, string, string, string]>;

/**
 * Layer classification for harmonic conformity checking:
 *  - `harmonic_neutral` — drums/percussion/FX; valid for ANY chord.
 *  - `harmonic_typed`   — MIDI content or chord-tagged sample; valid_for
 *                         computed per source bar from content.
 *  - `harmonic_unknown` — content opaque; excluded from the v1 catalog with
 *                         a surfaced warning (user can tag later).
 */
export type LayerClassification = 'harmonic_neutral' | 'harmonic_typed' | 'harmonic_unknown';

export interface TransitionPlanLayer {
  /** Stable per-layer identifier used by events as `source_layer_id`. */
  id: string;
  /** Descriptive role (display only — never used for structural matching). */
  role: string | null;
  /** Filesystem path (or URL) to the rendered stem WAV. */
  asset: string;
  /** Optional — the v1 classifier may or may not have tagged this layer. */
  classification?: LayerClassification;
  /**
   * Which DB table this layer originated from. Samples bypass the LLM's
   * chop catalog and are scaffolded into the plan server-side with
   * fade metadata — see `scaffoldSampleLanes` in the plan service.
   * Synth is the default and kept implicit for legacy LLM-only plans
   * (undefined ≡ 'synth').
   */
  kind?: 'synth' | 'sample';
  /**
   * Programmed-fill metadata. When present, this layer is a MIDI drum
   * fill synthesized by the transition generator (NOT a normal scene
   * track). Bypasses the standard drum-scaffolder (which would chop it
   * across all 4 bars) and instead gets a dedicated lane spanning only
   * the fill's active bars with fade edges.
   *
   * Forward-compatible: absence of this field means "regular scene layer"
   * — frozen plans without programmedFill metadata continue to render
   * identically.
   */
  programmedFill?: {
    /** Which pattern family generated the fill (diagnostic / replay aid). */
    family: string;
    /**
     * First bar (1..bar_count) containing fill content. Bars below are
     * silent in the stem. Runtime-validated against the transition's
     * actual bar_count.
     */
    activeStartBar: number;
    /**
     * Last bar of the fill (typically equals bar_count — fills target
     * the transition's end bar). Runtime-validated.
     */
    activeEndBar: number;
    /** Fade-in beats applied to the first event of the fill lane. */
    fadeInBeats: number;
    /** Fade-out beats applied to the last event of the fill lane. */
    fadeOutBeats: number;
    /** Scene this fill is overlaid on (for event source_scene field). */
    sourceScene: 'a' | 'b';
  };
}

export interface TransitionPlanScene {
  genre: string | null;
  bpm: number;
  key: string;                     // canonical "root mode" label, e.g. "c# minor"
  /**
   * Loop length in bars. Scenes can be {2, 4, 8, 16}; transitions are still
   * {2, 4, 8} (see TransitionABPlan.bar_count). 16-bar destination scenes
   * resolve to 8-bar transitions via resolveTransitionBarsForScene.
   */
  bar_count: 2 | 4 | 8 | 16;
  chords: QuarterBarChordGrid;
  layers: TransitionPlanLayer[];
}

/**
 * One placed segment in a transition lane. References a source chop by
 * (scene, layer, source position) and carries its destination placement +
 * the chord it's considered valid against.
 */
export interface TransitionEvent {
  /** Destination bar inside the 4-bar transition. */
  bar: BarIndex;
  /** Destination beat within the bar. */
  start_beat: BeatIndex;
  /** Chop length (1, 2, or 4 beats). */
  duration_beats: ChopDurationBeats;
  /** Which source scene the chop came from. */
  source_scene: 'a' | 'b';
  /** Exact source layer id — must exist in that scene's `layers`. */
  source_layer_id: string;
  /** Source bar (1–4) the segment begins in. */
  source_bar: BarIndex;
  /** Source beat within the source bar. */
  source_start_beat: BeatIndex;
  /** Destination chord this event is considered valid against. */
  conforms_to: string;
  /**
   * Optional linear fade-in applied over the first N beats of the chop
   * (0→1 gain ramp). Used by overlay patterns — e.g. a scene-B sample
   * fading in over the first bar while a scene-A event ends. When
   * omitted (or 0), no fade is applied.
   *
   * Constraint: `fade_in_beats + fade_out_beats <= duration_beats`.
   * The validator enforces this; the audio processor rejects the same
   * condition defensively.
   */
  fade_in_beats?: number;
  /**
   * Optional linear fade-out applied over the last N beats of the chop
   * (1→0 gain ramp). Same constraint as `fade_in_beats`.
   */
  fade_out_beats?: number;
  /**
   * When true, the source audio is reversed before being placed at the
   * destination. Length is preserved: if duration_beats=2, the output
   * is the last 2 beats of the source region played backward. Great
   * for "reverse sweep" fills at the end of scene A — a classic DJ
   * technique that masks the seam between scenes. Default: false.
   */
  source_reverse?: boolean;
  /**
   * When set to N > 1, the source chop is tiled N times WITHIN the
   * event's `duration_beats` destination slot. Total duration stays
   * `duration_beats` (no time expansion); each repeat plays
   * `duration_beats / N` worth of source. Used for "stutter" fills
   * on the last beat of scene A — classic drum-stutter effect.
   *
   * Default: 1 (no stutter, source plays once at full length).
   *
   * Example: duration_beats=1, stutter_repeat_count=4 → 4 stutters,
   * each 1/4 beat long, tiled across the 1-beat slot.
   */
  stutter_repeat_count?: number;
  /**
   * Scalar gain (0..1) applied to this event's audio after fades and
   * stutter. Default 1.0 (full volume). Used for "ghost hit" fills
   * where scene-A drum events in bar 4 play at reduced volume to
   * create a breakdown feel. Setting volume=0 effectively silences
   * the event (though emitting silence is usually cheaper by omitting
   * the event entirely).
   */
  volume?: number;
  /**
   * When true, this event was placed or edited by the user via the
   * editable transition GUI. The LLM regeneration path
   * (`regenerateTransitionPlan` with `preserveUserPinned: true`) is
   * required to keep events with this flag intact and re-fill the rest
   * around them. Saved with the plan so pin state survives reloads.
   * Absence ≡ false (LLM-placed event, fair game for replacement).
   */
  user_pinned?: boolean;
  /**
   * Wall-clock ms epoch of the most recent user edit to this event.
   * Diagnostic / telemetry only — never load-bearing for rendering or
   * validation. Useful for logs that need to identify which edits
   * were made when. Optional; absent for LLM-placed events.
   */
  user_modified_at?: number;
  /**
   * Tag identifying which generator emitted this event. Set by the drum
   * scaffolder (`drum_a` / `drum_b`) and the programmed-fill lane
   * builder (`fill`). Lets the mix-only re-render path locate the right
   * events to mutate when `drum_crossfade` or `programmed_fill_overrides`
   * change. Absent for LLM-placed events and for plans pre-dating this
   * field — both cases fall through to legacy per-role detection.
   */
  scaffold_kind?: ScaffoldKind;
}

/**
 * Curve shape for a lane processor's time-varying parameter (gain ramp or
 * filter cutoff sweep).
 *  - `equal_power` — constant-power law (`from·cos + to·sin`); two
 *    complementary fades (A: 1→0, B: 0→1) preserve perceived loudness across
 *    an overlap. The DJ-crossfade default.
 *  - `linear` — ramps the raw value linearly.
 *  - `exp` — ramps linearly in dB (perceptually even fades), with a −60 dB
 *    floor standing in for a gain of 0.
 */
export type ProcessorCurve = 'linear' | 'equal_power' | 'exp';
export const PROCESSOR_CURVES: readonly ProcessorCurve[] = ['linear', 'equal_power', 'exp'];

/**
 * Frequency band targeted by a `band_gain` processor.
 *  - `full` — whole-spectrum level ramp (no filtering; renders today).
 *  - `low` / `mid` / `high` — band-limited gain (e.g. the bassline swap rides
 *    the `low` band). Band-limited rendering needs the C++ filter pass and
 *    lands in a later phase; until then the renderer applies only `full` and
 *    skips band-limited processors with a logged warning.
 */
export type ProcessorBand = 'low' | 'mid' | 'high' | 'full';
export const PROCESSOR_BANDS: readonly ProcessorBand[] = ['low', 'mid', 'high', 'full'];

/**
 * Equal-power (or linear/exp) gain ramp across a beat span of the assembled
 * lane WAV. Outside the [start_slot, end_slot) span the gain is HELD at
 * `from_gain` before the span and `to_gain` after it, so multiple processors
 * compose into a single envelope (fade-in + hold + fade-out).
 */
export interface EqualPowerFadeProcessor {
  kind: 'equal_power_fade';
  /** Quarter-beat slot (0-indexed) where the ramp starts; 0..(bar_count*4). */
  start_slot: number;
  /** Quarter-beat slot where the ramp ends (exclusive); > start_slot. */
  end_slot: number;
  /** Linear gain (0..1) at start_slot. */
  from_gain: number;
  /** Linear gain (0..1) at end_slot. */
  to_gain: number;
  curve: ProcessorCurve;
}

/**
 * Per-band gain ramp in dB. The bassline swap is two of these — a `low`-band
 * cut ramp on scene A's bass lane and a complementary rise on scene B's. Same
 * hold-before/after semantics as `EqualPowerFadeProcessor`. `band: 'full'` is
 * a plain level ramp (renders today); band-limited variants render once the
 * C++ filter pass lands.
 */
export interface BandGainProcessor {
  kind: 'band_gain';
  band: ProcessorBand;
  start_slot: number;
  end_slot: number;
  /** Gain in dB at start_slot (0 = unity; −60 ≈ silence). */
  from_gain_db: number;
  /** Gain in dB at end_slot. */
  to_gain_db: number;
  curve: ProcessorCurve;
}

/**
 * Time-varying biquad cutoff sweep, rendered by the C++ `filter-sweep`
 * command (lands in a later phase). Until then the renderer skips it with a
 * logged warning so a plan carrying one still renders (just without the
 * sweep). Used to mask harmonic clash on incompatible keys and for build
 * flourishes.
 */
export interface FilterSweepProcessor {
  kind: 'filter_sweep';
  filter_type: 'highpass' | 'lowpass';
  start_hz: number;
  end_hz: number;
  start_slot: number;
  end_slot: number;
  curve: ProcessorCurve;
  /** Resonance; default Butterworth (~0.7071) when omitted. */
  q?: number;
}

/**
 * Closed union of lane processors. Deliberately closed (not an open
 * node-graph) so the validator can check it strictly and the renderer stays
 * simple — expressive enough for every prioritized DJ technique (equal-power
 * crossfade, bassline swap, filter sweep) and no more.
 */
export type LaneProcessor =
  | EqualPowerFadeProcessor
  | BandGainProcessor
  | FilterSweepProcessor;

/**
 * A single linear output stream — pulls from one source layer (source-preserving
 * in v1). No two events in the same lane may overlap in destination time.
 */
export interface TransitionLane {
  id: string;
  /** Source-preserving: every event in this lane shares this source_layer_id. */
  source_layer_id: string;
  events: TransitionEvent[];
  /**
   * Optional 16-slot binary grid for debug visualization. Built automatically
   * by the generator after validation passes. The renderer must ONLY use
   * `events` — this field is purely for logs and the UI debug pane.
   */
  debug_grid?: { quarter: Array<0 | 1> };
  /**
   * Optional time-varying processing applied to the assembled lane WAV AFTER
   * chop→concat and BEFORE mixing. Absent/empty ≡ legacy behavior (frozen
   * plans render identically). When ANY lane in the plan carries processors,
   * the renderer switches the final mix from amplitude-averaging to
   * equal-power summing (see wav-mix `mode`). Validated by
   * `validateLaneProcessors` in transition-plan-validator.
   */
  processors?: LaneProcessor[];
}

/**
 * Rules block — pinned by the generator so downstream consumers don't need to
 * re-derive them. The validator asserts these are exactly what v1 expects.
 */
export interface TransitionPlanRules {
  allowed_chop_lengths_beats: AllowedChopLengthsTuple;
  lane_must_be_linear: true;
  chops_must_conform_to_active_chord: true;
  allow_silence: true;
}

export interface TransitionABPlan {
  genre: string | null;
  bpm: number;
  key: string;
  /**
   * Bar length of the transition. Per the per-scene model, this equals
   * the destination scene B's `bars` (the transition lands on B's
   * downbeat). Allowed: {2, 4, 8}.
   */
  bar_count: 2 | 4 | 8;
  source_scenes: ['a', 'b'];
  rules: TransitionPlanRules;
  chords: QuarterBarChordGrid;
  lanes: TransitionLane[];
  /**
   * Optional user-set master dB trim applied post-mix, on top of the
   * automatic loudness normalization. Range: [MASTER_GAIN_DB_MIN,
   * MASTER_GAIN_DB_MAX] (see below). Omitted ≡ 0 (no trim). Persisted
   * in the plan JSON so it survives renders and re-loads; bumped via
   * the `transition:setMasterGain` IPC which triggers a re-render
   * without re-running the LLM.
   */
  master_gain_db?: number;
  /**
   * Optional per-track FX overrides for this transition. The key is
   * the source track's database UUID (matches `tracks.id` /
   * `sample_tracks.id`, which is also the layer id used by events'
   * `source_layer_id`). The value is a full `TrackFxDetailState`
   * (see `shared/types/fx-toggle.types.ts`).
   *
   * When set for a track, `LayerRenderService` applies the override's
   * FX to the track before bouncing the stem (see the temporary-mutate
   * pattern in `layer-render-service.ts`). The override's serialized
   * form is folded into `content_hash` so cached stems for "scene
   * playback" (no override) and "transition with override" coexist
   * cleanly.
   *
   * Absence ≡ "use the scene's FX as authored". This is the v1 way
   * to dial in transition-specific FX (e.g. heavy reverb on drums for
   * the seam) without changing the underlying scene. Stored as a
   * JSON object inside the plan so it survives renders and reloads.
   */
  track_fx_overrides?: Record<string, TrackFxDetailState>;
  /**
   * Optional user-set style hint persisted on the plan. The next
   * `transition:regenerate` call uses this hint when re-running the LLM
   * pipeline (overriding any caller-supplied `styleHint` arg). Mix-only
   * re-renders ignore this field — it only affects re-runs that involve
   * the LLM. Absent ≡ "no hint" (LLM picks freely).
   */
  style_hint?: TransitionStyleHint;
  /**
   * Optional override for the drum-scaffolder's crossfade lengths. When
   * set, the mix-only re-render path applies these values to events
   * tagged `scaffold_kind: 'drum_a' | 'drum_b'` (overriding whatever
   * fade lengths the scaffolder originally baked in). Absent ≡ "use the
   * scaffolder's default 4-beat fades".
   */
  drum_crossfade?: DrumCrossfadeOverride;
  /**
   * Optional per-scene overrides for the auto-decided programmed drum
   * fills. When `enabled: false` is set for a scene, that fill is
   * skipped entirely on the next render. When `family` / `density` are
   * set, they override the deterministic seeded picks. When
   * `fade_in_beats` / `fade_out_beats` are set, they override the auto
   * fade lengths on the fill lane's events. Absent ≡ "use the auto-
   * decided fill from `decideFillVariety`".
   */
  programmed_fill_overrides?: ProgrammedFillOverridesPlan;
  /**
   * Deterministic transition strategy chosen by `transition-strategy-selector`
   * from key compatibility + track roles. Diagnostic / reproducibility only —
   * the load-bearing artifact is the `processors` the strategy applier attached
   * to lanes. Absent ≡ a plan generated before the strategy engine (renders
   * via lane processors / legacy fades as present). The editor surfaces this as
   * a read-only badge ("Strategy: overlay — keys relative").
   */
  strategy?: TransitionStrategySummary;
}

/**
 * Human/diagnostic summary of the deterministic transition strategy. Mirrors
 * the decisions the strategy applier encoded as lane `processors`.
 */
export interface TransitionStrategySummary {
  /** Circle-of-fifths relationship between the two scenes' keys. */
  key_relationship: 'same' | 'relative' | 'parallel' | 'near' | 'distant';
  /** Whether the harmony was blended (true) or masked (false). */
  key_compatible: boolean;
  /** Drum handling. v1: equal-power crossfade (A out / B in). */
  drums: 'crossfade';
  /** Bass handling — swap (both sides), single-sided fade, or none. */
  bass: 'swap' | 'fade_a' | 'fade_b' | 'none';
  /** Harmonic handling — gradual overlay (compatible) or masked swap (incompatible). */
  harmonic: 'overlay' | 'mask';
}

/**
 * Allowed range for `TransitionABPlan.master_gain_db`. Mirrors the
 * volume-conversion curve used by track faders (see
 * `src/shared/utils/volume-conversion.ts`) so the slider feel is
 * consistent with the rest of the app.
 */
export const MASTER_GAIN_DB_MIN = -60;
export const MASTER_GAIN_DB_MAX = 6;

/**
 * High-level "shape" of the transition for the LLM regenerator. Persisted
 * on the plan so the editor can override the auto-pick and have it survive
 * re-renders (the next regenerate call uses this hint).
 *
 * - `build`     — energy ramps INTO scene B (sparse start, dense end)
 * - `blend`     — even energy across the seam (default-feeling crossfade)
 * - `wind-down` — energy decays OUT of scene A (dense start, sparse end)
 */
export type TransitionStyleHint = 'build' | 'blend' | 'wind-down';
export const TRANSITION_STYLE_HINTS: readonly TransitionStyleHint[] = [
  'build',
  'blend',
  'wind-down',
];

/**
 * The 8 canonical programmed-fill pattern families. Mirrored in
 * `transition-fill-patterns.ts` as `FillFamily` (re-exported there for
 * source compat). Editing this union requires adding the matching family
 * implementation in `transition-fill-patterns.ts:buildFillMidi`.
 */
export type ProgrammedFillFamily =
  | 'kick-ramp'
  | 'kick-pulse'
  | 'snare-roll'
  | 'snare-build'
  | 'hat-run'
  | 'perc-fill'
  | 'crash-hit'
  | 'ghost-tease';
export const PROGRAMMED_FILL_FAMILIES: readonly ProgrammedFillFamily[] = [
  'kick-ramp',
  'kick-pulse',
  'snare-roll',
  'snare-build',
  'hat-run',
  'perc-fill',
  'crash-hit',
  'ghost-tease',
];

/** Density level — scales note count (sparse ≈ ×0.5, medium ≈ ×1, dense ≈ ×2). */
export type ProgrammedFillDensity = 'sparse' | 'medium' | 'dense';
export const PROGRAMMED_FILL_DENSITIES: readonly ProgrammedFillDensity[] = [
  'sparse',
  'medium',
  'dense',
];

/**
 * Max value (in beats) for `DrumCrossfadeOverride.{a_fade_out_beats,
 * b_fade_in_beats}`. 8-bar transitions can be up to 32 beats; we cap the
 * fade at 16 beats (4 bars at 4/4) — past that the crossfade dominates
 * the transition and stops being a fade.
 */
export const DRUM_CROSSFADE_MAX_BEATS = 16;

/**
 * User override for the auto drum-scaffolder crossfade lengths. The
 * scaffolder defaults are 4 beats on each side (1 bar at 4/4) — when this
 * field is set on the plan, the mix-only re-render path applies the
 * overridden lengths to drum-tagged events instead.
 *
 * Both fields are optional so the user can override one side without the
 * other (e.g. a long fade-out on A, default fade-in on B). Values are in
 * beats and clamped to `[0, DRUM_CROSSFADE_MAX_BEATS]`.
 */
export interface DrumCrossfadeOverride {
  /** Fade-out beats applied to scene-A drum lanes' last events. */
  a_fade_out_beats?: number;
  /** Fade-in beats applied to scene-B drum lanes' first events. */
  b_fade_in_beats?: number;
}

/**
 * User override for a programmed drum fill on one source scene. Unset
 * fields fall through to the auto-decided values from
 * `decideFillVariety`. `enabled: false` skips the fill entirely for that
 * scene.
 */
export interface ProgrammedFillOverride {
  /** Disable the fill for this scene (bypasses synthesis). */
  enabled?: boolean;
  /** Override the auto-picked family (one of `PROGRAMMED_FILL_FAMILIES`). */
  family?: ProgrammedFillFamily;
  /** Override the density level. */
  density?: ProgrammedFillDensity;
  /** Override the fade-in beats applied to the fill's first event. */
  fade_in_beats?: number;
  /** Override the fade-out beats applied to the fill's last event. */
  fade_out_beats?: number;
}

/**
 * Per-scene programmed-fill overrides keyed by source scene. Either, both,
 * or neither side may be present.
 */
export interface ProgrammedFillOverridesPlan {
  a?: ProgrammedFillOverride;
  b?: ProgrammedFillOverride;
}

/**
 * Tag applied by the drum scaffolder / fill builder so the mix-only
 * re-render path can find which events to mutate when the user changes
 * `drum_crossfade` or `programmed_fill_overrides`. Absent on plans that
 * pre-date this tag — re-rendering those falls back to per-scene-role
 * detection (which works but is slower / fuzzier).
 *
 *   `drum_a` — emitted by the drum scaffolder for scene-A drum lanes
 *   `drum_b` — emitted by the drum scaffolder for scene-B drum lanes
 *   `fill`   — emitted by the programmed-fill lane builder
 */
export type ScaffoldKind = 'drum_a' | 'drum_b' | 'fill';

/**
 * Top-level plan: `a` and `b` snapshots of the source scenes as seen at
 * generation time, `ab` is the forward (A→B) transition, `ba` is reserved
 * for a future back-transition (v1 leaves it an empty object).
 */
export interface TransitionPlan {
  a: TransitionPlanScene;
  b: TransitionPlanScene;
  ab: TransitionABPlan;
  ba: Record<string, never>;
}

/**
 * A candidate source segment derived from a scene's chord grid and a per-layer
 * WAV stem. Fed to the LLM during Stage 5 (event placement) so it can pick
 * chord-safe chops without guessing.
 */
export interface CandidateSegment {
  source_scene: 'a' | 'b';
  source_layer_id: string;
  source_bar: BarIndex;
  source_start_beat: BeatIndex;
  duration_beats: ChopDurationBeats;
  /** Destination chords this segment is considered harmonically valid against. */
  valid_for: string[];
}

/**
 * Structural + harmonic + heuristic validation result. Mirrors the shape used
 * by `midi-validation.ts:validateAndRepairClipSpec` so the transition retry
 * loop reads the same way as the existing MIDI-generation retry loop.
 */
export interface ValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

/**
 * Metadata about a cached per-layer WAV stem (persisted in `layer_stems` per
 * migration 053). Returned by layer-render-service.renderSceneLayers.
 */
export interface LayerStem {
  /**
   * D-089 phase 2 (S-214c): a stale layer's PREVIOUS render, sealed so the cloud keeps playing it
   * (a bundle never drops a layer that still has a stem). It ships under its own recipe identity
   * (`stale:<contentHash>`), so the cloud's freshness view calls it changed, never fresh.
   */
  previousRender?: boolean;
  id: string;
  projectId: string;
  sceneId: string;
  trackId: string;
  trackKind: 'synth' | 'audio' | 'sample';
  engineTrackId: string;
  role: string | null;
  contentHash: string;
  filePath: string;
  sampleRate: number;
  bitDepth: number;
  bars: number;
  bpm: number;
  fileSizeBytes: number;
  isStale: boolean;
  createdAt: string;
  updatedAt: string;
  /** True when this stem came from the layer_stems cache (no engine render). */
  fromCache?: boolean;
  /**
   * Cached analysis (migration 079) — pure functions of the stem bytes,
   * persisted on first computation and cleared whenever the row re-renders.
   * Null/undefined = not analysed yet.
   */
  fileSha256?: string | null;
  lufsI?: number | null;
  peakDb?: number | null;
  /**
   * Cached rhythm features (migration 084, S-010): the JSON record the
   * arranger push sent for this stem, and its feature version ('rf-1').
   * Trusted only alongside a trusted `fileSha256`. Null/undefined = not
   * measured.
   */
  rhythmJson?: string | null;
  rhythmV?: string | null;
  /**
   * Pure-gain trim applied by the engine's trim-to-ceiling stage on a
   * bit-honest render, in dB ≤ 0 (migration 082). 0/absent = untouched.
   * The arranger manifest folds −appliedTrimDb into `artist_gain_db` so the
   * cloud reproduces the stem at the chain's true level.
   */
  appliedTrimDb?: number;
  /**
   * Recipe tag that produced this stem (migration 087), e.g. the arranger
   * stem recipe; null for untagged renders and older rows.
   */
  renderRecipe?: string | null;
  /** Scene meter the stem was rendered in (migration 087); null on older rows. */
  timeSignature?: string | null;
  /**
   * A cyclic stem's sidecars (S-069, migration 087): the COLD first pass and
   * the TAIL that rings after the last pass (null when nothing does), cut
   * from the same render with the same gain. Null for non-cyclic stems.
   */
  coldPath?: string | null;
  coldSha256?: string | null;
  tailPath?: string | null;
  tailSha256?: string | null;
  /** TAIL length in frames (0 = no tail). */
  tailFrames?: number;
  /** Bytes of the COLD + TAIL files together (their cached hashes are trusted only while this matches). */
  sidecarBytes?: number;
  /**
   * Peak of a FRESH cyclic render in dBFS, before any trim (S-054) — set only
   * on stems rendered by this call, never on cache hits. Lets a caller tell a
   * silent render (a kit that never loaded) from real audio without a
   * second analysis pass.
   */
  renderPeakDb?: number;
}

/**
 * The local arranger's document (sas-app/docs/local-arranger-plan.md §1.3,
 * D17): scene INSTANCES on a timeline pointing at arranged VARIANTS.
 *
 * - An instance is a placement ("the 3rd b"): cheap to move, copy, delete.
 * - A variant is what an instance plays: a scene plus sparse per-layer
 *   overrides. Linked copies share one variant.
 * - Layers are keyed by stable track id and may belong to ANY scene of the
 *   project: home layers and guest layers (D18).
 *
 * The document changes ONLY through the id-based ops below (`applyOps`), and
 * is lowered to the contract's `blocks` by `lowerLiteral`. The desktop and the
 * cloud run this same code (D7).
 */
import type { SectionBlock, StemRef } from '../types';

// ---------------------------------------------------------------------------
// Ids (branded strings: structurally plain strings on the wire)
// ---------------------------------------------------------------------------

export type ArrangementId = string & { readonly __brand: 'ArrangementId' };
export type InstanceId = string & { readonly __brand: 'InstanceId' };
export type VariantId = string & { readonly __brand: 'VariantId' };
/** A composition scene (sas-app loop_sections.id). */
export type SceneId = string & { readonly __brand: 'SceneId' };
/** A composition track (sas-app DB uuid) — the stable layer identity. */
export type TrackId = string & { readonly __brand: 'TrackId' };

export const asArrangementId = (id: string): ArrangementId => id as ArrangementId;
export const asInstanceId = (id: string): InstanceId => id as InstanceId;
export const asVariantId = (id: string): VariantId => id as VariantId;
export const asSceneId = (id: string): SceneId => id as SceneId;
export const asTrackId = (id: string): TrackId => id as TrackId;

/**
 * Where fresh ids come from when a helper (seed, converter) must mint them:
 * the app passes uuids; the default is deterministic and scoped to the
 * arrangement id (`<arrangementId>:i1`, `<arrangementId>:v1`).
 */
export type IdFactory = (kind: 'instance' | 'variant', index: number) => string;

// ---------------------------------------------------------------------------
// The document
// ---------------------------------------------------------------------------

export const ARRANGEMENT_SCHEMA = 'sas-arrangement/1';

/** One arrangement of a project. A project can have several ("Album mix", "Radio edit"). */
export interface ArrangementDoc {
  schema: typeof ARRANGEMENT_SCHEMA;
  id: ArrangementId;
  /** Local DB scoping (plus the gateway document id once synced). */
  projectId: string;
  name: string;
  /** The timeline, ordered by (orderKey, id): see `orderedInstances`. */
  instances: Record<InstanceId, Instance>;
  /** The arranged scene contents. */
  variants: Record<VariantId, Variant>;
  /**
   * Per-row mute / solo (S-166, contract 0.8.0), across the whole
   * arrangement, saved with it: a row is audible when it isn't muted and —
   * if any row is soloed — it is soloed (`isTrackAudible`; mute wins). Only
   * `true` flags are stored. Silencing is a MIX state: the blocks lower the
   * same, and `LoweredArrangement.silentStems` names what to silence.
   */
  trackStates?: Record<TrackId, TrackState>;
  /**
   * Per-scene level offsets (S-270, contract 0.9.0): every stem whose track's
   * home is the scene, wherever it plays (a guest included), on top of the
   * faders and lane gains. "Match scene levels" writes them; lowering folds
   * them into each lane's gain, so every renderer honours them. Absent = none.
   */
  sceneGains?: Record<SceneId, SceneGain>;
  /**
   * The Arrange view's row order (S-284 / S-285, contract 0.10.0): VIEW
   * state only. Lowering, playback, renders and handles (A1, B2) never read
   * it. Absent = the catalog's order.
   */
  layout?: ArrangementLayout;
  /**
   * Pickup bars (S-385, contract 0.14.0): bars before song bar 1 that lead in
   * to the first section, numbered 0, −1, −2 … — "start the song on bar 7 of
   * scene A, with no silence before it". A whole number from 1 to
   * MAX_PICKUP_BARS; absent = none. It is the song's, not a section's: the
   * first section on the timeline fills it (whichever that is — a reorder,
   * replace or delete refills it), playing the last bars of its loop up to
   * its downbeat, in phase, every layer that sounds at that downbeat (see
   * `lowerLiteral`). With no sections it is silent. Bar numbers from 1 on
   * never move when it changes.
   */
  pickupBars?: number;
}

/**
 * How the Arrange view lists its rows (S-284 / S-285). An id a list doesn't
 * name (a scene or track added since) follows the listed ones, in catalog
 * order; an id the catalog no longer has is skipped. `orderedScenes` /
 * `orderedTracks` read it.
 */
export interface ArrangementLayout {
  /** The scene groups, top to bottom (each group's tracks move with it). */
  sceneOrder?: SceneId[];
  /** Each scene group's tracks, top to bottom: a track stays in its home scene's group. */
  trackOrder?: Record<SceneId, TrackId[]>;
}

/** A scene's level offset (S-270). Unknown keys (a newer peer's) are carried. */
export interface SceneGain {
  /** −24 … +24 dB, in 0.1 dB steps. */
  gainDb: number;
  /**
   * Who set it: "Match scene levels" (`kick-match` — overall loudness or the kicks,
   * `match.matchOn` says which; the name is S-270's) or a hand-set value (`manual`).
   */
  source: 'kick-match' | 'manual' | (string & {});
  /** What a level match measured and decided (the Details view). Carried, never lowered. */
  match?: SceneGainMatch;
}

/** The evidence behind a kick-matched scene gain (S-270): read by Details and "levels changed since". */
export interface SceneGainMatch {
  /**
   * What the scenes were matched on (S-321): 'overall' = every scene's
   * whole-scene loudness (the default); absent = the kicks (S-270).
   */
  matchOn?: 'overall';
  /** Matched on its kick, or — no kick / an unclear one, or matching on overall loudness — on its overall loudness. */
  basis: 'kick' | 'overall';
  /** Why `overall`: the scene has no kick, or the analysis wasn't confident of it. */
  reason?: 'no-kick' | 'low-confidence';
  /** The level it was matched on (kick event loudness, or integrated LUFS), without any scene gain. */
  measuredLufs: number;
  /** The level it was matched to. */
  targetLufs: number;
  /** The analysis's confidence in the kick (0…1); null without a kick. */
  confidence: number | null;
  /** The headroom to the ceiling before the gain, dB (negative: already over). */
  headroomDb: number;
  /** The pre-master ceiling that headroom is to (dBTP): the arrangement's loudest current peak, −1 at least. */
  ceilingDbtp?: number;
  /** A limit stopped it short of the target: the cut limit, the boost limit, or its headroom. */
  capped?: 'cut' | 'boost' | 'headroom';
  /** How far from the target it ended (dB; + = under). */
  residualDb?: number;
  /** What was measured (the analysis's inputs hash): a different hash now means "levels changed since". */
  inputs: string;
  /** The analysis version, e.g. 'kp-1'. */
  analysis: string;
  /** When (ISO time). */
  at: string;
}

/** A row's mute / solo (S-166). Only `true` flags are stored; unknown keys are carried. */
export interface TrackState {
  muted?: true;
  soloed?: true;
}

/** A placement on the timeline: "the 3rd b". */
export interface Instance {
  id: InstanceId;
  /**
   * Fractional index ("a0", "a0V", "a1"): a reorder is one key change, and
   * concurrent moves merge deterministically. Equal keys (a concurrent-insert
   * collision) tie-break on `id`.
   */
  orderKey: string;
  /** WHAT plays here; shared by linked copies. */
  variantId: VariantId;
  /** A user label ("Drop"); absent = the default: the scene's name, numbered "(n)" when the scene repeats (`defaultInstanceLabel`). */
  label?: string;
  color?: string;
  /**
   * Explicit picks of an alternatives group's unit (a take) for this
   * instance (S-319, contract 0.11.0): groupId → altOrder. A group without a
   * pick plays its unit by position (`altChoice`). Lives on the instance, so
   * linked copies can play different takes.
   */
  altPicks?: Record<string, number>;
}

/** What an instance plays: a scene plus its arrangement. */
export interface Variant {
  id: VariantId;
  /**
   * The HOST scene: supplies the default layer set, the label/colour and the
   * meter of this stretch of timeline.
   */
  sceneId: SceneId;
  /** "b · breakdown": its name in the variant library. */
  name?: string;
  /**
   * Any whole number of bars ≥ 1 (J7). The loop plays IN PHASE: bar n plays
   * loop bar ((n − 1) % loopBars) + 1, so 16 bars of a 4-bar scene is 4
   * passes and 6 bars is 1½.
   */
  lengthBars: number;
  /**
   * How a HOME layer (from `sceneId`) without a `play` override behaves. 'on'
   * for a fresh drop, so tracks added to the scene later play at once.
   */
  newLayers: 'on' | 'off';
  /**
   * SPARSE per-layer overrides keyed by stable track id. Keys may be any
   * track of the project: home layers and guests (D18). No entry: a home
   * layer follows `newLayers`, a guest is off.
   */
  layers: Record<TrackId, LayerLane>;
  /**
   * Saved in the variant library: the variant survives with no instance
   * pointing at it. Absent = not saved; an unsaved variant is deleted when
   * its last instance goes (GC).
   */
  inLibrary?: true;
}

/**
 * A layer's play state in one variant. `mask`: one char per bar of the
 * variant, '1' = on ("00001111" = enters at bar 5); always exactly
 * `lengthBars` long, and never all-'1' or all-'0' (those are 'on' / 'off').
 */
export type LayerPlay = 'on' | 'off' | { mask: string };

/** Loop-phase anchor of a layer's runs inside a variant. */
export type LayerPhase = 'host' | 'run';

/**
 * A layer's behaviour inside a variant. Every field is optional: an absent
 * `play` inherits the default (home → the variant's `newLayers`, guest →
 * off), so a fade or gain can be set without pinning the play state.
 */
export interface LayerLane {
  play?: LayerPlay;
  /** Equal-power fade at the start of each on-run, in quarter notes. */
  fadeInBeats?: number;
  /** Equal-power fade at the end of each on-run, in quarter notes. */
  fadeOutBeats?: number;
  /** Level offset on top of the track fader, ±24 dB. */
  gainDb?: number;
  /**
   * Default: home layers 'host' (anchored to the instance start, in step
   * with their scene siblings); guests 'run' (the phase continues from where
   * the layer's continuous run began, so it never restarts at a boundary).
   */
  phase?: LayerPhase;
  /**
   * Added to the anchor's loop phase, in quarter notes (≥ 0; taken modulo the
   * loop when lowered): 'host' → the phase at the instance downbeat, 'run' →
   * the phase at each run's start. Absent = 0. A paste sets it so the pasted
   * run plays the same loop bars as the copied one (S-096).
   */
  phaseOffsetBeats?: number;
  /**
   * Phase changes INSIDE the variant (S-098), sorted by `fromBar`: from that
   * bar on (until the next segment) the lane's loop phase at each downbeat is
   * `offsetBeats` + (bar − fromBar) bars, whatever the anchor says. A paste
   * sets them so bars pasted into a playing section play the loop bars they
   * were copied from. Lowering splits a run where a segment's phase jumps;
   * one that happens to continue the run changes nothing.
   */
  phaseSegments?: PhaseSegment[];
  /**
   * The fades' shapes (contract 0.6.0, S-102): absent = 'equalPower'. A
   * name this contract doesn't know (a newer peer's) is kept and plays
   * equal-power.
   */
  fadeInCurve?: FadeCurve;
  fadeOutCurve?: FadeCurve;
  /**
   * A gain envelope (contract 0.6.0, S-102): dB points in variant-local
   * quarter notes, strictly increasing, relative to (added to) `gainDb`,
   * linear in dB between points and held beyond the first and last. It is
   * the variant's, so linked copies share it, and it applies wherever the
   * lane plays in the variant. Points past the variant's end are inert.
   */
  gainEnvelope?: GainPoint[];
  /**
   * Clip boundaries (S-117, contract 0.7.0): variant-local bar numbers,
   * sorted, where a new CLIP starts at that bar's downbeat — the editor's
   * selectable, deletable blocks inside a continuous run. Every section
   * start is a clip edge anyway (S-120, D-055), so bar 1 adds nothing (kept,
   * inert). A boundary only counts inside continuous playing content. NO audio effect:
   * lowering and geometry ignore it (a continuous run renders as one).
   */
  splits?: number[];
  /**
   * Phase 6 (S-063): user-placed treatments, sorted by (bar, id); at most
   * 64, and treatments that replace audio never overlap (see treatments.ts).
   */
  treatments?: Treatment[];
  /**
   * What changes INSIDE a bar (S-373, contract 0.12.0): audio regions edited
   * at beat resolution. Absent = whole bars, as every lane before 0.12.0.
   * `play` stays the COVERING bar mask (a bar is on when any of it sounds);
   * this refines it. Bar-aligned content never uses it (canonical form), so
   * a reader that ignores it plays the covering bars.
   */
  subBar?: SubBarLane;
  /**
   * Each clip's own fades and gain (S-381, contract 0.13.0), sorted by
   * (bar, atBeats): an entry is a clip EDGE POINT of the lane — a run's start
   * or end, a split, or a section start the lane plays through — holding the
   * fade-out of the clip that ENDS there, and the fade-in and gain of the clip
   * that STARTS there (the variant's end is bar lengthBars + 1, atBeats 0). A
   * field it doesn't set falls back to the lane: `fadeInBeats` /
   * `fadeOutBeats` (and their curves) at a run's own start and end, nothing
   * at a clip edge inside continuous audio; a clip's gain holds from the
   * clip that set it on through the continuous audio after it (a run's own
   * start begins at the lane's `gainDb`). So a split never changes what
   * plays, and an entry where no clip edge is stays inert.
   * A fade at a clip edge inside continuous audio (or at a section start the
   * lane plays through), or a gain that differs on its two sides, makes it a
   * real edge: the run is cut there, its phase carried on. Absent = every
   * clip follows the lane, as before 0.13.0.
   */
  clips?: ClipSettings[];
}

/**
 * A lane's sub-bar detail (S-373). A BEAT is the meter's notated beat, 4/den
 * quarter notes (eighths in 6/8): the timecode's "bar.beat". Positions are
 * quarter notes after a bar's downbeat (`atBeats` > 0, inside the bar).
 */
export interface SubBarLane {
  /**
   * Bars whose play changes inside them: 1-based bar → one char per beat,
   * '1' = sounds ("0011": its last two beats). Never all-'1' or all-'0'
   * (those are the bar's own mask char), and only on bars `play` has on. A
   * string of another length (a meter changed since) splits the bar into
   * equal steps.
   */
  play?: Record<string, string>;
  /** Clip starts off the downbeat (like `splits`, no audio effect), sorted by (bar, atBeats). */
  splits?: SubBarPoint[];
  /** Phase changes off the downbeat (like `phaseSegments`), sorted by (fromBar, atBeats). */
  phaseSegments?: SubBarPhaseSegment[];
}

/** At most this many pickup bars (ArrangementDoc.pickupBars, S-385). */
export const MAX_PICKUP_BARS = 64;
/** The lowered pickup block's block_id (S-385): never an instance id (those carry the arrangement id and a colon). */
export const PICKUP_BLOCK_ID = 'pickup';

/** At most this many clip entries on one lane (LayerLane.clips). */
export const MAX_LANE_CLIPS = 1024;

/**
 * One clip edge point's settings (S-381): where it is — a variant-local
 * 1-based `bar` and `atBeats` quarter notes after its downbeat (0 = the
 * downbeat; bar lengthBars + 1 at 0 = the variant's end) — the fade-in and
 * gain of the clip starting there and the fade-out of the clip ending there.
 * Absent fields follow the lane (see LayerLane.clips); `0` is an explicit
 * "no fade" / "0 dB". Unknown keys (a newer peer's) are carried.
 */
export interface ClipSettings {
  bar: number;
  atBeats: number;
  /** The level of the clip starting here, ±24 dB on top of the track fader (instead of the lane's `gainDb`). */
  gainDb?: number;
  fadeInBeats?: number;
  fadeOutBeats?: number;
  /** Absent = the lane's shape; 'equalPower' is stored when named. */
  fadeInCurve?: FadeCurve;
  fadeOutCurve?: FadeCurve;
}

/** A point inside a bar: `atBeats` quarter notes after its downbeat (> 0). */
export interface SubBarPoint {
  bar: number;
  atBeats: number;
}

/** A phase change inside a bar (SubBarLane.phaseSegments). */
export interface SubBarPhaseSegment {
  /** 1-based, variant-local. */
  fromBar: number;
  /** Quarter notes after the bar's downbeat (> 0). */
  atBeats: number;
  /** The loop phase there, quarter notes (≥ 0; taken modulo the loop). */
  offsetBeats: number;
}

/** A fade's shape (contract 0.6.0); absent on a lane = 'equalPower'. */
export type FadeCurve = 'equalPower' | 'linear' | 'exponential' | 'sCurve';
export const FADE_CURVES: readonly FadeCurve[] = ['equalPower', 'linear', 'exponential', 'sCurve'];
/** At most this many points in one lane's gain envelope. */
export const MAX_GAIN_POINTS = 256;

/** A point of a lane's gain envelope (LayerLane.gainEnvelope). */
export interface GainPoint {
  /** Variant-local quarter notes from the variant's downbeat (≥ 0). */
  beat: number;
  /** −24 … +24 dB, on top of the lane's gainDb. */
  db: number;
}

/** A phase change at a bar inside a variant (LayerLane.phaseSegments). */
export interface PhaseSegment {
  /** 1-based, variant-local. */
  fromBar: number;
  /** The loop phase at that bar's downbeat, quarter notes (≥ 0; taken modulo the loop). */
  offsetBeats: number;
}

/**
 * A user-placed treatment type (plan Phase 6; the render compiler's own
 * types, so a lowered treatment renders unchanged in the cloud). Each reads
 * a SOURCE stem: the lane's own layer — in phase, block-anchored, as the
 * compiler reads it — or, for the asset types, a mix-assets palette stem
 * (a hit/shot from its start, a riser up to its end).
 *
 * - replace their lane's plain audio: fill_roll8 · fill_roll16 · fill_accel ·
 *   stutter · reverse_bar · gap · hp_sweep · lp_sweep (a bar range) ·
 *   tape_stop · loop (a bar range);
 * - add on top: crash_wash · impact_hit (the layer's own downbeat, washed and
 *   echoed) · asset_hit · asset_shot (start-anchored) · asset_riser
 *   (end-anchored: it resolves at the end of its bar).
 */
export type TreatmentType =
  | 'fill_roll8'
  | 'fill_roll16'
  | 'fill_accel'
  | 'stutter'
  | 'reverse_bar'
  | 'gap'
  | 'hp_sweep'
  | 'lp_sweep'
  | 'tape_stop'
  | 'loop'
  | 'crash_wash'
  | 'impact_hit'
  | 'asset_hit'
  | 'asset_shot'
  | 'asset_riser';

/**
 * A user-placed treatment on one bar of a lane (Phase 6, S-063). Never
 * placed automatically (D15). `params` are per type (TREATMENT_SPECS; an
 * absent param takes the compiler's default).
 */
export interface Treatment {
  /** Unique within its lane. */
  id: string;
  type: TreatmentType;
  /** 1-based, variant-local: where it starts (a riser: the bar it resolves at the end of). */
  bar: number;
  params?: Record<string, number | string>;
}

// ---------------------------------------------------------------------------
// The scene catalog: the composition facts lowering and geometry need
// ---------------------------------------------------------------------------

/** Built by sas-app from its DB (tracks, scenes); by the gateway from a bundle manifest. */
export interface SceneCatalog {
  /** Scene-list order: the palette order, and the "Start arrangement" order. */
  scenes: CatalogScene[];
  /** Every arrangeable layer; lane order within each home scene. */
  tracks: CatalogTrack[];
}

export interface CatalogScene {
  id: SceneId;
  name: string;
  /** The scene's loop length in its OWN bars. */
  loopBars: number;
  /** Time signature, "4/4" / "3/4" / "6/8". */
  meter: string;
}

export interface CatalogTrack {
  id: TrackId;
  /** The scene the track was composed in: its lane group, stem and mix bus. */
  homeSceneId: SceneId;
  /** The panel (plugin) owning the track: its bus is `${homeSceneId}|${panelId}`. */
  panelId?: string | null;
  role?: string | null;
  name?: string | null;
  /** The `stem_ref` key lowered lanes use for this track. Default: the track id. */
  stemRef?: string;
  /**
   * A mix-assets palette stem (the manifest's `asset_kind`): the editor
   * offers it as a placeable asset hit / riser / shot. Absent on ordinary layers.
   */
  assetKind?: 'hit' | 'riser' | 'shot' | null;
  /** Silenced by the desktop composer (S-198, D-072): muted in Compose ('muted'), silent because another layer of its scene is soloed ('solo'), or under a muted panel bus ('bus'). The arranger plays it as externallyMuted; the gateway sets it from the bundle manifest's `composer_silenced`. Absent on audible layers. */
  composerSilenced?: 'muted' | 'solo' | 'bus' | null;
  /**
   * Which exact-edge renders the host can make for this layer (S-063c).
   * - true (absent): all — entries, spans, own tails, exits.
   * - 'exit-only': an AUDIO layer (a Loops / stems recording). An entry
   *   window on a recording starts mid-sound, so its entries (and spans) keep
   *   J14's marks — a mid-loop start reads cold[offset…] — but a mid-pass exit
   *   IS exact: the recording up to the exit, then its insert-FX tail decaying
   *   ('exitTail'). A would-be span is a J14 entry plus an exit render.
   * - false: none — its run edges keep J14 entirely (a mid-pass exit is a
   *   de-clicked cut).
   */
  edgeRenders?: boolean | 'exit-only';
  /**
   * Its alternatives group (S-319, contract 0.11.0): tracks of one home scene
   * sharing an `altGroupId` are alternatives of one part. Tracks sharing an
   * `altOrder` are one UNIT (they play together, e.g. a take's lead and
   * harmonies); one unit plays per instance of the scene (`altChoice`).
   * Absent = no group (lowers exactly as before 0.11.0).
   */
  altGroupId?: string | null;
  /** Its unit within the group (default 0). */
  altOrder?: number | null;
}

// ---------------------------------------------------------------------------
// Ops — the only way the document changes. Every op carries ids, never
// positions, and ops never mint ids (the caller does), so replay is exact.
// ---------------------------------------------------------------------------

/** A new variant created inline by `insert_instance`. */
export interface VariantInit {
  variantId: VariantId;
  sceneId: SceneId;
  /** Default: the scene's loop length (needs `ApplyContext.catalog`). */
  lengthBars?: number;
  /** Default 'on' (a fresh drop plays every home layer). */
  newLayers?: 'on' | 'off';
  name?: string;
  /** Carried by copies-from-library and undo restores. */
  layers?: Record<TrackId, LayerLane>;
  inLibrary?: true;
}

export interface InsertInstanceOp {
  op: 'insert_instance';
  instanceId: InstanceId;
  orderKey: string;
  /** Exactly one of `variantId` (link an existing variant) or `newVariant`. */
  variantId?: VariantId;
  newVariant?: VariantInit;
  label?: string;
  color?: string;
  /** The instance's explicit take picks (S-319): set by an undo of `delete_instance`, a paste, a restore. */
  altPicks?: Record<string, number>;
  /**
   * Instance fields this contract doesn't know (S-098 forward compatibility):
   * only an undo of `delete_instance` sets it, to restore a newer peer's fields.
   */
  extra?: Record<string, unknown>;
}

export interface MoveInstanceOp {
  op: 'move_instance';
  instanceId: InstanceId;
  orderKey: string;
}

/** Removes the instance; its variant goes too when unreferenced and not in the library. */
export interface DeleteInstanceOp {
  op: 'delete_instance';
  instanceId: InstanceId;
}

/**
 * Copy-paste (`linked: false`, needs `newVariantId`: an independent clone) or
 * a linked copy (`linked: true`: the new instance shares the variant).
 */
export interface DuplicateInstanceOp {
  op: 'duplicate_instance';
  sourceInstanceId: InstanceId;
  newInstanceId: InstanceId;
  orderKey: string;
  linked: boolean;
  newVariantId?: VariantId;
}

/** Clone the instance's variant and point the instance at the clone. */
export interface MakeUniqueOp {
  op: 'make_unique';
  instanceId: InstanceId;
  newVariantId: VariantId;
}

/** Point an instance at another existing variant (drop a library variant on it; undo of make_unique). */
export interface SetInstanceVariantOp {
  op: 'set_instance_variant';
  instanceId: InstanceId;
  variantId: VariantId;
}

export interface SetInstanceLabelOp {
  op: 'set_instance_label';
  instanceId: InstanceId;
  /** null or '' clears it (back to scene name + ordinal). */
  label: string | null;
}

export interface SetInstanceColorOp {
  op: 'set_instance_color';
  instanceId: InstanceId;
  color: string | null;
}

/**
 * Resize. Masks longer than the new length are truncated; shorter ones are
 * padded with the lane's last state.
 */
export interface SetVariantLengthOp {
  op: 'set_variant_length';
  variantId: VariantId;
  lengthBars: number;
}

export interface SetVariantNewLayersOp {
  op: 'set_variant_new_layers';
  variantId: VariantId;
  newLayers: 'on' | 'off';
}

export interface SaveVariantToLibraryOp {
  op: 'save_variant_to_library';
  variantId: VariantId;
  /** Also renames the variant when given. */
  name?: string;
}

/** Unsaves; the variant is deleted too when no instance uses it. */
export interface RemoveVariantFromLibraryOp {
  op: 'remove_variant_from_library';
  variantId: VariantId;
}

export interface RenameVariantOp {
  op: 'rename_variant';
  variantId: VariantId;
  name: string | null;
}

/** Create or replace a variant wholesale (undo restores; importing a library variant). */
export interface PutVariantOp {
  op: 'put_variant';
  variant: Variant;
}

/** Delete an unreferenced variant (idempotent: an absent variant is a no-op). */
export interface DeleteVariantOp {
  op: 'delete_variant';
  variantId: VariantId;
}

/** Paint a layer: on / off / mask, or null to fall back to the default. */
export interface SetLayerPlayOp {
  op: 'set_layer_play';
  variantId: VariantId;
  trackId: TrackId;
  play: LayerPlay | null;
}

/** Omitted fields stay as they are; 0 or null clears a fade. */
export interface SetLayerFadeOp {
  op: 'set_layer_fade';
  variantId: VariantId;
  trackId: TrackId;
  fadeInBeats?: number | null;
  fadeOutBeats?: number | null;
  /** The fades' shapes (contract 0.6.0): absent = unchanged, null = the default ('equalPower'). */
  fadeInCurve?: FadeCurve | null;
  fadeOutCurve?: FadeCurve | null;
}

/** A lane's clip boundaries in a variant (S-117, contract 0.7.0): the whole list; null / [] clears it. */
export interface SetLayerSplitsOp {
  op: 'set_layer_splits';
  variantId: VariantId;
  trackId: TrackId;
  splits: number[] | null;
}

/**
 * A lane's sub-bar detail in a variant (S-373, contract 0.12.0): the whole
 * value; null / {} clears it. Entries under bars the lane doesn't play are
 * dropped.
 */
export interface SetLayerSubBarOp {
  op: 'set_layer_sub_bar';
  variantId: VariantId;
  trackId: TrackId;
  subBar: SubBarLane | null;
}

/**
 * Fades at one clip edge point (S-381, contract 0.13.0) of a variant's
 * lane: (bar, atBeats), bar ≤ lengthBars + 1 (lengthBars + 1 only at 0, the
 * variant's end). `fadeInBeats` / `fadeInCurve`: the clip starting there;
 * `fadeOutBeats` / `fadeOutCurve`: the clip ending there. Omitted fields
 * stay as they are; null clears one (the clip follows the lane again); 0 is
 * an explicit "no fade"; a curve may name 'equalPower' explicitly. An entry
 * left with no settings goes.
 */
export interface SetClipFadeOp {
  op: 'set_clip_fade';
  variantId: VariantId;
  trackId: TrackId;
  bar: number;
  atBeats: number;
  fadeInBeats?: number | null;
  fadeOutBeats?: number | null;
  fadeInCurve?: FadeCurve | null;
  fadeOutCurve?: FadeCurve | null;
}

/**
 * The gain of the clip starting at one clip edge point (S-381, contract
 * 0.13.0): ±24 dB (clamped), 0 = an explicit 0 dB; null clears it (the clip
 * follows the lane's `gainDb` again). An entry left with no settings goes.
 */
export interface SetClipGainOp {
  op: 'set_clip_gain';
  variantId: VariantId;
  trackId: TrackId;
  bar: number;
  atBeats: number;
  gainDb: number | null;
}

/** A lane's gain envelope in a variant (contract 0.6.0): null / [] clears it. */
export interface SetLayerGainEnvelopeOp {
  op: 'set_layer_gain_envelope';
  variantId: VariantId;
  trackId: TrackId;
  points: GainPoint[] | null;
}

/** ±24 dB (clamped); 0 or null clears it. */
export interface SetLayerGainOp {
  op: 'set_layer_gain';
  variantId: VariantId;
  trackId: TrackId;
  gainDb: number | null;
}

/** Override the loop-phase anchor; null restores the default (home 'host', guest 'run'). */
export interface SetLayerPhaseOp {
  op: 'set_layer_phase';
  variantId: VariantId;
  trackId: TrackId;
  phase: LayerPhase | null;
  /** The lane's phaseOffsetBeats (S-096): absent = unchanged, null / 0 = cleared. */
  offsetBeats?: number | null;
  /** The lane's phaseSegments (S-098): absent = unchanged, null / [] = cleared. */
  segments?: PhaseSegment[] | null;
}

/** Back to the defaults: the layer's entry is removed. */
export interface ClearLayerOp {
  op: 'clear_layer';
  variantId: VariantId;
  trackId: TrackId;
}

/** Replace a layer's whole entry (null removes it): exact undo of clear_layer. */
export interface PutLayerOp {
  op: 'put_layer';
  variantId: VariantId;
  trackId: TrackId;
  lane: LayerLane | null;
}

/**
 * Upsert a treatment by id on one lane of a variant (a moved treatment keeps
 * its id). Dropped as 'invalid' for an unknown type or param, or when a
 * replacing treatment would overlap another on the lane.
 */
export interface SetTreatmentOp {
  op: 'set_treatment';
  variantId: VariantId;
  trackId: TrackId;
  treatment: Treatment;
}

export interface ClearTreatmentOp {
  op: 'clear_treatment';
  variantId: VariantId;
  trackId: TrackId;
  treatmentId: string;
}

/**
 * Only valid on an empty slot (`applyOps(null, …)`). `instances` / `variants`
 * are for restoring a deleted arrangement (the inverse of delete_arrangement).
 */
export interface CreateArrangementOp {
  op: 'create_arrangement';
  arrangementId: ArrangementId;
  projectId: string;
  name: string;
  instances?: Record<InstanceId, Instance>;
  variants?: Record<VariantId, Variant>;
  /** Rows' mute / solo (S-166): an undone delete_arrangement restores them. */
  trackStates?: Record<TrackId, TrackState>;
  /** Scene gains (S-270): an undone delete_arrangement restores them. */
  sceneGains?: Record<SceneId, SceneGain>;
  /** The row order (S-284): an undone delete_arrangement restores it. */
  layout?: ArrangementLayout;
  /** Pickup bars (S-385): an undone delete_arrangement restores them. */
  pickupBars?: number;
}

/** Mute or unmute a row across the arrangement (S-166, contract 0.8.0). */
export interface SetTrackMuteOp {
  op: 'set_track_mute';
  trackId: TrackId;
  muted: boolean;
}

/** Solo or unsolo a row across the arrangement (S-166, contract 0.8.0). */
export interface SetTrackSoloOp {
  op: 'set_track_solo';
  trackId: TrackId;
  soloed: boolean;
}

/**
 * Set or clear one scene's gain (S-270, contract 0.9.0). `null` clears it.
 * Adding one for a scene the catalog doesn't know is dropped ('unknown_scene').
 */
/** The song's pickup bars (S-385, contract 0.14.0): 1 … MAX_PICKUP_BARS; null / 0 = none. */
export interface SetPickupBarsOp {
  op: 'set_pickup_bars';
  pickupBars: number | null;
}

export interface SetSceneGainOp {
  op: 'set_scene_gain';
  sceneId: SceneId;
  gain: SceneGain | null;
}

/**
 * The scene groups' order in the Arrange view (S-284, contract 0.10.0): the
 * whole list, top to bottom; `null` (or []) goes back to the catalog order.
 */
export interface SetSceneOrderOp {
  op: 'set_scene_order';
  order: SceneId[] | null;
}

/**
 * One scene group's track order in the Arrange view (S-285, contract
 * 0.10.0): the whole list, top to bottom; `null` (or []) goes back to the
 * catalog order. Tracks stay in their home scene's group.
 */
export interface SetTrackOrderOp {
  op: 'set_track_order';
  sceneId: SceneId;
  order: TrackId[] | null;
}

/**
 * Pick which unit (take) of an alternatives group plays in one instance
 * (S-319, contract 0.11.0). `order` null clears the pick: the instance plays
 * the group's unit by its position again.
 */
export interface SetInstanceAltPickOp {
  op: 'set_instance_alt_pick';
  instanceId: InstanceId;
  groupId: string;
  order: number | null;
}

export interface RenameArrangementOp {
  op: 'rename_arrangement';
  arrangementId: ArrangementId;
  name: string;
}

export interface DeleteArrangementOp {
  op: 'delete_arrangement';
  arrangementId: ArrangementId;
}

export type Op =
  | InsertInstanceOp
  | MoveInstanceOp
  | DeleteInstanceOp
  | DuplicateInstanceOp
  | MakeUniqueOp
  | SetInstanceVariantOp
  | SetInstanceLabelOp
  | SetInstanceColorOp
  | SetVariantLengthOp
  | SetVariantNewLayersOp
  | SaveVariantToLibraryOp
  | RemoveVariantFromLibraryOp
  | RenameVariantOp
  | PutVariantOp
  | DeleteVariantOp
  | SetLayerPlayOp
  | SetLayerFadeOp
  | SetClipFadeOp
  | SetClipGainOp
  | SetLayerGainOp
  | SetLayerGainEnvelopeOp
  | SetLayerSplitsOp
  | SetLayerSubBarOp
  | SetLayerPhaseOp
  | ClearLayerOp
  | PutLayerOp
  | SetTreatmentOp
  | ClearTreatmentOp
  | CreateArrangementOp
  | SetTrackMuteOp
  | SetTrackSoloOp
  | SetSceneGainOp
  | SetPickupBarsOp
  | SetSceneOrderOp
  | SetTrackOrderOp
  | SetInstanceAltPickOp
  | RenameArrangementOp
  | DeleteArrangementOp;

export type OpName = Op['op'];

// ---------------------------------------------------------------------------
// applyOps I/O
// ---------------------------------------------------------------------------

export interface ApplyContext {
  /**
   * When given: an op that ADDS data for a track the catalog doesn't know is
   * dropped as 'unknown_track' (plan §5.2 rule 6), and a new variant without
   * `lengthBars` takes its scene's loop length.
   */
  catalog?: SceneCatalog;
}

export type DropReason =
  /** The op needs an arrangement and the slot is empty (or was deleted earlier in the batch). */
  | 'no_arrangement'
  | 'arrangement_exists'
  /** A lifecycle op naming another arrangement's id. */
  | 'wrong_arrangement'
  | 'unknown_instance'
  | 'instance_exists'
  | 'unknown_variant'
  | 'variant_exists'
  /** delete_variant on a variant an instance still plays. */
  | 'variant_in_use'
  | 'unknown_track'
  /** A new variant without lengthBars, or a scene gain (S-270), for a scene the catalog doesn't know. */
  | 'unknown_scene'
  /** Malformed payload (bad order key, mask, length, number, shape). */
  | 'invalid';

export interface DroppedOp {
  /** Position in the input batch. */
  index: number;
  op: Op;
  reason: DropReason;
  detail?: string;
}

export interface ApplyResult {
  /** The new document (null after delete_arrangement). Inputs are never mutated. */
  doc: ArrangementDoc | null;
  /**
   * The ops that took effect, normalized (defaults filled, masks fitted and
   * canonical, gains clamped): what an op log and sync should record.
   */
  applied: Op[];
  /** The exact undo batch: `applyOps(result.doc, result.inverse).doc` deep-equals the input doc. */
  inverse: Op[];
  dropped: DroppedOp[];
}

// ---------------------------------------------------------------------------
// Lowering (doc → contract blocks)
// ---------------------------------------------------------------------------

/** Where each instance landed on the timeline. */
export interface InstanceMarker {
  instanceId: InstanceId;
  variantId: VariantId;
  /** The contract block this instance lowered to (block_id = instance id). */
  blockId: string;
  blockIndex: number;
  sceneId: SceneId;
  /** The instance label, or "<scene name> <ordinal>" (the lowered data's own form; editors show `defaultInstanceLabel`). */
  label: string;
  /** Section handle: scene letter (catalog order) + ordinal — A1, B2. '?' letter when missing. */
  handle: string;
  /** 1-based absolute bar of the instance's downbeat. */
  startBar: number;
  lengthBars: number;
  /** Absolute position in quarter notes. */
  startBeat: number;
  lengthBeats: number;
  meter: string;
  /** Its variant is shared with another instance (link badge). */
  linked: boolean;
  /** The host scene isn't in the catalog: the instance is kept but silent. */
  missing: boolean;
  color?: string;
}

/**
 * A home run that crosses into the next instance while the first isn't a
 * whole number of loops: the host re-anchors at the boundary, so the loop
 * phase jumps. The UI shows a small marker (plan §1.3 "Loop phase").
 */
export interface PhaseJump {
  trackId: TrackId;
  /** The instance whose downbeat re-anchors the layer. */
  instanceId: InstanceId;
  /** Absolute quarter notes. */
  beat: number;
  /** Where the phase would have continued vs where it restarts (0), in quarter notes. */
  fromOffsetBeats: number;
}

export interface LoweredArrangement {
  /** One section block per instance, in timeline order (missing scenes: no lanes). */
  blocks: SectionBlock[];
  markers: InstanceMarker[];
  /** stem_ref → the track and home scene its lanes play (for stem_refs / the app's stem resolver). */
  stems: Record<string, { trackId: TrackId; sceneId: SceneId; loopBars: number; meter: string }>;
  phaseJumps: PhaseJump[];
  /**
   * Placed treatments that don't sound: past their variant's end (it was
   * resized shorter; they come back if it grows again), or on an instance
   * whose scene — or on a layer whose home scene — is missing.
   */
  deferred: DeferredTreatment[];
  /** The last bar's number (bars before 1 are the pickup's). */
  totalBars: number;
  /** The whole timeline in quarter notes, the pickup included. */
  totalBeats: number;
  /**
   * The song's pickup bars (S-385), when the arrangement has some and a first
   * section to fill them: their own block, BEFORE `blocks` (which stay one
   * per instance, paired with `markers`); every position after it — markers,
   * phase jumps, `totalBeats` — counts from the pickup's start, the first
   * heard beat. `toContract` puts the block first; `planGeometry` lays it out
   * first and reports it as its `pickup`.
   */
  pickup?: LoweredPickup;
  /**
   * Stems the rows' mute / solo silence (S-166), sorted; absent when none. A
   * MIX state, not a lowering one: the blocks are identical either way, so a
   * host applies it live as gain 0 on every lane, treatment and tail of the
   * stem (like `mix.stem_gain_db`), and `toContract` carries it as
   * `mix.stem_muted`.
   */
  silentStems?: string[];
}

/** The pickup bars as lowered (S-385). */
export interface LoweredPickup {
  /**
   * block_id PICKUP_BLOCK_ID, the first section's scene and meter, no handle
   * and no treatments: each layer sounding at that section's downbeat,
   * entering at the pickup's start one loop stretch earlier and carrying on
   * into the section (its fade-in moves to the pickup's start with it).
   */
  block: SectionBlock;
  bars: number;
  /** Its length in quarter notes (bars × the first section's quarter notes per bar). */
  beats: number;
  /** The section it leads in to. */
  instanceId: InstanceId;
}

export interface DeferredTreatment {
  instanceId: InstanceId;
  trackId: TrackId;
  treatmentId: string;
  type: TreatmentType;
  /** `alt_resting` (S-319): on a member of an alternatives group whose unit doesn't play in that instance. */
  reason: 'past_end' | 'missing_scene' | 'alt_resting';
}

// ---------------------------------------------------------------------------
// Geometry (blocks → per-layer runs/passes/envelopes, in beats)
// ---------------------------------------------------------------------------

/**
 * Where geometry learns each stem_ref's loop: the desktop's catalog (track →
 * home scene loopBars × meter), or a contract's own `stem_refs` (bars, read in
 * `time_signature` when present, else in the block's meter).
 */
export type GeometryStems = SceneCatalog | { stem_refs: Record<string, StemRef> };

export interface GeometryTempo {
  bpm: number;
  /** When given, every position also carries compiler-exact frames. */
  sampleRate?: number;
}

/**
 * How beats become integer frames (only with a sample rate).
 *
 * 'j15' (default; mgmt J15, the desktop engine's convention):
 * - fpb = 60 · sampleRate / bpm; frame(beat) = jsRound(beat × fpb),
 *   ABSOLUTE from the song start, for run starts/ends, blocks and fade points;
 * - a stem is N = jsRound(loopBeats × fpb) frames (the file's length);
 * - each run plays ONE looped source: source(t) = (sourceOffsetFrames +
 *   t − startFrame) mod N, with sourceOffsetFrames = jsRound(sourceOffsetBeats
 *   × fpb) mod N — so pass seams fall at startFrame − sourceOffsetFrames + k·N
 *   (≤ ½ frame of drift per pass against the grid, reset at every run start).
 *   A run continuing the previous block's run mid-loop (a guest carried
 *   across a boundary) chains the looped source instead of re-rounding:
 *   sourceOffsetFrames = (prev.sourceOffsetFrames + prev frames) mod N.
 *   A home lane re-anchors at each instance downbeat (offset 0: a new source),
 *   and so does any run exact edges treat as a phase jump (S-370).
 *
 * 'compiler': sas-gateway compiler.py's own rounding, for render parity —
 * blocks butt-join at the sum of jsRound(length_bars × qpb × fpb), and each
 * read starts at blockStart + jsRound(localBeat × fpb) and lasts
 * jsRound(lengthBeats × fpb) frames; fades are rounded in block frames.
 */
export type FrameConvention = 'j15' | 'compiler';

export interface GeometryOptions {
  /**
   * Which section treatments cut their lane's plain audio: 'loops' (default)
   * = only bar loops, as the Ableton clip plan does (other treatments are
   * render-only, listed in `renderedOnly`); 'all' = every carving type, as
   * the render compiler does, AND every treatment's render job in
   * `ArrangementGeometry.treatments` — the desktop's treatment path (S-063).
   */
  carve?: 'loops' | 'all';
  /** Default 'j15'. */
  frames?: FrameConvention;
  /**
   * Run edges (S-063c). 'sidecar' (default): J14's marks — a run starts from
   * the stem's COLD render (a mid-loop entry reads cold[offset…], ghost tails
   * of bars before it included) and a mid-pass exit is a de-clicked cut.
   * 'exact': every edge a sidecar can't reproduce gets its own render — a
   * mid-loop entry is `'entry'` (the layer rendered from that loop beat, from
   * silence), a mid-pass exit is `'exitTail'` (its decay, notes after the exit
   * removed), a home run re-anchoring at an instance (a phase jump) exits and
   * re-enters instead of splicing — all listed once in
   * `ArrangementGeometry.edgeRenders`. The desktop's path; the cloud compiler
   * keeps J14's approximation, so under `frames: 'compiler'` this is ignored.
   */
  edges?: 'sidecar' | 'exact';
}

export interface EnvelopePoint {
  /** Absolute quarter notes. */
  beat: number;
  /** Linear gain 0..1 (6 decimals, as the compiler writes it). */
  gain: number;
  /** Absolute frame under the plan's frame convention, when a sample rate was given. */
  frame?: number;
}

/**
 * One contiguous, non-wrapping read of a stem: plays source
 * [sourceOffsetBeats, +lengthBeats). With 'j15' frames the passes split the
 * run at its looped source's seams (a final pass may sit ±1 frame off a seam);
 * the run's own frame fields are the truth.
 */
export interface GeometryPass {
  startBeat: number;
  lengthBeats: number;
  sourceOffsetBeats: number;
  startFrame?: number;
  lengthFrames?: number;
}

export type GeometryRunKind =
  /** A section lane's audible span (between carves). */
  | 'lane'
  /** One repeat of a bar-loop treatment's source window. */
  | 'loop'
  /** A blend lane's body (hold / in / out), tail-anchored. */
  | 'blend'
  /** One stutter-roll slice closing a held blend lane. */
  | 'fill';

export interface GeometryRun {
  kind: GeometryRunKind;
  blockId: string;
  blockIndex: number;
  /** Absolute quarter notes. */
  startBeat: number;
  lengthBeats: number;
  /** Loop phase at startBeat, in [0, loopBeats). */
  sourceOffsetBeats: number;
  /** The stem's loop length in quarter notes (where reads wrap). */
  loopBeats: number;
  /** Lane gain offset (SectionLane.gain_db); 0 elsewhere. */
  gainDb: number;
  /** Stutter-roll crescendo multiplier (0.65 → 1.0); absent = 1. */
  crescendo?: number;
  /** blend: 'hold' | 'in' | 'out'. */
  direction?: 'hold' | 'in' | 'out';
  passes: GeometryPass[];
  /**
   * Fades (lane), crossfades (blend in/out), de-click (fill). Absent = unity.
   * Lane fades are post-insert: after a fade-out the gain stays at its last
   * value (0), so it silences the run's TAIL too.
   */
  envelope?: EnvelopePoint[];
  /** With a sample rate (see FrameConvention): the run's first frame. */
  startFrame?: number;
  /** Exclusive end frame. */
  endFrame?: number;
  /** N: the stem's loop length in frames (the file's length). */
  loopFrames?: number;
  /** Where in the looped source the run starts, in [0, loopFrames). */
  sourceOffsetFrames?: number;
  /**
   * J14, lane runs only. 'cold': the run starts from silence — it plays the
   * stem's COLD render from `startBeat` to `coldEndBeat` (its first pass
   * seam, clamped to the run's end; `cold[offset…]` for a mid-loop entry
   * under the default edges), then the CYCLIC render. 'cyclic': the run
   * carries on from the same stem's run in the previous block (`continues`),
   * so it is steady-state from its first frame.
   *
   * 'entry' (edges 'exact' only, S-063c): a mid-loop start from silence. It
   * plays the ENTRY render at `entryLoopBeat` (the layer rendered over
   * [entryLoopBeat, loop end) from silence) from `startBeat` to `coldEndBeat`
   * (its first seam); the next full pass plays COLD with the entry render's
   * tail over it, and CYCLIC only from the following seam (see `segments`).
   * Under 'exact', 'cold' means an entry at loop beat 0 only.
   */
  entry?: 'cold' | 'entry' | 'cyclic';
  /** The end of the from-silence segment ('cold' or 'entry'): the run's first pass seam, clamped to its end. */
  coldEndBeat?: number;
  coldEndFrame?: number;
  /** 'entry' only: where in the stem's loop the run starts (quarter notes). */
  entryLoopBeat?: number;
  /** 'entry' only: its `EdgeRender.key`. */
  entryKey?: string;
  /**
   * J14, lane runs only. 'tail': the run ends exactly on a pass seam, so the
   * stem's TAIL plays from `endFrame` (it may overlap the track's next run;
   * they sum). 'cut': it ends mid-pass — a hard cut with a de-click.
   * 'continue': the next block's run of the same stem carries on.
   *
   * 'exitTail' (edges 'exact' only, S-063c): it ends mid-pass at
   * `exitLoopBeat`; the EXIT render there (the decay after that beat, from a
   * steady-state pass with the notes after it removed) plays from `endFrame`
   * and may overlap the track's next run (they sum). Under 'exact', 'cut'
   * remains only for a layer the host can't render (CatalogTrack.edgeRenders false).
   */
  exit?: 'tail' | 'cut' | 'continue' | 'exitTail';
  /** 'exitTail' only: where in the stem's loop the run ends (quarter notes). */
  exitLoopBeat?: number;
  /** 'exitTail' only: its `EdgeRender.key`. */
  exitKey?: string;
  /**
   * Edges 'exact': the run starts from silence ('cold' or 'entry') AND stops
   * mid-pass ('exitTail') inside ONE pass, so a single SPAN render plays it all
   * — its window, then its own decay from the exit. `entryKey` / `exitKey` are
   * then absent (no entry or exit render is needed).
   */
  spanKey?: string;
  /**
   * Edges 'exact', exit 'tail' only: the run is a SINGLE pass from silence (an
   * entry window, or one full pass from loop beat 0) ending on its seam, so it
   * decays as that pass's own tail — this ENTRY render's, read past its window
   * — not the stem's steady-state TAIL sidecar (which carries earlier passes'
   * tails too). Absent: the sidecar.
   */
  tailKey?: string;
  /**
   * Edges 'exact' only: the run as the renders that play it, in order — the
   * source of truth for placing it (the marks above summarise it). Segments
   * may overlap (a tail rings on under what follows): they sum.
   */
  segments?: RunSegment[];
  /** This run carries on the same stem's run from the previous block (a butt join, no fades there). */
  continues?: boolean;
}

export interface LayerGeometry {
  stemRef: string;
  /** From the catalog (desktop); absent for a bare contract. */
  trackId?: TrackId;
  /** The layer's home scene. */
  sceneId?: SceneId;
  runs: GeometryRun[];
}

export interface GeometryBlock {
  blockId: string;
  kind: 'section' | 'blend';
  startBeat: number;
  lengthBeats: number;
  lengthBars: number;
  meter: string;
  startFrame?: number;
  lengthFrames?: number;
}

/** Audio a contract describes that no stem clip reproduces (treatments, AI beds). */
export interface RenderedOnly {
  blockId: string;
  stemRef: string;
  kind: string;
  /** Block-local, 1-based; `bars` long. */
  bar: number;
  bars: number;
}

export interface ArrangementGeometry {
  bpm: number;
  sampleRate?: number;
  /** How the frame fields were rounded (present with a sample rate). */
  frameConvention?: FrameConvention;
  totalBeats: number;
  totalFrames?: number;
  blocks: GeometryBlock[];
  /**
   * A lowering's pickup bars (S-385), laid out before `blocks` (block index
   * −1, block_id PICKUP_BLOCK_ID): every position counts from its start. A
   * contract carries the same block as its first block instead.
   */
  pickup?: GeometryBlock;
  /** One entry per stem that plays, in catalog / stem_refs order. */
  layers: LayerGeometry[];
  renderedOnly: RenderedOnly[];
  /**
   * With `carve: 'all'` only: one render job per treatment that makes audio
   * (bar loops are `loop` runs instead), in contract order. Their lanes are
   * already carved above.
   */
  treatments?: TreatmentJob[];
  /** With `edges: 'exact'` only: every edge render the runs need, once each (see EdgeRender). */
  edgeRenders?: EdgeRender[];
}

/**
 * One stretch of a lane run played from one render (edges 'exact', S-063c).
 *
 * - 'entry': the ENTRY render `key`. From the run start it plays its window
 *   (to the first seam); a second segment reads the same file from the end of
 *   its window (`sourceOffsetBeats` = the window's length) at the seam: its
 *   TAIL, the decay of the in-window notes, over the next pass.
 * - 'cold': the stem's cold render (a pass from silence) — the pass after an
 *   entry, or a run's first pass at loop beat 0 (a layer without edge renders
 *   reads cold[offset…] here: J14).
 * - 'cyclic': the steady-state loop from `sourceOffsetBeats`, looping — only
 *   ever after a FULL pass (or carrying on the previous block's run).
 * - 'tail' / 'exit': at the run end, the stem's tail sidecar (on a seam) or
 *   the EXIT render `key` (mid-pass), played out.
 * - 'span': the SPAN render `key` — a run that starts and stops inside one
 *   pass: its window from the run start to the exit, then (a second segment
 *   from the window's length into the file) its own tail, played out.
 */
export interface RunSegment {
  source: 'entry' | 'cold' | 'cyclic' | 'tail' | 'exit' | 'span';
  /** 'entry' / 'exit': the EdgeRender key. */
  key?: string;
  /** Absolute quarter notes on the timeline. */
  startBeat: number;
  /** Exclusive; absent = the render plays out (a tail). */
  endBeat?: number;
  /** Where in the render it starts reading (quarter notes). */
  sourceOffsetBeats: number;
  /** 'cyclic' only: it wraps at the loop's end. */
  loops?: true;
  startFrame?: number;
  endFrame?: number;
  sourceOffsetFrames?: number;
}

/**
 * A windowed layer render a run edge needs (S-063c, edges 'exact'). The host
 * renders it once per stem recipe and reuses it everywhere the same stem
 * enters or exits at the same loop beat — linked copies, repeats in phase.
 *
 * - 'entry': the layer over [loopBeat, loopBeats) of its loop, from silence
 *   (no notes before loopBeat, effects starting clean), WITH its tail — the
 *   decay of just those notes past the loop end (engine layerCut
 *   {kind: 'entry', beat, withTail: true}). Its window plays from a run's start
 *   to its first seam (loopFrames − loopFrame frames); its tail rings on from
 *   that seam, summed over the next pass (which plays COLD, not CYCLIC).
 * - 'exit': a steady-state pass with every note at or after loopBeat removed,
 *   kept from loopBeat until it decays: the tail a run leaves when it stops
 *   mid-pass. Played from the run's `endFrame`; it may overlap what follows.
 *
 * Cache: `sha256(stemRecipeHash + '\n' + key)` — the key carries the kind and
 * the loop beat (6 decimals: exact beats, so a cross-meter guest's off-grid
 * phase gets its own render), never the stem.
 */
export interface EdgeRender {
  /**
   * 'span' (a run that starts and stops inside one pass): the layer over
   * [loopBeat, toBeat) from silence, WITH its tail — engine layerCut
   * {kind: 'entry', beat: loopBeat, toBeat, withTail: true}.
   */
  kind: 'entry' | 'exit' | 'span';
  stemRef: string;
  /** From the catalog (desktop); absent for a bare contract. */
  trackId?: TrackId;
  sceneId?: SceneId;
  /**
   * Where in the stem's loop, quarter notes, in [0, loopBeats). An entry at 0
   * is only ever needed for its tail: the decay of a single pass from silence.
   */
  loopBeat: number;
  /** The stem's loop length in quarter notes. */
  loopBeats: number;
  /** 'span' only: where its window ends (quarter notes, loop-local, > loopBeat). */
  toBeat?: number;
  /** 'span' only, with a sample rate: jsRound(toBeat × fpb). */
  toFrame?: number;
  /** 'entry' and 'span' renders always carry their tail. */
  withTail?: true;
  /** With a sample rate (J15): jsRound(loopBeat × fpb) and the loop's N frames. */
  loopFrame?: number;
  loopFrames?: number;
  /** How many runs play it. */
  uses: number;
  key: string;
}

// ---------------------------------------------------------------------------
// Treatment render jobs (S-063): what the desktop pre-renders and places
// ---------------------------------------------------------------------------

/**
 * One sas-audio-tool invocation, in the render compiler's own plan-step shape
 * (compiler.py; the gateway worker's render.py turns it into argv — see
 * `treatmentArgv`). `input` / `inputs` / `output` are JOB-LOCAL names:
 * `'stem'` is the source layer's stem file (its cyclic loop render); every
 * other name is an earlier step's output.
 */
export type TreatmentStep =
  | {
      op: 'trim-range';
      input: string;
      output: string;
      bpm: number;
      start_beat: number;
      duration_beats: number;
      reverse?: true;
    }
  | { op: 'concat'; inputs: string[]; output: string }
  | {
      op: 'filter-sweep';
      input: string;
      output: string;
      type: 'highpass' | 'lowpass';
      start_hz: number;
      end_hz: number;
      curve: string;
    }
  | { op: 'tape-stop'; input: string; output: string; span_seconds: number; curve: 'exp' }
  | { op: 'reverb'; input: string; output: string; room_size: number; damping: number; wet_level: number };

/**
 * One placement of a rendered file, relative to its job's start. Clips may
 * overlap (a crash wash's echo taps): they SUM, as the compiler's mix does.
 */
export interface TreatmentClip {
  /** The step output it plays, from its first frame. */
  source: string;
  offsetBeats: number;
  lengthBeats: number;
  /**
   * Linear gain: the treatment's own shape (a roll's crescendo, an echo's
   * decay, an asset's gain_db) TIMES its lane's level in this block
   * (ContractTreatment.gain_db — a treatment plays at its lane's level).
   * Only the stem's mix gain (the track fader) is left out.
   */
  gain: number;
  /** With a sample rate: the compiler's own rounding (jsRound of the beats). */
  offsetFrames?: number;
  /** Plays source [0, lengthFrames) (the file may be ±1 frame at exact halves: pad or trim). */
  lengthFrames?: number;
  /**
   * The compiler's envelope, frames from the clip start: linear between
   * points, holding after the last. Every treatment envelope is a linear
   * fade-in and/or fade-out ramp (5 ms de-clicks), so hosts with clip fades
   * can use `fadeInFrames` / `fadeOutFrames` instead.
   */
  envelope?: Array<{ frame: number; gain: number }>;
  fadeInFrames?: number;
  fadeOutFrames?: number;
}

/**
 * A treatment the desktop pre-renders ONCE with its bundled sas-audio-tool
 * and places as clips through the layer's own fader, pan and home bus, like
 * the lane it replaces or joins. The clip gains already carry the lane's
 * level: a host whose lane gain is a volume curve on the layer's track must
 * not let that curve apply to these clips too.
 *
 * Cache: the rendered files depend only on the stem and `key` — hash them
 * together (`sha256(stemContentHash + '\n' + key)`) and reuse the renders
 * wherever the same treatment recurs (linked copies, repeats in phase).
 */
export interface TreatmentJob {
  blockId: string;
  blockIndex: number;
  stemRef: string;
  /** From the catalog (desktop); absent for a bare contract. */
  trackId?: TrackId;
  sceneId?: SceneId;
  type: TreatmentType;
  /**
   * Where it was placed: 1-based, block-local, `bars` long — for a replacing
   * treatment, the bars it carves (clamped to the block); otherwise 1. The
   * exact audible span is `startBeat` / `lengthBeats` (a riser starts bars earlier).
   */
  bar: number;
  bars: number;
  params: Record<string, number | string>;
  /** 'replace': the lane is silent under it (carved above); 'add': on top of whatever plays. */
  mode: 'replace' | 'add';
  /** Absolute quarter notes: where its first clip starts; to its last clip's end (clamped to the block). */
  startBeat: number;
  lengthBeats: number;
  startFrame?: number;
  lengthFrames?: number;
  /** Render these in order ('stem' = the layer's stem). Empty: nothing to render (a whole-bar gap). */
  steps: TreatmentStep[];
  clips: TreatmentClip[];
  /** The cache key (canonical JSON of the job version + steps). */
  key: string;
}

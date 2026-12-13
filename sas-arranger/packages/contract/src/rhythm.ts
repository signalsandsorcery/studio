/**
 * Rhythm analysis wire shapes (S-010, brain-0.20.0) — Steve 2026-09-26: "if a
 * loop is the rhythmic foundation of the arrangement it must be appropriately
 * present. If it's just a sound FX on the downbeat then it's probably less
 * important … we can determine the power of the beat just from looking at the
 * wave form."
 *
 * Two shapes, two owners:
 *
 *   RhythmFeatures  bundle/0 manifest `stems[].rhythm` — MEASURED by the
 *                   desktop at freeze/push (`sas-audio-tool rhythm`, cached per
 *                   stem sha + version). Pure numbers on the stem's KNOWN grid
 *                   (project bpm, the scene's meter and bars); `v` names the
 *                   feature math. Spec + executable reference:
 *                   sas-arranger/docs/plans/S-010-rf1-reference.py.
 *   RhythmStamp     arrangement/0 `stem_refs[*].rhythm` — the brain's
 *                   CONCLUSION (class + 0..1 strength), so remix, duels, the
 *                   web grid and the Ableton export never re-classify.
 *
 * A reader that meets an unknown `v` must ignore the features (legacy
 * behaviour) rather than read new semantics against old thresholds.
 */

/** Feature-math versions this contract understands. */
export const RHYTHM_FEATURE_VERSIONS: readonly string[] = ['rf-1'];

/** The version measurers write today (sas-audio-tool `rhythm`, the desktop push). */
export const RHYTHM_FEATURE_VERSION = 'rf-1';

/** The numeric rf-1 fields, in spec order. */
export const RHYTHM_FEATURE_KEYS = [
  'low_share',
  'kick_downbeat',
  'kick_beats',
  'onset_density',
  'grid_16',
  'grid_8',
  'grid_beat',
  'regularity',
  'activity',
  'concentration',
  'downbeat_share',
  'tonal',
  'rms_dbfs',
  'crest_db',
] as const;

export type RhythmFeatureKey = (typeof RHYTHM_FEATURE_KEYS)[number];

/**
 * rf-1 features (all rounded to 3 decimals by the extractor):
 *   low_share       30-150 Hz energy / total energy (kick presence)
 *   kick_downbeat   share of bars with a low-band hit just after beat 1
 *   kick_beats      the same test on every quarter-note beat
 *   onset_density   onsets per quarter-note beat
 *   grid_16/8/beat  share of onsets within 30 ms of that grid
 *   regularity      mean bar-to-bar cosine of the per-16th onset pattern
 *   activity        share of 16th slots within 30 dB of the loudest
 *   concentration   loudest-2-beats energy share, normalised (0 even .. 1 one hit)
 *   downbeat_share  energy share of the loop's first beat
 *   tonal           1 - spectral flatness, 150 Hz-4 kHz (diagnostic only)
 *   rms_dbfs        level of the mono sum
 *   crest_db        peak / rms
 */
export type RhythmFeatures = { v: string } & Record<RhythmFeatureKey, number>;

/** What the brain concludes a percussive stem is FOR. */
export type RhythmClass = 'foundation' | 'groove_top' | 'perc_texture' | 'fx_accent';

export const RHYTHM_CLASSES: readonly RhythmClass[] = [
  'foundation',
  'groove_top',
  'perc_texture',
  'fx_accent',
];

export interface RhythmStamp {
  class: RhythmClass;
  /** 0..1 rank WITHIN the arrangement, class-capped (a top never outranks a beat). */
  strength: number;
  /** A kick lands on the downbeat of at least half the bars. */
  kick: boolean;
  /** The feature version the class was derived from. */
  v: string;
  /**
   * The canonical role the brain arranged this stem as — present ONLY when the
   * pushed role was generic (null / 'drums' / 'perc' / 'fx' / 'loop…') and the
   * waveform decided the job. Kit-piece roles ('kick', 'hat-closed' …) stay
   * authoritative and carry no `role` here. Consumers read the arranged role
   * as `stem_ref.rhythm?.role ?? stem_ref.role`; `stem_ref.role` stays exactly
   * what the desktop pushed.
   */
  role?: string;
}

/**
 * The role the brain ARRANGED a stem_ref as: `rhythm?.role ?? role` (the same
 * rule as the brain's own `arrangedRole`, generator/src/rhythm.ts).
 */
export function arrangedRole(ref: {
  role?: string | null;
  rhythm?: RhythmStamp | null;
}): string | null {
  return ref.rhythm?.role ?? ref.role ?? null;
}

/** True when `value` is a complete rf feature record of a version we understand. */
export function isRhythmFeatures(value: unknown): value is RhythmFeatures {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  if (typeof record.v !== 'string' || !RHYTHM_FEATURE_VERSIONS.includes(record.v)) return false;
  return RHYTHM_FEATURE_KEYS.every(
    (key) => typeof record[key] === 'number' && Number.isFinite(record[key] as number)
  );
}

/**
 * Real rf-1 vectors (reference extractor over Steve's Splice drum loops and
 * the four synthetic smoke fixtures) with the class brain-0.20.0 assigns.
 * Shared so every consumer can build realistic manifests; the brain's
 * classifier tests pin them.
 */
export const RHYTHM_VECTORS: ReadonlyArray<{
  name: string;
  expected: RhythmClass;
  features: RhythmFeatures;
}> = [
  {
    name: 'DSC_HWD_100_drum_loop_flash_tight',
    expected: 'foundation',
    features: { v: 'rf-1', low_share: 0.847, kick_downbeat: 1.0, kick_beats: 0.969, onset_density: 2.844, grid_16: 0.978, grid_8: 0.681, grid_beat: 0.341, regularity: 0.881, activity: 0.562, concentration: 0.111, downbeat_share: 0.034, tonal: 0.87, rms_dbfs: -15.0, crest_db: 15.0 },
  },
  {
    name: 'NH_DRP_170_kick_snare_candles',
    expected: 'foundation',
    features: { v: 'rf-1', low_share: 0.787, kick_downbeat: 1.0, kick_beats: 0.969, onset_density: 1.031, grid_16: 1.0, grid_8: 1.0, grid_beat: 0.939, regularity: 0.905, activity: 0.391, concentration: 0.054, downbeat_share: 0.05, tonal: 0.769, rms_dbfs: -16.022, crest_db: 16.022 },
  },
  {
    // Boundary case (Steve's ear pass): hand percussion with bass strokes.
    name: 'tabla_loop_130bpm',
    expected: 'foundation',
    features: { v: 'rf-1', low_share: 0.72, kick_downbeat: 0.5, kick_beats: 0.5, onset_density: 4.0, grid_16: 0.531, grid_8: 0.281, grid_beat: 0.156, regularity: 0.719, activity: 0.969, concentration: 0.548, downbeat_share: 0.058, tonal: 0.956, rms_dbfs: -33.493, crest_db: 17.102 },
  },
  {
    name: 'jc_sr_130_drum_loop_lonely_ride_2',
    expected: 'groove_top',
    features: { v: 'rf-1', low_share: 0.013, kick_downbeat: 0.0, kick_beats: 0.0, onset_density: 3.656, grid_16: 0.932, grid_8: 0.496, grid_beat: 0.248, regularity: 0.891, activity: 1.0, concentration: 0.052, downbeat_share: 0.012, tonal: 0.877, rms_dbfs: -32.546, crest_db: 25.37 },
  },
  {
    name: 'SO_DUB_130_hh_loop_16ths_up',
    expected: 'groove_top',
    features: { v: 'rf-1', low_share: 0.0, kick_downbeat: 0.0, kick_beats: 0.0, onset_density: 2.906, grid_16: 1.0, grid_8: 0.624, grid_beat: 0.28, regularity: 0.955, activity: 0.812, concentration: 0.132, downbeat_share: 0.001, tonal: 0.707, rms_dbfs: -30.231, crest_db: 28.73 },
  },
  {
    // Swung lo-fi hats: off the straight 16th grid, still a groove top.
    name: 'CAP_85_drum_loop_lofi_clouds_no_kick',
    expected: 'groove_top',
    features: { v: 'rf-1', low_share: 0.001, kick_downbeat: 0.0, kick_beats: 0.0, onset_density: 3.062, grid_16: 0.306, grid_8: 0.306, grid_beat: 0.306, regularity: 0.991, activity: 0.422, concentration: 0.163, downbeat_share: 0.001, tonal: 0.771, rms_dbfs: -29.205, crest_db: 27.97 },
  },
  {
    name: 'xpfp_drum_100_entrol_perc',
    expected: 'perc_texture',
    features: { v: 'rf-1', low_share: 0.0, kick_downbeat: 0.0, kick_beats: 0.0, onset_density: 1.0, grid_16: 1.0, grid_8: 0.5, grid_beat: 0.5, regularity: 0.999, activity: 0.375, concentration: 0.169, downbeat_share: 0.188, tonal: 0.938, rms_dbfs: -29.562, crest_db: 25.271 },
  },
  {
    name: 'OLIVER_110_clap_loop_disco_wet',
    expected: 'perc_texture',
    features: { v: 'rf-1', low_share: 0.0, kick_downbeat: 0.0, kick_beats: 0.0, onset_density: 0.75, grid_16: 0.833, grid_8: 0.833, grid_beat: 0.833, regularity: 0.994, activity: 0.5, concentration: 0.132, downbeat_share: 0.018, tonal: 0.791, rms_dbfs: -26.204, crest_db: 25.192 },
  },
  {
    name: 'KVIP_Fngr_Cyms_D_120',
    expected: 'fx_accent',
    features: { v: 'rf-1', low_share: 0.0, kick_downbeat: 0.0, kick_beats: 0.0, onset_density: 0.125, grid_16: 1.0, grid_8: 1.0, grid_beat: 1.0, regularity: 0.419, activity: 0.344, concentration: 0.935, downbeat_share: 0.471, tonal: 1.0, rms_dbfs: -34.851, crest_db: 29.098 },
  },
  {
    name: 'MEDASIN_percussion_fx_loop_transition',
    expected: 'fx_accent',
    features: { v: 'rf-1', low_share: 0.0, kick_downbeat: 0.0, kick_beats: 0.0, onset_density: 1.688, grid_16: 0.852, grid_8: 0.852, grid_beat: 0.444, regularity: 0.802, activity: 0.484, concentration: 0.733, downbeat_share: 0.507, tonal: 0.891, rms_dbfs: -27.865, crest_db: 25.245 },
  },
  {
    name: 'SS_SL_138_drum_loop_cerise',
    expected: 'fx_accent',
    features: { v: 'rf-1', low_share: 0.153, kick_downbeat: 0.125, kick_beats: 0.125, onset_density: 0.5, grid_16: 1.0, grid_8: 0.5, grid_beat: 0.25, regularity: 0.0, activity: 0.125, concentration: 0.677, downbeat_share: 0.0, tonal: 0.687, rms_dbfs: -31.77, crest_db: 31.452 },
  },
  // The four synthetic smoke fixtures (reference `--synth`; 120 bpm, 4/4, 2 bars).
  {
    name: 'synth:kick_hat_groove',
    expected: 'foundation',
    features: { v: 'rf-1', low_share: 0.931, kick_downbeat: 1.0, kick_beats: 1.0, onset_density: 2.0, grid_16: 1.0, grid_8: 1.0, grid_beat: 0.5, regularity: 1.0, activity: 0.75, concentration: 0.0, downbeat_share: 0.125, tonal: 0.913, rms_dbfs: -17.355, crest_db: 16.439 },
  },
  {
    name: 'synth:hats_16ths',
    expected: 'groove_top',
    features: { v: 'rf-1', low_share: 0.0, kick_downbeat: 0.0, kick_beats: 0.0, onset_density: 4.0, grid_16: 1.0, grid_8: 0.5, grid_beat: 0.25, regularity: 0.999, activity: 1.0, concentration: 0.018, downbeat_share: 0.116, tonal: 0.685, rms_dbfs: -28.729, crest_db: 27.079 },
  },
  {
    name: 'synth:sparse_perc',
    expected: 'perc_texture',
    features: { v: 'rf-1', low_share: 0.005, kick_downbeat: 0.0, kick_beats: 0.0, onset_density: 1.25, grid_16: 0.5, grid_8: 0.2, grid_beat: 0.1, regularity: 0.149, activity: 0.531, concentration: 0.419, downbeat_share: 0.199, tonal: 0.433, rms_dbfs: -27.024, crest_db: 23.756 },
  },
  {
    name: 'synth:downbeat_crash',
    expected: 'fx_accent',
    features: { v: 'rf-1', low_share: 0.0, kick_downbeat: 0.0, kick_beats: 0.0, onset_density: 0.125, grid_16: 1.0, grid_8: 1.0, grid_beat: 1.0, regularity: 0.0, activity: 0.219, concentration: 1.0, downbeat_share: 0.981, tonal: 0.707, rms_dbfs: -26.693, crest_db: 25.778 },
  },
];

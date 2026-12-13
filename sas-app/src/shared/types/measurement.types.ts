/**
 * S-389 (Chat-to-DAW M0, track B): the ONE typed `Measurement` envelope.
 *
 * Every objective fact the goal verifier may use arrives in this shape, whatever produced it: a
 * `sas-audio-tool` analysis of an honest eval render (lufs-1, silence-1, tempo-1, key-1, rf-1), a
 * pure DB read (structural-1) or a TS check over the stored MIDI (midi-1). The id is `name-version`
 * (`lufs-1`, `kp-2`): bumping an analysis's semantics bumps its version, never silently changes it.
 *
 * Design: sas-app-mgmt/docs/programs/chat-to-daw/README.md appendix B. Persisted in the
 * `measurements` table (migration 097) keyed (subject_sha256, id, params_hash).
 */

/** Measurement ids that exist in M0. `kp-2` is named (it is the platform's kick profile) but not wired yet. */
export const MEASUREMENT_IDS = [
  'lufs-1',
  'silence-1',
  'tempo-1',
  'key-1',
  'rf-1',
  'kp-2',
  'structural-1',
  'midi-1',
] as const;
export type MeasurementId = (typeof MEASUREMENT_IDS)[number];

/** The ids measured from AUDIO (an honest render or stem) — the "acoustic" evidence class. */
export const ACOUSTIC_MEASUREMENT_IDS: ReadonlySet<MeasurementId> = new Set<MeasurementId>([
  'lufs-1',
  'silence-1',
  'tempo-1',
  'key-1',
  'rf-1',
  'kp-2',
]);

/** The ids read from the project's stored state (DB facts, stored MIDI) — the "structural" class. */
export const STRUCTURAL_MEASUREMENT_IDS: ReadonlySet<MeasurementId> = new Set<MeasurementId>(['structural-1', 'midi-1']);

export function isMeasurementId(value: unknown): value is MeasurementId {
  return typeof value === 'string' && (MEASUREMENT_IDS as readonly string[]).includes(value);
}

/**
 * - `ok`: values are a real measurement.
 * - `insufficient_signal`: measured, but there was nothing to measure (silence, no notes, no chords).
 * - `unsupported`: this build/engine/binary cannot produce it (feature-detected), or it is not wired in M0.
 * - `error`: the producer failed (spawn error, render refused, parse failure).
 */
export type MeasurementStatus = 'ok' | 'insufficient_signal' | 'unsupported' | 'error';

/** What was measured: an honest render of a scene / track, one layer stem, or the stored scene / track. */
export type MeasurementSubjectKind = 'render' | 'stem' | 'scene' | 'track';

/** The known grid a measurement was taken on (the scene's geometry). */
export interface MeasurementGrid {
  bpm: number;
  bars: number;
  /** "N/D" — the scene meter. */
  timeSignature: string;
}

export interface MeasurementSubject {
  kind: MeasurementSubjectKind;
  /**
   * The cache key: sha256 of the audio file's bytes for `render` / `stem`; sha256 of the canonical
   * JSON of the facts read for `scene` / `track` (structural-1, midi-1). '' when nothing was produced.
   */
  sha256: string;
  /** The app's content hash of what was rendered (the render cache's scene hash), when known. */
  contentHash: string | null;
  /** The render recipe (`eval/mix-honest-v1`, `eval/stems-honest-v1`); null for DB reads. */
  recipe: string | null;
  grid: MeasurementGrid | null;
  /** The DB scene id (loop_sections.id) the subject belongs to. */
  sceneId: string | null;
  /** The DB track id when the subject is one track / one stem. */
  trackId: string | null;
}

export interface MeasurementProducer {
  /** `sas-audio-tool` (C++ DSP), `sas-audio-engine` (render stats), `sas-app` (TS / DB). */
  tool: 'sas-audio-tool' | 'sas-audio-engine' | 'sas-app';
  /** The subcommand / function: `loudness`, `analyze`, `detect-key`, `rhythm`, `structural-reader`, … */
  command: string;
}

/** A JSON-serialisable measured value. */
export type MeasurementValue =
  | number
  | string
  | boolean
  | null
  | MeasurementValue[]
  | { [key: string]: MeasurementValue };

export type MeasurementValues = { [key: string]: MeasurementValue };

/** Per-id render noise floor (N renders, σ). M1 measures it; M0 reports null. */
export interface MeasurementNoiseFloor {
  sigma: number;
  n: number;
}

export interface Measurement {
  id: MeasurementId;
  subject: MeasurementSubject;
  producedBy: MeasurementProducer;
  /** The parameters that shape the result (subcommand flags, grid, recipe). */
  params: MeasurementValues;
  /** sha256 of the canonical JSON of `params`. */
  paramsHash: string;
  status: MeasurementStatus;
  /** null unless status is `ok` (an `insufficient_signal` reading may still carry what it saw). */
  values: MeasurementValues | null;
  /** The producer's own confidence in [0, 1] where it reports one (key-1's template correlation), else null. */
  confidence: number | null;
  noiseFloor: MeasurementNoiseFloor | null;
  /** Why the status is not `ok` (feature-detection reason, producer error). */
  reason?: string;
  /** ISO-8601. */
  measuredAt: string;
}

/** The render recipes the verifier trusts. */
export const EVAL_MIX_HONEST_RECIPE = 'eval/mix-honest-v1' as const;
export const EVAL_STEMS_HONEST_RECIPE = 'eval/stems-honest-v1' as const;

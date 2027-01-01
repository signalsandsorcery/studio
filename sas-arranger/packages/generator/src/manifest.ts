/** bundle/0 manifest shapes as the generator consumes them. */
import type { RhythmFeatures, RhythmStamp, StemSidecar } from '@signalsandsorcery/arranger-contract';

export interface ManifestStem {
  content_hash: string;
  track_id: string;
  name?: string;
  role?: string | null;
  family?: 'neutral' | 'harmonic' | null;
  volume?: number;
  pan?: number;
  lufs_i?: number;
  peak_db?: number;
  recipe_hash?: string;
  /**
   * Artist mix carryover (bundle/0 additive, 2026-08-12): the exact per-stem
   * dB offset that reproduces the artist's LOCAL mix from the bit-honest stem
   * (−clip-safety trim + fader dB + panel-bus dB; `pan` above is the stereo
   * half). When present it IS the starting mix — it replaces the role-LUFS
   * auto-mix trim; the master normalize+limit chain still owns absolute
   * loudness. Absent ⇒ legacy role-LUFS auto-mix.
   */
  artist_gain_db?: number;
  /** Mix-asset tagging (push-side, additive): one-shot palette stems. */
  asset_kind?: 'hit' | 'riser' | 'shot' | null;
  /**
   * Layer-kind tag (additive): 'fill' marks a rotating drum FILL — a lane
   * whose audio lives ONLY in the loop's final bars (its kit-piece `role` is
   * the sound it borrows, not its job). Never groove foundation; placed
   * approaching section boundaries and rotated via its alt-group unit.
   */
  layer_kind?: 'fill' | null;
  /**
   * Alt-track group (bundle/0 additive, host Migration 080): stems sharing an
   * `alt_group_id` are interchangeable ALTERNATIVES of one part — equally
   * good, filling the same role, and NEVER to sound simultaneously. Play
   * exactly one member per bar and alternate WHICH one across sections; that
   * variety is the whole point of the grouping.
   */
  alt_group_id?: string | null;
  /** Stable order within the group (lowest is what the desktop bakes). */
  alt_group_order?: number | null;
  /**
   * Lanes of ONE part (bundle/0 additive, S-316, brain-0.24.0): the stems a multi-lane panel made to sound together
   * share a `panel_id`, unique in their scene. They count as one alternative (alternatives.ts). Not for tracks that
   * merely come from the same plug-in: two lead tracks a user made in one synth panel still compete.
   */
  panel_id?: string | null;
  asset?: { sample_name?: string };
  /**
   * Measured rhythm features (bundle/0 additive, S-010): rf-1 numbers the
   * desktop computes at freeze/push for non-pitched stems (contract
   * rhythm.ts). The brain classifies them (rhythm.ts); an unknown `v` is
   * ignored.
   */
  rhythm?: RhythmFeatures | null;
  /** Brain-internal (cli foldRhythm) — the classification. Never on the wire. */
  rhythm_stamp?: RhythmStamp;
  /** Brain-internal (cli foldRhythm) — the pushed role, kept when `role` was arranged. Never on the wire. */
  pushed_role?: string | null;
  /**
   * Run-edge sidecars (J14, bundle/0 additive): with them, `content_hash` is
   * the CYCLIC render (steady state, its tail wrapped into bar 1); `cold` is
   * the first pass from silence and `tail` the decay after the loop's end.
   * Copied verbatim onto stem_refs[*].cold / .tail (brain-0.21.0).
   */
  cold?: StemSidecar | null;
  tail?: StemSidecar | null;
}

export interface ManifestScene {
  scene_id: string;
  name: string;
  position: number;
  bars: number;
  time_signature: string;
  key?: string | null;
  genre?: string | null;
  chords?: unknown;
  stems: ManifestStem[];
}

export interface BundleManifest {
  manifest_version: string;
  project: { title?: string; bpm: number; canonical_sample_rate: number };
  files: Array<{ sha256: string; size_bytes: number; logical_path: string; kind: string }>;
  scenes: ManifestScene[];
  performance_stack: Array<{ position: number; scene_id: string; repeat_count: number }>;
}

/**
 * Wire types for the arranger surfaces (gateway /v1/arranger/*).
 *
 * The authoritative producers are sas-gateway (routes/flat_generator) and
 * sas-app's push/upload clients — these types mirror them field-for-field.
 * `arrangement/0` is the Phase 0 contract shape; `arrangement/1` freezes in
 * Phase 3 and will extend (never break) these readers.
 */

import type { ArrangementDoc, Op, SceneCatalog } from './arrangement/types';
import type { RhythmStamp } from './rhythm';

// ---------------------------------------------------------------------------
// Contract (arrangement/0)
// ---------------------------------------------------------------------------

export interface StemRef {
  content_hash: string;
  scene_id: string;
  track_id: string;
  role: string | null;
  family: string | null;
  /**
   * Friendly unique handle (brain-0.5.0+: kick1, bass2 …) — the shared
   * naming vocabulary across the grid, verbal edits, and Ableton export.
   */
  name?: string | null;
  /** Original track display name (secondary detail). */
  source_name?: string | null;
  bars: number;
  /**
   * Mix-asset tagging (brain-0.11.0): stems pushed by the mix-assets panel.
   * Tagged stems are a one-shot placement PALETTE — never loop-tiled as
   * lanes; the brain places them via asset_hit / asset_riser / asset_shot
   * treatments with per-kind exclusivity. Absent on ordinary layers.
   */
  asset_kind?: 'hit' | 'riser' | 'shot' | null;
  /**
   * Alt-track group (brain-0.12.0): stems sharing an id are interchangeable
   * ALTERNATIVES of one part — never simultaneous. The brain guarantees at
   * most one member per bar and alternates WHICH one across sections, so a
   * consumer can treat each lane normally. Absent on ungrouped layers.
   */
  alt_group_id?: string | null;
  alt_group_order?: number | null;
  /**
   * Lanes of one part (brain-0.24.0): refs of a scene that share it were made by one multi-lane panel to sound
   * together, so a remix keeps them one alternative. Absent on ordinary layers.
   */
  panel_id?: string | null;
  /**
   * Rhythm stamp (brain-0.20.0): what the brain concluded a percussive stem
   * is FOR — foundation / groove_top / perc_texture / fx_accent + a 0..1
   * strength — derived from the push's measured `rhythm` features. `role`
   * inside it is the arranged role when the pushed role was generic; read the
   * arranged role as `rhythm?.role ?? role`. Absent on unanalysed stems.
   */
  rhythm?: RhythmStamp | null;
  /**
   * 'fill' (brain-0.15.0) = a tail-only drum-fill layer, mostly silence: never
   * a seam-roll or stutter source. Absent on ordinary layers.
   */
  layer_kind?: 'fill' | null;
  /**
   * The stem's OWN meter (its home scene's time signature). Its loop length in
   * quarter notes is `bars × qnPerBar(time_signature)`. Absent = read `bars` in
   * the block's meter, as every consumer does today; only a lane playing in a
   * block of a different meter (a cross-meter guest, local arranger) needs it.
   */
  time_signature?: string;
  /**
   * Run edges (J14). When present, `content_hash` is the CYCLIC render (the
   * steady-state loop with its own tail wrapped into bar 1), and:
   * - `cold`: the first pass from silence, the loop's own length — what a run
   *   plays from its start to its first pass seam, before CYCLIC takes over;
   * - `tail`: the decay after the loop's end (trimmed at −90 dBFS, ≤ 8 s) —
   *   what rings on after a run that ends exactly on a pass seam.
   * Absent: the one file plays everywhere, as before.
   */
  cold?: StemSidecar;
  tail?: StemSidecar;
}

/** A sidecar render of a stem (J14): content-addressed like the stem itself. */
export interface StemSidecar {
  content_hash: string;
  /** Length in frames at the contract's sample_rate. */
  frames: number;
}

export interface SectionLane {
  stem_ref: string;
  /** 1-based bar inside the block where the lane starts. */
  enter_bar: number;
  fade_in_beats: number;
  /** EXCLUSIVE: the first bar NOT played. Absent = plays to the block's end. */
  exit_bar?: number;
  /** Equal-power fade at the lane's audible end, in quarter notes. */
  fade_out_beats?: number;
  /**
   * Sub-bar edges (S-373, contract 0.12.0): the lane starts this many quarter
   * notes AFTER `enter_bar`'s downbeat (0 < x < the bar's length). Absent = 0.
   * `enter_bar` / `exit_bar` stay the COVERING whole bars and
   * `source_offset_beats` stays the phase at `enter_bar`'s downbeat, so a
   * renderer that ignores the insets plays the covering bars, in phase.
   */
  enter_inset_beats?: number;
  /** Like `enter_inset_beats`, at the end: the lane stops this many quarter notes BEFORE its exclusive end (`exit_bar`'s downbeat, or the block's end). */
  exit_inset_beats?: number;
  /**
   * The lane's loop phase, in quarter-note beats (≥ 0, taken modulo the lane's
   * loop length), at the lane's first beat — the downbeat of its `enter_bar`
   * inside the block.
   *
   * Absent means today's block-anchored phase: bar n of the block plays loop
   * bar ((n − 1) mod loopBars) + 1, i.e. an implicit offset of
   * (enter_bar − 1) × beatsPerBar mod loopBeats, where beatsPerBar is in
   * quarter notes from the block's meter. Present, it replaces that anchor and
   * the lane's passes continue in phase from there. Existing drafts omit it
   * and render bit-identically. (Local arranger: a guest run, or any run that
   * continues across a block boundary, keeps its phase this way.)
   */
  source_offset_beats?: number;
  /**
   * Level offset in dB for this lane only, on top of
   * `mix.stem_gain_db[stem_ref]` (local arranger: a variant's per-layer gain).
   * Absent = 0.
   */
  gain_db?: number;
  /**
   * The fades' shapes (contract 0.6.0): gain at t ∈ [0, 1] of the fade —
   * 'equalPower' sin/cos(tπ/2) (absent: the default), 'linear' t / 1 − t,
   * 'exponential' t³ / (1 − t)³, 'sCurve' (1 ∓ cos tπ)/2 — sampled at the
   * usual 17 breakpoints (k/16). Present only with that fade > 0. A name a
   * renderer doesn't know plays equal-power.
   */
  fade_in_curve?: string;
  fade_out_curve?: string;
  /**
   * A gain envelope (contract 0.6.0), block-relative beats and dB on top of
   * `gain_db`, sorted: covering the lane's span — a point at its start and at
   * its end — linear in dB between points. A renderer samples it (with the
   * fades) as ONE envelope over the lane's run: see the compiler.
   */
  gain_points?: Array<{ beat: number; db: number }>;
}

/**
 * A per-bar audio treatment (brain-0.6.0+); `bar` is 1-based and block-local,
 * and `params` vary by type (compiler.py is the authority). The `loop` type
 * (bar loops, brain-0.19.0) reads params.bars / window_bars / src_bar, plus
 * params.follows on harmonic-hold mirrors; geometry lives in `loops.ts`.
 */
export interface ContractTreatment {
  stem_ref: string;
  bar: number; // 1-based, block-local
  type: string;
  params?: Record<string, number | string>;
  /**
   * Local arranger (S-063): the layer's level offset in this block (the
   * variant's lane gain, like SectionLane.gain_db — carried here because a
   * treatment can sit on a lane that doesn't otherwise play). The desktop
   * applies it; the render compiler doesn't read it yet. Absent = 0.
   */
  gain_db?: number;
}

export interface BlendLane {
  stem_ref: string;
  /**
   * 'hold' (brain-0.2.0+) sustains the lane at full level through the seam —
   * the outgoing groove keeps playing to the bar line while only harmonic
   * color crossfades ('out'/'in'); the rhythm section swaps at the downbeat.
   */
  direction: 'in' | 'out' | 'hold';
  /**
   * Seam announcement on a held lane's final bar (brain-0.3.0+):
   * 'stutter_roll' = half-beat slice rolled with a crescendo into the
   * downbeat (the audio-domain drum fill); 'gap' = last half bar silent.
   */
  fill?: 'stutter_roll' | 'gap';
}

export interface SectionBlock {
  block_id: string;
  kind: 'section';
  scene_id: string;
  /** The user's own scene name (brain-0.6.0+) — display + NL addressing. */
  scene_name?: string;
  /**
   * Deterministic instance address (brain-0.7.0+): letter = source scene in
   * manifest order, number = instance in timeline order — A1, B1, B2. The
   * primary way users reference sections.
   */
  section_handle?: string;
  length_bars: number;
  time_signature: string;
  lanes: SectionLane[];
  /** Remix layer-entry permutation (ladder default; set by rerolls). */
  variation?: string;
  /** Song-form role assigned by the brain (intro/build/drop/…). */
  form_role?: string;
  /**
   * Per-bar audio treatments (brain-0.6.0): drum fills, stutters, reversed
   * bars, gaps, filter sweeps, tape stops — each REPLACES that lane's plain
   * audio for its bar (sweeps: bar range via params.bars).
   *
   * Bar loops (brain-0.19.0) — type `loop`: params.bars (the replaced range),
   * params.window_bars (the repeated source window), params.src_bar (1-based
   * bar inside the stem's loop), and on harmonic-hold mirrors params.follows
   * (the stem_ref whose loop this lane follows). Geometry: `loops.ts`.
   */
  treatments?: ContractTreatment[];
}

export interface BlendBlock {
  block_id: string;
  kind: 'blend';
  from_scene: string;
  to_scene: string;
  /** Neighbor-handle seam address (brain-0.7.0+), e.g. "A1→B1". */
  seam_label?: string;
  /**
   * Hybrid AI seam (brain-0.8.0, Gate 0.75's scored recipe): the brain PLANS
   * a generated no-drum bed; the worker fulfills it pre-render. When present,
   * lanes carry ONLY bucket-0 holds + fills — the bed is the sole
   * non-percussion voice in the blend.
   */
  bed_request?: {
    context_bars: number;
    prompt: string;
    seed: number;
    /** Click-safety edge fades — milliseconds, NOT bars (the ear killed bar-length fades). */
    fade_ms: number;
    /**
     * Manifest scene `key` format VERBATIM (e.g. "C minor", "Eb major") —
     * the incoming scene's key; null when the scene has none. Drives the
     * worker's advisory detect-key gate.
     */
    target_key: string | null;
    /**
     * Bucket-0 (drum-family) stem refs of BOTH scenes — the brain's own
     * classification, so the worker builds the no-drum conditioning submix
     * by exclusion with zero role logic.
     */
    exclude_refs: string[];
  };
  /** Fulfilled by the worker: `{ ref: "bed:<seam_block_id>" }` (see generated_refs). */
  bed?: { ref: string };
  length_bars: number;
  time_signature: string;
  lanes: BlendLane[];
  variation?: string;
  base_length_bars?: number;
  form_role?: string;
  key_relationship?: string;
  /**
   * Asset treatments on the seam (brain-0.11.0): today only `asset_riser`,
   * end-anchored to the blend's end so the riser resolves exactly on the
   * arrival downbeat. Same shape as SectionBlock.treatments.
   */
  treatments?: ContractTreatment[];
}

export type ContractBlock = SectionBlock | BlendBlock;

export interface ArrangementContract {
  contract_version: string; // 'arrangement/0'
  bundle_hash: string;
  project_bpm: number;
  sample_rate: number;
  /** `llm`: the matrix path's model/usage record (brain drafts only). */
  generator: { name: string; version: string; seed: number; llm?: Record<string, unknown> };
  /**
   * The generator's own plan snapshot (template, `matrix`, repairs, slots,
   * soft_violations …) — brain-internal and free-form; readers treat it as
   * opaque except the legacy `plan.matrix` (see `arrangement/matrix.ts`).
   */
  plan?: Record<string, unknown>;
  stem_refs: Record<string, StemRef>;
  blocks: ContractBlock[];
  mix: {
    stem_gain_db: Record<string, number>;
    /**
     * Balance-law pan per layer (brain-0.9.1+), −1..1 — stems freeze
     * pan-neutral; the artist's pan re-applies at cloud mix time. Only
     * nonzero entries are emitted.
     */
    stem_pan?: Record<string, number>;
    /**
     * Stems the desktop arrangement's mute / solo silence (S-166, contract
     * 0.8.0): gain 0 on every input of the stem — lanes, treatments, tails.
     * Absent when none.
     */
    stem_muted?: string[];
    master: { target_lufs_i: number; limiter_ceiling_dbfs: number };
  };
  /** Present on remixed drafts: provenance + what each block's fate was. */
  remix?: {
    parent_draft_id: string;
    epoch: number;
    dispositions: Record<string, 'lock' | 'keep' | 'reroll'>;
  };
  /**
   * Worker-generated audio blobs (AI seam beds) — deliberately SEPARATE from
   * stem_refs so synthetic audio never leaks into stem-urls presigning, the
   * grid rows, or Ableton export until we choose to surface it.
   */
  generated_refs?: Record<
    string,
    { content_hash: string; seconds: number; seed: number; model: string; seam_block_id: string }
  >;
}

// ---------------------------------------------------------------------------
// Gateway API shapes
// ---------------------------------------------------------------------------

export interface RemoteBundleSummary {
  bundle_id: string;
  sealed_at: string | null;
  bytes_total: number;
}

export interface ProjectSummary {
  project_id: string;
  document_id: string;
  title: string | null;
  updated_at: string;
  latest_bundle: RemoteBundleSummary | null;
  /** Containing folder, or null for the root list. */
  folder_id?: string | null;
  /** Manual position within its container (folder or root). */
  sort_order?: number;
}

/** A user-scoped flat folder for organizing projects (never holds folders). */
export interface FolderSummary {
  folder_id: string;
  name: string;
  sort_order: number;
}

export interface ProjectsResponse {
  projects: ProjectSummary[];
  folders?: FolderSummary[];
}

export interface FreshnessLayer {
  scene_id: string;
  track_id: string;
  name: string | null;
}

export interface FreshnessReport {
  state: 'in_sync' | 'stale' | 'never_pushed' | 'unknown';
  changed: FreshnessLayer[];
  added: FreshnessLayer[];
  removed: FreshnessLayer[];
  last_sealed_at: string | null;
}

export interface DraftSummary {
  draft_id: string;
  status: DraftStatus;
  created_at: string;
  duration_seconds: number | null;
  /** Bundle this mix was arranged from. */
  bundle_id?: string;
  /**
   * False when the project has been re-pushed since this mix was made.
   * Purely informational — older-bundle mixes stay playable forever; the UI
   * badges them "older sync", it never deletes or disables them.
   */
  from_latest_bundle?: boolean;
}

export interface ArrangementSummary {
  arrangement_id: string;
  title: string | null;
  drafts: DraftSummary[];
}

export interface ProjectDetail {
  project_id: string;
  document_id: string;
  title: string | null;
  freshness: FreshnessReport;
  bundles: Array<{
    bundle_id: string;
    state: string;
    bytes_total: number;
    file_count: number;
    created_at: string;
    sealed_at: string | null;
  }>;
  arrangements: ArrangementSummary[];
  /**
   * Musical facts from the latest sealed bundle's manifest (absent before
   * the first push). Keys/signatures in manifest scene order, deduped.
   */
  music?: {
    bpm: number | null;
    sample_rate: number | null;
    keys: string[];
    time_signatures: string[];
    scene_count: number;
  };
  /**
   * The latest sealed manifest's scenes in manifest order, with the
   * section-handle letter the pills use (A, B, C …) — the rows of the theme
   * board. Absent before the first push.
   */
  scenes?: ProjectScene[];
  /** The project's theme brief; null when none is set. */
  brief?: ThemeBrief | null;
}

export interface ProjectScene {
  scene_id: string;
  name: string | null;
  key: string | null;
  bars: number | null;
  letter: string;
}

/**
 * Theme brief (brain-0.18.0): the artist's intent for how the scenes are
 * used. Three tiers instead of a song form — `lead` gets the peaks, the most
 * bars and returns; `support` (default) carries verses/grooves/builds;
 * `accent` is contrast used once or twice, never a peak — plus optional
 * open/close pins and a first-appearance ORDER (the array order).
 */
export type ThemePriority = 'lead' | 'support' | 'accent';
export type ThemePlacement = 'open' | 'close';

export interface ThemeBriefEntry {
  scene_id: string;
  priority: ThemePriority;
  placement?: ThemePlacement | null;
  note?: string | null;
}

export interface ThemeBrief {
  themes: ThemeBriefEntry[];
  updated_at?: string;
}

export type DraftStatus = 'queued' | 'rendering' | 'ready' | 'failed';

export interface DraftDetail {
  draft_id: string;
  arrangement_id: string;
  bundle_id: string;
  /** False when a newer push exists — informational badge only (see DraftSummary). */
  from_latest_bundle?: boolean;
  status: DraftStatus;
  seed: number;
  contract_hash: string;
  generator_version: string;
  renderer_version: string | null;
  created_at: string;
  rendered_at: string | null;
  duration_seconds: number | null;
  lufs: number | null;
  error: string | null;
  audio_url?: string;
  peaks_url?: string;
  /** Attachment-disposition download of the full-quality WAV master. */
  download_wav_url?: string;
  /** Attachment-disposition download of the small AAC playback file. */
  download_m4a_url?: string;
  /** Desktop master downloads (S-064), by format. */
  download_flac_url?: string;
  contract?: ArrangementContract;
  /**
   * Desktop lineages (S-064, the Local Arranger's cloud replica): 'desktop'
   * drafts are always 'ready' checkpoints of an ArrangementDoc. Absent on
   * cloud drafts.
   */
  origin?: 'desktop' | 'cloud';
  /** A cloud-AI result on a desktop lineage: a branch that never moves its head (adopt it on the desktop). */
  is_proposal?: boolean;
  proposal_source?: string | null;
  parent_draft_id?: string | null;
  doc_hash?: string | null;
  contract_version?: string | null;
  preview_status?: PreviewStatus | null;
  /** Who wrote the master: the desktop's upload (the real mix) or the server's preview render. */
  master_source?: 'desktop' | 'server' | null;
  master_report?: MasterReport | null;
  /**
   * What `audio_url` plays: the desktop's own master (the real mix, with bus
   * FX), the throttled server preview (stem gains + pan, NO bus FX), or
   * nothing yet.
   */
  playback?: 'desktop_master' | 'server_preview' | null;
  /**
   * The composition this draft was lowered over (the gateway's catalog from
   * its bundle manifest), when the gateway provides it.
   */
  catalog?: SceneCatalog;
}

/** The server preview's progress on a desktop draft. */
export type PreviewStatus = 'pending' | 'queued' | 'rendering' | 'ready' | 'failed' | 'skipped';

/** The desktop master's loudness report (finalize). */
export interface MasterReport {
  sha256?: string;
  size_bytes?: number;
  format?: 'wav' | 'flac' | 'm4a';
  lufs_i?: number;
  true_peak?: number;
  lra?: number;
  duration_seconds?: number;
}

// ---------------------------------------------------------------------------
// Arranger sync API (S-064; sas-gateway docs/arranger-sync-api.md)
// ---------------------------------------------------------------------------

/** GET /v1/arranger/contract */
export interface ContractInfo {
  contract_version: string;
  schema: string;
}

/** A proposal branch off a desktop lineage's head. */
export interface ProposalSummary {
  draft_id: string;
  parent_draft_id: string | null;
  proposal_source: string | null;
  status: DraftStatus;
  created_at: string;
}

/** One lineage in GET /projects/{id}/head. */
export interface HeadArrangement {
  arrangement_id: string;
  origin: 'desktop' | 'cloud';
  /** The desktop ArrangementDoc id (desktop lineages). */
  doc_id: string | null;
  title: string | null;
  head_draft_id: string | null;
  doc_hash: string | null;
  contract_version: string | null;
  status: DraftStatus | null;
  preview_status: PreviewStatus | null;
  master_source: 'desktop' | 'server' | null;
  head_created_at: string | null;
  proposals?: ProposalSummary[];
}

/** GET /projects/{id}/head (ETag / If-None-Match → 304). */
export interface ProjectHead {
  project_id: string;
  /** null while the gateway's contract engine is unavailable. */
  contract_version: string | null;
  arrangements: HeadArrangement[];
}

/** GET /drafts/{id}/doc */
export interface DraftDocResponse {
  source: 'stored' | 'converted';
  draft_id: string;
  doc: ArrangementDoc;
  doc_hash?: string;
  contract_version?: string;
  notes?: string[];
  catalog?: SceneCatalog;
}

/** POST /drafts/{id}/ops → 200 */
export interface OpsResponse {
  changed: boolean;
  draft_id: string;
  head_draft_id: string;
  /** Null for a no-op push against a root draft (nothing new was written). */
  parent_draft_id: string | null;
  arrangement_id: string;
  bundle_id: string;
  doc_hash: string;
  contract_version: string;
  preview_status: PreviewStatus;
  applied: Op[];
  dropped: Array<{ index: number; op: Op; reason: string; detail?: string }>;
}

/** POST /drafts/{id}/ops → 409 stale_head (`detail`). */
export interface StaleHeadDetail {
  error: 'stale_head';
  /** The head now (null in theory only: re-read the project head). */
  head_draft_id: string | null;
  /** The ops from the pushed draft to the head, oldest first; null when `diverged` / `too_far`. */
  ops_since: Op[] | null;
  /** The pushed draft isn't an ancestor of the head: re-read the head doc. */
  diverged?: boolean;
  /** More than 200 drafts behind: re-read the head doc. */
  too_far?: boolean;
}

/** An arrangement's public share link (J18; owner-only; opt-in and revocable). */
export interface ShareInfo {
  /**
   * The link's token, or null when the server can no longer unseal it (its
   * key was rotated away). The link still plays for whoever holds it; the
   * owner makes a new one to see a token again.
   */
  token: string | null;
  created_at: string;
}

/** GET/POST /arrangements/{id}/share (owner). */
export interface ShareResponse {
  share: ShareInfo | null;
}

/**
 * GET /share/{token} (public, no auth): the latest synced mix of one desktop
 * arrangement — read-only, nothing else listed.
 */
export interface SharedMix {
  title: string | null;
  project_title: string | null;
  playback: 'desktop_master' | 'server_preview' | null;
  audio_url?: string;
  peaks_url?: string;
  duration_seconds?: number | null;
  master_report?: MasterReport | null;
  /** The head checkpoint's time: when this mix last synced. */
  updated_at: string | null;
}

/** GET /drafts/{id}/ops-since/{ancestor} */
export interface OpsSinceResponse {
  draft_id: string;
  ancestor_id: string;
  ops: Op[];
  batches: Array<{ draft_id: string; parent_draft_id: string; created_at: string; ops: Op[] }>;
}

export interface CreateDraftResponse {
  draft_id: string;
  arrangement_id: string;
  job_id: number;
  status: string;
}

/** peaks.json written by the render worker (sas-audio-tool `peaks`). */
export interface PeaksDoc {
  type: 'peaks';
  version: number;
  frames: number;
  sample_rate: number;
  channels: number;
  buckets: number;
  scale: number; // int8 full scale (127)
  min: number[];
  max: number[];
}

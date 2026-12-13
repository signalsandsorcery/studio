/**
 * S-677 (D-523 "Yes, freeze carry first (Recommended)"; album rule "All freezes etc must be moved"): stage A carries a
 * v1 freeze as a freeze. Until S-677 a frozen track arrived live and unfrozen (D-455).
 *
 * What v1 stores for a freeze (track-freeze-service.ts; migrations 077, 081, 086):
 *   - `track_freezes` rows, one per (scene, track, freeze_hash); `is_active = 1` is the one the track plays (the DB is
 *     authoritative); older rows are cached renders kept for hash reuse. Only `tracks` rows (kind 'synth') are frozen.
 *   - `wav_path`: the stem, `<userData>/audio/<projectId>/frozen/tracks/<trackId>-<hash8>.wav`, fader-neutral 24-bit,
 *     trimmed to -0.3 dBFS; `clip_gain_db` (>= 0) is the inverse trim the clip plays it back at.
 *   - the Edit: the stem as an AUDIOCLIP at 0 on the track's own TRACK (`addAudioClip(track, wav, 0, clipGainDb)`, the
 *     gain a saved CachedValue) and the whole sound chain switched off (`setTrackSoundChainEnabled(false)`); Volume &
 *     Pan and the meter stay live.
 *   - the pre-freeze bypass flags: `snapshot_json` (FreezeChainSnapshot v1/v2, S-023), else `chain_state_json` (the
 *     chain layout envelope, before 086). The plan builder already reads them (B1) to carry each slot's own flag.
 *
 * The plan names the freeze; stage B makes it (ADR 0012 amendment S-677, sas-engine-core `crates/convert/src/freeze.rs`):
 * ONE top-level `convert.freeze {trackId, clipId, file, gainDb, freezeHash, frozenAt}` after every intent that builds
 * the track, which stage B expands into exactly the core freeze swap's batch (S-578: the stem as the track's only audio
 * clip at 0, every slot that is on switched off, `dormant`, and the `app.freeze` record with the package's own wavSha
 * and snapshot). So stage A carries the track as it does a live one (each slot's PRE-freeze flag, B1; no audio clip)
 * and never names `app.freeze` (refused). A stem stage B cannot import leaves the track live (stageB.freezesNotCarried).
 *
 * Pure.
 */

/** The core's plan command for a carried freeze (sas-convert `freeze::COMMAND`). */
export const FREEZE_COMMAND = 'convert.freeze';
/** The track meta key of the freeze record, written by stage B only (= core-track-freeze.ts CORE_FREEZE_META_KEY). */
export const FREEZE_META_KEY = 'app.freeze';

/**
 * The converter's marker `freezeHash` for a carried v1 freeze (the core carries it verbatim). The app's hash
 * (`c1-<role>-<chain>-<midi>-<tempo>`) names the document as the core holds it and the machine's sample rate, neither of
 * which stage A can see, and v1's hash is another scheme. The app reads a record with exactly this marker as an
 * IMPORTED BASELINE (core-track-freeze.ts isImportedFreezeBaseline): frozen and current, never re-rendered or unfrozen
 * on its account, and re-based to its own hash at the project's first open without a render.
 */
export const V1_FREEZE_HASH = 'v1';

/** Report lines (stage A). */
export const FREEZE_CARRIED = 'frozen tracks arrive frozen on their v1 stem, as it is (never re-rendered); unfreeze one to edit it (S-677)';
export const FREEZE_LIVE = 'frozen tracks arrive live, unfrozen (D-455)';
export const FREEZE_STEM_NOT_CARRIED = 'freeze stems not carried (the track arrives live)';
export const FREEZE_INACTIVE = "older freeze renders (v1's cache for re-freezing; not carried)";
export const FREEZE_GAIN_DIFFERS = "freeze stems whose Edit clip gain differs from the DB's: the Edit's is carried (what v1 plays)";
export const FREEZE_PLACEMENT = "freeze stems the Edit places other than v1's add: carried at 0, the whole file";
export const FREEZE_NOT_SYNTH = 'freezes of audio or sample tracks (v1 makes none; not carried)';

/** The `track_freezes` columns stage A reads. */
export interface V1FreezeRow {
  id: string;
  scene_id: string;
  track_id: string;
  track_kind: string;
  wav_path: string;
  clip_gain_db: number | null;
  created_at: string;
  is_active: number;
}

/** One carried freeze: `convert.freeze`'s params, exactly (every key required, no other). */
export interface FreezeCarry {
  trackId: string;
  /** The stem clip's fresh id, named nowhere else in the plan. */
  clipId: string;
  /** The stem's file id in files.json. */
  file: string;
  gainDb: number;
  freezeHash: string;
  frozenAt: string;
}

/** The plan intent of a carried freeze (top level, after every track intent). */
export function freezeIntent(f: FreezeCarry): { command: string; params: Record<string, unknown> } {
  return { command: FREEZE_COMMAND, params: { clipId: f.clipId, file: f.file, freezeHash: f.freezeHash, frozenAt: f.frozenAt, gainDb: f.gainDb, trackId: f.trackId } };
}

/** The core's record token: 1..=max bytes of `[A-Za-z0-9._:+-]`. */
export function isRecordToken(s: string, max: number): boolean {
  return s.length > 0 && s.length <= max && /^[A-Za-z0-9._:+-]+$/.test(s);
}

/** v1's `created_at` as the record's `frozenAt` (1-64 token bytes): as stored when it fits, else as ISO-8601, else null. */
export function frozenAtOf(createdAt: unknown): string | null {
  const s = typeof createdAt === 'string' ? createdAt.trim() : '';
  if (isRecordToken(s, 64)) return s;
  // a bare SQLite datetime ("2026-11-11 10:00:00", no zone) is UTC, as SQLite writes it (never the machine's zone)
  const bare = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)$/.exec(s);
  const ms = bare ? Date.parse(`${bare[1]}T${bare[2]}Z`) : s ? Date.parse(s) : Number.NaN;
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** v1's clip gain as a finite number (NULL before migration 081, or garbage: 0, as v1 reads it). */
export function v1ClipGain(v: number | null): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

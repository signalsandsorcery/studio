/**
 * Track Freeze Service — deep-freeze-and-export.md Phase 1 (§4-§5).
 *
 * ONE freeze primitive: the track. A freeze renders the track's sound chain
 * to a FADER-NEUTRAL stem (volume + pan neutralized by the engine's render
 * scope guards), places the stem on the SAME engine track, and disables the
 * sound chain — leaving Volume & Pan and Level Meter live. Freeze/unfreeze
 * therefore only swaps *what feeds the fader*; the user's mix (volume, pan,
 * mute, solo) is untouched in both directions (§4.2 slider invariant), and
 * mixing a frozen track never marks it stale (the freeze hash EXCLUDES
 * vol/pan by design).
 *
 * v1 scope: rows in the `tracks` table (kind 'synth' — MIDI + instrument +
 * FX). Sample/audio tracks are refused with a typed error; their plugin-loss
 * exposure is far smaller (built-in sampler / no instrument) and they are
 * tracked as follow-up in the proposal's per-kind matrix.
 *
 * Staleness: the freeze hash covers the track's SOUND inputs — role,
 * instrument identity, preset state, MIDI, and the external-FX blob. It
 * deliberately excludes volume/pan (fader-neutral stems) and, in v1,
 * built-in FX-toggle parameter tweaks (engine-side ValueTree state with no
 * cheap DB projection; the UI locks those surfaces while frozen, and agent
 * edits of MIDI/preset/FX-chain still stale the freeze).
 *
 * DB is the source of truth (`track_freezes`, migration 077): `is_active=1`
 * means the track is playing its stem. The engine edit file natively
 * persists both the stem clip and the disabled chain, so a plain reopen
 * keeps DB and engine in agreement without extra reconciliation.
 *
 * Clip-safety (2026-08-12, migration 081): hot fader-neutral chains used to
 * hard-clip at the 24-bit stem write. The render now trims such stems to
 * −0.3 dBFS with one pure gain and the clip plays them back at
 * `clip_gain_db = −trim` — audibly identical, file mathematically clean. The
 * clip gain is a CachedValue inside the saved Edit, so reopen needs no
 * reconciliation either; the DB column exists for the re-add paths (rollback
 * restore, hash reuse, .sasproj import).
 *
 * #591 C: a project of the engine core is the only kind the app opens, so freeze, unfreeze, the state read and the
 * scene batch run on core-track-freeze.ts (the record lives in the document); with no core project open they refuse.
 * The music-database freeze path is gone. What still reads `track_freezes` here (the hash and freshness helpers, the
 * active-freeze read) takes a database handle from a caller that has one.
 */

import type Database from 'better-sqlite3';
import { md5OfString } from './bundle-integrity';
import { TRACK_EXTERNAL_FX_NS, trackExternalFxKey } from './track-external-fx-keys';
import { animateDigestForTrack } from './animate-compiler';
import { trackPanelSoundDigest, trackMidiDigest } from './track-sound-recipe';
import { lazyFreezeOperation, type LazyFreezeOperation } from './freeze-operation-state';
import { knownProjectBpm, sceneBarsAndMeter, type FreezeTempo } from './freeze-tempo';
import * as engineSampleRate from './engine-sample-rate';
import { midiNotesVerdict } from './midi-notes-verdict';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type TrackFreezeErrorCode =
  | 'track_not_found'
  | 'unsupported_kind'
  | 'transition_unsupported'
  | 'no_scene'
  | 'not_frozen'
  | 'missing_deps'
  | 'render_failed'
  | 'playback_active'
  | 'engine_error'
  /** The pre-freeze snapshot could not be captured, so the track stays live (S-023). */
  | 'snapshot_failed'
  /** The pre-freeze snapshot did not restore + verify, so the track stays frozen (S-023). */
  | 'restore_failed'
  /** The read-only pre-flight found a missing/changed sample, stem or built-in; nothing was touched (S-036). */
  | 'preflight_failed'
  /** A plugin changed version since the freeze and the user did not confirm; nothing was touched (S-036). */
  | 'unfreeze_declined'
  /** An unfreeze failed AND putting the stem back failed: the track may be in neither state (S-036). */
  | 'rollback_failed'
  /**
   * The track has a doubled Sampler (more Samplers than it should, or an extra
   * one switched on); freezing would bake the doubled sound in. Nothing was
   * touched; only the user's Fix on the duplicate-Sampler repair card clears it
   * (S-039, D-026). S-040 (D-027): also an unfreeze, a forced re-render or a
   * sound-edit auto-unfreeze whose freeze SNAPSHOT holds a Sampler the recipe
   * did not record (or more than it recorded); the track stays frozen.
   * `details.trigger` names the refused operation.
   */
  | 'duplicate_sampler'
  /**
   * S-262: a sandboxed plugin (Kontakt, …) dropped out during the render — twice: the engine
   * refused both renders (RENDER_SANDBOX_SILENCED). Retryable; nothing was installed.
   */
  | 'plugin_dropped_out'
  /**
   * S-299: a sandboxed plugin did not confirm its fresh prepare in time — the retry too: the engine
   * rendered nothing (RENDER_PREPARE_UNCONFIRMED). Retryable; nothing was installed.
   */
  | 'plugin_not_ready';

/** Typed failure — tools map `code` onto the remediation taxonomy. */
export class TrackFreezeError extends Error {
  constructor(
    public readonly code: TrackFreezeErrorCode,
    message: string,
    public readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'TrackFreezeError';
  }
}

export interface FreezeDep {
  /** Stable scan identity when known (instrument_plugin_id / FX-blob identifier). */
  identifier: string | null;
  name: string;
  kind: 'instrument' | 'fx';
}

export interface TrackFreezeState {
  frozen: boolean;
  /** Only meaningful when frozen: current sound inputs differ from the stem's. */
  stale: boolean;
  /** Which hash components differ ('midi' | 'preset' | 'instrument' | 'external-fx' | 'role'). */
  staleReasons: string[];
  /** PROVEN-missing deps only (identifier known, scan readable, not installed). */
  missingDeps: FreezeDep[];
  /** All recorded deps of the active freeze (empty when live). */
  deps: FreezeDep[];
  freezeId?: string;
  frozenAt?: string;
  wavPath?: string;
  /** A fresh (hash-matching) inactive freeze exists — re-freezing is instant. */
  latentFreshFreeze: boolean;
  /**
   * False when this track can NEVER be frozen however it is edited (today: it
   * lives in a transition scene, or has no scene at all). Lets the panel row's
   * ❄ toggle hide instead of offering a button certain to be refused.
   */
  freezable?: boolean;
}

export interface FreezeResult {
  state: TrackFreezeState;
  /** True when a new stem was rendered (false = reused an existing fresh stem). */
  rendered: boolean;
  /** S-821 (core projects): what the stem's render named, never a refusal (`CODE: words`). */
  warnings?: string[];
}

export interface FreezeOptions {
  /**
   * FORCE A FRESH RENDER — ignore every cache, even a byte-identical hash.
   *
   * The staleness hash can only see what reaches the DB. A third-party
   * instrument edited in its OWN editor (Massive X, Kontakt, …) keeps its
   * patch in the engine's ValueTree and never touches `preset_state`, so the
   * app has no way to know the sound moved. Same for built-in FX parameter
   * tweaks (engine-side state, no cheap DB projection).
   *
   * This is the user's escape hatch for exactly that: "I know it changed,
   * render it again." It re-renders whether the track is currently frozen
   * (swap the stem in place) or live (freeze fresh instead of re-using the
   * cached stem that would otherwise make freezing "instant").
   */
  force?: boolean;
  /**
   * S-255: the caller (a scene batch) already holds a freeze operation that keeps Play blocked
   * across all its tracks — this track opens none of its own.
   */
  withinOperation?: boolean;
}

interface FreezeHashComponents {
  role: string | null;
  instrument: string | null;
  presetHash: string | null;
  midiHash: string | null;
  fxBlobHash: string | null;
  /**
   * Digest of the animate panel's enabled animations targeting this track
   * (track-scoped motion/duck/curves render INTO freeze stems, unlike bus
   * FX). OPTIONAL + set only when animations exist: JSON.stringify omits
   * `undefined`, so every pre-animate freeze hash stays byte-identical — the
   * conditional-append stability rule from the stems content hash.
   */
  animateHash?: string;
  /**
   * The instrument's DISPLAY name. `instrument` above is the plugin id, which
   * is the CONSTANT marker `sas.drum-sampler` / `sas.instrument-sampler` for
   * every sampler sound — so on its own it cannot tell one drum sample from
   * the next. The name is the sample basename (drums) / instrument name
   * (sampler), and it is what `applyDrumKit` and `setTrackInstrumentSampler`
   * write when the sound changes.
   */
  instrumentName?: string;
  /**
   * Digest of the panel-persisted half of the sound — the drum sample path,
   * the sampler's zones, hat/tom interplay sources, … (see
   * track-sound-recipe.ts). This is the component that makes "I changed the
   * sound and re-froze" actually render.
   */
  soundHash?: string;
  /**
   * Digest of the track's MIDI CONTENT (`tracks.midi_data`). `midiHash` above
   * reads `tracks.midi_hash`, a column NOTHING in the app writes - it is NULL
   * on every real track, so it never invalidated anything. Conditional-append,
   * so a track with no notes keeps its existing freeze hash.
   */
  midiDataHash?: string;
  /**
   * S-259: what the stem was rendered at — the engine tempo, the scene's loop length and meter,
   * the engine sample rate. A frozen track is a fixed WAV (no stretch), so any of these changing
   * makes it wrong. Conditional-append: rows frozen before S-259 lack it and keep their hash
   * (staleness compares them without it; a tempo change upgrades them — freeze-tempo.ts).
   */
  tempo?: FreezeTempo;
}

interface SynthTrackRow {
  id: string;
  scene_id: string | null;
  display_name: string | null;
  role: string | null;
  plugin_type: string | null;
  instrument_plugin_id: string | null;
  instrument_name: string | null;
  preset_state: string | null;
  midi_hash: string | null;
}

interface FreezeRow {
  id: string;
  project_id: string;
  scene_id: string;
  track_id: string;
  track_kind: string;
  freeze_hash: string;
  wav_path: string;
  plugin_deps_json: string;
  chain_state_json: string | null;
  is_active: number;
  created_at: string;
  /**
   * Compensating stem playback gain in dB (≥ 0; Migration 081). The stem WAV
   * was trimmed down by this many dB at render time so it cannot clip at
   * 24-bit; every path that re-adds the stem clip passes this straight to
   * addAudioClip. NULL tolerated for rows read before the migration ran
   * mid-session — treat as 0.
   */
  clip_gain_db: number | null;
  /**
   * Durable pre-freeze snapshot (Migration 086, S-023): every plugin's full
   * state + order + enabled flag, the mix, the panel-bus membership. NULL on
   * freezes made before the migration (legacy unfreeze path).
   */
  snapshot_json?: string | null;
}

interface ChainStateEntry {
  index: number;
  pluginId: string;
  identifier?: string;
  name: string;
  enabled: boolean;
}

// ---------------------------------------------------------------------------
// Row resolution + hashing
// ---------------------------------------------------------------------------

function readFxBlobJson(db: Database.Database, projectId: string, track: SynthTrackRow): string | null {
  const scope = track.scene_id ? 'scene' : 'project';
  const row = db
    .prepare(
      `SELECT value FROM plugin_data
       WHERE plugin_id = ? AND project_id = ? AND scope = ? AND scope_id = ? AND key = ?`
    )
    .get(TRACK_EXTERNAL_FX_NS, projectId, scope, track.scene_id ?? '', trackExternalFxKey(track.id)) as
    | { value: string }
    | undefined;
  return row?.value ?? null;
}

/**
 * The freeze hash: sound inputs only — NEVER volume/pan (§4.2).
 *
 * `instrumentName` + `soundHash` are conditional-append (JSON.stringify omits
 * `undefined`), so a track whose sound is fully described by its `tracks` row
 * and carries no instrument name keeps its exact pre-existing hash. A sampler
 * track does NOT: its freeze goes stale once, on purpose — those are the
 * freezes that could be playing the wrong sound.
 */
export function computeTrackFreezeComponents(
  db: Database.Database,
  projectId: string,
  track: SynthTrackRow,
  tempo?: FreezeTempo
): FreezeHashComponents {
  const fxBlobJson = readFxBlobJson(db, projectId, track);
  const animateHash = track.scene_id
    ? animateDigestForTrack(db, projectId, track.scene_id, track.id)
    : null;
  const soundHash = trackPanelSoundDigest(db, projectId, track.id);
  const midiDataHash = trackMidiDigest(db, projectId, track.id);
  return {
    role: track.role ?? null,
    instrument: track.instrument_plugin_id ?? track.plugin_type ?? null,
    presetHash: track.preset_state ? md5OfString(track.preset_state) : null,
    midiHash: track.midi_hash ?? null,
    fxBlobHash: fxBlobJson ? md5OfString(fxBlobJson) : null,
    ...(animateHash ? { animateHash } : {}),
    ...(track.instrument_name ? { instrumentName: track.instrument_name } : {}),
    ...(soundHash ? { soundHash } : {}),
    ...(midiDataHash && midiDataHash !== track.midi_hash ? { midiDataHash } : {}),
    ...(tempo ? { tempo } : {}),
  };
}

/**
 * S-259: the tempo context the app knows right now, without an engine call — the engine tempo
 * as last seen (freeze-tempo.ts; else projects.tempo), the scene's bars and meter, and the
 * engine sample rate once it has been read (else null: not compared).
 */
function currentFreezeTempo(db: Database.Database, projectId: string, sceneId: string | null): FreezeTempo {
  const { bars, timeSignature } = sceneBarsAndMeter(db, projectId, sceneId);
  return { bpm: knownProjectBpm(db, projectId), bars, timeSignature, sampleRate: knownEngineRate() };
}

/** The engine rate once read (null before); tolerant of a narrower module (tests mock it). */
function knownEngineRate(): number | null {
  const known = (engineSampleRate as { getKnownEngineSampleRate?: () => number | null }).getKnownEngineSampleRate;
  return typeof known === 'function' ? known() : null;
}

const withoutTempo = (c: FreezeHashComponents): FreezeHashComponents => {
  const rest: FreezeHashComponents = { ...c };
  delete rest.tempo;
  return rest;
};

/** S-259: which rendering inputs moved. A null on the CURRENT side is "not known yet" (not compared). */
function tempoReasons(frozen: FreezeTempo, current: FreezeTempo): string[] {
  const reasons: string[] = [];
  if (frozen.bpm === null || (current.bpm !== null && Math.abs(frozen.bpm - current.bpm) > 1e-6)) reasons.push('tempo');
  if (current.bars !== null && frozen.bars !== current.bars) reasons.push('length');
  if (current.timeSignature !== null && frozen.timeSignature !== current.timeSignature) reasons.push('meter');
  if (current.sampleRate !== null && frozen.sampleRate !== null && frozen.sampleRate !== current.sampleRate) reasons.push('sample-rate');
  return reasons;
}

/**
 * Is the active freeze still what the track would render now? A row that recorded its tempo
 * (S-259) compares the sound recipe AND the tempo context; an older row compares the sound recipe
 * only, against its stored hash (as before S-259).
 */
function activeFreezeIsFresh(active: FreezeRow, current: FreezeHashComponents): boolean {
  const frozen = readFrozenComponents(active);
  if (frozen?.tempo && current.tempo) {
    return (
      freezeHashOf(withoutTempo(frozen)) === freezeHashOf(withoutTempo(current)) &&
      tempoReasons(frozen.tempo, current.tempo).length === 0
    );
  }
  return active.freeze_hash === freezeHashOf(withoutTempo(current));
}

export function freezeHashOf(components: FreezeHashComponents): string {
  // v3 (2026-07-25): two stacked silent-stem causes, one version bump each —
  // v1 stems hit the engine's broken non-normalised writer (SceneRenderer
  // [SAS-FIX]); v2 stems rendered at the C++ default 44100 Hz against a 48k
  // device (mismatched rate ⇒ silent graph; the recipe now passes the engine
  // rate). Bumping marks every earlier freeze stale, so no silent stem can
  // ever be reused as "fresh"; retention + the orphan prune reclaim the old
  // rows/files over time without touching the user's DB.
  //
  // v4 (2026-08-12): pre-trim stems could carry baked 24-bit hard clipping —
  // the bit-honest recipe (peakLimitEnabled:false) wrote the raw fader-neutral
  // float chain through an integer writer, silently flat-topping every peak
  // over 0 dBFS. v4 stems are trim-protected (SceneRenderer trimToCeiling)
  // and level-compensated via track_freezes.clip_gain_db. Bumping marks every
  // earlier freeze stale so a manual unfreeze+refreeze re-renders instead of
  // reusing a clipped WAV.
  return md5OfString(JSON.stringify({ v: 4, ...components }));
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

function activeFreezeRow(db: Database.Database, projectId: string, trackId: string): FreezeRow | undefined {
  return db
    .prepare('SELECT * FROM track_freezes WHERE project_id = ? AND track_id = ? AND is_active = 1')
    .get(projectId, trackId) as FreezeRow | undefined;
}

/** What a FRESH freeze is, for rendering the frozen track without the engine (S-263). */
export interface FreshFreezeSource {
  wavPath: string;
  /** The playback gain on the frozen clip: + the freeze render's clip-safety trim (0 when untrimmed). */
  clipGainDb: number;
  freezeHash: string;
  /** When this freeze was made: a forced re-freeze keeps the hash but writes a new WAV. */
  createdAt: string;
}

function freshFreezeOf(db: Database.Database, projectId: string, track: SynthTrackRow): FreshFreezeSource | null {
  const active = activeFreezeRow(db, projectId, track.id);
  if (!active) return null;
  const current = computeTrackFreezeComponents(db, projectId, track, currentFreezeTempo(db, projectId, track.scene_id));
  if (!activeFreezeIsFresh(active, current)) return null;
  return { wavPath: active.wav_path, clipGainDb: active.clip_gain_db ?? 0, freezeHash: active.freeze_hash, createdAt: String(active.created_at) };
}

/** S-263: the fresh freeze of a track, by its DB id (the arranger's layer key). */
export function freshFreezeSourceByTrackId(db: Database.Database, projectId: string, trackId: string): FreshFreezeSource | null {
  if (!activeFreezeRow(db, projectId, trackId)) return null; // the cheap answer for nearly every track
  const track = db
    .prepare(
      `SELECT id, scene_id, display_name, role, plugin_type, instrument_plugin_id,
              instrument_name, preset_state, midi_hash
       FROM tracks WHERE id = ? AND project_id = ?`
    )
    .get(trackId, projectId) as SynthTrackRow | undefined;
  return track ? freshFreezeOf(db, projectId, track) : null;
}

// ---------------------------------------------------------------------------
// S-578: projects of the engine core fork to core-track-freeze.ts (the record lives in the document; no DB row)
// ---------------------------------------------------------------------------

async function coreFreezeOpen(): Promise<boolean> {
  const { isCoreProjectOpen } = await import('./core-project-state');
  return isCoreProjectOpen();
}

/**
 * #591 C: a project of the engine core is the only kind the app opens (legacy ids are refused before any open, and the
 * music database is retired at start-up, D-672). With none open there is no project: refused, nothing touched.
 */
async function requireCoreFreezeProject(): Promise<void> {
  if (!(await coreFreezeOpen())) throw new TrackFreezeError('engine_error', 'No project is open');
}

/** A core module failure as this service's typed error (the tools map `code` onto their remediations). */
async function asTrackFreezeError<T>(run: () => Promise<T>): Promise<T> {
  const { CoreFreezeError } = await import('./core-track-freeze');
  try {
    return await run();
  } catch (err: unknown) {
    if (err instanceof CoreFreezeError) {
      const code: TrackFreezeErrorCode = err.code === 'no_project' ? 'engine_error' : err.code;
      throw new TrackFreezeError(code, err.message, err.details);
    }
    throw err;
  }
}

export async function getTrackFreezeStateByEngineId(engineTrackId: string): Promise<TrackFreezeState> {
  await requireCoreFreezeProject();
  const { coreTrackFreezeState } = await import('./core-track-freeze');
  return asTrackFreezeError(() => coreTrackFreezeState(engineTrackId));
}

/** Frozen-side hash components ride inside chain_state_json's envelope. */
interface ChainStateEnvelope {
  version: 1;
  chain: ChainStateEntry[];
  components: FreezeHashComponents;
}

function readFrozenComponents(row: FreezeRow): FreezeHashComponents | null {
  if (!row.chain_state_json) return null;
  try {
    const env = JSON.parse(row.chain_state_json) as ChainStateEnvelope;
    return env.components ?? null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Silence belt inputs (S-262)
// ---------------------------------------------------------------------------

/** Does the track have MIDI notes? 'unknown' = neither the engine nor the DB could say. */
export type TrackNotesVerdict = 'notes' | 'no-notes' | 'unknown';

/**
 * tracks.midi_data (JSON, text or blob) → a verdict; anything unreadable is 'unknown'. S-278: the
 * real shape is a BARE ARRAY of notes, which this used to read as 'unknown' on every real track —
 * the one shared reader (midi-notes-verdict.ts) takes both shapes.
 */
export function midiDataNotesVerdict(raw: Buffer | string | null): TrackNotesVerdict {
  return midiNotesVerdict(raw);
}

/** S-262: a stem file's peak in dBFS; null when it can't be read as PCM WAV (then it isn't judged). */
export async function stemPeakDb(wavPath: string): Promise<number | null> {
  try {
    const { readWavInfo, decodePcm, linearToDb } = await import('../utils/wav-internals');
    const { buffer, info } = await readWavInfo(wavPath);
    // Integer PCM only (decodePcm's domain): WAVE_FORMAT_PCM, or EXTENSIBLE (0xFFFE) whose
    // SubFormat GUID starts with the PCM code (fmt body offset 24; formatChunk keeps its 8-byte header).
    const extensiblePcm =
      info.audioFormat === 0xfffe && info.formatChunk.length >= 34 && info.formatChunk.readUInt16LE(32) === 1;
    if (info.audioFormat !== 1 && !extensiblePcm) return null;
    const samples = decodePcm(buffer, info);
    let peak = 0;
    for (let i = 0; i < samples.length; i++) {
      const a = Math.abs(samples[i]);
      if (a > peak) peak = a;
    }
    return linearToDb(peak);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Doubled-Sampler refusal (S-039)
// ---------------------------------------------------------------------------

/**
 * The doubled-Sampler pre-check of the agent tools (`track_freeze`). #591 C: it read the music database's freeze rows,
 * so it could only answer for a legacy project; on a project of the engine core (the only kind the app opens) it has
 * always answered null, and the freeze itself decides. Kept as the tools' seam until they drop the pre-check.
 */
export async function doubledSamplerFreezeRefusal(
  _engineTrackId: string,
  _opts?: FreezeOptions
): Promise<TrackFreezeError | null> {
  return null;
}

/** The `track_unfreeze` pre-check: as {@link doubledSamplerFreezeRefusal}, null on a core project. */
export async function doubledSamplerUnfreezeRefusal(_engineTrackId: string): Promise<TrackFreezeError | null> {
  return null;
}

// ---------------------------------------------------------------------------
// Freeze
// ---------------------------------------------------------------------------

export async function freezeTrackByEngineId(
  engineTrackId: string,
  opts?: FreezeOptions
): Promise<FreezeResult> {
  await requireCoreFreezeProject();
  // S-578: the core path (one render, ONE track.freezeSwap); Play is blocked for its length all the same (S-255: inside
  // a batch, the batch's operation already does).
  const { coreFreezeTrack } = await import('./core-track-freeze');
  if (opts?.withinOperation) return asTrackFreezeError(() => coreFreezeTrack(engineTrackId, { force: opts?.force === true }));
  const op = lazyFreezeOperation();
  op.begin(engineTrackId, 1);
  try {
    return await asTrackFreezeError(() => coreFreezeTrack(engineTrackId, { force: opts?.force === true }));
  } finally {
    op.end();
  }
}

export interface UnfreezeOptions {
  /**
   * Set by `autoUnfreezeForSoundEdit`: the sound edit that lifts the freeze.
   * Refusals then name the edit ("Cannot write MIDI — …").
   */
  editLabel?: string;
}

/**
 * S-151: a staged unfreeze can wait up to two loops for its swap point. Unfreezes of one track run
 * one after another, and a freeze of it waits for an in-flight unfreeze — neither races the swap.
 */
const unfreezesInFlight = new Map<string, Promise<unknown>>();

export function unfreezeTrackByEngineId(engineTrackId: string, opts?: UnfreezeOptions): Promise<TrackFreezeState> {
  // Chained synchronously: two calls in the same tick still queue.
  const prior = unfreezesInFlight.get(engineTrackId) ?? Promise.resolve();
  const run = prior.catch((): undefined => undefined).then((): Promise<TrackFreezeState> => unfreezeTrack(engineTrackId, opts));
  unfreezesInFlight.set(engineTrackId, run);
  const clear = (): void => {
    if (unfreezesInFlight.get(engineTrackId) === run) unfreezesInFlight.delete(engineTrackId);
  };
  run.then(clear, clear);
  return run;
}

async function unfreezeTrack(engineTrackId: string, opts?: UnfreezeOptions): Promise<TrackFreezeState> {
  await requireCoreFreezeProject();
  // S-578: ONE track.unfreezeSwap; the record leaves the document in the same intent.
  const { coreUnfreezeTrack } = await import('./core-track-freeze');
  return asTrackFreezeError(() => coreUnfreezeTrack(engineTrackId, opts?.editLabel !== undefined ? { editLabel: opts.editLabel } : {}));
}

// ---------------------------------------------------------------------------
// Auto-unfreeze on sound edit (§8.1 revision, DECIDED 2026-07-26)
// ---------------------------------------------------------------------------

/**
 * Tool actions that ALTER a track's sound while it could be frozen — the
 * classification consumed by `findTrackBySelector`'s freeze gate
 * (prerequisites.ts). Every action here either feeds the freeze hash (MIDI,
 * preset, instrument, role, external FX) or mutates the disabled engine
 * chain (built-in FX add/remove/param/bypass) — in both cases the edit would
 * be INAUDIBLE on a frozen track (the stem keeps playing the old sound), so
 * the gate lifts the freeze first.
 *
 * Deliberately NOT listed: mix controls (mute/solo/volume/pan — live while
 * frozen by design, §4.2), renames/reorders/outputs (not sound), reads, and
 * the freeze tools themselves.
 *
 * When you add a sound-mutating tool that resolves its track through
 * `findTrackBySelector`, add its action name here.
 */
export const SOUND_EDIT_TOOL_ACTIONS: ReadonlySet<string> = new Set([
  // MIDI content
  'midi_write_notes',
  'generate_midi',
  'dsl_generate_midi',
  'dsl_generate_drums',
  'generate_fill',
  'midi_stutter',
  'midi_reverse',
  // Preset / instrument patch
  'shuffle_preset',
  'set_preset',
  'dsl_sound_restore',
  'dsl_import_sound',
  // Instrument identity
  'set_drum_kit',
  'dsl_set_instrument_sampler',
  // Role (freeze-hash input; drives preset categories)
  'dsl_track_set_role',
  // Built-in engine FX chain (disabled while frozen — edits would be silent)
  'fx_add_plugin',
  'fx_remove_plugin',
  'fx_set_bypass',
  'fx_set_param',
  'load_fx_chain',
  'set_track_fx',
  // Parameter automation (a sweep on a frozen track would be inaudible)
  'dsl_sweep',
  // Animate — cross-track animations render into the live chain
  'dsl_animate_add',
  'dsl_animate_update',
  'dsl_animate_remove',
]);

export interface AutoUnfreezeOutcome {
  /** True when an active freeze was lifted so this edit is audible. */
  unfroze: boolean;
  trackName?: string;
}

/**
 * The edit-side freeze gate, called at the top of every sound-mutating path (tool gate in prerequisites.ts, host/panel
 * writes, UI preset IPC). S-578 (doc 12 R14): on a project of the engine core nothing is lifted BEFORE an edit: the
 * edit's own path writes first, then lifts the freeze (core-track-freeze.ts liftCoreFreezeAfterEdit). #591 C: the
 * pre-edit lift read the music database's freeze rows, so it only ever ran for a legacy project, which the app no
 * longer opens; the gate answers "nothing to lift".
 */
export async function autoUnfreezeForSoundEdit(
  _engineTrackId: string,
  _editLabel: string
): Promise<AutoUnfreezeOutcome> {
  return { unfroze: false };
}

// ---------------------------------------------------------------------------
// Scene batch — ONE implementation shared by the scene_freeze tool and the
// scene-header UI (freeze:scene IPC). §9: scene freeze is a fan-out over the
// track primitive; the scene stores no freeze state of its own.
// ---------------------------------------------------------------------------

export interface SceneFreezeBatchResult {
  /** Tracks acted on: label + engine id (+ rendered on freeze). */
  done: Array<{ engineTrackId: string; label: string; rendered: boolean; warnings?: string[] }>;
  /** Tracks already in the requested state. */
  skipped: string[];
  /**
   * Per-track failures — the batch never aborts on one track. `code` is the
   * typed refusal when the service raised one (e.g. 'duplicate_sampler').
   */
  failed: Array<{ label: string; error: string; code?: TrackFreezeErrorCode; engineTrackId?: string }>;
}

export interface SceneFreezeBatchOptions extends FreezeOptions {
  /** S-255: Freeze ALL's outer operation (held by the renderer over IPC) — this batch nests in it. */
  parentOperationId?: string;
}

export async function freezeSceneTracksByDbSceneId(
  dbSceneId: string,
  unfreeze: boolean,
  onProgress?: (index: number, total: number, label: string) => void,
  opts?: SceneFreezeBatchOptions
): Promise<SceneFreezeBatchResult> {
  // S-255 (Steve, D-104): ONE busy state for the whole batch — Play stays blocked from the first
  // track's playback stop until the last track completes or errors, never released between tracks.
  // Unfreeze renders nothing and keeps S-164 (its wakes wait for the stop), so it holds none.
  const busy = unfreeze ? null : lazyFreezeOperation(opts?.parentOperationId);
  try {
    return await runCoreSceneFreezeBatch(dbSceneId, unfreeze, onProgress, opts?.force === true, busy);
  } finally {
    busy?.end();
  }
}

/**
 * S-638 (D-499): the scene batch (a project of the engine core is the only kind the app opens, #591 C). The members are the scene's tracks in the DOCUMENT
 * (its order), each through the per-track freeze (`freezeTrackByEngineId` / `unfreezeTrackByEngineId`, which fork to
 * core-track-freeze.ts); a track with no plugin chain is audio already and is skipped. The decks stop once for the
 * batch (the core deck wire); no project save is batched (the core's document is written by each swap). Nothing reads
 * or writes the music DB.
 */
async function runCoreSceneFreezeBatch(
  sceneId: string,
  unfreeze: boolean,
  onProgress: ((index: number, total: number, label: string) => void) | undefined,
  force: boolean,
  busy: LazyFreezeOperation | null
): Promise<SceneFreezeBatchResult> {
  const [{ activeCoreDocument }, { findCoreScene }] = await Promise.all([import('./core-document-runtime'), import('./core-document')]);
  const doc = activeCoreDocument()?.doc;
  if (!doc) throw new TrackFreezeError('engine_error', 'The project document is not loaded yet.', { sceneId });
  const place = findCoreScene(doc.project, sceneId);
  if (!place) throw new TrackFreezeError('no_scene', 'Scene not found in this project', { dbSceneId: sceneId });
  const scene = place.scene;
  if (scene.kind.type === 'transition') {
    throw new TrackFreezeError(
      'transition_unsupported',
      'Transition scenes cannot be frozen — their fades are live volume automation, and frozen stems would apply them twice. Freeze the source/target scenes instead.',
      { dbSceneId: sceneId }
    );
  }
  const result: SceneFreezeBatchResult = { done: [], skipped: [], failed: [] };
  const members = scene.tracks.map((t) => ({ id: t.id, label: t.name || t.id, chain: t.chain.length }));
  if (members.length > 0) {
    busy?.begin(scene.name || 'scene', members.length);
    const { coreDeckStopAll } = await import('./core-deck-play');
    const stopped = await coreDeckStopAll();
    if (!stopped.success) {
      throw new TrackFreezeError('playback_active', `Playback could not be stopped: ${stopped.error ?? 'the new engine did not stop the decks'}`, { dbSceneId: sceneId });
    }
  }
  for (let i = 0; i < members.length; i++) {
    const m = members[i];
    onProgress?.(i, members.length, m.label);
    busy?.startItem(m.label);
    try {
      const before = await getTrackFreezeStateByEngineId(m.id);
      if (!before.frozen && m.chain === 0) {
        result.skipped.push(m.label); // no plugin chain: the track is audio already
        continue;
      }
      if (!unfreeze && before.frozen && !before.stale && !force) {
        result.skipped.push(m.label);
        continue;
      }
      if (unfreeze && !before.frozen) {
        result.skipped.push(m.label);
        continue;
      }
      if (unfreeze) {
        await unfreezeTrackByEngineId(m.id);
        result.done.push({ engineTrackId: m.id, label: m.label, rendered: false });
      } else {
        const { rendered, warnings } = await freezeTrackByEngineId(m.id, { force, withinOperation: busy !== null });
        result.done.push({ engineTrackId: m.id, label: m.label, rendered, ...(warnings && warnings.length > 0 ? { warnings } : {}) });
      }
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      console.warn(`[TrackFreeze] core batch "${scene.name}": "${m.label}" ${unfreeze ? 'unfreeze' : 'freeze'} failed${error instanceof TrackFreezeError ? ` (${error.code})` : ''}: ${msg}`);
      result.failed.push(
        error instanceof TrackFreezeError ? { label: m.label, error: msg, code: error.code, engineTrackId: m.id } : { label: m.label, error: msg, engineTrackId: m.id }
      );
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Load-time queries
// ---------------------------------------------------------------------------

/**
 * True when the track (by ENGINE id) is actively playing its freeze stem.
 * Used by the missing-plugin auto-mute in engine-load: a frozen track's
 * instrument being missing is IRRELEVANT to playback (the chain is disabled
 * and the stem feeds the fader), so muting it would silence working audio —
 * the exact opposite of the freeze guarantee. Pure DB read, caller-provided
 * handle, no engine I/O.
 */
export function hasActiveFreezeForEngineTrack(
  db: Database.Database,
  projectId: string,
  engineTrackId: string
): boolean {
  const row = db
    .prepare(
      `SELECT tf.id FROM track_freezes tf
       JOIN tracks t ON t.id = tf.track_id AND t.project_id = tf.project_id
       WHERE tf.project_id = ? AND t.engine_track_id = ? AND tf.is_active = 1`
    )
    .get(projectId, engineTrackId) as { id: string } | undefined;
  return row !== undefined;
}

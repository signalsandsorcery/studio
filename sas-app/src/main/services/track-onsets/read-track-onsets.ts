/**
 * S-411 (SDK 3.24.0) — where a track's hits land, measured from its AUDIO as heard in its scene: the derivation
 * behind `PluginHost.readTrackOnsets`, host-free so the animate `'audio-onsets'` derive (declared, not served yet) can
 * reuse it. The plugin-host mixin only validates the plugin's input and adapts.
 *
 *   DB id (tracks / audio_tracks / sample_tracks, the bound project) → the track's own scene → nothing to measure?
 *   null → the LRU (the track's sound signature) → a FRESH freeze stem (no render) → playing? a retryable busy
 *   refusal (the user's playback is never stopped) → the S-258 bounce (`track-bounce.ts`: one track, the scene's
 *   bars and meter, as heard, under the render lock) → `extractOnsets` on a cyclic copy of the loop
 *   (onset-audio.ts) → strength (strategy A, INTERIM) → `finishTrackOnsets` (the SDK's pure half) → the temp WAV
 *   deleted.
 *
 * Time base (mgmt's ruling): `timeSec` 0 is the scene's first downbeat; `durationSec` is the loop at the bounce's
 * tempo; `beat` counts quarter-notes at that tempo (`finishTrackOnsets`), on the same grid as the track's MIDI.
 * Absence: `null` = no project, not a track of this project, or nothing to measure; a silent bounce is `onsets: []`.
 */
import { createHash } from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import type Database from 'better-sqlite3';

import {
  finishTrackOnsets,
  resolveTrackOnsetsMaxCount,
  type RawTrackOnsets,
  type ReadTrackOnsetsOptions,
  type TrackOnsets,
} from '@signalsandsorcery/plugin-sdk/track-onsets';

import { PluginError, type TrackOnsetsBusyReason } from '../../../shared/types/plugin-sdk.types';
import { tryParseTimeSignature } from '../../../shared/utils/time-signature';
import type { OnsetResult } from '../audio-feature-service';
import * as engineSampleRate from '../engine-sample-rate';
import { knownProjectBpm } from '../freeze-tempo';
import { midiNotesVerdict } from '../midi-notes-verdict';
import type { TrackBounce, TrackBounceEngine, TrackBounceRequest, TrackSceneRow } from '../track-bounce';
import { trackDataKeyPrefix, trackSoundRecipeDigest } from '../track-sound-recipe';
import {
  ONSET_SNAP_FRAMES,
  cyclicAnalysisBuffer,
  foldDetectorTimes,
  loopPeriod,
  peakAbs,
  peakStrengths,
  readWavMono,
  wrapFramesFor,
  writeMonoFloatWav,
  type MonoAudio,
} from './onset-audio';

/** Which table a track DB id lives in, and the recipe kind `track-sound-recipe` hashes it as. */
export type OnsetTrackKind = 'synth' | 'audio' | 'sample';

/** A track of the bound project, as this derivation needs it. */
export interface OnsetTrack {
  trackDbId: string;
  kind: OnsetTrackKind;
  engineTrackId: string | null;
  sceneId: string | null;
}

const TABLES: ReadonlyArray<{ table: 'tracks' | 'audio_tracks' | 'sample_tracks'; kind: OnsetTrackKind }> = [
  { table: 'tracks', kind: 'synth' },
  { table: 'audio_tracks', kind: 'audio' },
  { table: 'sample_tracks', kind: 'sample' },
];

/** The track by DB id, in the bound project only; a deleted row is not a track. No ownership check (read-only). */
export function findOnsetTrack(db: Database.Database, projectId: string, trackDbId: string): OnsetTrack | null {
  for (const { table, kind } of TABLES) {
    const row = db
      .prepare(`SELECT engine_track_id, scene_id, binding_status FROM ${table} WHERE id = ? AND project_id = ?`)
      .get(trackDbId, projectId) as
      | { engine_track_id: string | null; scene_id: string | null; binding_status: string | null }
      | undefined;
    if (!row) continue;
    if (row.binding_status === 'deleted') return null;
    return { trackDbId, kind, engineTrackId: row.engine_track_id, sceneId: row.scene_id };
  }
  return null;
}

/** The track's scene row (project-scoped), or null. */
export function findOnsetScene(db: Database.Database, projectId: string, sceneId: string): TrackSceneRow | null {
  const row = db
    .prepare('SELECT id, display_name, engine_item_id, length_bars, time_signature FROM loop_sections WHERE id = ? AND project_id = ?')
    .get(sceneId, projectId) as TrackSceneRow | undefined;
  return row ?? null;
}

/**
 * Does the track have anything a bounce could sound? False only when that is CERTAIN — a MIDI track with no notes,
 * no active freeze and no audio clip; an audio track with no file; a loop with no sample. Anything unreadable counts
 * as sound (the bounce then measures it, silence included).
 */
export function trackHasSound(db: Database.Database, projectId: string, track: OnsetTrack): boolean {
  if (track.kind === 'audio') {
    const row = db
      .prepare('SELECT processed_file_path, raw_file_path FROM audio_tracks WHERE id = ? AND project_id = ?')
      .get(track.trackDbId, projectId) as { processed_file_path: string | null; raw_file_path: string | null } | undefined;
    return !!(row?.processed_file_path || row?.raw_file_path);
  }
  if (track.kind === 'sample') {
    const row = db
      .prepare(
        `SELECT s.id AS sample_id FROM sample_tracks st LEFT JOIN samples s ON s.id = st.sample_id
         WHERE st.id = ? AND st.project_id = ?`
      )
      .get(track.trackDbId, projectId) as { sample_id: string | null } | undefined;
    return !!row?.sample_id;
  }
  const midi = db.prepare('SELECT midi_data FROM tracks WHERE id = ? AND project_id = ?').get(track.trackDbId, projectId) as
    | { midi_data: Buffer | string | null }
    | undefined;
  const raw = midi?.midi_data ?? null;
  const noNotes = raw === null || raw.length === 0 || midiNotesVerdict(raw) === 'no-notes';
  if (!noNotes) return true;
  try {
    const frozen = db
      .prepare('SELECT 1 AS hit FROM track_freezes WHERE project_id = ? AND track_id = ? AND is_active = 1 LIMIT 1')
      .get(projectId, track.trackDbId) as { hit: number } | undefined;
    if (frozen) return true;
  } catch {
    return true; // no freeze table (a very old DB): not certain, so measure
  }
  // An audio clip on a track row (writeAudioClip / setRawAudioFilePath persist the file under the track's keys).
  const prefix = trackDataKeyPrefix(track.trackDbId);
  const clip = db
    .prepare(
      `SELECT 1 AS hit FROM plugin_data WHERE project_id = ? AND key IN (?, ?) AND value IS NOT NULL AND value != '' LIMIT 1`
    )
    .get(projectId, `${prefix}audio_file_path`, `${prefix}raw_audio_file_path`) as { hit: number } | undefined;
  return !!clip;
}

/** What decides the reading, besides the track's own sound: the loop span and the tempo/rate it is bounced at. */
export interface OnsetRenderContext {
  bpm: number | null;
  bars: number | null;
  timeSignature: string | null;
  sampleRate: number | null;
}

/**
 * The track's sound signature: `trackSoundRecipeDigest` (what every render cache already treats as "changed": MIDI,
 * preset, instrument, panel data incl. the external FX blob, the audio file's path + size + mtime, the sample's md5,
 * the fader) plus the loop span and the bounce's tempo and rate.
 */
export function trackOnsetsSignature(db: Database.Database, projectId: string, track: OnsetTrack, ctx: OnsetRenderContext): string {
  const parts: Array<[string, string]> = [
    ['kind', track.kind],
    ['sound', trackSoundRecipeDigest(db, projectId, track.trackDbId, track.kind)],
    ['bars', String(ctx.bars ?? '')],
    ['meter', ctx.timeSignature ?? ''],
    ['bpm', String(ctx.bpm ?? '')],
    ['rate', String(ctx.sampleRate ?? '')],
  ];
  return createHash('md5').update(JSON.stringify(parts)).digest('hex');
}

/** A small LRU of raw readings (before `maxCount`), keyed by project + track, valid while the signature holds. */
export class TrackOnsetsCache {
  private readonly entries = new Map<string, { signature: string; raw: RawTrackOnsets }>();

  constructor(private readonly capacity: number = 64) {}

  get(key: string, signature: string): RawTrackOnsets | null {
    const hit = this.entries.get(key);
    if (!hit || hit.signature !== signature) return null;
    this.entries.delete(key);
    this.entries.set(key, hit);
    return hit.raw;
  }

  set(key: string, signature: string, raw: RawTrackOnsets): void {
    this.entries.delete(key);
    this.entries.set(key, { signature, raw });
    while (this.entries.size > this.capacity) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  get size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }
}

const sharedCache = new TrackOnsetsCache(64);

/** Tests only. */
export function resetTrackOnsetsCacheForTests(): void {
  sharedCache.clear();
}

/** The engine surface this derivation needs: the bounce's two calls and the scene list (live scene id). */
export interface TrackOnsetsEngine extends TrackBounceEngine {
  getSceneList(): Promise<{ ok: boolean; data?: ReadonlyArray<{ id: string; name: string }> }>;
}

/** A fresh freeze stem of the track (freeze's own S-263/S-259 rule), as this derivation reads it. */
export interface OnsetFreezeStem {
  wavPath: string;
}

export interface ReadTrackOnsetsDeps {
  db: Database.Database;
  /** The bound project, captured once by the caller; null → null. */
  projectId: string | null;
  getEngine: () => Promise<TrackOnsetsEngine>;
  /** Where the detector's copy of the loop is written (and deleted). */
  tempDir: string;
  /** For log lines. */
  logTag?: string;
  // Overridable for tests; the defaults are the production parts.
  bounce?: (engine: TrackBounceEngine, req: TrackBounceRequest) => Promise<TrackBounce>;
  detectOnsets?: (wavPath: string) => Promise<OnsetResult>;
  resolveSceneEngineId?: (db: Database.Database, sceneDbId: string, engine: TrackOnsetsEngine) => Promise<string | null>;
  knownSampleRate?: () => number | null;
  /** The track's FRESH freeze stem, or null (default: `freshFreezeSourceByTrackId`). */
  freshFreezeStem?: (db: Database.Database, projectId: string, trackDbId: string) => Promise<OnsetFreezeStem | null>;
  /** Is the user playing, or a Play starting? (default: the playback rule engine + the deck operation manager). */
  isPlaybackBusy?: () => Promise<() => boolean>;
  cache?: TrackOnsetsCache;
}

/** The detector's budget for one loop (a 16-bar loop takes tens of milliseconds; the spawn is the cost). */
const DETECT_TIMEOUT_MS = 30_000;

async function defaultBounce(engine: TrackBounceEngine, req: TrackBounceRequest): Promise<TrackBounce> {
  const { bounceTrack } = await import('../track-bounce');
  return bounceTrack(engine, req);
}

async function defaultDetect(wavPath: string): Promise<OnsetResult> {
  const { extractOnsets } = await import('../audio-feature-service');
  return extractOnsets(wavPath, {}, DETECT_TIMEOUT_MS);
}

async function defaultResolveSceneEngineId(db: Database.Database, sceneDbId: string, engine: TrackOnsetsEngine): Promise<string | null> {
  const { resolveLiveSceneEngineId } = await import('../engine-id-migration-service');
  return resolveLiveSceneEngineId(db, sceneDbId, engine, 'ReadTrackOnsets');
}

/** Freeze's own freshness rule (S-263 on S-259): the active stem, same recipe + tempo + bars + meter + rate as now. */
async function defaultFreshFreezeStem(db: Database.Database, projectId: string, trackDbId: string): Promise<OnsetFreezeStem | null> {
  const { freshFreezeSourceByTrackId } = await import('../track-freeze-service');
  const fresh = freshFreezeSourceByTrackId(db, projectId, trackDbId);
  return fresh ? { wavPath: fresh.wavPath } : null;
}

/**
 * The playing signal the app already uses to keep background renders off the user's playback (S-190, the arrangement
 * runtime's `isPlaybackActive`): the playback rule engine's `isPlaybackActive()` (either deck, or the arrangement)
 * OR a deck Play still preparing/starting (`DeckOperationManager.isAnyPlayStarting()`).
 */
async function defaultPlaybackBusy(): Promise<() => boolean> {
  const { getPlaybackRuleEngine } = await import('../playback-rule-engine');
  const { getDeckOperationManager } = await import('../deck-operation-manager');
  return (): boolean => getPlaybackRuleEngine().isPlaybackActive() || getDeckOperationManager().isAnyPlayStarting();
}

/** The engine rate once read (null before); tolerant of a narrower module (tests mock it), as the freeze is. */
function defaultKnownSampleRate(): number | null {
  const known = (engineSampleRate as { getKnownEngineSampleRate?: () => number | null }).getKnownEngineSampleRate;
  return typeof known === 'function' ? known() : null;
}

/** One measurement at a time: two bounces would collide on the render lock, so concurrent reads queue here. */
let measureChain: Promise<unknown> = Promise.resolve();
function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const run = measureChain.then(fn, fn);
  measureChain = run.catch(() => undefined);
  return run;
}

const errMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * A busy refusal: busy, not broken. The host's retryable ENGINE_ERROR convention with a typed
 * `TrackOnsetsBusyReason` (SDK 3.24.0): `TRANSPORT_PLAYING` → the plugin falls back (MIDI / kick) and retries after
 * the stop; `TRANSITION_RENDER_IN_PROGRESS` → retry once the other render finishes. No lock is held when it is thrown.
 */
export function busyError(reason: TrackOnsetsBusyReason, message: string): PluginError {
  const details: { retryable: true; reason: TrackOnsetsBusyReason } = { retryable: true, reason };
  return new PluginError('ENGINE_ERROR', `readTrackOnsets: ${message}`, details);
}

export function playbackActiveError(): PluginError {
  return busyError('TRANSPORT_PLAYING', 'playback is running — a track is measured only while nothing plays (stop playback to read it)');
}

/** The bounce's failures as the SDK's codes: the lock's timeout is TIMEOUT, everything else ENGINE_ERROR. */
export function bounceError(err: unknown): PluginError {
  const name = err instanceof Error ? err.name : '';
  if (name === 'RenderLockTimeoutError') return new PluginError('TIMEOUT', `readTrackOnsets: the bounce timed out: ${errMessage(err)}`);
  if (name === 'UserPlaybackActiveError') return playbackActiveError(); // the user pressed Play between the check and the lock
  if (name === 'ConcurrentTransitionRenderError') return busyError('TRANSITION_RENDER_IN_PROGRESS', errMessage(err));
  return new PluginError('ENGINE_ERROR', `readTrackOnsets: the bounce failed: ${errMessage(err)}`);
}

/** Quarter-notes per bar of a meter string (4/4 when absent or unreadable). */
function quarterNotesPerBar(timeSignature: string | null): number {
  return (timeSignature ? tryParseTimeSignature(timeSignature)?.quarterNotesPerBar : undefined) ?? 4;
}

/** The scene loop's length at `bpm`, or null when the scene states no length (then the audio's own length is it). */
function loopSecondsOf(scene: TrackSceneRow, bpm: number): number | null {
  const bars = typeof scene.length_bars === 'number' && scene.length_bars > 0 ? scene.length_bars : null;
  return bars !== null ? (bars * quarterNotesPerBar(scene.time_signature) * 60) / bpm : null;
}

/**
 * Detect and weigh one pass of a loop whose sample 0 is the scene's first downbeat (a bounce, or a fresh freeze stem
 * — the same `scene.renderOnly` over the same span). The temp WAV it writes is deleted whatever happens.
 */
export async function analyzeLoop(
  deps: Pick<ReadTrackOnsetsDeps, 'tempDir' | 'detectOnsets'>,
  track: Pick<OnsetTrack, 'trackDbId'>,
  audio: MonoAudio,
  durationSec: number,
  bpm: number
): Promise<RawTrackOnsets> {
  const sampleRate = audio.sampleRate;
  const period = loopPeriod(audio.samples, durationSec * sampleRate);
  if (peakAbs(period) === 0) {
    return { times: [], strengths: [], sampleRate, durationSec, bpm }; // silence: a reading with no hits
  }

  await fs.mkdir(deps.tempDir, { recursive: true });
  const tempWav = path.join(
    deps.tempDir,
    `onsets-${track.trackDbId.replace(/[^a-z0-9-]/gi, '_')}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.wav`
  );
  try {
    const padFrames = wrapFramesFor(period.length, sampleRate);
    await writeMonoFloatWav(tempWav, cyclicAnalysisBuffer(period, padFrames), sampleRate);
    const result = await (deps.detectOnsets ?? defaultDetect)(tempWav);
    if (!result.success || !result.detection) {
      const why = result.error ?? 'no detection';
      if (/killed by signal SIGTERM|timed? ?out/i.test(why)) throw new PluginError('TIMEOUT', `readTrackOnsets: onset detection timed out: ${why}`);
      throw new PluginError('ENGINE_ERROR', `readTrackOnsets: onset detection failed: ${why}`);
    }
    const loopOnsets = foldDetectorTimes(result.detection.onsets, { padFrames, sampleRate, durationSec });
    const times = loopOnsets.map((o) => o.timeSec);
    // S-412 switch: when the tool reports its own flux peaks, they are the strengths (same indexes); until then A.
    const toolStrengths = result.detection.strengths;
    const strengths =
      toolStrengths && toolStrengths.length === result.detection.onsets.length
        ? loopOnsets.map((o) => toolStrengths[o.index])
        : peakStrengths(period, sampleRate, times);
    return { times, strengths, sampleRate, durationSec, bpm };
  } finally {
    await fs.rm(tempWav, { force: true }).catch(() => undefined);
  }
}

/**
 * The fresh-freeze path (no render, no lock): the stem IS the track's as-heard loop — freeze renders it with the
 * bounce's own `scene.renderOnly` (the track's scene, `trackIds: [track]`, `loopBars` = the scene's bars, its meter,
 * the transport tempo, `endAllowanceSeconds: 0`), differing only by being fader-neutral and linearly trimmed, which
 * relative strengths don't see. Freeze's freshness says the stem's recipe, tempo, bars, meter and rate are today's;
 * on top, the stem's length must equal the loop span at the current tempo within ONSET_SNAP_FRAMES, so a stem from a
 * different span (an unknown current tempo that freshness could not compare) is never read as this loop. Null → the
 * caller falls through to the bounce.
 */
async function readFreshStem(
  deps: ReadTrackOnsetsDeps,
  track: OnsetTrack,
  scene: TrackSceneRow,
  bpm: number | null
): Promise<RawTrackOnsets | null> {
  if (track.kind !== 'synth' || !deps.projectId || bpm === null) return null;
  const stem = await (deps.freshFreezeStem ?? defaultFreshFreezeStem)(deps.db, deps.projectId, track.trackDbId);
  if (!stem) return null;
  let audio: MonoAudio;
  try {
    audio = await readWavMono(stem.wavPath);
  } catch (err: unknown) {
    console.warn(`[${deps.logTag ?? 'readTrackOnsets'}] fresh freeze stem unreadable (${errMessage(err)}); bouncing instead`);
    return null;
  }
  const stemSec = audio.samples.length / audio.sampleRate;
  const loopSec = loopSecondsOf(scene, bpm) ?? stemSec;
  if (Math.abs(stemSec - loopSec) > ONSET_SNAP_FRAMES / audio.sampleRate) {
    console.warn(`[${deps.logTag ?? 'readTrackOnsets'}] fresh freeze stem is ${stemSec.toFixed(3)} s, the loop ${loopSec.toFixed(3)} s; bouncing instead`);
    return null;
  }
  return analyzeLoop(deps, track, audio, loopSec, bpm);
}

/** The bounce path (only with nothing playing): the S-258 recipe, stepping aside if a Play starts at the lock. */
async function bounceAndAnalyze(
  deps: ReadTrackOnsetsDeps,
  engine: TrackOnsetsEngine,
  track: OnsetTrack,
  scene: TrackSceneRow,
  engineSceneId: string,
  engineTrackId: string,
  playbackBusy: () => boolean
): Promise<RawTrackOnsets> {
  const { isTransitionRenderInProgress, yieldBackgroundRender, describeActiveRender, getActiveRenderKind } = await import(
    '../transition-render-lock'
  );
  await yieldBackgroundRender(); // S-115: background work (arrangement prep) steps aside, as for exportTrackAudio
  if (isTransitionRenderInProgress()) {
    throw busyError('TRANSITION_RENDER_IN_PROGRESS', `${describeActiveRender(getActiveRenderKind())} — the reading can start once it finishes`);
  }

  let bounce: TrackBounce;
  try {
    bounce = await (deps.bounce ?? defaultBounce)(engine, {
      engineSceneId,
      engineTrackId,
      lengthBars: scene.length_bars,
      timeSignature: scene.time_signature,
      // Checked again AT the lock's acquire, before it stops anything: a Play pressed after our check wins.
      stepAsideIf: playbackBusy,
    });
  } catch (err: unknown) {
    throw bounceError(err);
  }

  let audio: MonoAudio;
  try {
    audio = await readWavMono(bounce.renderedPath);
  } catch (err: unknown) {
    throw new PluginError('ENGINE_ERROR', `readTrackOnsets: the bounce is unreadable: ${errMessage(err)}`);
  }
  const bpm = bounce.bpm;
  if (!(Number.isFinite(bpm) && bpm > 0)) {
    // A host bug (the bounce reports the tempo it rendered at), never plugin input.
    console.error(`[${deps.logTag ?? 'readTrackOnsets'}] the bounce reported tempo ${String(bpm)}`);
    throw new PluginError('ENGINE_ERROR', `readTrackOnsets: the bounce reported an invalid tempo (${String(bpm)})`);
  }
  // The loop span at the bounce's tempo; a scene with no stated length is as long as the engine rendered it.
  const durationSec = loopSecondsOf(scene, bpm) ?? audio.samples.length / audio.sampleRate;
  return analyzeLoop(deps, track, audio, durationSec, bpm);
}

/**
 * `readTrackOnsets` for any caller holding a project and an engine. Never stops the user's playback:
 *   a. the cache (same sound signature) →
 *   b. a FRESH freeze stem of the track (no render, no lock) →
 *   c. playback running (either deck, the arrangement, or a Play starting) → a retryable busy refusal, nothing taken
 *      or stopped →
 *   d. only with nothing playing: the bounce.
 * Rejects with `PluginError` VALIDATION_ERROR (bad `maxCount`), ENGINE_ERROR (`details.reason` TRANSPORT_PLAYING /
 * TRANSITION_RENDER_IN_PROGRESS when busy, `retryable`) or TIMEOUT; resolves null for "no evidence from this track".
 */
export async function readTrackOnsets(
  trackDbId: string,
  opts: ReadTrackOnsetsOptions | null | undefined,
  deps: ReadTrackOnsetsDeps
): Promise<TrackOnsets | null> {
  const maxCount = resolveTrackOnsetsMaxCount(opts);
  if (maxCount === null) throw new PluginError('VALIDATION_ERROR', 'maxCount must be an integer from 1 to 4096');
  const { db, projectId } = deps;
  if (!projectId || typeof trackDbId !== 'string' || trackDbId === '') return null;

  const track = findOnsetTrack(db, projectId, trackDbId);
  if (!track || !track.sceneId) return null;
  const scene = findOnsetScene(db, projectId, track.sceneId);
  if (!scene) return null;
  if (!trackHasSound(db, projectId, track)) return null;

  const engine = await deps.getEngine();
  const bpmResult = await engine.transportGetBPM().catch(() => null);
  const bpmNow = bpmResult?.ok && typeof bpmResult.data === 'number' && bpmResult.data > 0 ? bpmResult.data : null;
  const cache = deps.cache ?? sharedCache;
  const cacheKey = `${projectId}|${trackDbId}`;
  const signature = trackOnsetsSignature(db, projectId, track, {
    bpm: bpmNow,
    bars: scene.length_bars,
    timeSignature: scene.time_signature,
    sampleRate: (deps.knownSampleRate ?? defaultKnownSampleRate)(),
  });

  let raw = cache.get(cacheKey, signature);
  if (!raw) {
    raw = await serialized(async (): Promise<RawTrackOnsets> => {
      const again = cache.get(cacheKey, signature); // a queued twin may have just measured it
      if (again) return again;

      const fromStem = await readFreshStem(deps, track, scene, bpmNow ?? knownProjectBpm(db, projectId));
      if (fromStem) {
        cache.set(cacheKey, signature, fromStem);
        return fromStem;
      }

      const playbackBusy = await (deps.isPlaybackBusy ?? defaultPlaybackBusy)();
      if (playbackBusy()) throw playbackActiveError(); // no lock taken, nothing stopped

      if (!track.engineTrackId) {
        throw new PluginError('ENGINE_ERROR', `readTrackOnsets: track ${trackDbId} is not loaded in the engine`, { retryable: true });
      }
      const engineSceneId = await (deps.resolveSceneEngineId ?? defaultResolveSceneEngineId)(db, scene.id, engine);
      if (!engineSceneId) {
        throw new PluginError(
          'ENGINE_ERROR',
          `readTrackOnsets: the track's scene "${scene.display_name ?? scene.id}" is not loaded in the engine`,
          { retryable: true }
        );
      }
      const measured = await bounceAndAnalyze(deps, engine, track, scene, engineSceneId, track.engineTrackId, playbackBusy);
      cache.set(cacheKey, signature, measured);
      return measured;
    });
  }

  try {
    return finishTrackOnsets(raw, { maxCount });
  } catch (err: unknown) {
    // A RangeError here is a host bug (bad rate / span / tempo), never plugin input.
    console.error(`[${deps.logTag ?? 'readTrackOnsets'}] finishTrackOnsets refused the host's numbers:`, err);
    throw new PluginError('ENGINE_ERROR', `readTrackOnsets: ${errMessage(err)}`);
  }
}

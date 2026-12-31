/**
 * S-637 (D-499, headless parity): the audio-clip edit host methods on projects of the engine core: the alignment offset,
 * cue points, the raw (pre-trim) file and its cue points, the trim window and its commit, and replacing a track's
 * audio. The legacy bodies (plugin-host-mixins/audio-clip.ts, plugin-host-impl.ts set/getCuePoints,
 * plugin-host-mixins/stems.ts replaceTrackAudio, audio-clip-edit-service.ts) keep these as scene plugin_data rows and
 * re-add engine clips; on a core project they never run (plugin-host-core-classification.ts routes these here), and
 * nothing here reads or writes the music database or the sample library (D-452, D-488, D-490).
 *
 * How each maps (ADR 0006 D23 and D27 *Superseded in core mode: offset_samples, playback cue_points*; the amendment
 * 2026-11-13, S-577 A1 `audio.import` and A2 `audioClip.setPlacement`):
 *   - **The offset IS the clip's placement** (`audioClip.setPlacement`: same clip id, same blob, ONE intent, one undo
 *     step). A positive offset N puts the clip's start at frame N; a negative one starts it at 0 with its first |N|
 *     frames skipped (`offsetFrames` + |N|, `lengthFrames` − |N|), as the legacy S-474/S-475 path plays it. The frames
 *     are the clip's own (its file's rate, which is the cue points' `sample_rate` for a panel's clip). The window's base
 *     is the committed trim's start when the clip plays a window of the track's raw file (below), else 0; its end
 *     (`offsetFrames + lengthFrames`) never moves, so the offset reads back from the placement alone.
 *   - **Cue points are the clip's meta `app.cuePoints`** (D23's registry, one `meta.patch` on the audioClip; at most
 *     1 KiB a value: a larger set is refused in words, never cut).
 *   - **The raw file** is imported into the package (`audio.import`, never the library) and kept as the track's panel
 *     data `<pluginId>/raw_audio` = `{source, rate, frames, channels, filename}`: a data value naming the blob pins it
 *     (A1: "a blob the app keeps must be named by a line or a data value"). Reads answer the blob's path inside the
 *     package (D27 *samplePath both ways*), which getAudioFileBytes may read.
 *   - **The raw cue points and the trim window** are the track's panel data (the legacy scene keys
 *     `track:<id>:raw_cue_points` / `:trim_window`, mapped to the track by the S6 port), as on the legacy engine.
 *   - **A committed trim** writes no file: the track's clip becomes ONE window of the raw blob (`offsetFrames` = the
 *     trim's start, `lengthFrames` = its length, at the scene's start, the raw cue points shifted into its meta), the
 *     old clip(s) out and the new one in as ONE `intent.batch` (one undo step, sample-exact, the raw file untouched).
 *   - **replaceTrackAudio** imports the file, then ONE batch: on a track with audio, its clips out and the new clip in
 *     (the mgmt ruling on S-497 B1/B2: atomic, one undo step); on a MIDI track, the legacy conversion (MIDI is lost):
 *     a new track with the same name, panel, bus and mix holding the clip takes the old one's place, the old one out.
 *
 * Every write runs in the call's write context (one actor, one D26 group) and lifts a freeze first (the clip edits
 * act on the live clip, never the stem).
 */

import { cutText } from '../../shared/cut-text';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import { PluginError, type PluginCuePoints, type PluginTrimWindow } from '../../shared/types/plugin-sdk.types';
import { CuePointsSchema } from '../../shared/types/audio-cue-points.types';
import { findCoreScene, findCoreTrack, type CoreAudioClip, type CoreTrack } from './core-document';
import { META_REGISTRY, metaPatchIntent } from './core-meta';
import { currentCoreWrite, submitCoreIntents } from './core-write-context';
import type { CoreIntent } from './core-intents';
import { coreHostingKit as kit, liftingFreeze, type CoreHostingCall, type CoreHostingHandler } from './core-plugin-hosting';
import { corePanelDataPort, type CorePanelDataCaller, type CorePanelDataScope } from './core-panel-data-port';
import { getCurrentCoreProject } from './core-project-state';
import { coreHostUnsupportedError } from './plugin-host-core-classification';

export const CUE_POINTS_KEY = META_REGISTRY.audioClip.cuePoints;
/** The track's panel data names (the legacy scene keys `track:<id>:<name>`, mapped to the track's data on core). */
export const RAW_AUDIO_NAME = 'raw_audio';
export const LEGACY_RAW_PATH_NAME = 'raw_audio_file_path';
export const RAW_CUE_POINTS_NAME = 'raw_cue_points';
export const TRIM_WINDOW_NAME = 'trim_window';
const FILENAME_MAX = 240;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ---------------------------------------------------------------------------------------------------------------
// The track, its clip, its panel data
// ---------------------------------------------------------------------------------------------------------------

/** The panel's track as the store holds it now. */
function ownedNow(call: CoreHostingCall, trackId: unknown): { track: CoreTrack; sceneId: string } {
  const { track, scene } = kit.ownedTrack(call, trackId);
  return { track, sceneId: scene.id };
}

/** The clip a panel's audio track plays: its first (a panel's audio track holds one; writeAudioClip keeps it so). */
function clipOf(track: CoreTrack): CoreAudioClip | null {
  return track.audioClips[0] ?? null;
}

/** The ONE clip a write edits; none, or more than one, is refused in words. */
function soleClip(track: CoreTrack, method: string): CoreAudioClip {
  const n = track.audioClips.length;
  const clip = track.audioClips[0];
  if (n === 0 || !clip) throw new PluginError('VALIDATION_ERROR', `${method}: the track "${track.name}" has no audio clip yet (place audio on it first)`, { reason: 'NO_AUDIO_CLIP', trackId: track.id });
  if (n > 1) throw new PluginError('VALIDATION_ERROR', `${method}: the track "${track.name}" holds ${n} audio clips; clip edits apply to a track with one`, { reason: 'SEVERAL_AUDIO_CLIPS', trackId: track.id, clips: n });
  return clip;
}

function dataCaller(call: CoreHostingCall): CorePanelDataCaller {
  const w = currentCoreWrite();
  return {
    pluginId: call.pluginId,
    actor: w?.actor ?? `plugin:${call.pluginId}`,
    ...(w?.group !== undefined ? { group: w.group } : {}),
    projectRef: call.projectRef,
  };
}

function sceneScope(sceneId: string): CorePanelDataScope {
  return { kind: 'scene', sceneId };
}

function trackKey(trackId: string, name: string): string {
  return `track:${trackId}:${name}`;
}

async function readTrackData(call: CoreHostingCall, sceneId: string, trackId: string, name: string): Promise<unknown> {
  const port = corePanelDataPort();
  if (!port) return null;
  try {
    return (await port.get(dataCaller(call), sceneScope(sceneId), trackKey(trackId, name))) ?? null;
  } catch (err: unknown) {
    console.warn(`[CoreClipEdit:${call.pluginId}] ${name} of ${trackId} not read: ${errText(err)}`);
    return null;
  }
}

/** A panel-data write in the call's write context (its group: the same undo step as the call's intents). */
async function writeTrackData(call: CoreHostingCall, method: string, sceneId: string, trackId: string, name: string, value: unknown): Promise<void> {
  const port = corePanelDataPort();
  if (!port) throw coreHostUnsupportedError(call.pluginId, method, 'panel data on these projects is not available yet');
  if (value === null) await port.delete(dataCaller(call), sceneScope(sceneId), trackKey(trackId, name));
  else await port.set(dataCaller(call), sceneScope(sceneId), trackKey(trackId, name), value);
}

function parseCues(raw: unknown): PluginCuePoints | null {
  if (raw === null || raw === undefined) return null;
  const parsed = CuePointsSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function parseTrimWindow(raw: unknown): PluginTrimWindow | null {
  if (!isRecord(raw)) return null;
  const s = raw.start_sample;
  const d = raw.duration_samples;
  if (typeof s === 'number' && Number.isInteger(s) && s >= 0 && typeof d === 'number' && Number.isInteger(d) && d > 0) return { start_sample: s, duration_samples: d };
  return null;
}

/** The raw file of a track, imported into the package. */
export interface CoreRawAudio {
  /** `audio/<sha256>.<ext>`. */
  source: string;
  rate: number;
  frames: number;
  channels: number | null;
  filename: string;
}

function parseRawAudio(raw: unknown): CoreRawAudio | null {
  if (!isRecord(raw)) return null;
  const { source, rate, frames, channels, filename } = raw;
  if (typeof source !== 'string' || !source.startsWith('audio/')) return null;
  if (typeof rate !== 'number' || !Number.isInteger(rate) || rate <= 0) return null;
  if (typeof frames !== 'number' || !Number.isInteger(frames) || frames <= 0) return null;
  return { source, rate, frames, channels: typeof channels === 'number' ? channels : null, filename: typeof filename === 'string' ? filename : '' };
}

/** A blob of the open package as a path on disk (D27: `audio/<sha>.<ext>` maps to the file inside the package). */
export function corePackageBlobPath(source: string): string | null {
  const state = getCurrentCoreProject();
  if (!state || !source.startsWith('audio/')) return null;
  return path.join(state.path, source);
}

/** getAudioFileBytes' sandbox on core projects: a blob of the open package's `audio/` store. */
export function isOpenCorePackageAudioPath(p: string): boolean {
  const state = getCurrentCoreProject();
  if (!state) return false;
  const dir = path.resolve(state.path, 'audio');
  return path.resolve(p).startsWith(`${dir}${path.sep}`);
}

// ---------------------------------------------------------------------------------------------------------------
// The offset (the clip's placement)
// ---------------------------------------------------------------------------------------------------------------

/** The window a clip's offset moves: its first frame at offset 0 and its end (`offsetFrames + lengthFrames`). */
interface ClipWindow {
  base: number;
  end: number;
}

async function windowOf(call: CoreHostingCall, sceneId: string, track: CoreTrack, clip: CoreAudioClip): Promise<ClipWindow> {
  const end = clip.offsetFrames + clip.lengthFrames;
  const raw = parseRawAudio(await readTrackData(call, sceneId, track.id, RAW_AUDIO_NAME));
  if (!raw || raw.source !== clip.source) return { base: 0, end };
  const trim = parseTrimWindow(await readTrackData(call, sceneId, track.id, TRIM_WINDOW_NAME));
  const base = trim && trim.start_sample <= clip.offsetFrames ? trim.start_sample : 0;
  return { base, end };
}

/** The signed offset a placement says (positive: the start; negative: the frames skipped past the window's base). */
export function offsetOfPlacement(clip: Pick<CoreAudioClip, 'startFrames' | 'offsetFrames'>, base: number): number {
  if (clip.startFrames > 0) return clip.startFrames;
  const skip = clip.offsetFrames - base;
  return skip > 0 ? -skip : 0;
}

/** The placement of a signed offset in a window, or null when it would leave nothing to play. */
export function placementOfOffset(offset: number, w: ClipWindow): { startFrames: number; offsetFrames: number; lengthFrames: number } | null {
  if (offset >= 0) return { startFrames: offset, offsetFrames: w.base, lengthFrames: w.end - w.base };
  const skip = -offset;
  const length = w.end - w.base - skip;
  return length >= 1 ? { startFrames: 0, offsetFrames: w.base + skip, lengthFrames: length } : null;
}

/** What the offset tool reports: the signed offset before and after, and whether the clip moved. */
export interface CoreOffsetResult {
  changed: boolean;
  appliedSamples: number;
  previousSamples: number;
}

async function setOffset(call: CoreHostingCall, trackId: unknown, offsetSamples: unknown): Promise<CoreOffsetResult> {
  const method = 'setAudioOffsetSamples';
  const { track, sceneId } = ownedNow(call, trackId);
  if (typeof offsetSamples !== 'number' || !Number.isFinite(offsetSamples) || !Number.isInteger(offsetSamples)) {
    throw new PluginError('VALIDATION_ERROR', `${method}: offset must be a finite integer, got ${String(offsetSamples)}`);
  }
  if (track.audioClips.length === 0 && offsetSamples === 0) return { changed: false, appliedSamples: 0, previousSamples: 0 };
  const clip = soleClip(track, method);
  const w = await windowOf(call, sceneId, track, clip);
  const previous = offsetOfPlacement(clip, w.base);
  const target = placementOfOffset(offsetSamples, w);
  if (!target) {
    throw new PluginError('VALIDATION_ERROR', `${method}: an offset of ${offsetSamples} skips the whole clip (${w.end - w.base} frames)`, { reason: 'CLIP_BEFORE_ZERO' });
  }
  if (target.startFrames === clip.startFrames && target.offsetFrames === clip.offsetFrames && target.lengthFrames === clip.lengthFrames) {
    return { changed: false, appliedSamples: offsetSamples, previousSamples: previous };
  }
  await kit.hostingWrite(call, method, [trackId, offsetSamples], async (): Promise<void> => {
    const r = await kit.facade(call, 'audioClip.setPlacement', { clipId: clip.id, ...target }, true);
    if (!r.ok) {
      if (kit.maybeApplied(r)) await kit.resyncStore();
      throw kit.coreFailure(`${method}: the offset was not applied (the clip stays where it was)`, r);
    }
  });
  return { changed: true, appliedSamples: offsetSamples, previousSamples: previous };
}

const setAudioOffsetSamples: CoreHostingHandler = async (call, [trackId, offsetSamples]) => {
  await setOffset(call, trackId, offsetSamples);
};

/** The tools' path (core-clip-edit-handlers.ts): the same write, with what it did. */
export const coreSetAudioOffset = setOffset;

async function readOffset(call: CoreHostingCall, trackId: unknown): Promise<number> {
  const { track, sceneId } = ownedNow(call, trackId);
  const clip = clipOf(track);
  if (!clip) return 0;
  const w = await windowOf(call, sceneId, track, clip);
  return offsetOfPlacement(clip, w.base);
}

const getAudioOffsetSamples: CoreHostingHandler = async (call, [trackId]) => readOffset(call, trackId);

// ---------------------------------------------------------------------------------------------------------------
// Cue points (the clip's meta)
// ---------------------------------------------------------------------------------------------------------------

const getCuePoints: CoreHostingHandler = async (call, [trackId]) => {
  const { track } = ownedNow(call, trackId);
  return parseCues(clipOf(track)?.meta?.[CUE_POINTS_KEY]);
};

const setCuePoints: CoreHostingHandler = async (call, args) => {
  const method = 'setCuePoints';
  const [trackId, cues] = args;
  const { track } = ownedNow(call, trackId);
  let value: PluginCuePoints | null = null;
  if (cues !== null) {
    const validated = CuePointsSchema.safeParse(cues);
    if (!validated.success) throw new PluginError('VALIDATION_ERROR', `${method}: invalid cue-points payload: ${validated.error.message}`);
    value = validated.data;
  }
  const clip = value === null ? clipOf(track) : soleClip(track, method);
  if (!clip) return; // nothing to clear
  if (value === null && clip.meta?.[CUE_POINTS_KEY] === undefined) return;
  const patch = metaPatchIntent({ kind: 'audioClip', id: clip.id }, value === null ? {} : { [CUE_POINTS_KEY]: value }, value === null ? [CUE_POINTS_KEY] : []);
  if (!patch.ok) {
    throw new PluginError('VALIDATION_ERROR', `${method}: the cue points do not fit the new engine's clip meta (${patch.error}); ${value?.beats.length ?? 0} beats`, { reason: 'CUE_POINTS_TOO_LARGE', pointer: patch.pointer });
  }
  await kit.hostingWrite(call, method, args, async (): Promise<void> => {
    const r = await submitCoreIntents([patch.intent]);
    if (!r.ok) {
      if (kit.maybeApplied(r)) await kit.resyncStore();
      throw kit.coreFailure(`${method}: the cue points were not saved`, r);
    }
    if (!r.data.caughtUp) await kit.resyncStore();
  });
};

// ---------------------------------------------------------------------------------------------------------------
// The raw file, its cue points, the trim window (the track's panel data)
// ---------------------------------------------------------------------------------------------------------------

/** Import a file into the package (`audio.import`: the blob, never a clip, never the library). */
async function importAudio(call: CoreHostingCall, method: string, filePath: string): Promise<CoreRawAudio> {
  const r = await kit.facade(call, 'audio.import', { filePath }, false);
  if (!r.ok) throw kit.coreFailure(`${method}: the new engine could not import ${path.basename(filePath)}`, r);
  const d = r.data;
  const raw = isRecord(d) && d.success === true ? parseRawAudio({ ...d, filename: cutText(path.basename(filePath), FILENAME_MAX) }) : null;
  if (!raw) {
    const why = isRecord(d) && typeof d.error === 'string' ? d.error : 'the import answered no blob';
    throw new PluginError('ENGINE_ERROR', `${method}: the new engine could not import ${path.basename(filePath)}: ${why}`);
  }
  return raw;
}

async function resolvedExisting(filePath: string): Promise<string | null> {
  const { resolveAudioPath } = await import('./audio-path-utils');
  const resolved = resolveAudioPath(filePath, null);
  try {
    return resolved && fs.statSync(resolved).isFile() ? resolved : null;
  } catch {
    return null;
  }
}

/** The track's raw file: the imported record, else a legacy path a migrated project kept (imported when used). */
async function rawAudioOf(call: CoreHostingCall, sceneId: string, trackId: string): Promise<{ raw: CoreRawAudio } | { legacyPath: string } | null> {
  const raw = parseRawAudio(await readTrackData(call, sceneId, trackId, RAW_AUDIO_NAME));
  if (raw) return { raw };
  const legacy = await readTrackData(call, sceneId, trackId, LEGACY_RAW_PATH_NAME);
  return typeof legacy === 'string' && legacy.length > 0 ? { legacyPath: legacy } : null;
}

const getRawAudioFilePath: CoreHostingHandler = async (call, [trackId]) => {
  const { track, sceneId } = ownedNow(call, trackId);
  const r = await rawAudioOf(call, sceneId, track.id);
  if (!r) return null;
  return 'raw' in r ? corePackageBlobPath(r.raw.source) : r.legacyPath;
};

const setRawAudioFilePath: CoreHostingHandler = async (call, args) => {
  const method = 'setRawAudioFilePath';
  const [trackId, filePath] = args;
  const { track, sceneId } = ownedNow(call, trackId);
  if (filePath === null || filePath === '') {
    await kit.hostingWrite(call, method, args, async (): Promise<void> => {
      await writeTrackData(call, method, sceneId, track.id, RAW_AUDIO_NAME, null);
    });
    return;
  }
  if (typeof filePath !== 'string') throw new PluginError('VALIDATION_ERROR', `${method}: filePath must be a string, got ${typeof filePath}`);
  const resolved = await resolvedExisting(filePath);
  if (!resolved) throw new PluginError('FILE_NOT_FOUND', `${method}: audio file not found: ${filePath}`);
  await kit.hostingWrite(call, method, args, async (): Promise<void> => {
    const raw = await importAudio(call, method, resolved);
    await writeTrackData(call, method, sceneId, track.id, RAW_AUDIO_NAME, raw);
  });
};

const getRawCuePoints: CoreHostingHandler = async (call, [trackId]) => {
  const { track, sceneId } = ownedNow(call, trackId);
  return parseCues(await readTrackData(call, sceneId, track.id, RAW_CUE_POINTS_NAME));
};

const setRawCuePoints: CoreHostingHandler = async (call, args) => {
  const method = 'setRawCuePoints';
  const [trackId, cues] = args;
  const { track, sceneId } = ownedNow(call, trackId);
  let value: PluginCuePoints | null = null;
  if (cues !== null) {
    const validated = CuePointsSchema.safeParse(cues);
    if (!validated.success) throw new PluginError('VALIDATION_ERROR', `${method}: invalid cue-points payload: ${validated.error.message}`);
    value = validated.data;
  }
  await kit.hostingWrite(call, method, args, async (): Promise<void> => {
    await writeTrackData(call, method, sceneId, track.id, RAW_CUE_POINTS_NAME, value);
  });
};

const getTrimWindow: CoreHostingHandler = async (call, [trackId]) => {
  const { track, sceneId } = ownedNow(call, trackId);
  return parseTrimWindow(await readTrackData(call, sceneId, track.id, TRIM_WINDOW_NAME));
};

const setTrimWindow: CoreHostingHandler = async (call, args) => {
  const method = 'setTrimWindow';
  const [trackId, window] = args;
  const { track, sceneId } = ownedNow(call, trackId);
  let value: PluginTrimWindow | null = null;
  if (window !== null) {
    value = parseTrimWindow(window);
    if (!value) throw new PluginError('VALIDATION_ERROR', `${method}: start_sample must be a non-negative integer and duration_samples a positive integer`);
  }
  await kit.hostingWrite(call, method, args, async (): Promise<void> => {
    await writeTrackData(call, method, sceneId, track.id, TRIM_WINDOW_NAME, value);
  });
};

// ---------------------------------------------------------------------------------------------------------------
// The trim commit and the replace: ONE batch each
// ---------------------------------------------------------------------------------------------------------------

function clipValue(raw: CoreRawAudio, start: number, offset: number, length: number, gainDb: number, cues: PluginCuePoints | null): Record<string, unknown> {
  return {
    id: randomUUID(),
    source: raw.source,
    rate: raw.rate,
    startFrames: start,
    offsetFrames: offset,
    lengthFrames: length,
    gainDb,
    ...(cues ? { meta: { [CUE_POINTS_KEY]: cues } } : {}),
  };
}

/** The track's clips out (last first, C++'s clear order) and `clip` in at index 0, as ONE batch. */
async function swapClips(call: CoreHostingCall, method: string, track: CoreTrack, clip: Record<string, unknown>): Promise<void> {
  const now = findCoreTrack(kit.docOrThrow().project, track.id)?.track ?? track;
  const intents: CoreIntent[] = [
    ...[...now.audioClips].reverse().map((c) => ({ command: 'audioClip.remove', params: { clipId: c.id } })),
    { command: 'audioClip.insert', params: { trackId: track.id, index: 0, clip } },
  ];
  const r = await submitCoreIntents(intents);
  if (!r.ok) {
    if (kit.maybeApplied(r)) await kit.resyncStore();
    throw kit.coreFailure(`${method}: nothing was changed`, r);
  }
  if (!r.data.caughtUp) await kit.resyncStore();
}

/** The cue points as clip meta, or null when they do not fit it (the trim still lands; the log says why). */
function cuesThatFit(call: CoreHostingCall, method: string, cues: PluginCuePoints | null): PluginCuePoints | null {
  if (!cues) return null;
  const probe = metaPatchIntent({ kind: 'audioClip', id: '00000000-0000-4000-8000-000000000000' }, { [CUE_POINTS_KEY]: cues });
  if (probe.ok) return cues;
  console.warn(`[CoreClipEdit:${call.pluginId}] ${method}: the trimmed cue points (${cues.beats.length} beats) do not fit the clip meta (${probe.error}); the clip carries none`);
  return null;
}

const commitTrimWindow: CoreHostingHandler = async (call, args) => {
  const method = 'commitTrimWindow';
  const [trackId, startSample, durationSamples] = args;
  const { track, sceneId } = ownedNow(call, trackId);
  if (typeof startSample !== 'number' || !Number.isInteger(startSample) || startSample < 0) {
    throw new PluginError('VALIDATION_ERROR', `${method}: startSample must be a non-negative integer, got ${String(startSample)}`);
  }
  if (typeof durationSamples !== 'number' || !Number.isInteger(durationSamples) || durationSamples <= 0) {
    throw new PluginError('VALIDATION_ERROR', `${method}: durationSamples must be a positive integer, got ${String(durationSamples)}`);
  }
  const found = await rawAudioOf(call, sceneId, track.id);
  if (!found) throw new PluginError('VALIDATION_ERROR', `${method}: no raw audio file is recorded for this track (only stems/loops/texture audio tracks carry one)`);
  let legacy: string | null = null;
  if ('legacyPath' in found) {
    legacy = await resolvedExisting(found.legacyPath);
    if (!legacy) throw new PluginError('FILE_NOT_FOUND', `${method}: raw audio file missing: ${found.legacyPath}`);
  }
  const rawCues = parseCues(await readTrackData(call, sceneId, track.id, RAW_CUE_POINTS_NAME));
  const { shiftCuesForTrim } = await import('./audio-clip-edit-service');
  const trimmed = shiftCuesForTrim(rawCues, startSample, durationSamples);
  return kit.hostingWrite(call, method, args, async (): Promise<{ filePath: string; cuePoints: PluginCuePoints | null }> => {
    const pastEnd = (frames: number): void => {
      if (startSample + durationSamples > frames) {
        throw new PluginError('VALIDATION_ERROR', `${method}: the window [${startSample}, ${startSample + durationSamples}) ends past the raw file's ${frames} frames`, { reason: 'TRIM_PAST_END', frames });
      }
    };
    let raw: CoreRawAudio;
    if ('raw' in found) {
      raw = found.raw;
      pastEnd(raw.frames);
    } else {
      // A migrated project's raw path: the file goes into the package now, and the track keeps the blob. S-637 NIT 1:
      // the window is checked against the import's frames BEFORE raw_audio is written (a refused trim records nothing).
      raw = await importAudio(call, method, legacy as string);
      pastEnd(raw.frames);
      await writeTrackData(call, method, sceneId, track.id, RAW_AUDIO_NAME, raw);
    }
    const cues = cuesThatFit(call, method, trimmed);
    const gainDb = clipOf(findCoreTrack(kit.docOrThrow().project, track.id)?.track ?? track)?.gainDb ?? 0;
    await swapClips(call, method, track, clipValue(raw, 0, startSample, durationSamples, gainDb, cues));
    await writeTrackData(call, method, sceneId, track.id, TRIM_WINDOW_NAME, { start_sample: startSample, duration_samples: durationSamples });
    console.log(`[CoreClipEdit:${call.pluginId}] ${method}: ${track.id} plays [${startSample}, +${durationSamples}) of ${raw.source} (no file written)`);
    return { filePath: corePackageBlobPath(raw.source) ?? raw.source, cuePoints: cues };
  });
};

/**
 * replaceTrackAudio: an audio track's clips are replaced by the file (ONE batch); a MIDI track becomes an audio track
 * (the legacy conversion, MIDI lost): a new track takes its place (name, panel, bus, mix, role kept) with the clip, and
 * the old one goes, in ONE batch. The caller's track id is stale after a conversion, as on the legacy engine
 * (`getPluginTracks()` names the new one).
 */
const replaceTrackAudio: CoreHostingHandler = async (call, args) => {
  const method = 'replaceTrackAudio';
  const [trackId, audioPath] = args;
  const { track, sceneId } = ownedNow(call, trackId);
  const resolved = typeof audioPath === 'string' && audioPath.length > 0 ? await resolvedExisting(audioPath) : null;
  if (!resolved) throw new PluginError('FILE_NOT_FOUND', `${method}: audio file does not exist: ${String(audioPath)}`);
  await kit.hostingWrite(call, method, args, async (): Promise<void> => {
    const raw = await importAudio(call, method, resolved);
    const clip = clipValue(raw, 0, 0, raw.frames, 0, null);
    const now = findCoreTrack(kit.docOrThrow().project, track.id)?.track ?? track;
    if (now.audioClips.length > 0) {
      await swapClips(call, method, now, clip);
      return;
    }
    const scene = findCoreScene(kit.docOrThrow().project, sceneId)?.scene;
    const index = scene ? Math.max(0, scene.tracks.findIndex((t) => t.id === now.id)) : 0;
    const id = randomUUID();
    const r = await submitCoreIntents([
      {
        command: 'track.insert',
        params: {
          sceneId,
          index,
          track: {
            id,
            name: now.name,
            role: now.role,
            kind: 'midi',
            busId: now.busId,
            levelDb: now.levelDb,
            pan: now.pan,
            muted: now.muted,
            soloed: now.soloed,
            chain: [],
            audioClips: [],
            meta: Object.fromEntries(Object.entries(now.meta).filter(([k]) => k === META_REGISTRY.track.owner || k === META_REGISTRY.track.role || k === META_REGISTRY.track.layerFamily || k === META_REGISTRY.track.color)),
          },
          clip: { notes: [] },
        },
      },
      { command: 'audioClip.insert', params: { trackId: id, index: 0, clip } },
      { command: 'track.remove', params: { trackId: now.id } },
    ]);
    if (!r.ok) {
      if (kit.maybeApplied(r)) await kit.resyncStore();
      throw kit.coreFailure(`${method}: nothing was changed`, r);
    }
    if (!r.data.caughtUp) await kit.resyncStore();
    console.log(`[CoreClipEdit:${call.pluginId}] ${method}: MIDI track ${now.id} became audio track ${id} (${path.basename(resolved)})`);
  });
};

// ---------------------------------------------------------------------------------------------------------------
// The tools' read (track_audio_cues)
// ---------------------------------------------------------------------------------------------------------------

/** The legacy readClipEditState on a core track (any panel's: the tool reads as the owning panel). */
export interface CoreClipEditState {
  rawAudioFilePath: string | null;
  audioFilePath: string | null;
  offsetSamples: number;
  cuePoints: PluginCuePoints | null;
  rawCuePoints: PluginCuePoints | null;
  trimWindow: PluginTrimWindow | null;
}

export async function coreClipEditState(call: CoreHostingCall, trackId: string): Promise<CoreClipEditState> {
  const { track, sceneId } = ownedNow(call, trackId);
  const clip = clipOf(track);
  const r = await rawAudioOf(call, sceneId, track.id);
  return {
    rawAudioFilePath: !r ? null : 'raw' in r ? corePackageBlobPath(r.raw.source) : r.legacyPath,
    audioFilePath: clip ? corePackageBlobPath(clip.source) : null,
    offsetSamples: await readOffset(call, track.id),
    cuePoints: parseCues(clip?.meta?.[CUE_POINTS_KEY]),
    rawCuePoints: parseCues(await readTrackData(call, sceneId, track.id, RAW_CUE_POINTS_NAME)),
    trimWindow: parseTrimWindow(await readTrackData(call, sceneId, track.id, TRIM_WINDOW_NAME)),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The table
// ---------------------------------------------------------------------------------------------------------------

/** A clip edit of a frozen track acts on the live clip: the freeze (the stem) leaves first, in the same step. */
const lifting = (method: string, label: string, h: CoreHostingHandler): CoreHostingHandler => liftingFreeze(method, label, h, { liftFirst: true });

export const CORE_AUDIO_CLIP_HANDLERS: Readonly<Record<string, CoreHostingHandler>> = {
  getAudioOffsetSamples,
  setAudioOffsetSamples: lifting('setAudioOffsetSamples', 'move the audio clip', setAudioOffsetSamples),
  getCuePoints,
  setCuePoints: lifting('setCuePoints', 'set the cue points', setCuePoints),
  getRawCuePoints,
  setRawCuePoints,
  getTrimWindow,
  setTrimWindow,
  commitTrimWindow: lifting('commitTrimWindow', 'trim the audio clip', commitTrimWindow),
  getRawAudioFilePath,
  setRawAudioFilePath,
  replaceTrackAudio: lifting('replaceTrackAudio', "replace the track's audio", replaceTrackAudio),
};

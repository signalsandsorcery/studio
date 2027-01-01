import {
  assertCoreOperationCurrent, captureCoreOperationGuard, currentCoreOperationGuard,
  composeCoreOperationGuards, coreOperationSessionKey, runInCoreOperationGuard,
} from './core-operation-guard';
import * as path from 'path';
import { retryOnBusy } from '../../shared/retry-fs';
import { pathToFileUrl } from '../../shared/file-url';
import { insideStudioRefusal } from './studio-folder';
import { sanitizeFileBaseName } from '../../shared/utils/sanitize-text';
/**
 * S-638 (D-499 "Signals & Sorcery must be able to operate 100% headless for 100% of functionality"): bounces, exports
 * and previews on a project of the engine core. The tools (`tools/core/core-export-handlers.ts`) and the panel host
 * (`exportTrackAudio`, `exportTracksAsMidiBundle`) call this module when a core project is open; a legacy-engine project
 * never reaches it (D-418).
 *
 * Every render is the core's `scene.renderOnly` (sas-engine-core render.rs: C++'s params, checks and reply, the same WAV
 * writer: 24-bit PCM stereo by default, the same file name scheme), with the SAME recipe as the legacy path:
 *   - a scene export (`export_audio`) = `export-audio.ts`'s options: the device rate, the tempo, the scene's bars, the
 *     plugin warm-up flags, the C++ defaults otherwise (RMS-normalised to -14 dB with the -0.3 dB limiter);
 *   - a track bounce (`export_track_audio`, the host's `exportTrackAudio`) = `track-bounce.ts`'s: only that track, as
 *     heard (no normalise, no limiter, no end allowance), under the render lock (`track-bounce-export`);
 *   - a preview (`sas_render_preview`, `sas_audition`) = `audio-preview-service.ts`'s: the device rate, tempo, bars.
 * Two differences, both on purpose:
 *   - the scene's METER always rides the request (the legacy-engine scene export left it out, so a 3/4 scene rendered as
 *     4/4 bars there); the file's length is the scene's length;
 *   - the tempo is the DOCUMENT's (`project.tempo`), not `transport.getBPM`.
 *
 * The sample rate. C++ honoured `options.sampleRate`; the core renders at its playback rate (render.rs
 * `play.sample_rate()`), which is the device's, and ignores the option. The app asks for the device rate either way
 * (`getEngineSampleRate`), so the two agree on a running app; every reply reports the rate READ FROM THE FILE's header
 * and, when it differs from the one asked for, says so (`sampleRateNote`). Nothing is resampled.
 *
 * MIDI bundles are app-side: the notes come from the document (`getClips`, 48,000 ticks per quarter), written by the
 * panel export's own SMF writer at the document's tempo and the scene's meter, zipped like the legacy path.
 *
 * Nothing here reads or writes the music database, or any file of the open package (the core owns it).
 */

import { createHash } from 'crypto';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import type { BridgeResult } from '../../audio-engine/bridge-interface';
import type { PerformanceDeckRenderOptions, PerformanceDeckRenderResult } from '../../audio-engine/engine-client';
import type { RenderLockKind } from './transition-render-lock';
import { activeCoreDocument, peekCoreDocumentStore } from './core-document-runtime';
import { TICKS_PER_QUARTER, findCoreScene, findCoreTrack, type CoreDocument, type CoreScene, type CoreTrack } from './core-document';
import { coreTrackRole } from './core-meta';
import { coreAltGroupsForScene } from './core-alt-groups';
import { isRetryableRenderRefusal } from '../../audio-engine/render-sandbox-silenced';
import { waitForQuietPeriod } from '../../audio-engine/plugin-quiet-period';
import { getCurrentCoreProject } from './core-project-state';
import { parseRenderPluginNotices, renderNoticeWarnings, renderPluginWarnings, type CoreRenderPluginNotice, type RenderPurpose } from './core-playback-notices';

// ---------------------------------------------------------------------------------------------------------------
// Declared differences from the legacy path (pinned by name: core-export-handlers.s638.test.ts)
// ---------------------------------------------------------------------------------------------------------------

/** What a core project's bounce/export/preview does differently from a legacy-engine project's, on purpose. */
export const CORE_EXPORT_DECLARED_DIFFERENCES: Readonly<Record<string, string>> = {
  'export-meter-always-sent':
    "every render sends the scene's meter; the C++ export_audio sent none, so a non-4/4 scene's export rendered in 4/4 bars (a 3/4 scene of 8 bars came out as 8 bars of 4/4)",
  'export-tempo-from-document': "the tempo is the document's (project.tempo), not transport.getBPM",
  'export-rate-is-playback-rate':
    'the core renders at its playback rate and ignores options.sampleRate (C++ honoured it); the reply names the rate read from the file and says so when it is not the one asked for (nothing is resampled)',
  'volume-lane-persists':
    "setTrackVolumeAutomation is a document write (one undo step, saved with the project); on the older desktop engine the lane was session state the panel re-applied on reopen",
};

// ---------------------------------------------------------------------------------------------------------------
// The seams
// ---------------------------------------------------------------------------------------------------------------

export interface CoreExportEngine {
  sceneRenderOnly(sceneId: string, options?: PerformanceDeckRenderOptions): Promise<BridgeResult<PerformanceDeckRenderResult>>;
}

export interface CoreExportDeps {
  engine(): Promise<CoreExportEngine>;
  /** The device rate the render is asked for (`getEngineSampleRate`). */
  sampleRate(): Promise<number>;
  /** The app's render lock around a bounce (deck starts refused meanwhile). */
  withRenderLock<T>(kind: RenderLockKind, fn: () => Promise<T>): Promise<T>;
  /** Wait this many milliseconds (before an export renders once more). */
  pause(ms: number): Promise<void>;
}

/** A bounce holds the lock at most this long (track-bounce.ts). */
const BOUNCE_LOCK_TIMEOUT_MS = 120_000;

async function defaultEngine(): Promise<CoreExportEngine> {
  const { getSharedEngine } = await import('../../audio-engine/engine-client');
  return getSharedEngine();
}

async function defaultSampleRate(): Promise<number> {
  const { getEngineSampleRate } = await import('./engine-sample-rate');
  return getEngineSampleRate();
}

async function defaultWithRenderLock<T>(kind: RenderLockKind, fn: () => Promise<T>): Promise<T> {
  const { getTransitionRenderLock } = await import('./transition-render-lock');
  let lock: ReturnType<typeof getTransitionRenderLock> | null = null;
  try {
    lock = getTransitionRenderLock();
  } catch {
    lock = null; // not configured (a test, a headless start): render without the app's lock
  }
  return lock ? lock.withLock(() => fn(), { kind, timeoutMs: BOUNCE_LOCK_TIMEOUT_MS }) : fn();
}

const DEFAULT_DEPS: CoreExportDeps = { engine: defaultEngine, sampleRate: defaultSampleRate, withRenderLock: defaultWithRenderLock, pause: (ms) => new Promise((r) => setTimeout(r, ms)) };
let deps: CoreExportDeps = DEFAULT_DEPS;

/** Test seam: replace some dependencies (null: the defaults). */
export function _setCoreExportDepsForTests(next: Partial<CoreExportDeps> | null): void {
  deps = next ? { ...DEFAULT_DEPS, ...next } : DEFAULT_DEPS;
  previewMemo.clear();
}

/** A typed failure: `code` maps onto the tools' remediations. */
export class CoreExportError extends Error {
  constructor(
    public readonly code: 'no_project' | 'scene_not_found' | 'track_not_found' | 'empty_scene' | 'render_failed' | 'no_midi',
    message: string,
    /** A plug-in was not ready, or dropped out: the same render can succeed a moment later. */
    public readonly pluginNotReady = false
  ) {
    super(message);
    this.name = 'CoreExportError';
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------------------------------------------

function docOrThrow(): CoreDocument {
  const a = activeCoreDocument();
  if (!a) throw new CoreExportError('no_project', 'The project document is not loaded yet.');
  return a.doc;
}

/** The scene by id, else loop-a's active one, else the first scene; null when the document holds none. */
export function coreExportScene(doc: CoreDocument, sceneId: string | null | undefined): CoreScene | null {
  if (sceneId) return findCoreScene(doc.project, sceneId)?.scene ?? null;
  const active = doc.session.decks?.['loop-a']?.activeSceneId ?? null;
  const place = active ? findCoreScene(doc.project, active) : null;
  if (place) return place.scene;
  return doc.project.decks.find((d) => d.id === 'loop-a')?.scenes[0] ?? null;
}

/** Seconds of `bars` bars of `meter` at `bpm`. */
export function barsSeconds(bars: number, meter: { num: number; den: number }, bpm: number): number {
  return (bars * meter.num * (4 / meter.den) * 60) / bpm;
}

/** The format of a WAV file, from its header (RIFF, its chunks to `fmt `). Null when the file is not a WAV it reads. */
export async function readWavFormat(file: string): Promise<{ sampleRate: number; channels: number; bitDepth: number } | null> {
  let fh: fsp.FileHandle | null = null;
  try {
    fh = await fsp.open(file, 'r');
    const buf = Buffer.alloc(4096);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    if (bytesRead < 12 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null;
    let at = 12;
    while (at + 8 <= bytesRead) {
      const id = buf.toString('ascii', at, at + 4);
      const size = buf.readUInt32LE(at + 4);
      if (id === 'fmt ' && at + 8 + 16 <= bytesRead) {
        return { channels: buf.readUInt16LE(at + 10), sampleRate: buf.readUInt32LE(at + 12), bitDepth: buf.readUInt16LE(at + 22) };
      }
      at += 8 + size + (size % 2);
    }
    return null;
  } catch {
    return null;
  } finally {
    await fh?.close().catch((): undefined => undefined);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Renders
// ---------------------------------------------------------------------------------------------------------------

export interface CoreRender {
  /** The core's render cache file (copy it out before relying on it). */
  renderedPath: string;
  durationSeconds: number;
  fileSizeBytes: number;
  peakDb?: number;
  /** The rate in the file's header (the core's playback rate); the requested one when the header could not be read. */
  sampleRate: number;
  requestedSampleRate: number;
  /** Present when the file's rate is not the one asked for (the core renders at its playback rate). */
  sampleRateNote?: string;
  bitDepth?: number;
  bpm: number;
  loopBars: number;
  meter: { num: number; den: number };
  missingSourceFiles?: string[];
  /** S-821: the reply's `pluginNotices` (a plugin bypassed, a built-in passed through, a track's audio not heard). */
  pluginNotices?: CoreRenderPluginNotice[];
  /** S-821: those notices in the words every render path shows (`CODE: words`, never a refusal). */
  renderWarnings?: string[];
}

/** Warnings (`CODE: words`) as one text for a person: the words alone. */
export function warningWords(warnings: readonly string[]): string {
  return warnings.map((w) => w.replace(/^[A-Z_]+: /, '')).join(' ');
}

/** S-821: a render reply's `pluginNotices` as `CODE: words` warnings, named from the document. */
export async function coreRenderNoticeWarnings(doc: CoreDocument, notices: readonly CoreRenderPluginNotice[], purpose: RenderPurpose = 'export'): Promise<string[]> {
  if (notices.length === 0) return [];
  const { coreNoticeNames } = await import('./core-notice-names');
  return renderPluginWarnings(notices, coreNoticeNames(doc.project), purpose);
}

async function render(scene: CoreScene, doc: CoreDocument, options: PerformanceDeckRenderOptions, what: string): Promise<CoreRender> {
  const engine = await deps.engine();
  assertCoreOperationCurrent();
  const sampleRate = await deps.sampleRate();
  assertCoreOperationCurrent();
  const r = await engine.sceneRenderOnly(scene.id, { ...options, sampleRate });
  assertCoreOperationCurrent();
  if (!r.ok || !r.data) throw new CoreExportError('render_failed', `Render of ${what} failed: ${r.error ?? 'the new engine did not answer'}`);
  const d = r.data;
  if (d.success === false || !d.outputPath) {
    throw new CoreExportError('render_failed', `Render of ${what} failed: ${d.errorMessage || d.error || 'the new engine reported a failure'}`, isPluginNotReady(d));
  }
  const fmt = await readWavFormat(d.outputPath);
  const actual = fmt?.sampleRate ?? sampleRate;
  const notices = parseRenderPluginNotices(d.pluginNotices);
  // core:notices S-850: a silent render with audio clips is told beside the plugin notices (never a refusal)
  const renderWarnings = [...(await coreRenderNoticeWarnings(doc, notices)), ...renderNoticeWarnings(d.notices)];
  return {
    renderedPath: d.outputPath,
    durationSeconds: typeof d.durationSeconds === 'number' ? d.durationSeconds : 0,
    fileSizeBytes: typeof d.fileSizeBytes === 'number' ? d.fileSizeBytes : 0,
    ...(typeof d.peakDb === 'number' ? { peakDb: d.peakDb } : {}),
    sampleRate: actual,
    requestedSampleRate: sampleRate,
    ...(actual !== sampleRate
      ? { sampleRateNote: `rendered at ${actual} Hz (the new engine renders at its playback rate; ${sampleRate} Hz was asked for and is not resampled)` }
      : {}),
    ...(fmt ? { bitDepth: fmt.bitDepth } : {}),
    bpm: options.bpm ?? doc.project.tempo,
    loopBars: options.loopBars ?? scene.lengthBars,
    meter: { num: scene.meter.num, den: scene.meter.den },
    ...(d.missingSourceFiles && d.missingSourceFiles.length > 0 ? { missingSourceFiles: d.missingSourceFiles } : {}),
    ...(renderWarnings.length > 0 ? { pluginNotices: notices, renderWarnings } : {}),
  };
}

/** The refusals of a render that a plug-in caused and that pass: S-262, S-299, and the core's own "not ready in time". */
function isPluginNotReady(d: PerformanceDeckRenderResult): boolean {
  return isRetryableRenderRefusal(d) || (d.success === false && d.errorCode === 'PLUGINS_NOT_READY' && d.retryable === true);
}

/** The longest an export waits for plug-ins that are still loading, and the shortest pause before it renders again. */
const RETRY_WAIT_MAX_MS = 45_000;
const RETRY_PAUSE_MS = 2_000;

/**
 * S-300: an export someone asked for renders ONCE more when a plug-in was not ready: after the plug-ins had their time
 * to load, and a short pause in any case. `work` runs again from its start, so it renders the project as it is then. A
 * plug-in that fails again is the error the user reads. Every other failure, and a project closed meanwhile, ends it at once.
 */
async function retryOnceWhenPluginsReady<T>(work: () => Promise<T>, onWait?: () => void): Promise<T> {
  const project = coreOperationSessionKey(getCurrentCoreProject());
  try {
    return await work();
  } catch (err: unknown) {
    if (!(err instanceof CoreExportError) || !err.pluginNotReady) throw err;
    console.log(`[coreExport] ${err.message} Waiting for the plug-ins, then rendering once more.`);
    onWait?.();
    await deps.pause(RETRY_PAUSE_MS);
    await waitForQuietPeriod({ maxWaitMs: RETRY_WAIT_MAX_MS, sleep: deps.pause });
    assertCoreOperationCurrent();
    if (coreOperationSessionKey(getCurrentCoreProject()) !== project) throw err;
    return work();
  }
}

/** What an export's progress says while it waits for plug-ins. */
export const WAITING_FOR_PLUGINS = 'A plug-in was not ready. Waiting, then rendering once more…';

function shapeOf(scene: CoreScene, doc: CoreDocument): Pick<PerformanceDeckRenderOptions, 'bpm' | 'loopBars' | 'timeSigNumerator' | 'timeSigDenominator'> {
  return { bpm: doc.project.tempo, loopBars: scene.lengthBars, timeSigNumerator: scene.meter.num, timeSigDenominator: scene.meter.den };
}

/**
 * S-740 (mgmt's Q6 ruling on #73, after S-726): the explicit include-list of a scene export that leaves
 * `exclude` out. A list naming tracks renders them verbatim (law 22; S-726: "the exclusion applies to every track the
 * request did not name"), so the list must name exactly what a whole-scene render bakes, minus `exclude`:
 *   - the tracks not excluded, less every non-bake alternative (`altGroups.getState`'s `bakeExcluded`, the core's own
 *     rule; read only when the scene holds a group of 2+ members);
 *   - plus each bus that keeps a surviving track (v1's `busFolderIdsWithSurvivingLeaf`): a bussed track named without
 *     its bus would render dry (law 22 (a)), and a bus named with none of its tracks would render all of them (b).
 * Excluding a group's bake unit silences the whole group in the export (its other takes rest in every render), as
 * v1's `renderTrackFilterExcluding` does (mgmt LOW 3 on #81; pinned in core-export-handlers.s638).
 * Throws a CoreExportError when nothing is left, or when the groups cannot be read (never an unfiltered export).
 */
export async function exportIncludeList(scene: CoreScene, exclude: ReadonlySet<string>): Promise<string[]> {
  const asked = scene.tracks.filter((t) => !exclude.has(t.id));
  if (asked.length === 0) throw new CoreExportError('empty_scene', 'Nothing to render: excludeTrackIds leaves no track to render');
  let resting = new Set<string>();
  // Race (mgmt LOW 2 on #81): this "a group of 2+" test reads the APP's document, the bake below comes from the core's
  // model; an edit landing between the two (a group formed or split, a take muted) can make them disagree for this one
  // export: a just-formed group read as none sends its every take (verbatim, law 22), a stale bake drops a take that
  // just left the group. Follow-up: re-check the document generation after the read and re-plan on a change.
  if (coreAltGroupsForScene(scene).some((g) => g.members.length >= 2)) {
    const { readCoreAltGroups, coreBakeExcluded } = await import('./core-alt-rotation');
    const r = await readCoreAltGroups(scene.id);
    assertCoreOperationCurrent();
    if (!r.ok) throw new CoreExportError('render_failed', `Render of scene '${scene.name}' failed: its alternatives groups could not be read (${r.error})`);
    resting = coreBakeExcluded(r.state);
  }
  const kept = asked.filter((t) => !resting.has(t.id));
  if (kept.length === 0) {
    throw new CoreExportError('empty_scene', 'Nothing to render: the tracks left are alternatives a render does not bake (their group plays another unit)');
  }
  const buses = scene.buses.filter((b) => kept.some((t) => t.busId === b.id)).map((b) => b.id);
  return [...kept.map((t) => t.id), ...buses];
}

/**
 * `export_audio` on a core project: the whole scene (or every track but `excludeTrackIds`), export-audio.ts's recipe.
 * Throws a CoreExportError (no tracks, every track excluded, the render's refusal).
 */
export async function coreRenderSceneForExport(sceneId: string, excludeTrackIds: readonly string[] = []): Promise<CoreRender & { sceneName: string; levelDb: number }> {
  const doc = docOrThrow();
  const scene = coreExportScene(doc, sceneId);
  if (!scene) throw new CoreExportError('scene_not_found', `Scene not found: ${sceneId}`);
  if (scene.tracks.length === 0) throw new CoreExportError('empty_scene', `Scene '${scene.name}' has no tracks — would produce a silent WAV`);
  const exclude = new Set(excludeTrackIds);
  // S-740: no exclusion sends no list (the core's whole-scene render bakes one unit per group itself)
  const trackIds = exclude.size > 0 ? await exportIncludeList(scene, exclude) : null;
  const r = await render(
    scene,
    doc,
    {
      ...shapeOf(scene, doc),
      restorePluginState: true,
      initDelayMs: 500,
      pumpMessageLoop: true,
      messageLoopMs: 300,
      // an empty include list renders everything: only an exclusion names the tracks
      ...(trackIds ? { trackIds } : {}),
    },
    `scene '${scene.name}'`
  );
  return { ...r, sceneName: scene.name, levelDb: scene.levelDb };
}

const STAGING_PREFIX = '.scene-export-';
/** What a staging folder of ours may hold: the staged file (`render.wav` in earlier versions) and its level pass. */
const STAGED_NAME = /^(export(\.[a-z0-9]+)?|render\.wav)(\.scene-level\.tmp)?$/i;
const STAGING_STALE_MS = 24 * 60 * 60 * 1000;

/**
 * An app that was killed during an export leaves its staging folder beside the target. The next export there takes
 * away those older than a day that hold nothing but a staged file. Anything else stays, and a failure is no matter.
 */
async function sweepStaleStaging(parent: string): Promise<void> {
  const names = await fsp.readdir(parent).catch(() => [] as string[]);
  for (const name of names) {
    if (!name.startsWith(STAGING_PREFIX)) continue;
    const dir = path.join(parent, name);
    try {
      if (!(await fsp.lstat(dir)).isDirectory()) continue;
      const held = await fsp.readdir(dir);
      const files = held.map((f) => path.join(dir, f));
      const facts = await Promise.all([dir, ...files].map((f) => fsp.lstat(f)));
      const fresh = facts.some((f) => Date.now() - f.mtimeMs < STAGING_STALE_MS);
      if (fresh || !held.every((f, i) => STAGED_NAME.test(f) && facts[i + 1].isFile())) continue;
      for (const f of files) await fsp.unlink(f);
      await fsp.rmdir(dir);
    } catch {
      // held open, or gone meanwhile: the next export looks again
    }
  }
}

/**
 * An exported file gets its name only when it is whole: `write` fills a file in a folder of its own beside `target`,
 * then that file takes the name. A full disk, a folder that goes away, a cancel or the end of the app leave an earlier
 * file of that name as it was, and never half a file. On Windows a program that holds the old file for a moment (a virus
 * scanner, a player) is waited for. `beforeCommit` throws to keep the name untouched; nothing runs
 * between it and the rename.
 */
export async function writeExportBeside<T>(target: string, write: (staged: string) => Promise<T>, beforeCommit?: () => void): Promise<T> {
  const inside = insideStudioRefusal(target, 'An export');
  if (inside) throw new Error(inside);
  await sweepStaleStaging(path.dirname(target));
  const dir = await fsp.mkdtemp(path.join(path.dirname(target), STAGING_PREFIX));
  const staged = path.join(dir, `export${path.extname(target)}`);
  try {
    const result = await write(staged);
    try {
      await retryOnBusy(() => {
        beforeCommit?.();
        fs.renameSync(staged, target);
      });
    } catch (err: unknown) {
      throw isHeldOpen(err, target) ? new Error(heldOpenMessage(target)) : err;
    }
    return result;
  } finally {
    await fsp.unlink(staged).catch(() => undefined);
    await fsp.rmdir(dir).catch(() => undefined);
  }
}

/** Whether `err` came from replacing `target` while another program has it open. Only Windows refuses that. */
function isHeldOpen(err: unknown, target: string): boolean {
  if (process.platform !== 'win32' || !/^(EBUSY|EPERM|EACCES)$/.test((err as NodeJS.ErrnoException | null)?.code ?? '')) return false;
  try {
    if (!fs.statSync(target).isFile()) return false;
    // A player lets others read and perhaps write, but not replace. A file that is only protected cannot be opened to write.
    fs.closeSync(fs.openSync(target, 'r+'));
    return true;
  } catch (probe: unknown) {
    return (probe as NodeJS.ErrnoException).code === 'EBUSY';
  }
}

/** What the musician reads when the earlier export stays open in another program. */
export function heldOpenMessage(target: string): string {
  return `${path.basename(target)} is open in another program, so it was not replaced: the earlier file is still there. Close it in that program and export again, or choose another name.`;
}

/** For `writeExportBeside`: the export was told not to replace a file, and one took the name while it rendered. */
export function refuseTakenName(target: string): void {
  if (fs.existsSync(target)) throw new Error(`a file took the name ${target} while the export ran; it was left as it is`);
}

/** S-658: where `coreExportSceneToFile` stopped after the render (the render itself throws a CoreExportError). */
export class CoreExportFileError extends Error {
  constructor(
    public readonly code: 'write_failed' | 'level_failed',
    message: string,
    public readonly levelDb: number = 0,
    /** What the render named, when the file was written all the same. */
    public readonly renderWarnings?: readonly string[]
  ) {
    super(message);
    this.name = 'CoreExportFileError';
  }
}

/**
 * S-658 (D-499, one implementation): a scene's export to `outputPath` on a core project, as heard: the render
 * (coreRenderSceneForExport), the copy, then the scene's level on top (the render stays level-free), all beside
 * `outputPath` (writeExportBeside). When only the level fails, the file is written without it and `level_failed` thrown.
 * The `export_audio` tool and the Scenes list's Export (`audio:exportScene`) both run this.
 */
export async function coreExportSceneToFile(
  sceneId: string,
  outputPath: string,
  excludeTrackIds: readonly string[] = [],
  onStep?: (percent: number, label: string) => void,
  beforeCommit?: () => void
): Promise<CoreRender & { sceneName: string; levelDb: number; outputBytes: number }> {
  onStep?.(15, 'Rendering scene…');
  const r = await retryOnceWhenPluginsReady(() => coreRenderSceneForExport(sceneId, excludeTrackIds), () => onStep?.(20, WAITING_FOR_PLUGINS));
  onStep?.(85, 'Copying WAV to output path…');
  let levelFailed: CoreExportFileError | null = null;
  try {
    await writeExportBeside(outputPath, async (staged) => {
      await fsp.copyFile(r.renderedPath, staged);
      if (r.levelDb === 0) return;
      onStep?.(95, 'Applying the scene level…');
      try {
        const { applySceneLevelToFile } = await import('./scene-level-service');
        await applySceneLevelToFile(staged, r.levelDb);
      } catch (err: unknown) {
        levelFailed = new CoreExportFileError('level_failed', err instanceof Error ? err.message : String(err), r.levelDb, r.renderWarnings);
      }
    }, beforeCommit);
  } catch (err: unknown) {
    throw new CoreExportFileError('write_failed', err instanceof Error ? err.message : String(err));
  }
  if (levelFailed) throw levelFailed;
  const outputBytes = (await fsp.stat(outputPath)).size;
  return { ...r, outputBytes };
}

/**
 * S-658: `audio:exportScene` (the Scenes list's Export) on a core project, in the legacy reply shape
 * (`{success, filePath, warning?}` / `{success: false, canceled}` / `{success: false, error}`). `choosePath` is the
 * save dialog (null = cancelled); the rest is coreExportSceneToFile, export_audio's path.
 */
export async function coreExportSceneIpc(
  sceneId: string,
  defaultFilename: string | undefined,
  choosePath: (defaultPath: string) => Promise<string | null>
): Promise<{ success: true; filePath: string; warning?: string } | { success: false; canceled: true } | { success: false; error: string }> {
  const { enginesEnded } = await import('./engine-gone');
  const engine = enginesEnded();
  try {
    const cutOff = () => `${enginesEnded() === engine ? 'The project changed' : 'The audio engine stopped'} during the export. Please try again.`;
    const owner = composeCoreOperationGuards(currentCoreOperationGuard(), captureCoreOperationGuard(cutOff));
    owner();
    const safeBase = sanitizeFileBaseName(defaultFilename, 'scene', '_');
    const filePath = await choosePath(`${safeBase}.wav`);
    if (!filePath) return { success: false, canceled: true };
    owner();
    const { isInsideCorePackage } = await import('./core-package-guard');
    owner();
    if (isInsideCorePackage(filePath)) return { success: false, error: 'Choose a destination outside the project package: the package holds the project itself.' };
    let warnings: string[] = [];
    try {
      const done = await runInCoreOperationGuard(owner, () => coreExportSceneToFile(sceneId, filePath, [], undefined, () => {
        owner();
        if (isInsideCorePackage(filePath)) throw new Error('Destination is inside a project package.');
      }));
      warnings = done.renderWarnings ?? [];
    } catch (err: unknown) {
      if (!(err instanceof CoreExportFileError) || err.code !== 'level_failed') throw err;
      warnings = [`Exported without the scene level (${err.levelDb} dB): ${err.message}`, ...(err.renderWarnings ?? [])];
    }
    return { success: true, filePath, ...(warnings.length > 0 ? { warning: warningWords(warnings) } : {}) };
  } catch (err: unknown) {
    // Whatever broke first, a closed socket or the render, the engine's end is why.
    if (enginesEnded() !== engine) return { success: false, error: 'The audio engine stopped during the export. Please try again.' };
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * A single-track bounce on a core project (track-bounce.ts's recipe: its own scene, only it, as heard, under the
 * render lock). `lockHeld`: the caller holds that lock for more than this one track.
 */
export async function coreBounceTrack(trackId: string, { lockHeld = false }: { lockHeld?: boolean } = {}): Promise<CoreRender & { trackName: string; sceneId: string; sceneName: string }> {
  const doc = docOrThrow();
  const place = findCoreTrack(doc.project, trackId);
  if (!place) throw new CoreExportError('track_not_found', `Track not found: ${trackId}`);
  const { scene, track } = place;
  const bounce = (): Promise<CoreRender> =>
    render(
      scene,
      doc,
      {
        ...shapeOf(scene, doc),
        restorePluginState: true,
        initDelayMs: 500,
        pumpMessageLoop: true,
        messageLoopMs: 300,
        trackIds: [track.id],
        normaliseByRMS: false,
        peakLimitEnabled: false,
        endAllowanceSeconds: 0,
      },
      `track '${track.name}'`
    );
  const r = lockHeld ? await bounce() : await deps.withRenderLock('track-bounce-export', bounce);
  return { ...r, trackName: track.name, sceneId: scene.id, sceneName: scene.name };
}

/** A track's bounce for a file someone asked for: once more when a plug-in was not ready. The render lock is free meanwhile. */
export function coreExportTrack(trackId: string, onWait?: () => void): ReturnType<typeof coreBounceTrack> {
  return retryOnceWhenPluginsReady(() => coreBounceTrack(trackId), onWait);
}

// ---------------------------------------------------------------------------------------------------------------
// Previews (sas_render_preview, sas_audition)
// ---------------------------------------------------------------------------------------------------------------

export interface CorePreview {
  url: string;
  path: string;
  durationSeconds: number;
  sampleRate: number;
  contentHash: string;
  summary: string;
  cacheHit: boolean;
  staleness: 'fresh' | 'rendered_now';
  warnings?: string[];
  sceneId: string;
  trackId?: string;
}

/** Renders this session, by what they rendered and the document seq they read (any write moves the seq). */
const previewMemo = new Map<string, { path: string; durationSeconds: number; sampleRate: number; renderWarnings?: string[] }>();

function fileUrl(p: string): string {
  if (p.startsWith('file://')) return p;
  if (process.platform === 'win32') return pathToFileUrl(p);
  return `file://${p.split('/').map(encodeURIComponent).join('/')}`;
}

function previewSummary(doc: CoreDocument, scene: CoreScene, bars: number, bpm: number, track: CoreTrack | null): string {
  const key = scene.key ? `${scene.key.tonic} ${scene.key.mode}` : '';
  if (track) return [`${bars} bars`, `track '${track.name}'`, `(in '${scene.name}')`, key, `~${bpm} BPM`].filter(Boolean).join(', ');
  const names = scene.tracks.map((t) => t.name || coreTrackRole(t) || t.id);
  const roster = names.slice(0, 4).join(' + ') + (names.length > 4 ? ` (+${names.length - 4} more)` : '');
  return [`${bars} bars`, `'${scene.name}'`, key, `~${bpm} BPM`, roster || null].filter(Boolean).join(', ');
}

/**
 * `getOrRender` on a core project: a scene (or one track of its scene) rendered by the core, at audio-preview-service's
 * recipe. A render of the same thing at the same document seq is reused while its file is there (`cacheHit`).
 */
export async function coreGetOrRenderPreview(req: { sceneId?: string; trackId?: string; refresh?: boolean; bpm?: number; bars?: number }): Promise<CorePreview> {
  assertCoreOperationCurrent();
  const doc = docOrThrow();
  let scene: CoreScene | null;
  let track: CoreTrack | null = null;
  if (req.trackId) {
    const place = findCoreTrack(doc.project, req.trackId);
    if (!place) throw new CoreExportError('track_not_found', `Track not found: ${req.trackId}`);
    track = place.track;
    scene = place.scene;
  } else {
    scene = coreExportScene(doc, req.sceneId);
    if (!scene) throw new CoreExportError('scene_not_found', `'${req.sceneId ?? '(active scene)'}' is not a scene of this project`);
  }
  if (scene.tracks.length === 0) throw new CoreExportError('empty_scene', `Scene '${scene.name}' has no tracks to preview`);
  const bpm = typeof req.bpm === 'number' && req.bpm > 0 ? req.bpm : doc.project.tempo;
  const bars = typeof req.bars === 'number' && req.bars > 0 ? req.bars : scene.lengthBars;
  const key = JSON.stringify([scene.id, track?.id ?? null, bpm, bars, doc.seq]);
  const contentHash = `core-${createHash('sha256').update(key).digest('hex').slice(0, 16)}`;
  const summary = previewSummary(doc, scene, bars, bpm, track);
  const memo = req.refresh ? undefined : previewMemo.get(key);
  if (memo && fs.existsSync(memo.path)) {
    // S-821: a reused render keeps what its reply named (a built-in passed through, a track's audio not heard)
    const kept = memo.renderWarnings ?? [];
    return { url: fileUrl(memo.path), path: memo.path, durationSeconds: memo.durationSeconds, sampleRate: memo.sampleRate, contentHash, summary, cacheHit: true, staleness: 'fresh', ...(kept.length > 0 ? { warnings: [...kept] } : {}), sceneId: scene.id, ...(track ? { trackId: track.id } : {}) };
  }
  const r = await render(
    scene,
    doc,
    { bpm, loopBars: bars, timeSigNumerator: scene.meter.num, timeSigDenominator: scene.meter.den, ...(track ? { trackIds: [track.id] } : {}) },
    track ? `track '${track.name}'` : `scene '${scene.name}'`
  );
  assertCoreOperationCurrent();
  previewMemo.set(key, { path: r.renderedPath, durationSeconds: r.durationSeconds, sampleRate: r.sampleRate, ...(r.renderWarnings ? { renderWarnings: r.renderWarnings } : {}) });
  const warnings = [
    ...(r.missingSourceFiles ? [`${r.missingSourceFiles.length} clip(s) skipped — audio file missing on disk: ${r.missingSourceFiles.join(', ')}`] : []),
    ...(r.sampleRateNote ? [r.sampleRateNote] : []),
    ...(r.renderWarnings ?? []),
  ];
  return {
    url: fileUrl(r.renderedPath),
    path: r.renderedPath,
    durationSeconds: r.durationSeconds,
    sampleRate: r.sampleRate,
    contentHash,
    summary,
    cacheHit: false,
    staleness: 'rendered_now',
    ...(warnings.length > 0 ? { warnings } : {}),
    sceneId: scene.id,
    ...(track ? { trackId: track.id } : {}),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// MIDI bundles
// ---------------------------------------------------------------------------------------------------------------

export interface CoreMidiBundleTrack {
  trackName: string;
  clips: Array<{
    startTime: number;
    endTime: number;
    notes: Array<{ pitch: number; startBeat: number; durationBeats: number; velocity: number; channel: number }>;
  }>;
}

/**
 * The tracks' notes from the document, in the panel export's shape (one clip from 0 to the scene's length, beats in
 * quarter notes, channel 0: the core keeps none). A track with no notes is skipped (counted).
 */
export async function coreMidiBundleTracks(tracks: readonly CoreTrack[], scene: CoreScene, bpm: number): Promise<{ tracks: CoreMidiBundleTrack[]; skippedCount: number }> {
  const store = peekCoreDocumentStore();
  if (!store) throw new CoreExportError('no_project', 'The project document is not loaded yet.');
  const ids = tracks.map((t) => t.clipId).filter((id) => typeof id === 'string' && id.length > 0);
  const read = ids.length > 0 ? await store.getClips(ids) : { ok: true as const, data: [] };
  if (!read.ok) throw new CoreExportError('render_failed', `The notes could not be read: ${read.error}`);
  const byClip = new Map(read.data.map((c) => [c.id, c.notes]));
  const endTime = barsSeconds(scene.lengthBars, scene.meter, bpm);
  const out: CoreMidiBundleTrack[] = [];
  let skippedCount = 0;
  for (const t of tracks) {
    const notes = [...(byClip.get(t.clipId) ?? [])].sort((a, b) => a.start - b.start || a.pitch - b.pitch);
    if (notes.length === 0) {
      skippedCount += 1;
      continue;
    }
    out.push({
      trackName: t.name || t.id,
      clips: [
        {
          startTime: 0,
          endTime,
          notes: notes.map((n) => ({ pitch: n.pitch, startBeat: n.start / TICKS_PER_QUARTER, durationBeats: n.dur / TICKS_PER_QUARTER, velocity: n.vel, channel: 0 })),
        },
      ],
    });
  }
  return { tracks: out, skippedCount };
}

/** Write the bundle: one SMF per track (the panel export's writer and file names), zipped at `outputPath`. */
export async function writeMidiBundleZip(outputPath: string, tracks: readonly CoreMidiBundleTrack[], bpm: number, timeSignature: string): Promise<number> {
  const { encodeTrackToSMF, assignUniqueFilenames } = await import('../utils/midi-file-writer');
  const archiver = (await import('archiver')).default;
  const filenames = assignUniqueFilenames(tracks.map((t) => t.trackName));
  await writeExportBeside(outputPath, (staged) => new Promise<void>((resolve, reject) => {
    const output = fs.createWriteStream(staged);
    const archive = archiver('zip', { zlib: { level: 6 } });
    output.on('close', () => resolve());
    output.on('error', (err: Error) => reject(err));
    archive.on('error', (err: Error) => reject(err));
    archive.pipe(output);
    for (let i = 0; i < tracks.length; i++) {
      const smf = encodeTrackToSMF({ trackName: tracks[i].trackName, clips: tracks[i].clips, bpm, timeSignature });
      archive.append(Buffer.from(smf), { name: filenames[i] });
    }
    void archive.finalize();
  }));
  return (await fsp.stat(outputPath)).size;
}

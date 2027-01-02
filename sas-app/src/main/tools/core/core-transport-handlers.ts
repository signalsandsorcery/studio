/**
 * S-522 (D-403 parity first): the agent tools of the arrangement transport, its export, the test tone and the output
 * pair, on a project of the Rust core (sas-engine-core `parity-1` 01e82e6 + `parity-2` 3e6c031). They run INSTEAD of
 * the legacy handlers (which drive the app's arrangement runtime, a music-DB view of the arrangement) when a core
 * project is open; the core plans the project's ONE arrangement from its own document
 * (core-arrangement-transport.ts).
 *
 * What the core does not do yet is said in the result, in the core's own words where it refuses:
 *   - (S-642: the core loops any range, a later start included, and keeps the loop across a reopen, in beats, since
 *     sas-engine-core l2-package f08ef08 (S-632, KI-9 / KI-10 closed); an older core's `UNSUPPORTED` is shown in its
 *     own words);
 *   - a test tone longer than 30 s, or one that `dsl_stop` stops (KI-5: the preview player plays it);
 *   - routing to any output but its one pair (`UNSUPPORTED`), any device read on a real device until T5
 *     (`NOT_AVAILABLE`).
 * The export's mix, panel stems and editable stems render on the core; the master (`sas-audio-tool master` on that mix)
 * and the bundle for Ableton Live (ableton-arrangement-bundle.ts) are made from those files, app-side.
 * There is no arrange mode on the core: the arrangement is cued when it plays (or a loop is set, or
 * `arrangement_start` renders its stems).
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { TransitionRenderLock } from '../../services/transition-render-lock';
import type { OperationResult } from '../../../shared/types/tool-registry.types';
import type { Remediation } from '../../../shared/types/tool-result';
import { makeDomainEvent, type DomainEvent } from '../../../shared/types/domain-events';
import { mkRemediation, engineFailureRemediation } from '../../services/next-steps-engine';
import { startAsyncJob } from '../../services/async-job-helper';
import { startWait } from '../../../audio-engine/engine-busy';
import { startWaitRemediation } from '../lib/play-takeover-remediation';
import { isPlayCancelled, playCancelledRemediation, PLAY_CANCELLED, PLAY_CANCELLED_MESSAGE } from '../../services/play-cancelled';
import { corePackageWriteRefusal } from '../../services/core-package-guard';
import { trialAllowlistActive, trialMakeRenderFolder, trialRemoveRenderFolder, trialRenderFolderRefusal } from '../../services/trial-core-guards';
import { findTrackBySelector } from '../lib/prerequisites';
import type { ArrangementExportMaster, ArrangementExportSummary } from '../../../shared/types/arrangement-editor.types';
import { TAIL_CAP_SECONDS, TAIL_FLOOR_DBFS } from '../../services/arranger/arrangement-export-plan';
import { exportNameFor, keepExportName } from '../../services/arranger/export-name';
import { fadeOutWav, lastAudibleFrame, openWav, toPcm24, truncateWav } from '../../services/arranger/wav-stream';
import { masterMix, resampleFloat, RESAMPLER, type AudioToolCommand, type MasterReport } from '../../services/arranger/audio-tool-master';
import { findCoreTrack, type CoreDocument } from '../../services/core-document';
import { notPlayedWords, type NotPlayedCause } from '../../services/layers-not-played';
import {
  parseMeter,
  stempackRoleOfBus,
  stempackRoleOfLayer,
  stempackTimeline,
  stempackTitleOf,
  type StempackTimelineInput,
} from '../../services/arranger/stempack-export';
import { checkPlayerSong, type PlayerSongReport, type SceneMixes, type SongSoundInput } from '../../services/arranger/player-song-export';
import { renderCanonicalFullSceneWavs, resolveCanonicalMinstrelTimeline, songBalance, withGains, type CanonicalMinstrelTimeline, type SceneGainsMap } from '../../services/arranger/canonical-full-scenes';
import { coreSongTransitions, coreTransitionSong } from './core-song-transitions';
import { writeInThread } from '../../services/arranger/song-files';
import type { ExportAudioFacts } from '../../services/arranger/export-audio-facts';
import { exportJsonOf, isDescribed, readExportSong, type ExportSong } from '../../services/core-arrangement-export-json';
import { pluginScanCache } from '../../services/plugin-scan-cache';
import { namedOutputs, parseExportParams } from '../arrangement-export-tools';
import { clearAway } from '../../services/clear-away';
import { retryOnBusy } from '../../../shared/retry-fs';
import { failedTreatmentWarnings, parseFailedTreatments } from '../../services/core-treatment-notices';
import { arrangementBusFxBanner, renderPluginWarnings, UNRESOLVED_PLUGIN_CODES, type CoreNoticeNames } from '../../services/core-playback-notices';
import { coreNoticeNames } from '../../services/core-notice-names';
import { activeCoreDocument } from '../../services/core-document-runtime';
import { coreDiskSpace, diskSpaceMessage } from '../../../shared/disk-space-message';
import { inOrderHeard, layerPace, readyInTime, waitingPlay, whilePlayWaits } from '../../services/core-arrangement-ahead';
import { isSinging } from '../../../shared/sasplay/scene-pairs';
import type { SongBridges } from '../../../shared/sasplay/player-song';
import { songCuts } from '../../../shared/sasplay/transition-book';
import { defaultStoryboardStore, exportNotes, visualsForExport } from '../../services/visual-pack/export-visuals';
import { coreSceneCatalog, readArrangedSong, readCoreArrangement, sectionEndQn } from '../../services/core-arrangement-doc';
import {
  cancelCoreRender,
  coreArrangementPlay,
  coreArrangementPosition,
  coreArrangementSeek,
  coreSeekRollIn,
  coreArrangementSetHearWithout,
  coreArrangementSetLoop,
  coreArrangementState,
  coreArrangementStop,
  coreArrangementTarget,
  coreSongEndFrames,
  framesPerBeat,
  coreSetOutputDevice,
  coreSetTrackOutput,
  coreStemCounts,
  coreTransportEngine,
  cueCoreArrangement,
  loadedCoreArrangement,
  layersNeedingStems,
  layersNotPlayed,
  layersWithUnreadSettings,
  renderCoreStems,
  runCoreRender,
  runningCoreRenderJobId,
  type CoreArrangementState,
  type CoreArrangementTarget,
  type CoreStemRenderOutcome,
  type CoreTransportResult,
  type CoreLayer,
} from '../../services/core-arrangement-transport';

export type CoreTransportToolHandler = (params: Record<string, unknown>) => Promise<OperationResult>;

type Failure = { ok: false; errorCode: string; error: string; retryable: boolean; details?: unknown };

// ---------------------------------------------------------------------------------------------------------------
// Refusals
// ---------------------------------------------------------------------------------------------------------------

/** What the core's arrangement codes mean for the caller (the legacy tools' categories, S-176/S-333/S-468). */
function remediationFor(code: string, reason: string, retryable: boolean): Remediation {
  switch (code) {
    case 'ARRANGEMENT_EMPTY':
    case 'NO_ARRANGEMENT':
      return mkRemediation('unsupported_value', {
        reason,
        fix: 'Run arrangement_start first (it makes the arrangement and renders its layer stems).',
        cli: 'sas run arrangement_start',
        mcp: { tool: 'arrangement_start', args: {} },
      });
    case 'ARRANGEMENT_AT_END':
      return mkRemediation('unsupported_value', { reason, fix: 'Move the playhead back (arrangement_seek) or loop from the start.' });
    case 'RENDER_IN_PROGRESS':
    case 'ARRANGEMENT_RENDER_LOCKED':
      return mkRemediation('render_in_progress', { reason, retryable: true });
    case 'UNSUPPORTED':
    case 'NOT_AVAILABLE':
    case 'METHOD_NOT_FOUND':
      return mkRemediation('engine_feature_unavailable', { reason, retryable: false });
    case 'INVALID_PARAMS':
    case 'DEVICE_NOT_FOUND':
      return mkRemediation('validation_failed', { reason, retryable: false });
    case 'PROJECT_NOT_LOADED':
      return mkRemediation('no_project_bound', { reason, retryable: true });
    // S-761 (core S-716): a held play cancelled (a change, a Stop, another play, a render lock): never an engine
    // failure, and never an automatic retry (red team F3)
    case PLAY_CANCELLED:
      return playCancelledRemediation(reason);
    default:
      return retryable ? mkRemediation('engine_unreachable', { reason, retryable: true }) : mkRemediation('unknown', { reason });
  }
}

function refuse(action: string, code: string, message: string, retryable = false, extra: Record<string, unknown> = {}): OperationResult {
  return {
    success: false,
    action,
    message,
    error: code,
    remediation: remediationFor(code, message, retryable),
    changes: { coreErrorCode: code, ...extra },
  };
}

/** A core refusal in the core's own words (a KI note appended where one names it). */
function coreRefusal(action: string, f: Failure, note?: string): OperationResult {
  // A play that met a playback handoff, or sounds that are still loading: retry in a moment (not a plugin).
  const wait = startWait(f);
  if (wait) {
    const remediation = startWaitRemediation(wait);
    return { ...refuse(action, f.errorCode, wait.reason, true, { why: wait.why }), remediation };
  }
  // S-761 (core S-716): a held play cancelled: plain words; the core's own message (which names the cause) is kept
  // beside them. The remediation never asks for an automatic retry (red team F3).
  if (isPlayCancelled(f)) return refuse(action, PLAY_CANCELLED, PLAY_CANCELLED_MESSAGE, false, { cancelled: true, coreMessage: f.error });
  return refuse(action, f.errorCode, note ? `${f.error} (${note})` : f.error, f.retryable);
}

function invalid(action: string, message: string): OperationResult {
  return refuse(action, 'INVALID_PARAMS', message);
}

function targetOr(action: string): { ok: true; t: CoreArrangementTarget } | { ok: false; fail: OperationResult } {
  const r = coreArrangementTarget();
  if (r.ok) return { ok: true, t: r.target };
  if (r.absence === 'not-loaded') return { ok: false, fail: refuse(action, 'PROJECT_NOT_LOADED', r.error, true) };
  if (r.absence === 'none') return { ok: false, fail: refuse(action, 'NO_ARRANGEMENT', r.error) };
  return { ok: false, fail: refuse(action, r.absence === 'unreadable' ? 'ENGINE_ERROR' : 'NO_ARRANGEMENT', r.error, r.absence === 'unreadable') };
}

function transportEvent(projectId: string, arrangementId: string | null, action: 'start' | 'play' | 'stop' | 'seek' | 'loop', positionSeconds?: number): DomainEvent[] {
  return [makeDomainEvent('arrangement:transport', { projectId, arrangementId, action, ...(positionSeconds !== undefined ? { positionSeconds } : {}) })];
}

/** The cued state of the project's arrangement: cued now when the core holds another (or none). */
async function cuedState(t: CoreArrangementTarget): Promise<CoreTransportResult<CoreArrangementState>> {
  const s = await coreArrangementState();
  if (!s.ok) return s;
  if (s.data.built && s.data.arrangementId === t.arrangementId) return s;
  return cueCoreArrangement(t.arrangementId);
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function namedNotPlayed(s: CoreArrangementState): Array<{ name: string; cause: NotPlayedCause }> {
  const project = activeCoreDocument()?.doc.project;
  return layersNotPlayed(s).map(({ trackId, cause }) => ({ cause, name: (project && findCoreTrack(project, trackId)?.track.name) ?? trackId }));
}

function silentWarning(s: CoreArrangementState): string[] {
  const c = coreStemCounts(s);
  const out = c.missing > 0 ? [`${c.missing} layer(s) have no stem yet and are silent: arrangement_start renders them.`] : [];
  const never = notPlayedWords(namedNotPlayed(s));
  if (never) out.push(never);
  // S-719 (D-499): the bus effects the arrangement does not play, in the words of the UI's notice.
  const fx = s.busFx.length > 0 ? arrangementBusFxBanner(s.busFx, heldNoticeNames()) : null;
  if (fx) out.push(fx.message);
  out.push(...failedTreatmentWarnings(activeCoreDocument()?.doc ?? null, s.treatmentsFailed));
  return out;
}

/** The open document's names for a warning (null: no document held). */
function heldNoticeNames(): CoreNoticeNames | null {
  const a = activeCoreDocument();
  return a ? coreNoticeNames(a.doc.project) : null;
}

// ---------------------------------------------------------------------------------------------------------------
// arrangement_start: make (KI-7) + render and register the stems (D9)
// ---------------------------------------------------------------------------------------------------------------

export interface CoreStemsReport {
  rendered: number;
  failed: Array<{ trackId: string; sceneId: string; errorCode: string; error: string }>;
  counts: ReturnType<typeof coreStemCounts>;
  planId: string | null;
  /** The arrangement as it was cued last. */
  state: CoreArrangementState;
  /** r3 (red team S-5): cancelled between layers (the export's Cancel); the rest were not rendered. */
  aborted?: boolean;
  /** S-533 (D-425): the plugins this run's layer renders played bypassed (their replies' `pluginNotices`). */
  pluginNotices: CoreStemRenderOutcome['pluginNotices'];
  /** Layers that a Play need not wait for: {@link renderTheRest} renders them while it plays. */
  left: CoreLayer[];
}

/**
 * S-533 (D-425: the render names what it played bypassed): the warnings for a run's plugin notices, named from the
 * document the job started with.
 */
function bypassedWarnings(doc: CoreDocument, notices: CoreStemsReport['pluginNotices']): string[] {
  return notices.length === 0 ? [] : renderPluginWarnings(notices, coreNoticeNames(doc.project));
}

/**
 * Cue the arrangement, render and register every layer the cue reports missing or stale, cue again and count. Held
 * under the app's render lock (`arrangement-prep`): the deck starts are refused meanwhile, and the lock's engine half
 * (`arrangement.setRenderLock`) stops the arrangement while its stems render. They come in the order in which they are
 * heard. Unless `whole`, it ends as soon as a Play waits and the rest will be there in time.
 */
export async function ensureCoreStems(
  t: CoreArrangementTarget,
  report?: (done: number, total: number) => void,
  withLock: <T>(fn: () => Promise<T>) => Promise<T> = defaultLock,
  signal?: AbortSignal,
  whole = true
): Promise<CoreTransportResult<CoreStemsReport>> {
  let cued = await cueCoreArrangement(t.arrangementId);
  if (!cued.ok) return cued;
  // The layers may be rendering already (starting an arrangement does it in the background): wait for that render and
  // look again, so an export or a Play right after it neither fails nor renders them twice.
  while (layersNeedingStems(cued.data).length > 0 && (await otherPrepEnded(signal))) {
    cued = await cueCoreArrangement(t.arrangementId);
    if (!cued.ok) return cued;
  }
  const need: Array<{ sceneId: string; trackId: string }> = layersNeedingStems(cued.data);
  for (const l of layersWithUnreadSettings(t.projectId, cued.data)) {
    if (!need.some((n) => n.sceneId === l.sceneId && n.trackId === l.trackId)) need.push(l);
  }
  let failed: CoreStemsReport['failed'] = [];
  let rendered = 0;
  let aborted = false;
  let left: CoreLayer[] = [];
  let pluginNotices: CoreStemsReport['pluginNotices'] = [];
  if (need.length > 0 && signal?.aborted) aborted = true;
  else if (need.length > 0) {
    const song = await readArrangedSong(cued.data);
    const next = async (rest: readonly CoreLayer[]): Promise<CoreLayer | null> => {
      if (!song) return rest[0] ?? null;
      const play = waitingPlay();
      const ordered = inOrderHeard(rest, song, play?.from ?? 0);
      return !whole && play && readyInTime(ordered, layerPace()) ? null : ordered[0]!.layer;
    };
    const out = await withLock(() => renderCoreStems(need, { projectId: t.projectId, onProgress: report, next, ...(signal ? { signal } : {}) }));
    left = out.left ?? [];
    rendered = out.registered.length;
    failed = out.failed;
    aborted = out.aborted === true;
    pluginNotices = out.pluginNotices;
  }
  const after = need.length > 0 ? await cueCoreArrangement(t.arrangementId) : cued;
  if (!after.ok) return after;
  // The pane's lanes re-ask their waveforms when its stems change: every render that registered a stem says so.
  if (rendered > 0) {
    try {
      const { pushCoreStemsChanged } = await import('../../services/core-arrangement-pane');
      pushCoreStemsChanged(t.projectId, after.data);
    } catch (err: unknown) {
      console.warn(`[CoreTransport] the pane was not told its stems changed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return {
    ok: true,
    data: { rendered, failed, counts: coreStemCounts(after.data), planId: after.data.planId, state: after.data, pluginNotices, left, ...(aborted ? { aborted: true } : {}) },
  };
}

/** Renders what a Play from there has to wait for; `left` is the rest. What was rendering beside the song gives way. */
export async function prepareToPlay(t: CoreArrangementTarget, from: number): Promise<CoreTransportResult<CoreStemsReport>> {
  (await import('../../services/core-arrangement-refresh')).stopRefreshingLayers();
  return whilePlayWaits(from, () => ensureCoreStems(t, undefined, defaultLock, undefined, false));
}

/** True once another run's layer render has ended; false when there is none to wait for (or this run was cancelled). */
async function otherPrepEnded(signal?: AbortSignal): Promise<boolean> {
  const lock = await appRenderLock();
  if (lock?.getActiveKind() !== 'arrangement-prep' || signal?.aborted) return false;
  const cancelled = new Promise<boolean>((resolve) => signal?.addEventListener('abort', () => resolve(false), { once: true }));
  return Promise.race([lock.whenReleased(), cancelled]);
}

/** The app's render lock, or null when none is configured (a test, a headless start): renders then run without it. */
async function appRenderLock(): Promise<TransitionRenderLock | null> {
  const { getTransitionRenderLock } = await import('../../services/transition-render-lock');
  try {
    return getTransitionRenderLock();
  } catch {
    return null;
  }
}

async function defaultLock<T>(fn: () => Promise<T>): Promise<T> {
  const lock = await appRenderLock();
  return lock ? lock.withLock(() => fn(), { kind: 'arrangement-prep', silent: true }) : fn();
}

/** The stem part of `arrangement_start` on the core (after the arrangement exists), as the job's outcome. */
export async function startCoreArrangementStems(
  arrangementId: string,
  created: boolean,
  instanceCount: number,
  reportProgress: (pct: number, message?: string) => void
): Promise<{ ok: true; data: { changes: Record<string, unknown> } } | { ok: false; error: string; remediation?: Remediation }> {
  const tgt = targetOr('arrangement_start');
  if (!tgt.ok) return { ok: false, error: tgt.fail.message, remediation: tgt.fail.remediation };
  reportProgress(5, 'Reading which layer stems are missing or out of date');
  const r = await ensureCoreStems(tgt.t, (done, total) => reportProgress(5 + Math.round((90 * done) / Math.max(1, total)), `Rendering layer stems (${done}/${total})`), defaultLock, undefined, false);
  if (!r.ok) return { ok: false, error: r.error, remediation: remediationFor(r.errorCode, r.error, r.retryable) };
  const { counts } = r.data;
  const warnings = [...r.data.failed.map((f) => `The stem of track ${f.trackId} was not rendered: ${f.error}`), ...bypassedWarnings(tgt.t.doc, r.data.pluginNotices)];
  // Only the plugins the render passed through; what else it named is in the warnings.
  const bypassed = r.data.pluginNotices.filter((n) => UNRESOLVED_PLUGIN_CODES.has(n.code ?? '')).map((n) => ({ sceneId: n.sceneId, trackId: n.trackId, slotId: n.slotId, code: n.code, reason: n.reason }));
  // r2 (red team S-3): every stem it tried failed → the job fails, naming the first error; some → partial.
  if (r.data.failed.length > 0 && r.data.rendered === 0) {
    const first = r.data.failed[0];
    const error = `No layer stem was rendered (${r.data.failed.length} failed); the arrangement would play silent. First: ${first.error} (${first.errorCode})`;
    return { ok: false, error, remediation: remediationFor(first.errorCode, error, first.errorCode === 'VIEW_LAGGING' || first.errorCode === 'ENGINE_BUSY') };
  }
  const partial = r.data.failed.length > 0;
  const end = await coreSongEndFrames(tgt.t, r.data.state);
  reportProgress(100, partial ? `Arrangement partly ready: ${r.data.failed.length} layer stem(s) failed and play silent` : `Arrangement ready: ${counts.fresh}/${counts.total} layer stem(s) up to date${r.data.left.length > 0 ? '; the rest are rendered while it plays' : ''}`);
  return {
    ok: true,
    data: {
      changes: {
        arrangementId,
        name: 'Arrangement',
        created,
        instanceCount,
        planId: r.data.planId,
        ...(end.ok ? { lengthSeconds: end.data / Math.max(1, r.data.state.sampleRate) } : {}),
        stems: { total: counts.total, fresh: counts.fresh, stale: counts.stale, missing: counts.missing, rendering: 0, edgesPending: 0, treatmentsPending: 0, upToDate: counts.upToDate, rendered: r.data.rendered, served: true },
        ...(partial ? { partial: true, failedLayers: r.data.failed.map((f) => ({ sceneId: f.sceneId, trackId: f.trackId, errorCode: f.errorCode, error: f.error })) } : {}),
        ...(bypassed.length > 0 ? { bypassedPlugins: bypassed } : {}),
        warnings,
      },
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------------------------------------------

const play: CoreTransportToolHandler = async (params) => {
  const action = 'arrangement_play';
  const from = params.fromSeconds;
  if (from !== undefined && (typeof from !== 'number' || !Number.isFinite(from) || from < 0)) return invalid(action, 'fromSeconds must be a number ≥ 0.');
  const tgt = targetOr(action);
  if (!tgt.ok) return tgt.fail;
  const { t } = tgt;
  // S-912 r2: an arrangement_start job still rendering the stems holds the render lock the core refuses play under;
  // the play waits for it (an agent calling start then play gets the play, not ARRANGEMENT_RENDER_LOCKED).
  const { arrangingNow, playsFrom, renderLeft, waitForArrangementPrep, without } = await import('../../services/core-arrangement-ipc');
  const begins = await playsFrom(from);
  await whilePlayWaits(begins, () => waitForArrangementPrep(null));
  // As the page's Play: what changed since the layers were rendered is heard, from the first bar on.
  const now = await coreArrangementState();
  const made = now.ok && !now.data.playing && !now.data.renderLock.held ? await prepareToPlay(t, begins) : null;
  const left = made?.ok ? made.data.left : [];
  const r = await coreArrangementPlay(t.arrangementId, typeof from === 'number' ? from : undefined);
  if (r.ok) await arrangingNow(t.projectId);
  await renderLeft(left);
  if (!r.ok) return coreRefusal(action, r);
  const s = await coreArrangementState();
  const warnings = s.ok ? silentWarning(without(s.data, left)) : [];
  return {
    success: true,
    action,
    message: `The arrangement is playing.${warnings.length > 0 ? ` ${warnings[0]}` : ''}`,
    events: transportEvent(t.projectId, t.arrangementId, 'play'),
    changes: {
      playing: true,
      alreadyPlaying: false,
      arrangementId: t.arrangementId,
      planId: s.ok ? s.data.planId : null,
      positionSeconds: r.data.positionSeconds,
      ...(warnings.length > 0 ? { warnings } : {}),
    },
    nextSteps: [{ description: 'Stop the arrangement', cli: 'sas run arrangement_stop', mcp: { tool: 'arrangement_stop', args: {} }, priority: 'secondary' }],
  };
};

const stop: CoreTransportToolHandler = async (params) => {
  const action = 'arrangement_stop';
  const leave = params.leaveArrangeMode === true;
  const r = await coreArrangementStop(params.returnToStart === true);
  if (!r.ok) return coreRefusal(action, r);
  if (leave) (await import('../../services/core-arrangement-pane')).setArranging(null);
  const t = coreArrangementTarget();
  return {
    success: true,
    action,
    message: leave ? 'Stopped. Back to composing.' : 'Stopped.',
    events: transportEvent(t.ok ? t.target.projectId : '', t.ok ? t.target.arrangementId : null, 'stop'),
    changes: { playing: false, leftArrangeMode: leave, positionSeconds: r.data.positionSeconds },
  };
};

/**
 * S-593: "Hear without" (the arranger's scene-levels checkbox, `arrangement:setSceneGainsBypassed`): the core's
 * session switch `arrangement.setHearWithout`. The arrangement plays without its scene gains and scene levels while
 * on; the document, the scene levels and every render keep them. Not undoable and not persisted (the core resets it
 * with the session), like the retired engine's in-memory switch.
 */
const setHearWithout: CoreTransportToolHandler = async (params) => {
  const action = 'arrangement_set_hear_without';
  if (typeof params.on !== 'boolean') return invalid(action, `on must be true or false — got ${String(params.on)}.`);
  const r = await coreArrangementSetHearWithout(params.on);
  if (!r.ok) return coreRefusal(action, r);
  const on = r.data.hearWithout;
  return {
    success: true,
    action,
    message: on ? 'The arrangement plays without its scene levels (Hear without).' : 'The arrangement plays with its scene levels again.',
    changes: { hearWithout: on },
  };
};

const status: CoreTransportToolHandler = async () => {
  const action = 'arrangement_status';
  const tgt = coreArrangementTarget();
  const s = await coreArrangementState();
  if (!s.ok) return coreRefusal(action, s);
  const mine = tgt.ok && s.data.built && s.data.arrangementId === tgt.target.arrangementId;
  const pos = mine ? await coreArrangementPosition() : null;
  const end = mine && tgt.ok ? await coreSongEndFrames(tgt.target, s.data) : null;
  const c = coreStemCounts(s.data);
  const warnings: string[] = [];
  if (!tgt.ok) warnings.push(tgt.error);
  else if (!mine) warnings.push('The arrangement is not cued yet: arrangement_play (or arrangement_start) cues it; its stems are read then.');
  else warnings.push(...silentWarning(s.data));
  return {
    success: true,
    action,
    message: mine ? (s.data.playing ? 'The arrangement is playing.' : 'The arrangement is cued and stopped.') : 'The arrangement is not cued.',
    changes: {
      arrangeMode: mine,
      arrangement: tgt.ok ? { arrangementId: tgt.target.arrangementId, name: 'Arrangement', instanceCount: null, planId: mine ? s.data.planId : null } : null,
      stems: mine
        ? { total: c.total, fresh: c.fresh, stale: c.stale, missing: c.missing, rendering: 0, edgesPending: 0, treatmentsPending: 0, upToDate: c.upToDate }
        : { total: 0, fresh: 0, stale: 0, missing: 0, rendering: 0, edgesPending: 0, treatmentsPending: 0, upToDate: false },
      owner: s.data.owner,
      playing: mine && s.data.playing,
      playPending: false,
      renderLock: s.data.renderLock,
      position:
        pos && pos.ok
          ? { seconds: round3(pos.data.positionSeconds), lengthSeconds: end?.ok ? round3(end.data / Math.max(1, s.data.sampleRate)) : null, bar: pos.data.bar, beat: pos.data.beat, instanceId: pos.data.instanceId, instanceLabel: null }
          : null,
      pendingRebuild: [],
      newLayers: [],
      warnings,
    },
  };
};

const seek: CoreTransportToolHandler = async (params) => {
  const action = 'arrangement_seek';
  const seconds = params.seconds;
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return invalid(action, 'seconds must be a number ≥ 0.');
  const tgt = targetOr(action);
  if (!tgt.ok) return tgt.fail;
  const cued = await cuedState(tgt.t);
  if (!cued.ok) return coreRefusal(action, cued);
  const r = await coreArrangementSeek(seconds, { rollIn: coreSeekRollIn(cued.data) });
  if (!r.ok) return coreRefusal(action, r);
  return {
    success: true,
    action,
    message: `The playhead is at ${round3(r.data.positionSeconds)} s.`,
    events: transportEvent(tgt.t.projectId, tgt.t.arrangementId, 'seek', r.data.positionSeconds),
    changes: { positionSeconds: r.data.positionSeconds },
  };
};

// ---------------------------------------------------------------------------------------------------------------
// Loops (frames on the wire, beats in the tools)
// ---------------------------------------------------------------------------------------------------------------

/** `songEnd`: the frame where the song ends (null: it could not be read). */
function loopView(doc: CoreDocument, s: CoreArrangementState, songEnd: number | null): Record<string, unknown> {
  const fpb = framesPerBeat(doc, s);
  const totalBeats = songEnd === null ? null : round3(songEnd / fpb);
  const l = s.loopRange;
  return {
    loop: l ? { startBeat: round3(l.startFrame / fpb), endBeat: round3(l.endFrame / fpb), enabled: true } : null,
    looping: l !== null,
    wholeArrangement: l !== null && l.startFrame === 0 && l.endFrame === songEnd,
    totalBeats,
  };
}

const getLoop: CoreTransportToolHandler = async () => {
  const action = 'arrangement_get_loop';
  const tgt = targetOr(action);
  if (!tgt.ok) return tgt.fail;
  const s = await cuedState(tgt.t);
  if (!s.ok) return coreRefusal(action, s);
  const end = await coreSongEndFrames(tgt.t, s.data);
  if (!end.ok) return coreRefusal(action, end);
  const v = loopView(tgt.t.doc, s.data, end.data);
  return { success: true, action, message: v.looping ? 'The arrangement loops.' : 'No loop is set.', changes: { ...v } };
};

async function applyLoop(action: string, t: CoreArrangementTarget, startBeat: number | null, endBeat: number | null, extra: Record<string, unknown> = {}): Promise<OperationResult> {
  const s = await cuedState(t);
  if (!s.ok) return coreRefusal(action, s);
  const fpb = framesPerBeat(t.doc, s.data);
  const end = await coreSongEndFrames(t, s.data);
  // Looping can always be switched off, also when the song's end cannot be read.
  if (!end.ok && startBeat !== null) return coreRefusal(action, end);
  const songEnd = end.ok ? end.data : null;
  const range =
    startBeat === null || endBeat === null || songEnd === null
      ? null
      : { startFrame: Math.max(0, Math.round(startBeat * fpb)), endFrame: Math.min(songEnd, Math.round(endBeat * fpb)) };
  if (range && range.endFrame <= range.startFrame) return invalid(action, 'The loop must end after it starts, inside the arrangement.');
  const r = await coreArrangementSetLoop(t.arrangementId, range, fpb);
  if (!r.ok) return coreRefusal(action, r);
  const after = await coreArrangementState();
  const view = after.ok ? loopView(t.doc, after.data, songEnd) : { looping: r.data.looping };
  return {
    success: true,
    action,
    message: r.data.looping ? 'The arrangement loops.' : 'Looping is off.',
    events: transportEvent(t.projectId, t.arrangementId, 'loop'),
    changes: { ...view, ...extra },
  };
}

const setLoop: CoreTransportToolHandler = async (params) => {
  const action = 'arrangement_set_loop';
  const tgt = targetOr(action);
  if (!tgt.ok) return tgt.fail;
  if (params.enabled === false) return applyLoop(action, tgt.t, null, null);
  if (params.whole === true) return applyLoop(action, tgt.t, 0, Number.MAX_SAFE_INTEGER);
  const span = await instanceSpan(action, params);
  if (span && 'fail' in span) return span.fail;
  if (span) return applyLoop(action, tgt.t, span.startBeat, span.endBeat, { instanceId: span.instanceId });
  const a = params.startBeat;
  const b = params.endBeat;
  if (typeof a === 'number' && typeof b === 'number' && Number.isFinite(a) && Number.isFinite(b)) return applyLoop(action, tgt.t, a, b);
  return invalid(action, 'Give startBeat + endBeat, a section (instanceId or index), whole=true, or enabled=false. (The Rust core keeps no loop markers to turn back on.)');
};

/** A section by `instanceId` or `index` (the arrangement's own instances, read from the core). */
async function instanceSpan(
  action: string,
  params: Record<string, unknown>
): Promise<{ instanceId: string; startBeat: number; endBeat: number } | { fail: OperationResult } | null> {
  const byId = typeof params.instanceId === 'string' && params.instanceId !== '' ? params.instanceId : null;
  const byIndex = typeof params.index === 'number' && Number.isInteger(params.index) ? params.index : null;
  if (byId === null && byIndex === null) {
    if (typeof params.instance === 'string' && params.instance !== '') {
      return { fail: invalid(action, 'On a project made with the new engine pick the section by instanceId or index (arrangement_get lists them); names are not resolved here yet.') };
    }
    return null;
  }
  const read = await readCoreArrangement();
  if (!read.ok) return { fail: refuse(action, read.errorCode, read.error) };
  const inst = read.data.summary.instances.find((i) => (byId !== null ? i.instanceId === byId : i.index === byIndex));
  if (!inst) return { fail: invalid(action, `No such section: ${byId ?? `index ${String(byIndex)}`}.`) };
  return { instanceId: inst.instanceId, startBeat: inst.startQn, endBeat: sectionEndQn(inst) };
}

const loopInstance: CoreTransportToolHandler = async (params) => {
  const action = 'arrangement_loop_instance';
  const tgt = targetOr(action);
  if (!tgt.ok) return tgt.fail;
  if (params.clear === true) return applyLoop(action, tgt.t, null, null, { instanceId: null });
  const span = await instanceSpan(action, params);
  if (!span) return invalid(action, 'Name the section (instanceId or index), or clear:true.');
  if ('fail' in span) return span.fail;
  return applyLoop(action, tgt.t, span.startBeat, span.endBeat, { instanceId: span.instanceId });
};

// ---------------------------------------------------------------------------------------------------------------
// Export (Family B): the mix, the panel stems, the editable stems and the master (J10)
// ---------------------------------------------------------------------------------------------------------------

/** How long the end fades when it is still heard at the automatic tail's limit. */
const CAP_FADE_SECONDS = 0.25;

/**
 * S-877 (D-694 / D-698): what a stem package is made from that only the arrangement knows: its sections (instance ids,
 * labels, bars, meters), the pickup and the tempo. A test seam; the default reads the open arrangement from the core.
 */
export interface CoreStempackSource {
  timeline(t: CoreArrangementTarget): Promise<{ ok: true; data: StempackTimelineInput & { title: string } } | { ok: false; error: string }>;
}

const defaultStempackSource: CoreStempackSource = {
  timeline: async (t) => {
    const r = await readCoreArrangement();
    if (!r.ok) return { ok: false, error: r.error };
    if (r.data.arrangementId !== t.arrangementId) return { ok: false, error: 'The open arrangement changed while the export ran.' };
    const { summary } = r.data;
    return {
      ok: true,
      data: {
        title: stempackTitleOf(summary.name, t.doc.project.name),
        bpm: t.doc.project.tempo,
        pickupBars: summary.pickupBars,
        sections: summary.instances.map((i) => ({ instanceId: i.instanceId, label: i.label, lengthBars: i.lengthBars, meter: parseMeter(i.meter), sceneId: i.sceneId })),
      },
    };
  },
};
let stempackSource: CoreStempackSource = defaultStempackSource;

const sceneNames = (t: CoreArrangementTarget): Map<string, string> => new Map(coreSceneCatalog(t.doc.project).scenes.map((x) => [String(x.id), x.name]));

/** The open arrangement's sections and tempo. */
export const coreSongTimeline = (t: CoreArrangementTarget): ReturnType<CoreStempackSource['timeline']> => stempackSource.timeline(t);

/**
 * The canonical full-scene timeline for Minstrel transitions and `.sasplay` export/publish:
 * when a project has linear arrangement fades/masks or repeated sections, each unique scene is represented once at its
 * full canonical bar length so transitions and Minstrel playback hear ALL scene layers playing together.
 */
export async function coreMinstrelSongTimeline(
  t: CoreArrangementTarget,
): Promise<{ ok: true; data: CanonicalMinstrelTimeline<StempackTimelineInput & { title: string }> } | { ok: false; error: string }> {
  const base = await coreSongTimeline(t);
  if (!base.ok) return base;
  const arr = await readCoreArrangement();
  return {
    ok: true,
    data: resolveCanonicalMinstrelTimeline(t, base.data, arr.ok ? arr.data.doc : null),
  };
}

/** Test seam: replace where the stem package reads the arrangement's timeline (null restores the core read). */
export function _setCoreStempackSourceForTests(s: CoreStempackSource | null): void {
  stempackSource = s ?? defaultStempackSource;
}

/** S-877: the project's author for the package's `rights.owner` (`meta['app.author']`; no project carries one yet). */
function projectAuthor(doc: CoreDocument): string | null {
  const a = doc.project.meta['app.author'];
  return typeof a === 'string' && a.trim() !== '' ? a.trim() : null;
}

/**
 * J10: the master's tools, as the legacy export took them (audio-tool-master.ts; S-591C removed that export):
 * `sas-audio-tool master` on the core's mix, resampled first by `convert` when a delivery rate differs. A test seam.
 */
export interface CoreExportMastering {
  tool(): Promise<AudioToolCommand | null>;
  master: typeof masterMix;
  resample: typeof resampleFloat;
}

const defaultMastering: CoreExportMastering = {
  tool: async (): Promise<AudioToolCommand | null> => {
    try {
      const { AudioToolInstallerService } = await import('../../services/audio-tool-installer');
      const binary = AudioToolInstallerService.getBinaryPath();
      return fs.existsSync(binary) ? { command: binary } : null;
    } catch {
      return null; // no install location here (no app paths): no audio tool
    }
  },
  master: masterMix,
  resample: resampleFloat,
};
let mastering: CoreExportMastering = defaultMastering;

/** Test seam: replace the master's tools (null restores the bundled audio tool's). */
export function _setCoreExportMasteringForTests(m: Partial<CoreExportMastering> | null): void {
  mastering = m ? { ...defaultMastering, ...m } : defaultMastering;
}

/** J10: the master as asked (the legacy tool's preset, target, ceiling, bit depth and delivery rate). */
interface CoreMasterSpec {
  targetLufs: number;
  ceilingDbtp: number;
  presetLabel: string;
  bitDepth: 16 | 24 | 32;
  sampleRate: number | null;
}

/** The audio tool's words for the master, in the report's. */
function masterSummary(report: MasterReport, preset: string, resampled: ArrangementExportMaster['resampled']): ArrangementExportMaster {
  const { applied, output, warnings } = report;
  const loudness = (side: MasterReport['input']) => ({ lufsI: side.integratedLufs, lra: side.lra, truePeakDbtp: side.truePeakDbtp, plrDb: side.plrDb });
  return {
    preset, targetLufs: applied.targetLufs, ceilingDbtp: applied.ceilingDbtp,
    input: loudness(report.input),
    output: { ...loudness(output), bitDepth: output.bitDepth, sampleRate: output.sampleRate },
    gainReduction: { peakDb: applied.maxGainReductionDb, meanDb: applied.meanGainReductionDb },
    dither: applied.dither, resampled, warnings,
  };
}

function wantedOutputs(params: Record<string, unknown>): Set<string> {
  const out = new Set<string>(namedOutputs(params.outputs) ?? ['mix', 'master']);
  for (const k of ['stems', 'editableStems', 'ableton', 'stempack'] as const) {
    if (params[k] === true) out.add(k);
    if (params[k] === false) out.delete(k);
  }
  return out;
}

function freeFolder(parent: string, base: string): string {
  let dir = path.join(parent, base);
  for (let n = 2; fs.existsSync(dir); n++) dir = path.join(parent, `${base} (${n})`);
  return dir;
}

/**
 * r3 (red team NIT-2): the export's file names in one folder. The mix's own name is taken first, so a panel or a
 * track labelled "Mix" gets `<name> Mix 2.wav`, never the mix's path. Compared without case (APFS is case-insensitive
 * by default: `Mix.wav` and `mix.wav` are one file).
 */
export function makeExportFileNamer(
  folder: string,
  name: string,
  withMix: boolean,
  safeName: (s: string) => string
): { mixPath: string | null; fileOf: (label: string) => string } {
  const used = new Set<string>();
  const take = (base: string): string => {
    used.add(base.toLowerCase());
    return path.join(folder, `${base}.wav`);
  };
  const mixPath = withMix ? take(safeName(`${name} Mix`)) : null;
  const fileOf = (label: string): string => {
    let base = safeName(`${name} ${label}`);
    for (let n = 2; used.has(base.toLowerCase()); n++) base = safeName(`${name} ${label} ${n}`);
    return take(base);
  };
  return { mixPath, fileOf };
}

/**
 * r3 (red team S-4, S-5): the core export in flight, set SYNCHRONOUSLY when an export is accepted (before any await),
 * so a second export started in the same tick is refused; cleared only by that export's own end. `abort` is the
 * Cancel button's lever for every phase: between the layer stems (no `renderStart` follows) and during the render
 * (the core job is cancelled).
 */
interface CoreExportRun {
  jobId: string | null;
  renderJobId: string | null;
  abort: AbortController;
  /** S-877 F6: what the export is doing now (the cancel reply names it). */
  phase: CoreExportPhase;
}

/**
 * S-877 F6: the export's phases: the layer stems, waiting for the cued stems to load (F1), the render, the master,
 * and the stem package's encode (resample + FLAC) and package (check, hash, manifest) steps.
 */
export type CoreExportPhase = 'stems' | 'loading' | 'render' | 'master' | 'encode' | 'package';

const CANCEL_WORDS: Record<CoreExportPhase, string> = {
  stems: 'the job ends as soon as the current layer stem stops',
  loading: 'the job ends now (it was waiting for the arrangement\'s stems to load; no render had started)',
  render: 'the job ends as soon as the render stops',
  master: 'the job ends as soon as mastering stops',
  encode: 'the job ends as soon as the stem package\'s current file stops encoding',
  package: 'the job ends as soon as the stem package\'s current step stops',
};

/** S-877 F1: how long the export waits for the cued arrangement's stems to load before it refuses. */
export const CORE_EXPORT_PENDING_WAIT_MS = 30_000;

let activeCoreExport: CoreExportRun | null = null;

/** The running core export's job id (the Export dialog re-attaches to it), or null. */
export function runningCoreExportJobId(): string | null {
  return activeCoreExport?.jobId ?? null;
}

/** Test seam: the render poll's period and deadline, and (S-877 F1) the stems-loading wait's bound (null: the defaults). */
let exportTiming: { pollMs?: number; deadlineMs?: number; pendingWaitMs?: number } | null = null;
export function _setCoreExportTimingForTests(t: { pollMs?: number; deadlineMs?: number; pendingWaitMs?: number } | null): void {
  exportTiming = t;
}

const CANCELLED_STEMS = 'CANCELLED: the export was cancelled while the layer stems rendered; nothing was exported (the stems rendered so far are kept).';
const EXPORT_FOLDER_GONE = 'The folder for this export was taken away while it ran, so nothing was exported. Choose another folder and export again.';
const CANCELLED_RENDER = 'CANCELLED: the export was cancelled; nothing was exported.';

const exportTool: CoreTransportToolHandler = async (params) => {
  const action = 'arrangement_export';
  const tgt = targetOr(action);
  if (!tgt.ok) return tgt.fail;
  const { t } = tgt;
  const doing = [...wantedOutputs(params)];
  if (activeCoreExport !== null || runningCoreRenderJobId() !== null) {
    const running = activeCoreExport?.jobId ?? null;
    return refuse(action, 'EXPORT_RUNNING', `An export is already rendering${running ? ` (job ${running})` : ''}; wait for it or cancel it.`, true, running ? { jobId: running } : {});
  }
  // r3 (S-4): taken before the first await; every return below that does not start the job gives it back.
  const run: CoreExportRun = { jobId: null, renderJobId: null, abort: new AbortController(), phase: 'stems' };
  activeCoreExport = run;
  const release = (): void => {
    if (activeCoreExport === run) activeCoreExport = null;
  };
  try {
    if (params.stemBitDepth !== undefined && params.stemBitDepth !== 24 && params.stemBitDepth !== 32) {
      release();
      return invalid(action, 'stemBitDepth must be 24 or 32 (float).');
    }
    // "auto", the default: what rings on after the last bar is rendered and cut where it is silent. Else the song and
    // exactly that much more.
    const autoTail = params.tail === undefined || params.tail === null || params.tail === '' || params.tail === 'auto';
    const tail = autoTail ? NaN : Number(params.tail);
    const tailSeconds = autoTail ? TAIL_CAP_SECONDS : Number.isFinite(tail) && tail >= 0 && tail <= 30 ? tail : 0;
    // S-711 r2 (red team HIGH): a trial run checks the folder BEFORE any filesystem effect (no stems, no folder): only
    // the scratch root of render mode (or a folder its guard made); the default folder (the real ~/Music) is refused.
    const given = typeof params.path === 'string' && params.path !== '' ? params.path : null;
    const trial = trialAllowlistActive();
    if (trial) {
      const why = given === null ? { refused: 'the default export folder is refused in a trial run; pass path = SAS_TRIAL_RENDER_OUT' } : trialRenderFolderRefusal(given);
      if (why === null || 'refused' in why) {
        release();
        return refuse(action, 'TRIAL_METHOD_REFUSED', `The export is refused for this trial run: ${why && 'refused' in why ? why.refused : 'the trial guard is not configured'}`);
      }
    }
    const { defaultExportFolder } = await import('../../services/arranger/arrangement-export-folder');
    const { safeName, stamp, catalogLabels } = await import('../../services/arranger/arrangement-export-plan');
    const parent = given ?? defaultExportFolder();
    if (!path.isAbsolute(parent)) {
      release();
      return invalid(action, 'path must be an absolute folder.');
    }
    // r2 (red team S-1, BLOCKING): never into the open package (realpath-compared), whichever door called: the
    // registry checks the tool's `path` too, the dialog door (`arrangement:export`) reaches only this check.
    const inside = corePackageWriteRefusal(action, { path: parent });
    if (inside) {
      release();
      return inside;
    }
    // J10: the options (the same words for a bad output, preset, target or rate whichever way they come), and the audio
    // tool the master needs, both before anything renders (after the slot is taken, r3 S-4, and after the folder guards).
    let masterSpec: CoreMasterSpec | null = null;
    let tool: AudioToolCommand | null = null;
    const parsed = parseExportParams(params, parent);
    if (!parsed.ok) {
      release();
      return invalid(action, parsed.message);
    }
    if (doing.includes('master')) {
      const { resolveMaster } = await import('../../services/arranger/arrangement-export-plan');
      masterSpec = { ...resolveMaster(parsed.options), bitDepth: parsed.options.masterBitDepth, sampleRate: parsed.options.sampleRate ?? null };
    }
    const wantsSong = doing.includes('sasplay');
    if (masterSpec || wantsSong) {
      tool = await mastering.tool();
      if (!tool) {
        release();
        return refuse(action, 'AUDIO_TOOL_MISSING', `sas-audio-tool is not installed: restart S&S, then export again (or export without the ${masterSpec ? 'master' : 'playable song'}).`);
      }
    }
    const named = typeof params.name === 'string' ? params.name.trim() : '';
    if (named) keepExportName(t.doc.project.id, t.doc.project.name, named);
    const name = safeName(named || exportNameFor(t.doc.project.id, t.doc.project.name));
    const renderStale = params.renderStale !== false;
    const signal = run.abort.signal;

    const started = startAsyncJob<{ success?: false; action?: string; error?: string; changes: Record<string, unknown> }>(
      { toolName: action, metadata: { projectId: t.projectId }, etaSeconds: { min: 5, max: 900 }, blockingDownstream: [], resultLabel: 'export' },
      async (reportProgress) => {
        try {
          // S-877 F6: with a stem package the package phase gets a real share of the bar (render ≤ 60, package 62-99)
          const wantsPack = doing.includes('stempack');
          const wantsAbleton = doing.includes('ableton');
          const P = wantsPack || wantsSong
            ? { stems: [2, 20], render: [20, 60], resample: 60, master: 61, pack: [62, 99] }
            : { stems: [2, 40], render: [45, 95], resample: 96, master: 97, pack: [98, 99] };
          const span = (r: number[], f: number): number => r[0] + Math.round((r[1] - r[0]) * Math.max(0, Math.min(1, f)));
          reportProgress(P.stems[0], 'Checking the layer stems');
          const stems = renderStale
            ? await ensureCoreStems(t, (d, n) => reportProgress(span(P.stems, d / Math.max(1, n)), `Rendering layer stems (${d}/${n})`), defaultLock, signal)
            : null;
          // r3 (S-5): a Cancel during the stems phase ends the job here: no renderStart, no folder.
          if (signal.aborted) return { ok: false, error: CANCELLED_STEMS };
          if (stems && !stems.ok) return { ok: false, error: stems.error, remediation: remediationFor(stems.errorCode, stems.error, stems.retryable) };
          const s = await loadedCoreArrangement(t.arrangementId, signal);
          if (signal.aborted) return { ok: false, error: CANCELLED_STEMS };
          if (!s.ok) return { ok: false, error: s.error, remediation: remediationFor(s.errorCode, s.error, s.retryable) };
          const need = layersNeedingStems(s.data);
          if (!renderStale && need.length > 0) {
            return { ok: false, error: `STEMS_STALE: ${need.length} layer stem(s) are missing or out of date (${need.map((n) => n.trackId).join(', ')}).` };
          }
          // r2 (red team S-2): a layer whose stem failed (or is still missing) would bounce silent: the export fails and
          // names them, as the legacy export does; nothing is written.
          if (need.length > 0) {
            const why = stems && stems.ok ? stems.data.failed.map((f) => `${f.trackId}: ${f.error}`) : [];
            const list = why.length > 0 ? why.join('; ') : need.map((n) => n.trackId).join(', ');
            return {
              ok: false,
              error: `STEMS_FAILED: ${need.length} layer stem(s) could not be rendered, so the export would be missing them (${list}). Fix them, or run arrangement_start, then export again.`,
            };
          }
          const never = notPlayedWords(namedNotPlayed(s.data), 'export');
          if (never) return { ok: false, error: `LAYERS_NOT_PLAYED: ${never} Nothing was exported.` };
          const songEnd = await coreSongEndFrames(t, s.data);
          if (!songEnd.ok) return { ok: false, error: songEnd.error, remediation: remediationFor(songEnd.errorCode, songEnd.error, songEnd.retryable) };
          const songSeconds = songEnd.data / Math.max(1, s.data.sampleRate);
          // S-877: the stem package's timeline is read before anything is written (a failure leaves no folder).
          let packTimeline: (StempackTimelineInput & { title: string }) | null = null;
          let minstrelPlan: CanonicalMinstrelTimeline<StempackTimelineInput & { title: string }> | null = null;
          let transitions: Awaited<ReturnType<typeof coreSongTransitions.bridges>> | null = null;
          let cuts: number[] = [];
          if (wantsPack || wantsSong || wantsAbleton) {
            let what = wantsPack ? 'STEMPACK_FAILED' : wantsSong ? 'SASPLAY_FAILED' : 'ABLETON_FAILED';
            const tl = await stempackSource.timeline(t);
            if (!tl.ok) return { ok: false, error: `${what}: ${tl.error} Nothing was exported.` };
            try {
              // Each refuses what its format cannot carry, before the render.
              if (wantsPack) stempackTimeline(tl.data);
              what = 'SASPLAY_FAILED';
              if (wantsSong) {
                const arrRead = await readCoreArrangement();
                minstrelPlan = resolveCanonicalMinstrelTimeline(t, tl.data, arrRead.ok ? arrRead.data.doc : null);
                const now = coreTransitionSong(t, minstrelPlan.timeline);
                transitions = await coreSongTransitions.bridges(now);
                checkPlayerSong(minstrelPlan.timeline, transitions.bridges);
                cuts = minstrelPlan.fullSceneMode ? [] : songCuts(now.sections, transitions.inSong);
              }
            } catch (err: unknown) {
              return { ok: false, error: `${what}: ${err instanceof Error ? err.message : String(err)} Nothing was exported.` };
            }
            packTimeline = tl.data;
          }
          // export.json tells of the song as it is rendered now. Without it the audio is still good, so the export goes on.
          const startedAt = new Date();
          const notDone: string[] = [];
          const warnings: string[] = [];
          const noJson = (err: unknown): void => {
            notDone.push('export.json');
            warnings.push(`export.json was not written: ${err instanceof Error ? err.message : String(err)}`);
          };
          let described: ExportSong | null = null;
          if (params.score === true || params.scoreNotes === true || doing.some((k) => ['mix', 'master', 'stems', 'editableStems'].includes(k))) {
            try {
              described = await readExportSong(t, { score: parsed.options.score !== false, notes: parsed.options.scoreNotes === true });
            } catch (err: unknown) {
              noJson(err);
            }
          }
          // r2 (S-1): the folder is made only now, re-checked against the package open now.
          const insideNow = corePackageWriteRefusal(action, { path: parent });
          if (insideNow) return { ok: false, error: insideNow.message, remediation: insideNow.remediation };
          if (signal.aborted) return { ok: false, error: CANCELLED_RENDER };
          const labels = catalogLabels(coreSceneCatalog(t.doc.project), 'Arrangement');
          const folder = freeFolder(parent, `${name} ${stamp(new Date())}`);
          let madeReal: string | null = null;
          if (trial) {
            // S-711 r2: re-checked now, made by the guard (one level, never recursive), remembered for renderStart
            try {
              madeReal = trialMakeRenderFolder(folder);
            } catch (err: unknown) {
              return { ok: false, error: `TRIAL_METHOD_REFUSED: ${err instanceof Error ? err.message : String(err)}` };
            }
          } else {
            fs.mkdirSync(folder, { recursive: true });
          }
          // S-844: cleanup must still name the fresh directory this job made, never a replacement/symlink.
          const folderReal = fs.realpathSync(folder);
          const folderIdentity = fs.lstatSync(folderReal);
          const ownsFolder = (): boolean => {
            try {
              const now = fs.lstatSync(folder);
              return now.isDirectory() && !now.isSymbolicLink() && fs.realpathSync(folder) === folderReal &&
                now.dev === folderIdentity.dev && now.ino === folderIdentity.ino;
            } catch { return false; }
          };
          // `transient`: what the stem package and the Ableton hand-off are made from and nobody asked for as files (removed after).
          const outputs: Array<{ path: string; busKeys?: string[]; trackKeys?: string[]; preBus?: true; kind: ArrangementExportSummary['files'][number]['kind']; label: string; transient?: true; sceneId?: string }> = [];
          // J10: the master is made from the mix, so the mix renders whenever a master is asked for (and is removed
          // afterwards when it was not asked for itself), as on the legacy engine.
          // S-877: the stem package is made from the mix (its fallback) and the panel stems (they sum to the mix).
          const names = makeExportFileNamer(folder, name, doing.includes('mix') || masterSpec !== null || wantsPack || wantsSong || wantsAbleton, safeName);
          if (names.mixPath) outputs.push({ path: names.mixPath, kind: 'mix', label: 'Mix' });
          if (doing.includes('stems') || wantsPack || wantsAbleton) {
            const transient = doing.includes('stems') ? {} : { transient: true as const };
            const busKeys = [...new Set(s.data.tracks.map((x) => x.busKey).filter((k): k is string => k !== null))];
            for (const busKey of busKeys) {
              const panel = busKey.slice(busKey.indexOf('|') + 1);
              const label = labels.panelLabel(panel);
              outputs.push({ path: names.fileOf(label), busKeys: [busKey], kind: 'stem', label, ...transient });
            }
            for (const tr of s.data.tracks.filter((x) => x.busKey === null)) {
              const label = labels.trackLabel(tr.trackKey);
              outputs.push({ path: names.fileOf(label), trackKeys: [tr.trackKey], kind: 'stem', label, ...transient });
            }
          }
          // J10: editable stems, the legacy export's: each BUSSED layer alone, before its bus (fader and pan, no bus FX;
          // the core's `preBus`). An unbussed layer's stem already is one, so it gets none beside that stem.
          const wantsEditable = doing.includes('editableStems');
          if (wantsEditable || wantsAbleton) {
            for (const tr of s.data.tracks.filter((x) => x.busKey !== null || (wantsEditable && !doing.includes('stems')))) {
              const label = labels.trackLabel(tr.trackKey);
              outputs.push({ path: names.fileOf(`${label} (editable)`), trackKeys: [tr.trackKey], ...(tr.busKey !== null ? { preBus: true as const } : {}), kind: 'editable', label, ...(wantsEditable ? {} : { transient: true as const }) });
            }
          }
          // A song that begins anew at a transition, or whose scenes are made equally loud, is put together from its scenes.
          // Those files are the song's only.
          const fromScenes = cuts.length > 0 || minstrelPlan?.balanceScenes === true;
          if (fromScenes) {
            for (const { sceneId, ...output } of sceneOutputs(s.data.tracks, (index) => names.fileOf(`Scene ${index + 1} alone`))) outputs.push({ ...output, sceneId, kind: 'stem', label: 'Scene' });
          }
          const isScene = new Set(outputs.flatMap((o) => (o.sceneId === undefined ? [] : [path.resolve(o.path)])));
          /** Takes away what was only needed on the way; what another program keeps open is named, and the export stands. */
          const drop = async (paths: Iterable<string>): Promise<void> => {
            for (const file of await clearAway(paths)) warnings.push(`Another program has ${path.basename(file)} open, so it is still in the export's folder. The song does not need it: you can delete it.`);
          };
          const dropScenes = async (): Promise<void> => {
            await drop(isScene);
            for (let at = files.length - 1; at >= 0; at -= 1) if (isScene.has(path.resolve(files[at].path))) files.splice(at, 1);
          };
          const masterPath = masterSpec
            ? names.fileOf(`Master (${masterSpec.presetLabel} ${masterSpec.targetLufs} LUFS, ${masterSpec.bitDepth === 32 ? '32f' : `${masterSpec.bitDepth}-bit`}${masterSpec.sampleRate ? `, ${masterSpec.sampleRate / 1000} kHz` : ''})`)
            : null;
          reportProgress(P.render[0], `Rendering ${outputs.length} file(s)`);
          run.phase = 'render';
          const done = await runCoreRender(
            {
              outputs: outputs.map((o) => ({ path: o.path, ...(o.busKeys ? { busKeys: o.busKeys } : {}), ...(o.trackKeys ? { trackKeys: o.trackKeys } : {}), ...(o.preBus ? { preBus: true } : {}) })),
              bitDepth: 32,
              // Without an end the engine renders on from the end of the last ring; a fixed tail counts from the song's.
              ...(autoTail ? {} : { endSeconds: songSeconds }),
              tailSeconds,
            },
            {
              onProgress: (p) => reportProgress(span(P.render, p), 'Rendering'),
              onStarted: (jobId) => {
                run.renderJobId = jobId;
                run.phase = 'render';
              },
              // S-877 F1: a cue whose stems are still loading is waited out (bounded, cancel ends it)
              onPending: () => {
                run.phase = 'loading';
                reportProgress(P.render[0], 'Waiting for the arrangement\'s stems to load');
              },
              pendingWaitMs: exportTiming?.pendingWaitMs ?? CORE_EXPORT_PENDING_WAIT_MS,
              signal,
              ...(exportTiming?.pollMs !== undefined ? { pollMs: exportTiming.pollMs } : {}),
              ...(exportTiming?.deadlineMs !== undefined ? { deadlineMs: exportTiming.deadlineMs } : {}),
            }
          );
          // r2 (red team S-6): a render that did not finish leaves no partial folder (made fresh above, so it is ours).
          const discard = (): void => {
            if (!ownsFolder()) return;
            // S-711 r3: a trial run removes only the folder its guard made (recorded real path, dev:ino checked)
            if (madeReal !== null) {
              trialRemoveRenderFolder(madeReal);
              return;
            }
            try {
              fs.rmSync(folder, { recursive: true, force: true });
            } catch {
              // best effort: the error below still says what happened
            }
          };
          // The folder is made by this export, and it is only gone when somebody took it away meanwhile.
          if (!fs.existsSync(folder) && !signal.aborted) return { ok: false, error: EXPORT_FOLDER_GONE };
          const tooFull = (code: unknown, details: unknown, text: unknown): string | null => {
            const disk = coreDiskSpace(code, details, text);
            return disk ? diskSpaceMessage('export this arrangement', disk.need, disk.free) : null;
          };
          if (!done.ok) {
            if (done.errorCode === 'REPLY_SHAPE') {
              const error = `${done.error} The export folder was preserved for recovery; completed outputs could not be verified.`;
              return { ok: false, error, data: { success: false, action, error, changes: { recoveryFolder: folder, receiptsVerified: false, folderOwnershipVerified: ownsFolder() } } };
            }
            discard();
            if (signal.aborted) return { ok: false, error: CANCELLED_RENDER };
            // A treatment the engine should play and could not make: nothing is exported without it, in the project's names.
            const unmade = done.errorCode === 'TREATMENTS_FAILED' ? failedTreatmentWarnings(t.doc, parseFailedTreatments(done.details).filter((f) => !f.notYet)) : [];
            const error = unmade.length > 0 ? `Nothing was exported. ${unmade.join(' ')} Remove it to export.` : tooFull(done.errorCode, done.details, done.error) ?? done.error;
            return { ok: false, error, remediation: remediationFor(done.errorCode, error, done.retryable) };
          }
          // Results are the core's successful write receipts, not attempted outputs. Match exact planned paths.
          const planned = new Map(outputs.map((o) => [path.resolve(o.path), o]));
          const completed = new Set<string>();
          const validReceipts = ownsFolder() && done.data.results.every((f) => {
            const file = path.resolve(f.outputPath);
            if (!path.isAbsolute(f.outputPath) || !planned.has(file) || path.dirname(file) !== path.resolve(folder) || completed.has(file)) return false;
            completed.add(file);
            // Every receipt, including full success, must name a real regular file in this owned folder.
            try { const stat = fs.lstatSync(file); return stat.isFile() && !stat.isSymbolicLink() && path.dirname(fs.realpathSync(file)) === folderReal; }
            catch { return false; }
          });
          if (!validReceipts || (done.data.status === 'done' && completed.size !== planned.size)) {
            const error = 'REPLY_SHAPE: render completion receipts do not verify this export. The folder was preserved for recovery; no outputs are reported as completed.';
            return { ok: false, error, data: { success: false, action, error, changes: { recoveryFolder: folder, receiptsVerified: false, folderOwnershipVerified: ownsFolder() } } };
          }
          if (done.data.status !== 'done' && completed.size === 0) {
            discard();
            if (signal.aborted || done.data.status === 'cancelled') return { ok: false, error: CANCELLED_RENDER };
            const why = done.data.error ?? done.data.status;
            const full = tooFull(done.data.errorCode, undefined, why);
            if (full) return { ok: false, error: full };
            return { ok: false, error: `The render ${done.data.status}: ${why}${done.data.errorCode ? ` (${done.data.errorCode})` : ''}` };
          }
          // The core's Temp guard removes incomplete .tmp.<pid>.<job> files. Also discard only this job's
          // unreceipted planned files and their temp siblings if an abnormal terminal exit left one behind.
          const cleanupWarnings: string[] = [];
          try {
            if (done.data.status !== 'done' && ownsFolder()) {
              for (const output of outputs.filter((o) => !completed.has(path.resolve(o.path)))) {
                for (const name of fs.readdirSync(folder)) {
                  const base = path.basename(output.path);
                  if (name !== base && !(name.startsWith(`${base}.tmp.`) && /^[0-9]+[.][0-9]+$/.test(name.slice(base.length + 5)))) continue;
                  const file = path.join(folder, name);
                  if (!ownsFolder()) break;
                  const stat = fs.lstatSync(file);
                  if (stat.isFile() || stat.isSymbolicLink()) fs.unlinkSync(file);
                }
              }
            }
          } catch (error: unknown) {
            cleanupWarnings.push(`Some incomplete export artifacts could not be removed: ${error instanceof Error ? error.message : String(error)}`);
          }
          // S-877 F6: a stem package's files carry no bit depth / rate when they are not audio (the manifest)
          const files: ArrangementExportSummary['files'] = done.data.results.map((f) => ({
            kind: planned.get(path.resolve(f.outputPath))?.kind ?? 'stem',
            label: planned.get(path.resolve(f.outputPath))?.label ?? path.basename(f.outputPath),
            path: f.outputPath,
            bitDepth: f.bitDepth,
            sampleRate: f.sampleRate,
            peakDbfs: f.peakDb,
          }));
          if (done.data.status !== 'done') await dropScenes();
          if (done.data.status !== 'done' && files.length === 0) {
            discard();
            return { ok: false, error: signal.aborted || done.data.status === 'cancelled' ? CANCELLED_RENDER : `The render ${done.data.status}: ${done.data.error ?? done.data.status}` };
          }
          if (done.data.status !== 'done') reportProgress(100, `Kept ${files.length} file(s)`);
          warnings.push(
            // S-533 (D-425): a layer stem this export rendered with a plugin bypassed is named.
            ...(stems && stems.ok ? bypassedWarnings(t.doc, stems.data.pluginNotices) : []),
            ...failedTreatmentWarnings(t.doc, done.data.treatmentsFailed),
            ...renderPluginWarnings(done.data.pluginNotices, coreNoticeNames(t.doc.project)),
            ...cleanupWarnings,
          );
          if (done.data.status !== 'done') {
            const kept = files.length === 1 ? '1 finished file was' : `${files.length} finished files were`;
            const error = done.data.status === 'cancelled'
              ? `CANCELLED: the export was cancelled; ${kept} kept in ${folder}.`
              : `The render ${done.data.status}: ${done.data.error ?? done.data.status}. ${kept} kept in ${folder}.`;
            return { ok: false, error, data: { success: false, action, error, changes: { folder, files, warnings, pluginNotices: done.data.pluginNotices, partial: true, status: done.data.status } } };
          }
          let lengthSeconds = songSeconds + tailSeconds;
          if (autoTail) {
            const mix = files.filter((f) => f.kind === 'mix');
            const rate = files[0]?.sampleRate ?? s.data.sampleRate;
            const end = await cutRing(files.map((f) => f.path), (mix.length > 0 ? mix : files).map((f) => f.path), rate, songSeconds, s.data.lengthSeconds);
            lengthSeconds = end / rate;
          }
          // J10: the master, `sas-audio-tool master` on the mix just rendered (resampled first for another delivery rate);
          // a failed or cancelled master fails the export and leaves no folder, as on the legacy engine.
          let master: ArrangementExportMaster | null = null;
          let masterPeak = 0;
          let masterReport: MasterReport | null = null;
          if (masterSpec && tool && masterPath && names.mixPath) {
            if (signal.aborted) {
              discard();
              return { ok: false, error: CANCELLED_RENDER };
            }
            const mixRate = files.find((f) => f.kind === 'mix')?.sampleRate ?? s.data.sampleRate;
            let input = names.mixPath;
            let resampled: ArrangementExportMaster['resampled'] = null;
            try {
              if (masterSpec.sampleRate !== null && masterSpec.sampleRate !== mixRate) {
                run.phase = 'master';
                reportProgress(P.resample, `Resampling the Mix to ${masterSpec.sampleRate} Hz`);
                input = path.join(folder, `.mix-${masterSpec.sampleRate}.wav`);
                await mastering.resample(tool, names.mixPath, input, masterSpec.sampleRate, signal);
                resampled = { fromRate: mixRate, toRate: masterSpec.sampleRate, resampler: `${RESAMPLER.library} ${RESAMPLER.converter} — ${RESAMPLER.description}` };
              }
              run.phase = 'master';
              reportProgress(P.master, `Mastering (${masterSpec.presetLabel}: ${masterSpec.targetLufs} LUFS, ${masterSpec.ceilingDbtp} dBTP)`);
              const report = await mastering.master(tool, { input, output: masterPath, targetLufs: masterSpec.targetLufs, ceilingDbtp: masterSpec.ceilingDbtp, bitDepth: masterSpec.bitDepth }, signal);
              master = masterSummary(report, masterSpec.presetLabel, resampled);
              masterReport = report;
              masterPeak = report.output.samplePeakDbfs ?? 0;
              for (const w of report.warnings) warnings.push(`${w.code}: ${w.message}`);
            } catch (err: unknown) {
              discard();
              if (signal.aborted) return { ok: false, error: CANCELLED_RENDER };
              return { ok: false, error: `MASTER_FAILED: ${err instanceof Error ? err.message : String(err)}; nothing was exported.` };
            } finally {
              if (input !== names.mixPath) await drop([input]);
            }
            files.push({ kind: 'master', label: 'Master', path: masterPath, bitDepth: masterSpec.bitDepth, sampleRate: master.output.sampleRate || (masterSpec.sampleRate ?? mixRate), peakDbfs: masterPeak });
          }
          // S-877: the stem package, from the mix and the panel stems just rendered; a failed or cancelled package
          // fails the export and leaves no folder, as the master does.
          let stempack: Record<string, unknown> | null = null;
          let song: PlayerSongReport | null = null;
          if (wantsPack && packTimeline && names.mixPath) {
            if (signal.aborted) {
              discard();
              return { ok: false, error: CANCELLED_RENDER };
            }
            const catalog = coreSceneCatalog(t.doc.project);
            const layerOf = new Map(catalog.tracks.map((x) => [String(x.id), x]));
            const { scoreRoleOf } = await import('../../services/arranger/arrangement-export-score');
            const roleOfKey = (trackKey: string): { trackId: string; role: string | null; panelId: string | null } => {
              const trackId = trackKey.slice(trackKey.indexOf('|') + 1);
              const c = layerOf.get(trackId);
              return { trackId, role: scoreRoleOf(c?.role ?? null), panelId: c?.panelId ?? null };
            };
            const sceneName = new Map(catalog.scenes.map((x) => [String(x.id), x.name]));
            const packStems = outputs.filter((o) => o.kind === 'stem' && o.sceneId === undefined).map((o) => {
              if (o.busKeys) {
                const busKey = o.busKeys[0];
                const panel = busKey.slice(busKey.indexOf('|') + 1);
                const layers = s.data.tracks.filter((x) => x.busKey === busKey).map((x) => roleOfKey(x.trackKey));
                // F5: the bus's scene tells two buses of one panel apart ("Drums (Verse)")
                const sceneOfBus = busKey.includes('|') ? (sceneName.get(busKey.slice(0, busKey.indexOf('|'))) ?? null) : null;
                return { wavPath: o.path, label: o.label, scene: sceneOfBus, role: stempackRoleOfBus(layers.map((l) => l.role), panel), sas: { busKey, panelId: panel, layers: layers.map((l) => ({ trackId: l.trackId, role: l.role })) } };
              }
              const l = roleOfKey(o.trackKeys?.[0] ?? '');
              return { wavPath: o.path, label: o.label, role: stempackRoleOfLayer(l.role, l.panelId), sas: { trackKey: o.trackKeys?.[0] ?? null, panelId: l.panelId, layers: [{ trackId: l.trackId, role: l.role }] } };
            });
            let packTool: AudioToolCommand | null = tool;
            run.phase = 'package';
            try {
              const pack = await writeInThread('writeStempack', {
                folder: path.join(folder, `${name} stempack`),
                title: packTimeline.title,
                mixWav: names.mixPath,
                stems: packStems,
                timeline: packTimeline,
                owner: projectAuthor(t.doc),
                sas: { projectId: t.projectId, arrangementId: t.arrangementId },
                resample: async (input, output, rate, sig) => {
                  packTool = packTool ?? (await mastering.tool());
                  if (!packTool) throw new Error('AUDIO_TOOL_MISSING: sas-audio-tool is not installed, so the render cannot be resampled to 48 kHz; restart S&S, then export again.');
                  await mastering.resample(packTool, input, output, rate, sig);
                },
                signal,
                onProgress: (f, what, phase) => {
                  run.phase = phase;
                  reportProgress(span(P.pack, f), what);
                },
              });
              warnings.push(...pack.warnings);
              // F6: the package's files are the export's files too (the manifest, every stem, the fallback mix)
              for (const f of pack.files) files.push(f);
              stempack = {
                folder: pack.folder,
                manifestPath: pack.manifestPath,
                schema: pack.manifest.schema,
                formatVersion: pack.manifest.formatVersion,
                frames: pack.frames,
                sampleRate: pack.manifest.timeline.sampleRate,
                tailFrames: pack.manifest.timeline.tailFrames,
                sourceSampleRate: pack.sourceSampleRate,
                resampled: pack.resampled,
                nullTest: pack.nullTest,
                sections: pack.manifest.sections.length,
                stems: pack.manifest.stems.map((x) => ({ id: x.id, label: x.label, role: x.role, channels: x.channels, gainDb: x.gainDb, file: x.source.file })),
              };
            } catch (err: unknown) {
              discard();
              if (signal.aborted) return { ok: false, error: CANCELLED_RENDER };
              return { ok: false, error: `STEMPACK_FAILED: ${err instanceof Error ? err.message : String(err)}; nothing was exported.` };
            }
          }
          if (wantsSong && packTimeline && names.mixPath && tool) {
            const audioTool = tool;
            run.phase = 'package';
            let canonicalTempDir: string | null = null;
            try {
              const songTimeline = minstrelPlan?.timeline ?? packTimeline;
              const pictures = await visualsForExport(await defaultStoryboardStore(), t.projectId, songTimeline.sections.filter(({ lengthBars }) => lengthBars > 0).length);
              if (minstrelPlan?.fullSceneMode) {
                canonicalTempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-canonical-export-'));
                const silentRead = await readCoreArrangement();
                const silentSet = new Set<string>(
                  silentRead.ok ? (await import('@signalsandsorcery/arranger-contract')).silentTracks(silentRead.data.doc, silentRead.data.catalog) : [],
                );
                const fullScenes = await renderCanonicalFullSceneWavs(t, songTimeline, {
                  folder: canonicalTempDir,
                  silentTrackIds: silentSet,
                  sceneGains: minstrelPlan.sceneGains,
                  tail: true,
                  signal,
                  say: (what, pct) => reportProgress(wantsPack ? P.pack[1] : span(P.pack, pct / 100), what),
                });
                const filePaths = fullScenes.files.map((f) => f.wav);
                await cutRing(filePaths, filePaths, fullScenes.sampleRate, fullScenes.songSeconds, fullScenes.lengthSeconds);
                const fullCuts = songTimeline.sections.slice(1).reduce<{ qn: number; frames: number[] }>(
                  (acc, _sec, idx) => {
                    const prev = songTimeline.sections[idx];
                    const nextQn = acc.qn + prev.lengthBars * ((prev.meter.num * 4) / prev.meter.den);
                    return { qn: nextQn, frames: [...acc.frames, Math.round((nextQn * 60 * 48_000) / songTimeline.bpm)] };
                  },
                  { qn: 0, frames: [] },
                ).frames;
                song = await writeInThread('writePlayerSongFile', {
                  file: path.join(folder, `${name}.sasplay`),
                  scenes: { files: fullScenes.files, cuts: fullCuts },
                  bridges: transitions?.bridges,
                  visuals: pictures.visuals,
                  timeline: songTimeline,
                  sceneNames: sceneNames(t),
                  resample: (input, output, rate, sig) => mastering.resample(audioTool, input, output, rate, sig),
                  master: async (input, output, targetLufs, ceilingDbtp, sig) => { await mastering.master(audioTool, { input, output, targetLufs, ceilingDbtp, bitDepth: 32 }, sig); },
                  signal,
                  onProgress: (f, what) => reportProgress(wantsPack ? P.pack[1] : span(P.pack, f), what),
                });
              } else {
                const sceneFiles = outputs.flatMap((o) => (o.sceneId === undefined ? [] : [{ sceneId: o.sceneId, wav: o.path }]));
                song = await writeInThread('writePlayerSongFile', {
                  file: path.join(folder, `${name}.sasplay`),
                  mixWav: names.mixPath,
                  ...(fromScenes ? { scenes: { files: minstrelPlan?.balanceScenes ? withGains(sceneFiles, songBalance(t, songTimeline, mutedRows(s.data.tracks)).measure(sceneFiles)) : sceneFiles, cuts } satisfies SceneMixes } : {}),
                  bridges: transitions?.bridges,
                  visuals: pictures.visuals,
                  timeline: songTimeline,
                  sceneNames: sceneNames(t),
                  resample: (input, output, rate, sig) => mastering.resample(audioTool, input, output, rate, sig),
                  master: async (input, output, targetLufs, ceilingDbtp, sig) => { await mastering.master(audioTool, { input, output, targetLufs, ceilingDbtp, bitDepth: 32 }, sig); },
                  signal,
                  onProgress: (f, what) => reportProgress(wantsPack ? P.pack[1] : span(P.pack, f), what),
                });
              }
              await dropScenes();
              warnings.push(...exportNotes(pictures, song.pictures));
              if (transitions?.changed) warnings.push('The music around a transition has changed since it was made. Listen to it in the song file.');
              files.push({ kind: 'sasplay', label: 'Playable song', path: song.path, bitDepth: 16, sampleRate: 48_000, peakDbfs: null });
            } catch (err: unknown) {
              discard();
              if (signal.aborted) return { ok: false, error: CANCELLED_RENDER };
              return { ok: false, error: `SASPLAY_FAILED: ${err instanceof Error ? err.message : String(err)} Nothing was exported.` };
            } finally {
              if (canonicalTempDir) await clearAway([canonicalTempDir]);
            }
          }
          // The render, the package and the song are made with 32 bits; the stems are handed over with what was chosen.
          if (params.stemBitDepth === 24) {
            run.phase = 'package';
            const isWanted = new Set(outputs.filter((o) => (o.kind === 'stem' || o.kind === 'editable') && !o.transient).map((o) => path.resolve(o.path)));
            const stemFiles = files.filter((f) => isWanted.has(path.resolve(f.path)));
            try {
              for (const file of stemFiles) {
                reportProgress(P.pack[1], 'Writing the stems with 24 bits');
                await toPcm24(file.path, signal);
                file.bitDepth = 24;
              }
            } catch (err: unknown) {
              discard();
              if (signal.aborted) return { ok: false, error: CANCELLED_RENDER };
              return { ok: false, error: `The stems could not be written with 24 bits: ${err instanceof Error ? err.message : String(err)} Nothing was exported.` };
            }
            const loud = stemFiles.filter((f) => (f.peakDbfs ?? 0) > 0);
            if (loud.length > 0) warnings.push(`${loud.map((f) => f.label).join(', ')}: louder than 24 bits can hold, so the peaks are cut. Export the stems with 32 bits, or turn ${loud.length === 1 ? 'it' : 'them'} down.`);
          }
          // What export.json says of the audio is read while the mix and every stem are still there.
          const kept = new Set(outputs.filter((o) => !o.transient && (o.kind !== 'mix' || doing.includes('mix'))).map((o) => path.resolve(o.path)));
          const toDescribe = files.filter(isDescribed).filter((f) => f.kind === 'master' || kept.has(path.resolve(f.path)));
          let audio: ExportAudioFacts | null = null;
          if (described) {
            run.phase = 'package';
            reportProgress(P.pack[1], 'Checking the files');
            try {
              audio = await writeInThread('exportAudioFacts', {
                files: toDescribe.map((f) => f.path),
                mix: names.mixPath,
                stems: outputs.filter((o) => o.kind === 'stem' && o.sceneId === undefined).map((o) => o.path),
                signal,
              });
            } catch (err: unknown) {
              if (signal.aborted) {
                discard();
                return { ok: false, error: CANCELLED_RENDER };
              }
              noJson(err);
            }
          }
          // The Ableton hand-off comes last: it goes into Live's own folder, so nothing after it may fail. (A trial run keeps
          // it inside its export folder.)
          let abletonBundle: string | null = null;
          if (wantsAbleton && packTimeline && names.mixPath) {
            run.phase = 'package';
            reportProgress(P.pack[1], 'Writing the files for Ableton Live');
            const { abletonBundlePath, bundleAppVersion, isDiskFull } = await import('../../services/ableton-bundle');
            const { writeArrangementBundle } = await import('../../services/ableton-arrangement-bundle');
            try {
              const project = t.doc.project.name || 'Project';
              const bundleName = `${project} - Arrangement`;
              const pick = (kind: 'stem' | 'editable' | 'mix') => outputs.filter((o) => o.kind === kind && o.sceneId === undefined && (kind !== 'editable' || o.preBus));
              const bundle = await writeArrangementBundle({
                outputDir: trial ? path.join(folder, safeName(`${bundleName} (Ableton)`)) : await abletonBundlePath(bundleName),
                project,
                draftId: `local:${t.arrangementId}@${t.doc.seq}`,
                tempoBpm: packTimeline.bpm,
                sampleRate: files.find((x) => x.kind === 'mix')?.sampleRate ?? s.data.sampleRate,
                lengthSeconds,
                pickupBars: packTimeline.pickupBars,
                sections: packTimeline.sections,
                files: [
                  ...pick('stem').map((o) => ({ path: o.path, label: o.label, kind: 'stem' as const })),
                  ...pick('editable').map((o) => ({ path: o.path, label: `${o.label} (editable)`, kind: 'editable' as const })),
                  ...pick('mix').map((o) => ({ path: o.path, label: 'Mix (reference)', kind: 'reference' as const })),
                ],
                appVersion: await bundleAppVersion(),
                warnings,
                signal,
              });
              abletonBundle = bundle.outputDir;
            } catch (err: unknown) {
              discard();
              if (signal.aborted) return { ok: false, error: CANCELLED_RENDER };
              return { ok: false, error: `ABLETON_FAILED: ${isDiskFull(err) ? diskSpaceMessage('export to Ableton Live') : err instanceof Error ? err.message : String(err)} Nothing was exported.` };
            }
          }
          // What was only needed on the way (the stem package's and the hand-off's stems).
          for (const o of outputs.filter((x) => x.transient)) {
            await drop([o.path]);
            const at = files.findIndex((x) => path.resolve(x.path) === path.resolve(o.path));
            if (at >= 0) files.splice(at, 1);
          }
          // The mix stays only when it was asked for (the master, the stem package, the song or the hand-off needed it).
          if (!doing.includes('mix') && names.mixPath) {
            await drop([names.mixPath]);
            const at = files.findIndex((f) => f.kind === 'mix');
            if (at >= 0) files.splice(at, 1);
          }
          // A cancel that came as the last file was being finished was answered with "cancelling": it holds.
          if (signal.aborted && abletonBundle === null) {
            discard();
            return { ok: false, error: CANCELLED_RENDER };
          }
          const staleStemsRendered = stems && stems.ok ? stems.data.rendered : 0;
          let metadataPath: string | null = null;
          if (described && audio) {
            const file = path.join(folder, `${name} - export.json`);
            try {
              const json = exportJsonOf({
                song: described, options: parsed.options, name, folder, startedAt,
                sampleRate: s.data.sampleRate, lengthSeconds,
                files: toDescribe.map((f) => {
                  const { trackKeys, busKeys } = planned.get(path.resolve(f.path)) ?? {};
                  return { file: f, trackKeys, busKeys };
                }),
                audio, tracks: s.data.tracks,
                master: masterReport && master ? { report: masterReport, preset: master.preset, resampled: master.resampled } : null,
                planId: s.data.planId ?? '', abletonBundle, staleStemsRendered, warnings,
                appVersion: await (await import('../../services/ableton-bundle')).bundleAppVersion(),
                installed: (id) => {
                  const known = pluginScanCache.peekByClassId(id)?.descriptor;
                  return known ? { name: known.name, version: known.version || null } : null;
                },
              });
              fs.writeFileSync(file, `${JSON.stringify(json, null, 2)}\n`, { flag: 'wx' });
              metadataPath = file;
            } catch (err: unknown) {
              noJson(err);
            }
          }
          // With nothing but the hand-off asked for, its folder is the one to show, and no empty one stays beside it.
          let result = folder;
          if (abletonBundle !== null && files.length === 0 && ownsFolder()) {
            try {
              fs.rmdirSync(folder);
              result = abletonBundle;
            } catch { /* something is in it: it stays, and is shown */ }
          }
          reportProgress(100, files.length === 0 ? 'Sent to Ableton Live' : `Exported ${files.length} file(s)`);
          return {
            ok: true,
            data: {
              changes: {
                folder: result,
                files,
                pluginNotices: done.data.pluginNotices,
                lengthSeconds,
                sampleRate: s.data.sampleRate,
                master,
                stempack,
                ...(song ? { sasplay: { ...song, transitions: [...transitions?.bridges.values() ?? []].flat().length } } : {}),
                nullTest: audio?.nullTest ?? null,
                monoContent: audio?.monoContent ?? null,
                abletonBundle,
                metadataPath,
                staleStemsRendered,
                notDone,
                warnings,
              } satisfies ArrangementExportSummary & Record<string, unknown>,
            },
          };
        } finally {
          release();
        }
      }
    );
    const jobId = typeof started.changes?.jobId === 'string' ? started.changes.jobId : null;
    if (!started.success || jobId === null) release();
    else run.jobId = jobId;
    return started;
  } catch (err: unknown) {
    release();
    throw err;
  }
};

/**
 * r3 (red team S-5): Cancel reaches every phase. It aborts the running export (between layer stems: no render
 * starts; during the render: the core job is cancelled); the job then ends failed with `CANCELLED: ...`, as the
 * legacy export's does, and its folder is removed.
 */
/** What the engine renders so that each scene is a file of its own: together they are the mix. */
function sceneOutputs(tracks: CoreArrangementState['tracks'], fileOf: (index: number) => string, leftOut: ReadonlySet<string> = new Set()): { sceneId: string; path: string; busKeys?: string[]; trackKeys?: string[]; exceptTrackKeys?: string[] }[] {
  const ids = [...new Set(tracks.map(({ sceneId }) => sceneId))];
  return ids.flatMap((sceneId, index) => {
    const own = tracks.filter((track) => track.sceneId === sceneId);
    const kept = own.filter(({ trackKey }) => !leftOut.has(trackKey));
    // Without a key an output is the whole song: a scene that has nothing left gets no file.
    if (!kept.length) return [];
    const busKeys = [...new Set(kept.flatMap(({ busKey }) => (busKey === null ? [] : [busKey])))];
    const trackKeys = kept.filter(({ busKey }) => busKey === null).map(({ trackKey }) => trackKey);
    const exceptTrackKeys = own.filter(({ trackKey, busKey }) => leftOut.has(trackKey) && busKey !== null && busKeys.includes(busKey)).map(({ trackKey }) => trackKey);
    return [{ sceneId, path: fileOf(index), ...(busKeys.length ? { busKeys } : {}), ...(trackKeys.length ? { trackKeys } : {}), ...(exceptTrackKeys.length ? { exceptTrackKeys } : {}) }];
  });
}

const mutedRows = (tracks: CoreArrangementState['tracks']): string[] => tracks.flatMap(({ trackKey, muted }) => (muted ? [trackKey] : []));

const singingInTheWay = (names: readonly string[]): string => {
  const [one, it, is] = names.length > 1 ? ['them', 'they', 'are'] : ['it', 'it', 'is'];
  return `The service that makes transitions does not take singing, and ${names.join(', ')} cannot be left out here, because other tracks share its panel. Mute ${one} in the Arranger for this and try again, or give ${one} another role if ${it} ${is} no singing. No transition was asked for.`;
};

/**
 * Ends the files of a render where what rings on after the song is over in the `heard` ones. One length for all, so that they
 * still add up; never shorter than the song. Answers that length in frames.
 */
async function cutRing(files: readonly string[], heard: readonly string[], rate: number, songSeconds: number, lengthSeconds: number): Promise<number> {
  const end = Math.max(Math.round(songSeconds * rate), ...heard.map((file) => lastAudibleFrame(file, TAIL_FLOOR_DBFS)));
  // What still sounds where the tail must end (a drone in an effect) fades: cut there, it would click. The same curve on
  // every file, so they still add up.
  const cap = Math.round((lengthSeconds + TAIL_CAP_SECONDS) * rate);
  for (const file of files) {
    // Both fail before they change anything when a program has the new file open (Windows), so they can wait.
    await retryOnBusy(() => truncateWav(file, end));
    if (end > cap - rate * 0.05) await retryOnBusy(() => fadeOutWav(file, Math.round(rate * CAP_FADE_SECONDS)));
  }
  return end;
}

/** How far it is, in percent, for whoever waits for the song. */
export type SongSay = (message: string, percent: number) => void;

interface SongMixWish {
  timeline: StempackTimelineInput;
  /** Where the song begins anew. Without any, and with all its singing, it is rendered in one piece. */
  cuts: number[];
  /** The scenes without their singing. */
  unsung?: ReadonlySet<string>;
  /** The only scenes that somebody listens to. */
  around?: ReadonlySet<string>;
  /** With what rings on after the last bar. */
  tail?: boolean;
  /** When true, render each unique scene directly with all active scene layers playing (ignoring linear arrangement fades/masks). */
  fullSceneMode?: boolean;
  /** Make the scenes of the song as it is arranged equally loud. */
  balanceScenes?: boolean;
  /** Globally silent track IDs from the arrangement, if any. */
  silentTrackIds?: ReadonlySet<string>;
  /** Scene gain offsets from the arrangement document, if any. */
  sceneGains?: SceneGainsMap;
  /** What the musician is told when an export renders already. */
  busy: string;
}

/**
 * The song mixed for its player, and `finish` with that: its files are gone afterwards. It takes the export's place, so the two
 * never render at once, and arrangement_export_cancel stops it as well. Throws in words.
 */
async function withSongMix<T>(t: CoreArrangementTarget, { timeline, cuts, unsung = new Set(), around, tail = false, fullSceneMode = false, balanceScenes = false, silentTrackIds, sceneGains, busy }: SongMixWish, say: SongSay, signal: AbortSignal, finish: (input: SongSoundInput) => Promise<T>): Promise<T> {
  if (activeCoreExport !== null || runningCoreRenderJobId() !== null) throw Error(busy);
  const run: CoreExportRun = { jobId: null, renderJobId: null, abort: new AbortController(), phase: 'stems' };
  activeCoreExport = run;
  const stop = AbortSignal.any([signal, run.abort.signal]);
  let folder: string | null = null;
  try {
    const tool = await mastering.tool();
    if (!tool) throw Error('sas-audio-tool is not installed: restart S&S, then try again.');
    if (fullSceneMode) {
      folder = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-song-'));
      run.phase = 'render';
      const fullScenes = await renderCanonicalFullSceneWavs(t, timeline, {
        folder,
        unsung,
        around,
        silentTrackIds,
        sceneGains,
        tail,
        signal: stop,
        say,
      });
      if (tail) {
        const filePaths = fullScenes.files.map((f) => f.wav);
        await cutRing(filePaths, filePaths, fullScenes.sampleRate, fullScenes.songSeconds, fullScenes.lengthSeconds);
      }
      const fullCuts = timeline.sections.slice(1).reduce<{ qn: number; frames: number[] }>(
        (acc, _sec, idx) => {
          const prev = timeline.sections[idx];
          const nextQn = acc.qn + prev.lengthBars * ((prev.meter.num * 4) / prev.meter.den);
          return { qn: nextQn, frames: [...acc.frames, Math.round((nextQn * 60 * 48_000) / timeline.bpm)] };
        },
        { qn: 0, frames: [] },
      ).frames;
      run.phase = 'master';
      return await finish({
        file: path.join(folder, 'song'),
        timeline,
        scenes: { files: fullScenes.files, cuts: cuts.length ? cuts : fullCuts },
        resample: (input, output, rate, sig) => mastering.resample(tool, input, output, rate, sig),
        master: async (input, output, targetLufs, ceilingDbtp, sig) => { await mastering.master(tool, { input, output, targetLufs, ceilingDbtp, bitDepth: 32 }, sig); },
        signal: stop,
        onProgress: (share, what) => say(what, 60 + 35 * share),
      });
    }
    say('Rendering the layers', 0);
    const stems = await ensureCoreStems(t, (done, total) => say(`Rendering the layers (${done} of ${total})`, (20 * done) / Math.max(1, total)), defaultLock, stop);
    stop.throwIfAborted();
    if (!stems.ok) throw Error(stems.error);
    const need = layersNeedingStems(stems.data.state);
    if (need.length) throw Error(`${need.length} of the song's layers could not be rendered. Play the arrangement once, then try again.`);
    const never = notPlayedWords(namedNotPlayed(stems.data.state), 'export');
    if (never) throw Error(never);
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-song-'));
    const here = folder;
    const { tracks, renderExcept } = stems.data.state;
    const voices = new Map(coreSceneCatalog(t.doc.project).tracks.filter((track) => unsung.has(track.homeSceneId) && isSinging(track)).map(({ homeSceneId, id, name }) => [`${homeSceneId}|${id}`, name]));
    // A row that is muted in the Arranger is not in the mix.
    const singing = new Set(tracks.flatMap(({ trackKey, muted }) => (voices.has(trackKey) && !muted ? [trackKey] : [])));
    const whole = !cuts.length && !unsung.size && !balanceScenes ? path.join(here, 'mix.wav') : null;
    // Each scene is a file as long as the song, so those that nobody listens to are left out.
    const scenes = whole ? [] : sceneOutputs(around ? tracks.filter(({ sceneId }) => around.has(sceneId)) : tracks, (index) => path.join(here, `scene-${index + 1}.wav`), singing);
    if (!whole && !scenes.length) throw Error('Without its singing this song has nothing to make a transition from. No transition was asked for.');
    // All scenes with all their singing say how loud each is to be, also for a transition between two of them.
    const balance = balanceScenes ? songBalance(t, timeline, mutedRows(tracks)) : null;
    const toMeasure = balance && !balance.known ? sceneOutputs(tracks, (index) => path.join(here, `level-${index + 1}.wav`)).map((level) => {
      const same = scenes.find((scene) => scene.sceneId === level.sceneId);
      const isWhole = same && !tracks.some(({ trackKey, sceneId }) => sceneId === level.sceneId && singing.has(trackKey));
      return isWhole ? same : level;
    }) : [];
    const extra = toMeasure.filter((level) => !scenes.includes(level));
    const inTheWay = scenes.flatMap(({ exceptTrackKeys = [] }) => exceptTrackKeys);
    // An engine that does not know the wish would leave the singing in without a word.
    if (inTheWay.length && !renderExcept) throw Error(singingInTheWay([...new Set(inTheWay.map((key) => voices.get(key)!))]));
    run.phase = 'render';
    say('Mixing the song', 20);
    const done = await runCoreRender({ outputs: whole ? [{ path: whole }] : [...scenes, ...extra].map(({ sceneId: _, ...output }) => output), bitDepth: 32, tailSeconds: tail ? TAIL_CAP_SECONDS : 0 }, {
      signal: stop,
      onStarted: (jobId) => { run.renderJobId = jobId; },
      onProgress: (share) => say(`Mixing the song (${Math.round(100 * share)} percent)`, 20 + 40 * share),
      pendingWaitMs: exportTiming?.pendingWaitMs ?? CORE_EXPORT_PENDING_WAIT_MS,
      ...(exportTiming?.pollMs !== undefined ? { pollMs: exportTiming.pollMs } : {}),
    });
    stop.throwIfAborted();
    if (!done.ok) throw Error(done.error);
    if (done.data.status !== 'done') throw Error(done.data.error ?? 'The song could not be mixed.');
    if (tail) {
      const end = await coreSongEndFrames(t, stems.data.state);
      if (!end.ok) throw Error(end.error);
      const { sampleRate, lengthSeconds } = stems.data.state;
      const files = whole ? [whole] : scenes.map(({ path: file }) => file);
      await cutRing(files, files, openWav(files[0]).sampleRate, end.data / Math.max(1, sampleRate), lengthSeconds);
    }
    run.phase = 'master';
    const asFiles = (made: typeof scenes): { sceneId: string; wav: string }[] => made.map(({ sceneId, path: wav }) => ({ sceneId, wav }));
    const sceneFiles = asFiles(scenes);
    const gains = balance && (balance.known ?? balance.measure(asFiles(toMeasure)));
    return await finish({
      file: path.join(folder, 'song'), timeline, ...(whole ? { mixWav: whole } : { scenes: { files: gains ? withGains(sceneFiles, gains) : sceneFiles, cuts } }),
      resample: (input, output, rate, sig) => mastering.resample(tool, input, output, rate, sig),
      master: async (input, output, targetLufs, ceilingDbtp, sig) => { await mastering.master(tool, { input, output, targetLufs, ceilingDbtp, bitDepth: 32 }, sig); },
      signal: stop,
      onProgress: (share, what) => say(what, 60 + 35 * share),
    });
  } finally {
    if (activeCoreExport === run) activeCoreExport = null;
    if (folder) await clearAway([folder]);
  }
}

/** The song as it is in its player's file, without writing one: what a transition is made from. */
export const renderCoreSongSound = (
  t: CoreArrangementTarget,
  timeline: StempackTimelineInput,
  cuts: number[],
  say: (message: string) => void,
  signal: AbortSignal,
  unsung?: ReadonlySet<string>,
  around?: ReadonlySet<string>,
  fullSceneOpts?: { fullSceneMode?: boolean; balanceScenes?: boolean; silentTrackIds?: ReadonlySet<string>; sceneGains?: SceneGainsMap },
): Promise<[Int16Array, Int16Array]> =>
  withSongMix(
    t,
    {
      timeline,
      cuts,
      unsung,
      around,
      fullSceneMode: fullSceneOpts?.fullSceneMode,
      balanceScenes: fullSceneOpts?.balanceScenes,
      silentTrackIds: fullSceneOpts?.silentTrackIds,
      sceneGains: fullSceneOpts?.sceneGains,
      busy: 'An export is rendering. Make the transition when it has ended.',
    },
    say,
    signal,
    (input) => writeInThread('songSound', input),
  );

/** The song's player file as bytes, the same one that an export writes. Nothing of it stays on this computer. */
export const renderCoreSongFile = (
  t: CoreArrangementTarget,
  timeline: StempackTimelineInput,
  cuts: number[],
  bridges: SongBridges,
  say: SongSay,
  signal: AbortSignal,
  fullSceneOpts?: { fullSceneMode?: boolean; balanceScenes?: boolean; silentTrackIds?: ReadonlySet<string>; sceneGains?: SceneGainsMap },
): Promise<Uint8Array<ArrayBuffer>> =>
  withSongMix(
    t,
    {
      timeline,
      cuts,
      tail: true,
      fullSceneMode: fullSceneOpts?.fullSceneMode,
      balanceScenes: fullSceneOpts?.balanceScenes,
      silentTrackIds: fullSceneOpts?.silentTrackIds,
      sceneGains: fullSceneOpts?.sceneGains,
      busy: 'An export is rendering. Publish the song when it has ended.',
    },
    say,
    signal,
    async (input) => {
      const pictures = await visualsForExport(await defaultStoryboardStore(), t.projectId, timeline.sections.filter(({ lengthBars }) => lengthBars > 0).length);
      const { path: file } = await writeInThread('writePlayerSongFile', { ...input, bridges, visuals: pictures.visuals, sceneNames: sceneNames(t) });
    return new Uint8Array(await fs.promises.readFile(file));
  });

const exportCancel: CoreTransportToolHandler = async (params) => {
  const action = 'arrangement_export_cancel';
  const asked = typeof params.jobId === 'string' && params.jobId !== '' ? params.jobId : null;
  const run = activeCoreExport;
  if (run !== null) {
    if (asked !== null && run.jobId !== null && asked !== run.jobId) {
      return refuse(action, 'EXPORT_NOT_RUNNING', `No running export has job id ${asked} (the running one is ${run.jobId}).`, false, { cancelled: false });
    }
    const already = run.abort.signal.aborted;
    run.abort.abort();
    return {
      success: true,
      action,
      message: already ? `The export is already being cancelled (${run.phase}).` : `Cancelling the export (${run.phase}): ${CANCEL_WORDS[run.phase]}.`,
      changes: { cancelled: true, phase: run.phase, ...(run.jobId ? { jobId: run.jobId } : {}), ...(run.renderJobId ? { renderJobId: run.renderJobId } : {}) },
    };
  }
  // A render this app waits on outside an export (none today): cancel it on the core.
  const running = runningCoreRenderJobId();
  if (running === null) return { success: true, action, message: 'No export is rendering.', changes: { cancelled: false } };
  const r = await cancelCoreRender(running);
  if (!r.ok) return coreRefusal(action, r);
  return { success: true, action, message: r.data.cancelling ? 'The export is being cancelled.' : 'The export had already finished.', changes: { cancelled: r.data.cancelling, renderJobId: running, ...(asked ? { jobId: asked } : {}) } };
};

// ---------------------------------------------------------------------------------------------------------------
// The test tone and the output pair (Family E)
// ---------------------------------------------------------------------------------------------------------------

/** The legacy tool's bounds (audio-routing-tools.ts), matched. */
const TONE_MIN = 20;
const TONE_MAX = 20000;
const TONE_DEFAULT = 440;
const TONE_LEVEL = 0.5;

const testTone: CoreTransportToolHandler = async (params) => {
  const action = 'audio_test_tone';
  const frequency = params.frequency === undefined ? TONE_DEFAULT : Number(params.frequency);
  if (!Number.isFinite(frequency) || frequency < TONE_MIN || frequency > TONE_MAX) return invalid(action, `frequency must be ${TONE_MIN}-${TONE_MAX} Hz (got ${String(params.frequency)}).`);
  const level = params.level === undefined ? TONE_LEVEL : Number(params.level);
  if (!Number.isFinite(level) || level < 0 || level > 1) return invalid(action, `level must be 0..1 (got ${String(params.level)}).`);
  let r: Awaited<ReturnType<Awaited<ReturnType<typeof coreTransportEngine>>['testTone']>>;
  try {
    r = await (await coreTransportEngine()).testTone(frequency, level);
  } catch (err: unknown) {
    return refuse(action, 'ENGINE_ERROR', err instanceof Error ? err.message : String(err));
  }
  if (!r.success) {
    const code = r.errorCode ?? 'ENGINE_ERROR';
    return { ...refuse(action, code, r.error ?? 'The engine did not start the test tone.', code === 'RENDER_IN_PROGRESS' || code.startsWith('ENGINE_BUSY')), remediation: engineFailureRemediation(r, { reason: r.error ?? 'The engine did not start the test tone.' }) };
  }
  return {
    success: true,
    action,
    message: `Test tone playing at ${r.frequency ?? frequency} Hz, level ${r.level ?? level}. On the Rust core it plays for 30 seconds through the preview player and stops by itself.`,
    changes: { trackId: r.trackId ?? 'preview', frequency: r.frequency ?? frequency, level: r.level ?? level, durationSeconds: 30 },
    events: [makeDomainEvent('transport:play', {})],
  };
};

const listDevices: CoreTransportToolHandler = async () => {
  const action = 'audio_list_devices';
  try {
    const r = await (await coreTransportEngine()).listAudioDevices();
    if (!r.ok) return refuse(action, r.errorCode ?? 'ENGINE_ERROR', r.error ?? 'Failed to list audio devices');
    return { success: true, action, message: 'Listed audio devices (the Rust core plays on one output pair).', changes: { devices: r.data ?? [] } };
  } catch (err: unknown) {
    return refuse(action, 'ENGINE_ERROR', err instanceof Error ? err.message : String(err));
  }
};

const currentDevice: CoreTransportToolHandler = async () => {
  const action = 'audio_get_current_device';
  try {
    const r = await (await coreTransportEngine()).getCurrentAudioDevice();
    if (!r.ok) return refuse(action, r.errorCode ?? 'ENGINE_ERROR', r.error ?? 'Failed to get current device');
    return { success: true, action, message: 'Read current audio device', changes: { device: r.data ?? null } };
  } catch (err: unknown) {
    return refuse(action, 'ENGINE_ERROR', err instanceof Error ? err.message : String(err));
  }
};

const NOT_AVAILABLE_NOTE = 'on a real audio device the Rust core reads no output names yet (T5); the device is chosen when the engine starts';

const setOutputDevice: CoreTransportToolHandler = async (params) => {
  const action = 'audio_set_output_device';
  const deviceId = typeof params.deviceId === 'string' ? params.deviceId : '';
  if (deviceId === '') return invalid(action, 'deviceId is required: pass one of audio_list_devices.');
  const r = await coreSetOutputDevice(deviceId);
  if (!r.ok) return coreRefusal(action, r, r.errorCode === 'NOT_AVAILABLE' ? NOT_AVAILABLE_NOTE : r.errorCode === 'DEVICE_NOT_FOUND' ? 'the Rust core plays on the one output pair audio_list_devices lists' : undefined);
  return { success: true, action, message: `Output is '${deviceId}' (the one pair the Rust core plays on).`, changes: { deviceId, switched: true, device: r.data.device ?? null } };
};

const trackSetOutput: CoreTransportToolHandler = async (params) => {
  const action = 'track_set_output';
  const deviceId = typeof params.deviceId === 'string' ? params.deviceId : '';
  if (deviceId === '') return invalid(action, 'deviceId is required: pass one of audio_list_devices.');
  const selector = typeof params.track === 'string' ? params.track : '';
  if (selector === '') return invalid(action, 'a track selector is required');
  const found = await findTrackBySelector(selector, action);
  if (!found.ok) return found.errorResult;
  const a = activeCoreDocument();
  if (!a || !findCoreTrack(a.doc.project, found.trackId)) return refuse(action, 'TRACK_NOT_FOUND', `Track not found: ${selector}`);
  const r = await coreSetTrackOutput(found.trackId, deviceId);
  if (!r.ok) return coreRefusal(action, r, r.errorCode === 'NOT_AVAILABLE' ? NOT_AVAILABLE_NOTE : undefined);
  return {
    success: true,
    action,
    message: `'${found.trackName}' plays on '${deviceId}' (the one pair the Rust core plays on).`,
    changes: { track: found.trackName, trackId: found.trackId, deviceId },
    events: [makeDomainEvent('track:output-changed', { trackId: found.trackId, deviceId })],
  };
};

export const CORE_TRANSPORT_TOOL_HANDLERS: Readonly<Record<string, CoreTransportToolHandler>> = {
  arrangement_play: play,
  arrangement_stop: stop,
  arrangement_status: status,
  arrangement_seek: seek,
  arrangement_get_loop: getLoop,
  arrangement_set_loop: setLoop,
  arrangement_set_hear_without: setHearWithout,
  arrangement_loop_instance: loopInstance,
  arrangement_export: exportTool,
  arrangement_export_cancel: exportCancel,
  audio_test_tone: testTone,
  audio_list_devices: listDevices,
  audio_get_current_device: currentDevice,
  audio_set_output_device: setOutputDevice,
  track_set_output: trackSetOutput,
};

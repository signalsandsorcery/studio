/**
 * "Match scene levels" on a core project: one level for each scene of the arrangement, so that they all play at the same
 * perceived loudness (`matchOn: 'overall'`, the default) or with equally loud kicks (`'kick'`).
 *
 *   - Measured: each scene rendered by the engine with its mix, buses and effects; no normalizing, no limiter. A scene's
 *     render never holds the scene's own level (ADR 0003), so a second run replaces the first and never adds to it. It
 *     plays muted tracks too, and so does the song: Mute in a scene is for playing the scene. Only the rows that the
 *     arrangement silences are left out, by name.
 *   - Solved: `solveKickMatch` of the arrangement contract.
 *   - Written: one `mix.setLevel` batch on the scenes' strips (one undo step, all or nothing).
 *
 * The kick of a scene is its kick tracks, through their buses. A scene without one (a drum loop with the kick inside
 * counts as such) is matched on its overall loudness, and its row says so.
 */

import {
  KICK_MATCH_DEFAULTS,
  kickMatchSummary,
  sceneBars,
  silentTracks,
  solveKickMatch,
  type ArrangementDoc,
  type KickMatchScene,
  type KickProfileScene,
  type Op,
} from '@signalsandsorcery/arranger-contract';
import type { KickLevelsOutcome, KickLevelsRequest, KickLevelsRow } from '../../shared/types/kick-levels.types';
import { makeDomainEvent, type DomainEvent } from '../../shared/types/domain-events';
import { isKickRole, normalizePluginRole } from '../../music-engine/constants/instrument-classification';
import type { KickLevelsReply } from './arranger/kick-levels-runner';
import type { LoudnessDetailResult, OnsetResult } from './audio-feature-service';
import { coreProjectArrangementId, readCoreArrangement } from './core-arrangement-doc';
import { followCoreArrangementEdit, openCoreArrangementStore } from './core-arrangement-store';
import { activeCoreDocument } from './core-document-runtime';
import { coreScenes, findCoreScene, type CoreScene, type CoreTrack } from './core-document';
import { exportIncludeList } from './core-scene-export';
import { endSceneCardDragUnlessCard } from './core-scene-level-ipc';
import { submitCoreIntents } from './core-write-context';
import { kickEventLoudness } from './kick-event-loudness';
import { renderHonestMix, type HonestRenderEngine } from './mir/eval-render';
import { SCENE_LEVEL_MAX_DB, clampSceneLevelDb } from './scene-level-store';
import { UserPlaybackActiveError } from './transition-render-lock';

export const SCENE_MATCH_ANALYSIS = 'core-1';

/** The parts a run uses (tests replace them). */
export interface SceneMatchDeps {
  engine(): Promise<HonestRenderEngine>;
  sampleRate(): Promise<number>;
  isPlaying(): Promise<boolean>;
  /** Runs `fn` while nothing else renders or plays. */
  withRenderLock<T>(fn: () => Promise<T>): Promise<T>;
  loudness(path: string): Promise<LoudnessDetailResult>;
  onsets(path: string): Promise<OnsetResult>;
  kickLoudness(path: string, onsetsSec: readonly number[]): number | null;
}

const RENDER_TIMEOUT_MS = 10 * 60 * 1000;

const realDeps: SceneMatchDeps = {
  async engine() {
    const { getSharedEngine } = await import('../../audio-engine/engine-client');
    return (await getSharedEngine()) as unknown as HonestRenderEngine;
  },
  async sampleRate() {
    const { getEngineSampleRate } = await import('./engine-sample-rate');
    return getEngineSampleRate();
  },
  async isPlaying() {
    const { getSharedEngine } = await import('../../audio-engine/engine-client');
    const engine = await getSharedEngine();
    // The transport is the scene deck's: the arrangement answers for itself.
    const [deck, song] = await Promise.all([engine.transportGetState(), engine.arrangementGetPosition()]);
    return (deck.ok && deck.data?.isPlaying === true) || (song.ok && song.data?.playing === true);
  },
  async withRenderLock<T>(fn: () => Promise<T>): Promise<T> {
    const { getTransitionRenderLock } = await import('./transition-render-lock');
    return getTransitionRenderLock().withLock(() => fn(), { kind: 'arrangement-prep', silent: true, timeoutMs: RENDER_TIMEOUT_MS });
  },
  async loudness(path) {
    const { measureLoudnessDetailed } = await import('./audio-feature-service');
    return measureLoudnessDetailed(path);
  },
  async onsets(path) {
    const { extractOnsets } = await import('./audio-feature-service');
    return extractOnsets(path);
  },
  kickLoudness: kickEventLoudness,
};

let deps: SceneMatchDeps = realDeps;

export function _setSceneMatchDepsForTests(next: Partial<SceneMatchDeps> | null): void {
  deps = next ? { ...realDeps, ...next } : realDeps;
}

const refuse = (errorCode: string, userMessage: string, error = userMessage): KickLevelsReply => ({ ok: false, errorCode, error, userMessage });

const isKick = (t: CoreTrack): boolean => isKickRole(normalizePluginRole(t.role));

/** Fewer hits than this say little about how loud the kick is. */
const ENOUGH_HITS = 2;

interface Heard {
  path: string;
  /** Adding this to a level read from the file undoes the render's trim. */
  undoDb: number;
}

async function render(scene: CoreScene, bpm: number, sampleRate: number, strips?: readonly string[]): Promise<Heard | null> {
  const r = await renderHonestMix(await deps.engine(), {
    sceneId: scene.id,
    geometry: { bpm, bars: scene.lengthBars, sampleRate, timeSignature: `${scene.meter.num}/${scene.meter.den}` },
    ...(strips ? { trackIds: strips } : {}),
  });
  if (!r.ok) {
    console.warn(`[SceneMatch] scene ${scene.id} was not rendered: ${r.reason}`);
    return null;
  }
  return { path: r.outputPath, undoDb: -r.appliedTrimDb };
}

/** When the kicks hit, in seconds: from their notes, or by listening where there are none (audio). Listening takes the hats and snares of a kit for kicks. */
async function kickTimes(kicks: readonly CoreTrack[], bpm: number, path: string): Promise<number[]> {
  const { kickOnsetsOfTracks } = await import('./core-plugin-hosting');
  const { onsetsQn } = await kickOnsetsOfTracks(kicks);
  if (onsetsQn.length > 0) return onsetsQn.map((qn) => (qn * 60) / bpm);
  return (await deps.onsets(path)).detection?.onsets ?? [];
}

const unmeasured = (scene: CoreScene): KickProfileScene => ({
  version: SCENE_MATCH_ANALYSIS,
  scene_id: scene.id,
  inputs_hash: '',
  no_kick: true,
  kel: null,
  confidence: { value: 0 },
  peaks: { true_peak_dbtp: Number.NaN },
  loudness: { integrated_lufs: Number.NaN },
});

async function profileOf(scene: CoreScene, bpm: number, sampleRate: number, silentInSong: ReadonlySet<string>, withKick: boolean): Promise<KickProfileScene> {
  const none = unmeasured(scene);
  const silent = new Set(scene.tracks.filter((t) => silentInSong.has(t.id)).map((t) => t.id));
  if (scene.tracks.every((t) => silent.has(t.id))) return none;
  // The strips a render of the scene plays, without the silent ones: one unit of each group of alternatives.
  let strips: string[];
  try {
    strips = await exportIncludeList(scene, silent);
  } catch (err: unknown) {
    console.warn(`[SceneMatch] scene ${scene.id} was not measured: ${err instanceof Error ? err.message : String(err)}`);
    return none;
  }
  const whole = await render(scene, bpm, sampleRate, silent.size > 0 ? strips : undefined);
  if (!whole) return none;
  const m = (await deps.loudness(whole.path)).measurement;
  if (!m || m.lufs === null || m.truePeakDbtp === null) return none;
  const profile: KickProfileScene = {
    ...none,
    peaks: { true_peak_dbtp: m.truePeakDbtp + whole.undoDb },
    loudness: { integrated_lufs: m.lufs + whole.undoDb },
  };
  const kicks = withKick ? scene.tracks.filter((t) => isKick(t) && strips.includes(t.id)) : [];
  if (kicks.length === 0) return profile;
  // A track named with its bus plays through that bus; named alone it would play without the bus's level and effects.
  const buses = kicks.map((t) => t.busId).filter((b): b is string => typeof b === 'string' && b !== '');
  const kick = await render(scene, bpm, sampleRate, [...new Set([...kicks.map((t) => t.id), ...buses])]);
  const onsets = kick ? await kickTimes(kicks, bpm, kick.path) : [];
  const level = kick && onsets.length > 0 ? deps.kickLoudness(kick.path, onsets) : null;
  if (!kick || level === null) return profile;
  return {
    ...profile,
    no_kick: false,
    kel: { median: level + kick.undoDb },
    confidence: onsets.length >= ENOUGH_HITS ? { value: 1 } : { value: 0.5, reasons: ['only one kick hit'] },
    kick_layers: kicks.map((t) => ({ track_id: t.id, share: 1 / kicks.length })),
  };
}

async function measureScene(sceneId: string, sampleRate: number, silentInSong: ReadonlySet<string>, withKick: boolean): Promise<KickProfileScene | null> {
  const doc = activeCoreDocument()?.doc;
  const scene = doc ? findCoreScene(doc.project, sceneId)?.scene : undefined;
  if (!doc || !scene) return null;
  return profileOf(scene, doc.project.tempo > 0 ? doc.project.tempo : 120, sampleRate, silentInSong, withKick);
}

function rowOf(s: KickMatchScene, p: KickProfileScene | undefined, scene: CoreScene | undefined, applied: boolean): KickLevelsRow {
  const finite = (n: number | undefined): number | null => (typeof n === 'number' && Number.isFinite(n) ? n : null);
  const level = scene?.levelDb ?? 0;
  const set = applied && s.gainDb !== null;
  return {
    sceneId: String(s.sceneId),
    name: scene?.name ?? String(s.sceneId),
    basis: s.basis,
    ...(s.reason ? { reason: s.reason } : {}),
    kickLayers: (p?.kick_layers ?? []).map((k) => scene?.tracks.find((t) => t.id === k.track_id)?.name ?? k.track_id),
    kickLufs: finite(p?.kel?.median),
    overallLufs: finite(p?.loudness.integrated_lufs),
    confidence: p?.no_kick === false ? s.confidence : null,
    peakDbtp: finite(p?.peaks.true_peak_dbtp),
    headroomDb: s.headroomDb,
    gainDb: s.gainDb,
    currentGainDb: set ? s.gainDb : level === 0 ? null : level,
    source: set ? 'kick-match' : level === 0 ? null : 'manual',
    ...(s.capped ? { capped: s.capped } : {}),
    ...(s.residualDb !== undefined ? { residualDb: s.residualDb } : {}),
    notes: s.reasons ?? [],
    stale: false,
  };
}

/** Faders hold tenths of a dB here: nearer than this is the same level. */
const SAME_LEVEL_DB = 0.05;
/** A plug-in can play its notes a little differently every time (measured: up to 0.5 dB), so with one in the arrangement scenes nearer than this are matched. */
const MATCHED_WITH_PLUGIN_DB = 0.95;
const hasPlugin = (s: CoreScene | undefined): boolean => !!s && [...s.tracks, ...s.buses].some(({ chain }) => chain.some((slot) => slot.type === 'external'));

/**
 * Measure, solve and (unless `apply` is false) set the levels. `who` is whose edit the level changes are announced as.
 */
export async function matchCoreScenes(
  req: KickLevelsRequest,
  who: 'user' | 'agent',
  progress: (pct: number, message: string) => void = () => undefined
): Promise<KickLevelsReply> {
  const start = activeCoreDocument();
  if (!start) return refuse('NO_PROJECT', 'The project document is not loaded yet.');
  const projectId = start.state.id;
  const read = await readCoreArrangement();
  if (!read.ok) return refuse(read.absence === 'unreadable' ? read.errorCode : 'ARRANGEMENT_EMPTY', read.error);
  const doc: ArrangementDoc = read.data.doc;
  const bars = sceneBars(doc);
  const silentInSong = new Set(silentTracks(doc, read.data.catalog).map(String));
  const arranged = coreScenes(start.doc.project).map((s) => s.scene.id).filter((id) => bars[id] !== undefined);
  const options: KickLevelsOutcome['options'] = {
    matchOn: req.matchOn ?? KICK_MATCH_DEFAULTS.matchOn,
    // A level cannot go above the top of the scene's fader.
    maxBoostDb: Math.min(Math.max(0, req.maxBoostDb ?? KICK_MATCH_DEFAULTS.maxBoostDb), SCENE_LEVEL_MAX_DB),
    maxCutDb: Math.abs(req.maxCutDb ?? KICK_MATCH_DEFAULTS.maxCutDb),
    ceilingDbtp: req.ceilingDbtp ?? KICK_MATCH_DEFAULTS.ceilingDbtp,
    exclude: [...(req.exclude ?? [])],
  };
  if (await deps.isPlaying().catch(() => false)) {
    return refuse('MEASURE_AFTER_PLAYBACK', 'The scenes are rendered to measure them: stop playback, then match again.');
  }
  const profiles: KickProfileScene[] = [];
  const sampleRate = await deps.sampleRate();
  try {
    for (const [i, id] of arranged.entries()) {
      progress(5 + Math.round((85 * i) / arranged.length), `Measuring scene ${i + 1} of ${arranged.length}`);
      const p = await deps.withRenderLock(() => measureScene(id, sampleRate, silentInSong, options.matchOn === 'kick'));
      if (activeCoreDocument()?.state.id !== projectId) return refuse('PROJECT_CHANGED', 'Another project was opened while the scenes were measured. Nothing was changed.');
      if (p) profiles.push(p);
    }
  } catch (err: unknown) {
    if (err instanceof UserPlaybackActiveError) return refuse('MEASURE_AFTER_PLAYBACK', 'The scenes are rendered to measure them: stop playback, then match again.');
    const why = err instanceof Error ? err.message : String(err);
    return refuse('MEASURE_FAILED', `The scenes could not be measured. Nothing was changed. (${why})`, why);
  }

  const now = activeCoreDocument();
  if (!now || now.state.id !== projectId) return refuse('PROJECT_CHANGED', 'Another project was opened while the scenes were measured. Nothing was changed.');
  const scenes = new Map(coreScenes(now.doc.project).map((s): [string, CoreScene] => [s.scene.id, s.scene]));
  const result = solveKickMatch({ version: SCENE_MATCH_ANALYSIS, scenes: profiles.filter((p) => scenes.has(p.scene_id)) }, { ...options, bars });
  let status: KickLevelsOutcome['status'] = result.status === 'matched' ? 'dry-run' : result.status;
  if (result.status === 'matched' && req.apply !== false) {
    const writes = result.scenes.flatMap((s) => {
      const scene = scenes.get(String(s.sceneId));
      if (!scene || s.gainDb === null) return [];
      const levelDb = clampSceneLevelDb(s.gainDb);
      return Math.abs(levelDb - scene.levelDb) < SAME_LEVEL_DB ? [] : [{ sceneId: scene.id, levelDb }];
    });
    const near = arranged.some((id) => hasPlugin(scenes.get(id))) ? MATCHED_WITH_PLUGIN_DB : SAME_LEVEL_DB;
    const clearOps: Op[] = result.scenes.flatMap((s) =>
      s.gainDb !== null && doc.sceneGains?.[s.sceneId] !== undefined
        ? [{ op: 'set_scene_gain' as const, sceneId: s.sceneId, gain: null }]
        : []
    );
    const matched = clearOps.length === 0 && writes.every((w) => Math.abs(w.levelDb - (scenes.get(w.sceneId)?.levelDb ?? 0)) < near);
    status = matched ? 'already-matched' : 'applied';
    if (!matched) {
      if (writes.length > 0) {
        for (const w of writes) endSceneCardDragUnlessCard(w.sceneId);
        const w = await submitCoreIntents(writes.map((x) => ({ command: 'mix.setLevel', params: { strip: x.sceneId, levelDb: x.levelDb } })));
        if (!w.ok) return refuse(w.errorCode ?? 'SCENE_LEVEL_FAILED', `The scene levels could not be set. Nothing was changed. (${w.error ?? w.errorCode ?? 'refused'})`, w.error);
        await announce(writes.map((x) => makeDomainEvent('scene:level-changed', x, { provenance: who })));
      }
      if (clearOps.length > 0) {
        const opened = await openCoreArrangementStore('match_scene_levels');
        if (opened.ok) {
          await opened.store.apply('match_scene_levels', clearOps, 'Clear legacy sceneGains');
        }
      } else {
        // The arrangement plays the levels it was started with.
        const which = coreProjectArrangementId();
        if (which.ok) await followCoreArrangementEdit(which.arrangementId);
      }
    }
  }
  // Matched already: the levels told are the ones the scenes have.
  const told = status !== 'already-matched' ? result
    : { ...result, scenes: result.scenes.map((s) => (s.gainDb === null ? s : { ...s, gainDb: scenes.get(String(s.sceneId))?.levelDb ?? s.gainDb })) };
  const sentence = kickMatchSummary(told, (id) => scenes.get(String(id))?.name ?? String(id));
  const byId = new Map(profiles.map((p): [string, KickProfileScene] => [p.scene_id, p]));
  return {
    ok: true,
    data: {
      status,
      summary:
        status === 'already-matched' ? `Already matched — ${sentence}` : status === 'dry-run' ? `Would match: ${sentence}` : status === 'empty' ? 'No scenes in the arrangement to match.' : sentence,
      kickTargetLufs: result.kickTargetLufs,
      overallTargetLufs: result.overallTargetLufs,
      ceilingDbtp: result.ceilingDbtp,
      rows: told.scenes.map((s) => rowOf(s, byId.get(String(s.sceneId)), scenes.get(String(s.sceneId)), status === 'applied' || status === 'already-matched')),
      options,
      analysis: result.analysis,
      pass: result.pass,
    },
  };
}

async function announce(events: DomainEvent[]): Promise<void> {
  const { DomainEventBus } = await import('./domain-event-bus');
  for (const e of events) DomainEventBus.getInstance().emit(e);
}

/**
 * Automatically balance scene loudness (`matchOn: 'overall'`, pure linear `scene.levelDb` trims with true-peak headroom,
 * clearing legacy `doc.sceneGains`) once all arranged scenes' freezable tracks are frozen.
 * Because every track is already a frozen WAV stem at that point, measuring the scenes requires zero VST3 host warm-up.
 */
export async function autoBalanceScenesAfterFreeze(who: 'user' | 'agent'): Promise<KickLevelsReply | null> {
  try {
    const start = activeCoreDocument();
    if (!start) return null;
    const read = await readCoreArrangement();
    if (!read.ok) return null;
    const bars = sceneBars(read.data.doc);
    const arranged = coreScenes(start.doc.project).map((s) => s.scene).filter((s) => bars[s.id] !== undefined);
    if (arranged.length < 2) return null;
    const { isCoreTrackFrozen } = await import('./core-track-freeze');
    let anyChainTracks = false;
    for (const s of arranged) {
      for (const tr of s.tracks) {
        if (tr.chain.length === 0) continue;
        anyChainTracks = true;
        if (!isCoreTrackFrozen(tr)) return null;
      }
    }
    if (!anyChainTracks) return null;
    return await matchCoreScenes({ matchOn: 'overall', apply: true }, who);
  } catch (err) {
    console.warn(`[SceneMatch] auto-balance after freeze skipped: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

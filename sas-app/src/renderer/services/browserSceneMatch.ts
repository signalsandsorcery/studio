/**
 * "Match scene levels" on Web, with Desktop's rules (core-scene-match.ts): each scene of the arrangement is rendered as
 * its export is, without the scene's own level, measured, and given one level, so that all play equally loud or with
 * equally loud kicks. Mute in a scene is for playing the scene, and the song plays those tracks too: only the rows that the
 * arrangement silences are left out. A second run replaces the first.
 */
import {
  KICK_MATCH_DEFAULTS, kickMatchSummary, sceneBars, silentTracks, solveKickMatch,
  type KickMatchScene, type KickProfileScene, type SceneCatalog,
} from '@signalsandsorcery/arranger-contract';
import { hitLoudness, integratedLoudness, kWeightedPower, truePeakDb } from '../../shared/audio/loudness';
import { clampSceneBars } from '../../shared/utils/bars-clamp';
import { barsToQn } from '../../shared/utils/time-signature';
import type { KickLevelsOutcome, KickLevelsRequest, KickLevelsRow } from '../../shared/types/kick-levels.types';
import { sceneKicks } from './browserBusShape';
import { stemInputs } from './browserFreezeRender';
import { BUS_MAX_DB, toSceneLevelDb } from './browserMixer';
import { getBrowserPluginStateStore, type BrowserPluginTrack } from './browserPluginState';
import type { BrowserProjectState, BrowserSceneRecord } from './browserProjectPersistence';
import { SCENE_RATE, exportedTracks, renderScene } from './browserSceneExport';

const ANALYSIS = 'web-1';
/** Faders hold tenths of a dB: nearer than this is the same level. */
const SAME_LEVEL_DB = 0.05;
/** Fewer hits than this say little about how loud the kick is. */
const ENOUGH_HITS = 2;

async function profileOf(scene: BrowserSceneRecord, silentInSong: ReadonlySet<string>, bpm: number, withKick: boolean): Promise<KickProfileScene> {
  const none: KickProfileScene = {
    version: ANALYSIS, scene_id: scene.id, inputs_hash: '', no_kick: true, kel: null, confidence: { value: 0 },
    peaks: { true_peak_dbtp: Number.NaN }, loudness: { integrated_lufs: Number.NaN },
  };
  const heard = getBrowserPluginStateStore().listSceneTracks(scene.id)
    .filter((track) => !silentInSong.has(track.id));
  const tracks = exportedTracks(heard);
  const render = async (some: readonly BrowserPluginTrack[]): Promise<Float32Array[] | null> => {
    try {
      return await renderScene(scene, some, bpm);
    } catch (error) {
      console.warn(`Scene ${scene.id} was not measured:`, error);
      return null;
    }
  };
  const whole = tracks.length > 0 ? await render(tracks) : null;
  const loud = whole && integratedLoudness(kWeightedPower(whole, SCENE_RATE), SCENE_RATE);
  const peak = whole && truePeakDb(whole);
  if (loud === null || peak === null) return none;
  const profile: KickProfileScene = { ...none, peaks: { true_peak_dbtp: peak }, loudness: { integrated_lufs: loud } };
  if (!withKick) return profile;

  const sceneQn = barsToQn(clampSceneBars(scene.bars), scene.timeSignature);
  const hits = (some: readonly BrowserPluginTrack[]): number[] => sceneKicks(some.map((track) => {
    const { midiNotes, loopBeats } = stemInputs(track);
    return { role: track.role, notes: midiNotes ?? [], loopQn: loopBeats ?? 0 };
  }), '', sceneQn).onsetsQn;
  const kicks = tracks.filter((track) => hits([track]).length > 0);
  const alone = kicks.length > 0 ? await render(kicks) : null;
  const onsets = hits(kicks).map((qn) => (qn * 60) / bpm);
  const level = alone && hitLoudness(kWeightedPower(alone, SCENE_RATE), SCENE_RATE, onsets);
  if (level === null) return profile;
  return {
    ...profile, no_kick: false, kel: { median: level },
    confidence: onsets.length >= ENOUGH_HITS ? { value: 1 } : { value: 0.5, reasons: ['only one kick hit'] },
    kick_layers: kicks.map((track) => ({ track_id: track.id, share: 1 / kicks.length })),
  };
}

function rowOf(solved: KickMatchScene, profile: KickProfileScene | undefined, name: string, level: number, applied: boolean): KickLevelsRow {
  const finite = (n: number | undefined): number | null => (typeof n === 'number' && Number.isFinite(n) ? n : null);
  const set = applied && solved.gainDb !== null;
  const names = new Map(getBrowserPluginStateStore().listSceneTracks(String(solved.sceneId)).map((track) => [track.id, track.name]));
  return {
    sceneId: String(solved.sceneId), name, basis: solved.basis,
    ...(solved.reason ? { reason: solved.reason } : {}),
    kickLayers: (profile?.kick_layers ?? []).map((kick) => names.get(kick.track_id) ?? kick.track_id),
    kickLufs: finite(profile?.kel?.median), overallLufs: finite(profile?.loudness.integrated_lufs),
    confidence: profile?.no_kick === false ? solved.confidence : null,
    peakDbtp: finite(profile?.peaks.true_peak_dbtp), headroomDb: solved.headroomDb, gainDb: solved.gainDb,
    currentGainDb: set ? solved.gainDb : level === 0 ? null : level,
    source: set ? 'kick-match' : level === 0 ? null : 'manual',
    ...(solved.capped ? { capped: solved.capped } : {}),
    ...(solved.residualDb !== undefined ? { residualDb: solved.residualDb } : {}),
    notes: solved.reasons ?? [], stale: false,
  };
}

export interface SceneLevelWrite { sceneId: string; levelDb: number }

/** Measures and solves. `write` sets the levels as one step and says whether that worked; it is not called for a dry run. */
export async function matchScenes(
  project: BrowserProjectState, catalog: SceneCatalog, bpm: number, req: KickLevelsRequest,
  write: (levels: SceneLevelWrite[]) => Promise<void>,
): Promise<KickLevelsOutcome> {
  const doc = project.arrangement!;
  const bars = sceneBars(doc);
  const silent = new Set(silentTracks(doc, catalog).map(String));
  const options: KickLevelsOutcome['options'] = {
    matchOn: req.matchOn ?? KICK_MATCH_DEFAULTS.matchOn,
    // A level cannot go above the top of the scene's fader.
    maxBoostDb: Math.min(Math.max(0, req.maxBoostDb ?? KICK_MATCH_DEFAULTS.maxBoostDb), BUS_MAX_DB),
    maxCutDb: Math.abs(req.maxCutDb ?? KICK_MATCH_DEFAULTS.maxCutDb),
    ceilingDbtp: req.ceilingDbtp ?? KICK_MATCH_DEFAULTS.ceilingDbtp,
    exclude: [...(req.exclude ?? [])],
  };
  const scenes = new Map(catalog.scenes.filter(({ id }) => bars[id] !== undefined)
    .map(({ id, name }) => [String(id), { name, level: project.scenes[id].levelDb ?? 0 }]));
  const profiles: KickProfileScene[] = [];
  for (const id of scenes.keys()) profiles.push(await profileOf(project.scenes[id], silent, bpm, options.matchOn === 'kick'));

  const solved = solveKickMatch({ version: ANALYSIS, scenes: profiles }, { ...options, bars });
  let status: KickLevelsOutcome['status'] = solved.status === 'matched' ? 'dry-run' : solved.status;
  const levelOf = (id: unknown): number => scenes.get(String(id))?.level ?? 0;
  if (solved.status === 'matched' && req.apply !== false) {
    const levels = solved.scenes.flatMap(({ sceneId, gainDb }) => {
      if (gainDb === null) return [];
      const levelDb = toSceneLevelDb(gainDb);
      return Math.abs(levelDb - levelOf(sceneId)) < SAME_LEVEL_DB ? [] : [{ sceneId: String(sceneId), levelDb }];
    });
    status = levels.length > 0 ? 'applied' : 'already-matched';
    if (levels.length > 0) await write(levels);
  }
  // Matched already: the levels told are the ones the scenes have.
  const told = status !== 'already-matched' ? solved
    : { ...solved, scenes: solved.scenes.map((one) => (one.gainDb === null ? one : { ...one, gainDb: levelOf(one.sceneId) })) };
  const sentence = kickMatchSummary(told, (id) => scenes.get(String(id))?.name ?? String(id));
  const byId = new Map(profiles.map((profile) => [profile.scene_id, profile]));
  return {
    status,
    summary: status === 'already-matched' ? `Already matched — ${sentence}` : status === 'dry-run' ? `Would match: ${sentence}`
      : status === 'empty' ? 'No scenes in the arrangement to match.' : sentence,
    kickTargetLufs: solved.kickTargetLufs, overallTargetLufs: solved.overallTargetLufs, ceilingDbtp: solved.ceilingDbtp,
    rows: told.scenes.map((one) => rowOf(one, byId.get(String(one.sceneId)), scenes.get(String(one.sceneId))?.name ?? String(one.sceneId),
      levelOf(one.sceneId), status === 'applied' || status === 'already-matched')),
    options, analysis: solved.analysis, pass: solved.pass,
  };
}

/**
 * S-270 / S-321 — the hand-set scene level (arrangement_set_scene_gain on a legacy project: D-167's one level).
 * S-591C: "Match scene levels" (runKickLevels) ran on the legacy arrangement runtime and is gone with it (that runtime
 * could never be built once the music DB was retired; on a core project Match is a D-671 preview limitation).
 */

import type { KickLevelsOutcome } from '../../../shared/types/kick-levels.types';
import type { SceneLevelAnnounce, SceneLevelWrite, SetSceneLevelsResult } from '../scene-level-service';

export interface KickLevelsRunDeps {
  /** Writes scene levels (default: the app's SceneLevelService, announcing as `announce`). */
  writeLevels?(writes: readonly SceneLevelWrite[]): Promise<SetSceneLevelsResult>;
  /** Who the level changes are announced as (default 'agent'). */
  announce?: SceneLevelAnnounce;
}

async function writeSceneLevels(deps: Pick<KickLevelsRunDeps, 'writeLevels' | 'announce'>, writes: readonly SceneLevelWrite[]): Promise<SetSceneLevelsResult> {
  if (deps.writeLevels) return deps.writeLevels(writes);
  const { getSceneLevelService } = await import('../scene-level-service');
  return getSceneLevelService().setLevels(writes, deps.announce ?? 'agent');
}

/** What the runner answers (the IPC reply / the tool's failure have the same codes). */
export type KickLevelsReply =
  | { ok: true; data: KickLevelsOutcome }
  | { ok: false; errorCode: string; error: string; userMessage: string };

const refuse = (errorCode: string, userMessage: string, error = userMessage): KickLevelsReply => ({ ok: false, errorCode, error, userMessage });

/**
 * A hand-set scene level (arrangement_set_scene_gain, the Match panel's reset): since D-167 the
 * scene's ONE level — the value its card's fader shows; null = 0 dB. Any legacy scene gain is absorbed.
 */
export async function setSceneGain(
  projectId: string,
  sceneId: string,
  gainDb: number | null,
  announce: SceneLevelAnnounce,
  deps: Pick<KickLevelsRunDeps, 'writeLevels'> = {}
): Promise<KickLevelsReply | { ok: true; data: true }> {
  const result = await writeSceneLevels({ ...deps, announce }, [{ sceneId, levelDb: gainDb ?? 0 }]);
  if (result.ok) return { ok: true, data: true };
  if (result.reason === 'not_found') return refuse('SCENE_NOT_FOUND', 'That scene is not in this project.');
  if (result.reason === 'no_project') return refuse('NO_PROJECT', result.message);
  return refuse(result.reason === 'unsupported' ? 'SCENE_LEVEL_UNSUPPORTED' : 'SCENE_LEVEL_FAILED', result.message);
}

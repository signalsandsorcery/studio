/**
 * Scene Render Mastering Service
 *
 * Re-renders a scene's WAV through a destructive mastering chain (gain +
 * brick limiter today; future: compressor, EQ, …) and atomically commits
 * the result. Mirrors the safety properties of the v1 transition pipeline:
 *
 *   1. Acquired under the global render lock (`transition-render-lock`)
 *      with `silent: true` so the transition UI hook does not flash —
 *      the scene UI uses its own per-card spinner. The lock still stops
 *      both decks before the render begins (the C++ engine cannot bounce
 *      a scene while a deck is playing it).
 *   2. The legacy engine renders to its chosen `outputPath`; we apply the
 *      mastering chain to a sibling tempfile and `rename(tmp → final)` so
 *      the rendered WAV either swaps cleanly or is left untouched.
 *   3. Renders-row update + applied-config commit happen in a single
 *      `db.transaction()`. Optimistic concurrency on `applied_version`
 *      means a racing re-render fails the loser at commit time without
 *      DB drift.
 *
 * On any failure: the temp file is unlinked, the renders row is not
 * updated, and the staged config keeps its current `config_version` so
 * the UI's Render button stays visible.
 */

import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';
import type { ApplyMasteringChainResult } from '../utils/wav-mastering';
import type { SceneRenderConfig } from '../../shared/types/scene-render-config.types';

export interface ReRenderSceneWithConfigArgs {
  projectId: string;
  sceneId: string;
  bpm: number;
  bars: number;
}

export interface ReRenderSceneWithConfigResult {
  filePath: string;
  renderId: string;
  appliedVersion: number;
  appliedConfig: SceneRenderConfig;
  durationSeconds: number;
  mastering: ApplyMasteringChainResult;
}

/**
 * Re-render the scene using its currently staged mastering config and
 * atomically commit the result. The caller is responsible for having
 * written the new config via `setSceneRenderConfig` first — this service
 * snapshots the staged value at start and uses that for the entire run.
 */
export async function reRenderSceneWithConfig(
  args: ReRenderSceneWithConfigArgs,
): Promise<ReRenderSceneWithConfigResult> {
  const { projectId, sceneId, bars } = args;
  // The staged config, the renders row and the applied version were the retired music DB's (D-672): its first read
  // (getSceneRenderConfig) refused, so nothing below it ran. render_ensure is core-routed on a core project.
  throw new LegacyDatabaseRetiredError(`scene mastering re-render: ${sceneId} (${projectId}, ${bars} bars)`);
}

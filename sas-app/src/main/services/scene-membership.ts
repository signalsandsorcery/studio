/**
 * Scene membership checks that keep bussed tracks inside their panel bus —
 * gap G3 of S-027 (2026-09-26).
 *
 * `engine.addTrackToScene(track, scene)` MOVES the track to be a direct child
 * of the scene folder. The engine's idempotency guard (SceneManager GUARD 4)
 * only no-ops when the track is ALREADY a direct child, so calling it on a
 * track that sits inside a panel bus (a submix folder nested under the scene)
 * pulls the track back out of its bus. The project-load paths call it for
 * every preserved/reused track, so every bussed track was un-bussed on each
 * open until its panel's first bus read, and anything rendered in between was
 * dry of the bus.
 *
 * The engine already reports scene membership ANCESTOR-derived
 * (`SceneInfo.trackIds` walks the whole subtree, bus children included), so a
 * track that is anywhere inside the target scene needs no move at all. These
 * helpers skip the RPC in exactly that case and fall back to today's call
 * whenever membership cannot be read — never worse than before.
 */

import type { BridgeResult, SceneInfo } from '../../audio-engine/bridge-interface';

/** engine scene folder id → ids of every track in its subtree. */
export type SceneMembership = ReadonlyMap<string, ReadonlySet<string>>;

export interface SceneMembershipEngine {
  getSceneList(): Promise<BridgeResult<SceneInfo[]>>;
  addTrackToScene(trackId: string, sceneId: string): Promise<BridgeResult<void>>;
}

export interface SceneInfoEngine {
  getSceneInfo(sceneId: string): Promise<BridgeResult<SceneInfo>>;
}

/** One `scene.list` → the membership of every scene; null when unavailable. */
export async function readSceneMembership(
  engine: Pick<SceneMembershipEngine, 'getSceneList'>
): Promise<SceneMembership | null> {
  try {
    const listed = await engine.getSceneList();
    if (!listed.ok || !listed.data) return null;
    const membership = new Map<string, ReadonlySet<string>>();
    for (const scene of listed.data) {
      membership.set(scene.id, new Set(scene.trackIds ?? []));
    }
    return membership;
  } catch {
    return null;
  }
}

export type AddTrackToSceneOutcome =
  | { status: 'already-member' }
  | { status: 'added' }
  | { status: 'failed'; error: string };

/**
 * `addTrackToScene` unless the track already lives anywhere in that scene's
 * subtree (directly, or inside one of its panel buses). With no membership
 * snapshot (null), it calls the engine exactly as before.
 */
export async function addTrackToSceneUnlessMember(
  engine: Pick<SceneMembershipEngine, 'addTrackToScene'>,
  engineTrackId: string,
  engineSceneId: string,
  membership: SceneMembership | null
): Promise<AddTrackToSceneOutcome> {
  if (membership?.get(engineSceneId)?.has(engineTrackId)) {
    return { status: 'already-member' };
  }
  const result = await engine.addTrackToScene(engineTrackId, engineSceneId);
  if (result.ok) return { status: 'added' };
  return { status: 'failed', error: result.error ?? 'Unknown error' };
}

/**
 * Is the track anywhere inside the scene's subtree? `null` when the engine
 * could not say (the caller then keeps its old behaviour).
 */
export async function isTrackInSceneSubtree(
  engine: SceneInfoEngine,
  engineTrackId: string,
  engineSceneId: string
): Promise<boolean | null> {
  try {
    const info = await engine.getSceneInfo(engineSceneId);
    if (!info.ok || !info.data || !Array.isArray(info.data.trackIds)) return null;
    return info.data.trackIds.includes(engineTrackId);
  } catch {
    return null;
  }
}

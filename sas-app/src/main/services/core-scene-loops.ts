/**
 * S-651 (sas-engine-core ADR 0006 amendment S-651 SL1-SL3, mgmt's ruling on #47): scene loop ranges (the "loop
 * markers") on a project of the engine core. The core owns them: run state keyed by document and scene, never in the
 * package, never an undo step, refitted at a length change (v1's clampToBars) and pruned when the scene goes, at an
 * open too. So on a core project the app keeps NO copy (no SceneLoopRangeService entry, no transport.setLoopRange):
 *   - `setCoreSceneLoopRange` sends `scene.setLoopRange` and answers in `setSceneLoopRangeAndSync`'s shape, so the tool
 *     and the `scene:setLoopRange` IPC handler (the marker drag) keep their replies;
 *   - `getCoreSceneLoopRanges` reads `scene.getLoopRanges` in SceneLoopRangeService.getMany's shape;
 *   - `relayCoreSceneLoopEvent` turns the core's `event.sceneLoopRangeChanged` (a set, a refit, a prune, from any
 *     client) into the app's `scene:loop-range-changed`. The one exception (mgmt's fold on #47): the tool
 *     `scene_set_loop_range` returns that event in its reply, as v1 does, so the relay skips the core's echo of that
 *     same set (`expectCoreSceneLoopEcho`: the same scene and range, announced before the call, kept until the echo is
 *     heard or ECHO_GRACE_MS after the call).
 * No function here reads or writes the music DB.
 */

import type { BridgeResult } from '../../audio-engine/bridge-interface';
import type { CoreSceneLoopReply } from '../../audio-engine/engine-mixins/scene-project-midi';
import type { SceneLoopRange } from '../../shared/utils/scene-loop-range';
import type { SetSceneLoopRangeSyncResult } from '../ipc-handlers/loop-bars-sync';

/** The engine seam: the core's two loop-range methods (the shared engine's mixin; a fake in the tests). */
export interface CoreSceneLoopEngine {
  sceneSetLoopRange(sceneId: string, range: SceneLoopRange | null): Promise<BridgeResult<CoreSceneLoopReply>>;
  sceneGetLoopRanges(): Promise<BridgeResult<{ ranges: Record<string, SceneLoopRange> }>>;
}

let engineOverride: (() => Promise<CoreSceneLoopEngine>) | null = null;

/** Tests: the fake core. */
export function _setCoreSceneLoopEngineForTests(f: (() => Promise<CoreSceneLoopEngine>) | null): void {
  engineOverride = f;
}

async function engine(): Promise<CoreSceneLoopEngine> {
  if (engineOverride) return engineOverride();
  const { getSharedEngine } = await import('../../audio-engine/engine-client');
  return (await getSharedEngine()) as unknown as CoreSceneLoopEngine;
}

function rangeOf(startBar: unknown, endBar: unknown): SceneLoopRange | null {
  return typeof startBar === 'number' && typeof endBar === 'number' ? { startBar, endBar } : null;
}

/**
 * Set (`range`) or clear (`null`) a scene's loop range on the core. The core validates against the scene's length
 * (v1's normalizeLoopRange: 0-based integer bars, an exclusive end, one bar at least; a whole-scene range clears) and,
 * when the scene is playing on loop-a, applies it live (phase 2, on the core's clock A window).
 */
export async function setCoreSceneLoopRange(sceneId: string, range: SceneLoopRange | null): Promise<SetSceneLoopRangeSyncResult> {
  const r = await (await engine()).sceneSetLoopRange(sceneId, range);
  if (!r.ok || !r.data) {
    const reason = r.errorCode === 'INVALID_LOOP_RANGE' || r.errorCode === 'INVALID_PARAMS'
      ? 'invalid_range'
      : r.errorCode === 'SCENE_NOT_FOUND'
        ? 'not_found'
        : r.errorCode === 'NO_PROJECT'
          ? 'no_project'
          : undefined;
    return { success: false, error: r.error ?? 'The new engine did not set the loop range', ...(reason ? { reason } : {}) };
  }
  return { success: true, range: rangeOf(r.data.startBar, r.data.endBar), sceneBars: r.data.sceneBars };
}

/** The ranges of `sceneIds` (null: none), as SceneLoopRangeService.getMany answers. */
export async function getCoreSceneLoopRanges(sceneIds: readonly string[]): Promise<Record<string, SceneLoopRange | null>> {
  const r = await (await engine()).sceneGetLoopRanges();
  if (!r.ok) throw new Error(r.error ?? 'The new engine did not read the loop ranges');
  const all = r.data?.ranges ?? {};
  const out: Record<string, SceneLoopRange | null> = {};
  for (const id of sceneIds) {
    const v = all[id];
    out[id] = v ? rangeOf(v.startBar, v.endBar) : null;
  }
  return out;
}

/** How long after its call a set's echo is still skipped (the core tells its event before its reply; the relay runs
 * a turn later). */
export const ECHO_GRACE_MS = 2000;

interface Echo {
  sceneId: string;
  range: SceneLoopRange | null;
  /** Infinity while the call is in flight. */
  until: number;
}

const echoes: Echo[] = [];

/** One expected echo: `settle()` after a successful call (the grace starts), `cancel()` after a refused one. */
export interface CoreSceneLoopEcho {
  settle(): void;
  cancel(): void;
}

/**
 * Announce a set whose `scene:loop-range-changed` the caller returns itself (the tool): the core's echo of it, the
 * same scene and `range` (null: cleared, a whole-scene range included), is skipped once.
 */
export function expectCoreSceneLoopEcho(sceneId: string, range: SceneLoopRange | null): CoreSceneLoopEcho {
  const e: Echo = { sceneId, range, until: Number.POSITIVE_INFINITY };
  echoes.push(e);
  const drop = (): void => {
    const i = echoes.indexOf(e);
    if (i >= 0) echoes.splice(i, 1);
  };
  return {
    settle: (): void => {
      e.until = Date.now() + ECHO_GRACE_MS;
    },
    cancel: drop,
  };
}

/** Whether this event is an announced set's echo (consumed when it is). */
function takeEcho(sceneId: string, r: SceneLoopRange | null): boolean {
  const now = Date.now();
  for (let i = echoes.length - 1; i >= 0; i--) {
    if (echoes[i].until < now) echoes.splice(i, 1);
  }
  const i = echoes.findIndex(
    (e) => e.sceneId === sceneId && (e.range?.startBar ?? null) === (r?.startBar ?? null) && (e.range?.endBar ?? null) === (r?.endBar ?? null)
  );
  if (i < 0) return false;
  echoes.splice(i, 1);
  return true;
}

/** Tests: forget every announced echo. */
export function _resetCoreSceneLoopEchoesForTests(): void {
  echoes.length = 0;
}

/** The core's `event.sceneLoopRangeChanged {sceneId, startBar, endBar}` as the app's `scene:loop-range-changed`. */
export async function relayCoreSceneLoopEvent(params: Record<string, unknown> | undefined): Promise<void> {
  const sceneId = params?.sceneId;
  if (typeof sceneId !== 'string' || sceneId === '') return;
  const r = rangeOf(params?.startBar, params?.endBar);
  if (takeEcho(sceneId, r)) return;
  const [{ DomainEventBus }, { makeDomainEvent }] = await Promise.all([
    import('./domain-event-bus'),
    import('../../shared/types/domain-events'),
  ]);
  DomainEventBus.getInstance().emit(
    makeDomainEvent(
      'scene:loop-range-changed',
      { sceneId, startBar: r?.startBar ?? null, endBar: r?.endBar ?? null },
      { provenance: 'system' }
    )
  );
}

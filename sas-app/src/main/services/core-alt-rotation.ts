/**
 * S-733 (sas-engine-core ADR 0003 amendment S-674 §9 / §10 / §14, l2-package 47ec4151): alt-group rotation on a project
 * of the engine core. The core rotates alt groups itself (its rotors, one unit per deck-A loop) and owns the pointer and
 * the pins (control's run state: never persisted, not undoable, cleared when another project opens). So on a core
 * project the app keeps NO copy: v1's in-memory store (alt-track-playback-service `setPinned` / `getPinStates` /
 * `getActiveStates`) is the legacy engine's only.
 *   - `readCoreAltGroups(sceneId)` reads `altGroups.getState {sceneId}`: the pool, the unit sounding now, the pin and
 *     why the rotor is held (`loopRange` / `solo` from deck A's schedule, `pin`);
 *   - `setCoreAltGroupPinned(sceneId, groupId, pinned)` sends `altGroups.setPinned` (a parameter write, no recompile);
 *   - `coreActiveDbId` names the active unit's representative as v1's status does (rotation.ts: the lowest-id eligible
 *     member of the unit; on core a member's `dbId` is its track id).
 * No function here reads or writes the music DB (D-488).
 */

import type { BridgeResult } from '../../audio-engine/bridge-interface';
import type { CoreAltGroupState, CoreAltGroupsState, CoreAltSetPinnedReply } from '../../audio-engine/engine-mixins/scene-project-midi';
import type { Remediation, RemediationCategory } from '../../shared/types/tool-result';
import { engineCause } from './engine-refusal';
import { engineFailureRemediation, mkRemediation } from './next-steps-engine';

/** The engine seam: the core's two alt-group methods (the shared engine's mixin; a fake in the tests). */
export interface CoreAltRotationEngine {
  altGroupsGetState(sceneId: string): Promise<BridgeResult<CoreAltGroupsState>>;
  altGroupsSetPinned(sceneId: string, groupId: string, pinned: boolean): Promise<BridgeResult<CoreAltSetPinnedReply>>;
}

let engineOverride: (() => Promise<CoreAltRotationEngine>) | null = null;

/** Tests: the fake core. */
export function _setCoreAltRotationEngineForTests(f: (() => Promise<CoreAltRotationEngine>) | null): void {
  engineOverride = f;
}

async function engine(): Promise<CoreAltRotationEngine> {
  if (engineOverride) return engineOverride();
  const { getSharedEngine } = await import('../../audio-engine/engine-client');
  return (await getSharedEngine()) as unknown as CoreAltRotationEngine;
}

/** A refused core call, in the core's own words and code. */
export interface CoreAltRotationFailure {
  ok: false;
  error: string;
  errorCode?: string;
  details?: unknown;
}

export type CoreAltRead = { ok: true; state: CoreAltGroupsState } | CoreAltRotationFailure;

function failure(r: BridgeResult<unknown>, what: string): CoreAltRotationFailure {
  return { ok: false, error: r.error ?? `The new engine did not ${what}`, ...(r.errorCode ? { errorCode: r.errorCode } : {}), ...(r.details !== undefined ? { details: r.details } : {}) };
}

/** The call, or its throw (no engine connection) as a failure: a panel mount or a status never throws for it. */
async function attempt<T>(what: string, f: (e: CoreAltRotationEngine) => Promise<BridgeResult<T>>): Promise<BridgeResult<T>> {
  try {
    return await f(await engine());
  } catch (error: unknown) {
    return { ok: false, error: `The new engine did not ${what}: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/** One scene's groups as the core rotates them (`altGroups.getState`). */
export async function readCoreAltGroups(sceneId: string): Promise<CoreAltRead> {
  const r = await attempt('read the alt-group rotation', (e) => e.altGroupsGetState(sceneId));
  if (!r.ok || !r.data || !Array.isArray(r.data.groups)) return failure(r, 'read the alt-group rotation');
  return { ok: true, state: r.data };
}

/** Pin (`true`) or unpin a group on the core (`altGroups.setPinned`): session-only, not an undo step. */
export async function setCoreAltGroupPinned(
  sceneId: string,
  groupId: string,
  pinned: boolean
): Promise<{ ok: true; pinned: boolean } | CoreAltRotationFailure> {
  const r = await attempt(`${pinned ? 'pin' : 'unpin'} the alt group`, (e) => e.altGroupsSetPinned(sceneId, groupId, pinned));
  if (!r.ok || !r.data) return failure(r, `${pinned ? 'pin' : 'unpin'} the alt group`);
  return { ok: true, pinned: r.data.pinned === true };
}

/**
 * S-740: the tracks a render of this scene leaves out (every group's `bakeExcluded`, S-726): the core's own bake, so
 * an explicit list the app builds names exactly what a whole-scene render bakes. A core before S-726 sends none.
 */
export function coreBakeExcluded(state: CoreAltGroupsState): Set<string> {
  const out = new Set<string>();
  for (const g of state.groups) for (const id of Array.isArray(g.bakeExcluded) ? g.bakeExcluded : []) if (typeof id === 'string') out.add(id);
  return out;
}

/** The groupId → true map of a scene's pinned groups (v1's `getPinStates` shape). */
export function corePinStates(state: CoreAltGroupsState): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const g of state.groups) if (g.pinned === true) out[g.groupId] = true;
  return out;
}

/**
 * The unit sounding now (an order): the core's `current`, or, for a pool of ONE unit (no rotor, so `current` is null),
 * that unit: v1 parity, where a sole eligible unit always plays (rotation.ts). Null for an empty pool.
 */
export function coreActiveOrder(group: CoreAltGroupState): number | null {
  if (group.current !== null && group.current !== undefined) return group.current;
  return group.units.length === 1 ? group.units[0] : null;
}

/** Which members of a scene's groups wait while another alternative plays (`PluginTrackRuntimeState.waiting`). */
export function coreWaiting(read: CoreAltRead): Map<string, boolean> {
  const waiting = new Map<string, boolean>();
  if (!read.ok) return waiting;
  for (const group of read.state.groups) {
    const active = coreActiveOrder(group);
    // No turn at all (every member is muted): nobody waits for another.
    for (const member of group.members) waiting.set(member.trackId, active !== null && member.order !== active);
  }
  return waiting;
}

/**
 * The active unit's representative member (v1 status `activeDbId`, rotation.ts): the lowest track id (compared as
 * strings) among the ELIGIBLE members of the unit sounding now ({@link coreActiveOrder}), null when there is none.
 */
export function coreActiveDbId(group: CoreAltGroupState): string | null {
  const order = coreActiveOrder(group);
  if (order === null) return null;
  const ids = group.members.filter((m) => m.order === order && m.eligible).map((m) => m.trackId).sort();
  return ids[0] ?? null;
}

/**
 * The agent remediation of a refused `altGroups.*` call. The core's typed refusals are permanent for the same call, so
 * never retryable: a bad parameter or a group the core does not hold (`INVALID_PARAMS`, `ALT_GROUP_NOT_FOUND`, the
 * core's `INTERNAL_ERROR` "... is required"), an unknown scene (`SCENE_NOT_FOUND`), a core without playback (its
 * `INTERNAL_ERROR` "playback is not running": no audio device) and a trial-guard refusal (`TRIAL_METHOD_REFUSED`,
 * trial-core-guards.ts). Anything else (no answer, a dropped socket, a timeout, a method an older core does not serve)
 * follows the app's one engine-failure mapping (next-steps-engine `engineFailureRemediation`).
 */
export function coreAltFailureRemediation(f: CoreAltRotationFailure): Remediation {
  const reason = f.error;
  const permanent = (category: RemediationCategory): Remediation => mkRemediation(category, { reason, retryable: false });
  switch (f.errorCode) {
    case 'INVALID_PARAMS':
    case 'ALT_GROUP_NOT_FOUND':
      return permanent('validation_failed');
    case 'SCENE_NOT_FOUND':
      return permanent('scene_not_found');
    case 'TRIAL_METHOD_REFUSED':
      return permanent('engine_feature_unavailable');
    default:
      break;
  }
  const cause = engineCause(f);
  if (cause === 'playbackNotRunning') return permanent('engine_feature_unavailable');
  if (cause === 'missingParameter') return permanent('validation_failed');
  return engineFailureRemediation(f, { reason });
}

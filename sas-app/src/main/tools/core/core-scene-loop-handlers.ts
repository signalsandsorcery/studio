/**
 * S-651 (sas-engine-core ADR 0006 amendment S-651 SL1-SL3): `scene_get_loop_range` / `scene_set_loop_range` on a
 * project of the engine core. The core owns the range (services/core-scene-loops.ts): the scene is resolved in the
 * core document (findSceneBySelector, core-aware), the range is the core's `scene.getLoopRanges` /
 * `scene.setLoopRange`, and the replies keep the legacy tools' shapes (tools/scene-operations.ts), the set's
 * `scene:loop-range-changed` included (mgmt's fold on #47). The relay of the core's `event.sceneLoopRangeChanged`
 * (main/ipc.ts) tells every other change (a refit, a prune, another client's set) and skips this set's echo, so each
 * change is told once. No handler here reads the music DB or sends transport.setLoopRange.
 */

import type { OperationResult } from '../../../shared/types/tool-registry.types';
import type { SceneLoopRange } from '../../../shared/utils/scene-loop-range';
import { mkRemediation } from '../../services/next-steps-engine';
import { activeCoreDocument } from '../../services/core-document-runtime';
import { findCoreScene } from '../../services/core-document';
import { expectCoreSceneLoopEcho, getCoreSceneLoopRanges, setCoreSceneLoopRange } from '../../services/core-scene-loops';
import { makeDomainEvent } from '../../../shared/types/domain-events';
import { findSceneBySelector } from '../lib/prerequisites';

type Handler = (params: Record<string, unknown>) => Promise<OperationResult>;

/** The scene as the core document holds it: its length, and its name (the resolver may answer the id as the name). */
function sceneOf(sceneId: string, resolvedName: string): { bars: number | null; name: string } {
  const doc = activeCoreDocument()?.doc;
  const s = doc ? findCoreScene(doc.project, sceneId)?.scene : undefined;
  return { bars: s?.lengthBars ?? null, name: s?.name ?? resolvedName };
}

function selectorOf(action: string, v: unknown): { ok: true; selector: string } | { ok: false; fail: OperationResult } {
  if (typeof v === 'string' && v.trim() !== '') return { ok: true, selector: v.trim() };
  const reason = 'sceneId is required (a scene name or id)';
  return { ok: false, fail: { success: false, action, message: reason, error: 'validation_failed', remediation: mkRemediation('validation_failed', { reason, fix: 'Pass sceneId (scene_get_all lists them).', retryable: false }) } };
}

const sceneGetLoopRange: Handler = async (params) => {
  const action = 'scene_get_loop_range';
  const sel = selectorOf(action, params.sceneId);
  if (!sel.ok) return sel.fail;
  const s = await findSceneBySelector(sel.selector, action);
  if (!s.ok) return s.errorResult;
  let range: SceneLoopRange | null;
  try {
    range = (await getCoreSceneLoopRanges([s.sceneId]))[s.sceneId] ?? null;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return { success: false, action, message: `Could not read the loop markers of '${sceneOf(s.sceneId, s.sceneName).name}': ${msg}`, error: msg, remediation: mkRemediation('engine_unreachable', { retryable: true }) };
  }
  const { bars, name } = sceneOf(s.sceneId, s.sceneName);
  return {
    success: true,
    action,
    message: range
      ? `Scene '${name}' loops bars ${range.startBar}-${range.endBar} (of ${bars ?? '?'})`
      : `Scene '${name}' has no loop markers (loops all ${bars ?? '?'} bars)`,
    changes: { sceneId: s.sceneId, sceneName: name, startBar: range?.startBar ?? null, endBar: range?.endBar ?? null, sceneBars: bars },
  };
};

const sceneSetLoopRange: Handler = async (params) => {
  const action = 'scene_set_loop_range';
  const clear = params.clear === true;
  const startBar = Number(params.startBar);
  const endBar = Number(params.endBar);
  if (!clear && (!Number.isInteger(startBar) || !Number.isInteger(endBar))) {
    return { success: false, action, message: 'Invalid loop range', error: `Pass integer startBar AND endBar (got ${String(params.startBar)}/${String(params.endBar)}), or clear=true to remove the markers` };
  }
  const sel = selectorOf(action, params.sceneId);
  if (!sel.ok) return sel.fail;
  const s = await findSceneBySelector(sel.selector, action);
  if (!s.ok) return s.errorResult;
  const { name, bars } = sceneOf(s.sceneId, s.sceneName);
  // mgmt's fold on #47: the reply carries scene:loop-range-changed (as v1's), so the relay skips the core's echo of
  // this set: the range the core will tell (a whole-scene range is a clear).
  const told = clear || (bars !== null && startBar === 0 && endBar === bars) ? null : { startBar, endBar };
  const echo = expectCoreSceneLoopEcho(s.sceneId, told);
  const r = await setCoreSceneLoopRange(s.sceneId, clear ? null : { startBar, endBar });
  if (r.success) echo.settle();
  else echo.cancel();
  if (!r.success) {
    return {
      success: false,
      action,
      message: `Failed to set loop markers on '${name}'`,
      error: r.error ?? 'Unknown error',
      suggestion: r.reason === 'invalid_range' ? 'Read the scene length with scene_get_bars — the window must satisfy 0 <= startBar < endBar <= barLength.' : undefined,
    };
  }
  return {
    success: true,
    action,
    message: r.range
      ? `'${name}' now loops bars ${r.range.startBar}-${r.range.endBar} (of ${r.sceneBars})`
      : `Cleared loop markers on '${name}' — loops all ${r.sceneBars} bars`,
    changes: { sceneId: s.sceneId, sceneName: name, startBar: r.range?.startBar ?? null, endBar: r.range?.endBar ?? null, sceneBars: r.sceneBars ?? null },
    events: [makeDomainEvent('scene:loop-range-changed', { sceneId: s.sceneId, startBar: r.range?.startBar ?? null, endBar: r.range?.endBar ?? null })],
  };
};

export const CORE_SCENE_LOOP_TOOL_HANDLERS: Readonly<Record<string, Handler>> = {
  scene_get_loop_range: sceneGetLoopRange,
  scene_set_loop_range: sceneSetLoopRange,
};

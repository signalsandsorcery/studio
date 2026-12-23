/**
 * Animate tools — the agent twins of the Animate panel (dsl_animate_list /
 * _add / _update / _remove). Routing vocabulary: ANIMATE = per-TRACK
 * animations and one-shots (pump specific tracks, autopan a lead, fade a
 * loop out, duck pads under a vocal chop); `dsl_bus_motion` /
 * `dsl_bus_sidechain` = a PANEL's whole bus.
 *
 * PARITY BY CONSTRUCTION: every handler routes through
 * `invokePluginHostMethod('@signalsandsorcery/animate', …)` — the same
 * serialized host chain the panel uses — so agents and the panel never race
 * and both surfaces execute the identical capability-gated animate methods.
 *
 * Track selectors resolve via findTrackBySelector (EntityResolver —
 * ambiguity yields a clarification envelope, never first-match-wins), then
 * map engine id → DB id project-scoped, because AnimationSpecs address
 * tracks by their stable DB UUID (Track Identity rule).
 */

import { randomUUID } from 'crypto';
import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import { ANIMATE_PLUGIN_ID } from '../services/animate-compiler';
import { requireProjectAsync, requireActiveSceneAsync } from './lib/prerequisites';
import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';
import { animateToolsOf, noSelectorsResult, selectorList, type AnimateToolScene as AnimateToolEnv } from './animate-tool-handlers';

export { noSelectorsResult, selectorList };
export type { AnimateToolEnv };

/** Route through the animate plugin host's serialized invoke chain. */
async function invokeAnimate<T>(method: string, args: unknown[], sceneId: string): Promise<T> {
  const { invokePluginHostMethod } = await import('../ipc-plugin-host');
  return (await invokePluginHostMethod(ANIMATE_PLUGIN_ID, method, args, sceneId)) as T;
}

/**
 * The legacy env's track resolution: the music DB's row ids. That database is retired at startup (D-672), so a legacy
 * project can never be bound and this answers as `getDatabase()` did there; core projects take core-animate-handlers.
 */
async function resolveSelectorsToDbIds(
  raw: unknown,
  action: string,
  _projectId: string
): Promise<
  | { ok: true; dbIds: string[]; names: string[] }
  | { ok: false; errorResult: OperationResult }
> {
  if (selectorList(raw).length === 0) return noSelectorsResult(action);
  throw new LegacyDatabaseRetiredError(`${action}: resolve tracks`);
}

/** The handlers over a scene of Desktop's: the calls go through the Animate panel's own host. */
const toolsOver = (env: AnimateToolEnv): ToolDefinition[] => animateToolsOf({ ...env, invoke: invokeAnimate, newId: randomUUID });
export function animateToolHandlers(env: AnimateToolEnv): Readonly<Record<string, ToolDefinition['handler']>> {
  return Object.fromEntries(toolsOver(env).map(({ name, handler }) => [name, handler]));
}

const LEGACY_ENV: AnimateToolEnv = {
  async scene(action) {
    const projectCheck = await requireProjectAsync(action);
    if (!projectCheck.ok) return projectCheck;
    const sceneCheck = await requireActiveSceneAsync(action);
    if (!sceneCheck.ok) return sceneCheck;
    return { ok: true, projectId: projectCheck.project.id, sceneId: sceneCheck.sceneId };
  },
  resolve: resolveSelectorsToDbIds,
};

export const animateTools: ToolDefinition[] = toolsOver(LEGACY_ENV);

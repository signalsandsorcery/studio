/**
 * S-639 B6 (D-499 headless parity): a panel's plugin skill (`plugin:<id>:<skill>`, plugin-skill-handlers.ts) on a
 * project of the engine core. The skill's handler is the same one the legacy path runs; only its host differs:
 *
 *   - every host METHOD call takes the panel door (`invokePluginHostMethod`, the `pluginHost:invoke` path: the S-242
 *     write gate, the plugin's call chain, the core host handlers of plugin-host-core-classification.ts `route`, the
 *     legacy body only for `as-is` methods), never the direct PluginHostImpl body (which writes the music DB, D-488);
 *   - each call names the scene captured when the skill started (the panel's own scene when the document holds it,
 *     else loop-a's: `coreSkillSceneFor`), and `getActiveSceneId()` answers it synchronously, so a focus change
 *     mid-skill never retargets; the slow as-is methods (generateWithLLM, …) take the renderer's lock rule (M1);
 *   - a property that is not a function on the real host (or absent: `then`, a feature-detected method) reads as it
 *     does there, so `typeof host.x === 'function'` checks keep their answer;
 *   - the original core session is captured at admission: after a switch or reopen every further call (the skill's
 *     own rollback included) is refused, so nothing is written into another project.
 *
 * The run carries the core-routed mark (`runCoreRouted`), so the selector resolvers answer from the document for a
 * served skill (resolver-source.ts), and a read-only document refuses the skill up front (every served skill writes).
 * The legacy path never reaches this module (plugin-registry.ts forks on isCoreProjectOpen()).
 */

import type { OperationResult } from '../../shared/types/tool-registry.types';
import type { PluginHost } from '../../shared/types/plugin-sdk.types';
import { activeCoreDocument } from './core-document-runtime';
import { coreScenes, type CoreDocument } from './core-document';
import { getCurrentCoreProject } from './core-project-state';
import {
  CoreOperationCancelledError,
  captureCoreOperationGuard,
  composeCoreOperationGuards,
  currentCoreOperationGuard,
  runInCoreOperationGuard,
  type CoreOperationGuard,
} from './core-operation-guard';
import { runCoreRouted } from './core-routed-call';
import { mkRemediation } from './next-steps-engine';
import { readOnlyCoreResult } from '../tools/lib/core-tool-result';

/** The core tools' active scene: the document's loop-a scene, else the first scene (core-instrument-tool-handlers.ts). */
export function coreSkillSceneId(doc: CoreDocument): string | null {
  const active = doc.session.decks['loop-a'].activeSceneId;
  const all = coreScenes(doc.project);
  return all.find((s) => s.scene.id === active)?.scene.id ?? all[0]?.scene.id ?? null;
}

/**
 * S-639 B6 red team M2: the scene a skill targets. On the legacy engine a skill reads `host.getActiveSceneId()`, the scene the
 * panel's renderer last named (LoopWorkstation's `effectiveSceneId`: deck loop-a's selected scene, null when none is
 * selected). That is loop-a's session scene on core in the steady state, but not always (nothing selected, a lag after
 * an agent's scene_activate). The host's own scene is kept when it is a scene of the document, so the skill writes
 * where the panel shows and its door calls never repoint the panel (no ping-pong with the renderer); otherwise the
 * core tools' rule (`coreSkillSceneId`).
 */
export function coreSkillSceneFor(doc: CoreDocument, host: PluginHost): string | null {
  const own = typeof host.getActiveSceneId === 'function' ? host.getActiveSceneId() : null;
  if (typeof own === 'string' && coreScenes(doc.project).some((s) => s.scene.id === own)) return own;
  return coreSkillSceneId(doc);
}

/**
 * The host methods the SDK answers synchronously (ipc-plugin-host.ts `SYNC_METHODS`; a guard test pins the two sets):
 * the door would turn them into promises. `getActiveSceneId` answers the captured scene; the others are machine
 * paths (the plugin's data directory, the CLI paths) read from the real host.
 */
export const CORE_SKILL_SYNC_METHODS: ReadonlySet<string> = new Set(['getActiveSceneId', 'getDataDirectory', 'getCliPaths']);

/** The door a host call takes (ipc-plugin-host.ts; imported lazily: it pulls in electron's ipcMain). */
async function invokeDoor(pluginId: string, method: string, args: unknown[], sceneId: string | undefined): Promise<unknown> {
  const { invokePluginHostMethod } = await import('../ipc-plugin-host');
  // M1: the renderer handler's lock rule, so a 10-30 s generateWithLLM never holds the panel's chain
  return invokePluginHostMethod(pluginId, method, args, sceneId, { unlockedSlowMethods: true });
}

/** What a skill's door calls created (createTrack handles), for the reply when the skill is cancelled. */
export interface CoreSkillTrace {
  createdTrackIds: string[];
}

/** The core-routed host a skill runs with on a core project (see the header). */
export function coreSkillHost(pluginId: string, host: PluginHost, sceneId: string | null, check: CoreOperationGuard, trace: CoreSkillTrace = { createdTrackIds: [] }): PluginHost {
  return new Proxy(host, {
    get(target: PluginHost, prop: string | symbol): unknown {
      const real: unknown = Reflect.get(target, prop, target);
      if (typeof prop !== 'string' || typeof real !== 'function') return real;
      if (prop === 'getActiveSceneId') return (): string | null => sceneId;
      if (CORE_SKILL_SYNC_METHODS.has(prop)) return (real as (...a: unknown[]) => unknown).bind(target);
      return async (...args: unknown[]): Promise<unknown> => {
        check();
        const out = await invokeDoor(pluginId, prop, args, sceneId ?? undefined);
        if (prop === 'createTrack' && out && typeof out === 'object' && typeof (out as { id?: unknown }).id === 'string') trace.createdTrackIds.push((out as { id: string }).id);
        return out;
      };
    },
  });
}

/** Run a served skill's handler on the core project with its core skill host (see the header). */
export async function runCoreSkill(
  toolName: string,
  pluginId: string,
  host: PluginHost,
  run: (coreHost: PluginHost) => Promise<OperationResult>,
  meterGate?: (sceneId: string | null) => OperationResult | null
): Promise<OperationResult> {
  const state = getCurrentCoreProject();
  const doc = activeCoreDocument()?.doc;
  if (!state || !doc) {
    return {
      success: false,
      action: toolName,
      message: 'The project document is not loaded yet.',
      error: 'project_not_loaded',
      remediation: mkRemediation('no_project_bound', { reason: 'The project document is not loaded yet.', fix: 'Wait for the project to finish opening, then retry.', retryable: true }),
    };
  }
  if (state.readOnly === true) return readOnlyCoreResult(toolName, state.readOnlyWhy ?? state.mode);
  const sceneId = coreSkillSceneFor(doc, host);
  const refusal = meterGate?.(sceneId) ?? null;
  if (refusal) return refusal;
  const check = composeCoreOperationGuards(
    currentCoreOperationGuard(),
    captureCoreOperationGuard(`The project changed during ${toolName}; nothing more was written.`)
  );
  const trace: CoreSkillTrace = { createdTrackIds: [] };
  const proxy = coreSkillHost(pluginId, host, sceneId, check, trace);
  const cancelled = (err: unknown, inner?: OperationResult): OperationResult => ({
    success: false,
    action: toolName,
    message: err instanceof Error ? err.message : String(err),
    error: 'operation_cancelled',
    changes: {
      createdTrackIds: [...trace.createdTrackIds],
      ...(trace.createdTrackIds.length > 0
        ? { leftoverTracks: 'the track(s) the skill created before the project changed may remain (empty): its rollback was refused so nothing was written into the other project' }
        : {}),
      ...(inner ? { skillResult: { success: inner.success, error: inner.error, message: inner.message } } : {}),
    },
    remediation: mkRemediation('no_project_bound', { reason: 'The project changed while the skill ran.', fix: 'Re-read the project that is open now; delete a leftover empty track if it is unwanted, then re-run against the intended project.', retryable: false }),
  });
  return runInCoreOperationGuard(check, () =>
    runCoreRouted(toolName, async (): Promise<OperationResult> => {
      let result: OperationResult;
      try {
        check();
        result = await run(proxy);
      } catch (err: unknown) {
        if (err instanceof CoreOperationCancelledError) return cancelled(err);
        const message = err instanceof Error ? err.message : String(err);
        return { success: false, action: toolName, message, error: message };
      }
      // L5: a skill catches its own errors (and its refused rollback); a session change still answers operation_cancelled
      try {
        check();
      } catch (err: unknown) {
        if (err instanceof CoreOperationCancelledError) return cancelled(err, result);
        throw err;
      }
      return result;
    })
  );
}

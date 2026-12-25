/**
 * project-switch-service — the shared project open/switch flow (Phase 4.1c).
 *
 * The one open path (`switchToProjectById`) shared by the `binding:openProject` / `project:open` IPC handlers and the
 * `project_switch` / `project_open` agent tools, plus the project-switch helpers the core session still runs (editor
 * close, pool drain, plugin-ownership reset; the outgoing legacy project's save). S-591C: the legacy-engine-era legacy
 * switch body (engine load, binding state, GUID resync, re-adoption, pool re-init, routing re-apply) is gone; every
 * legacy id is refused (D-672).
 *
 * Handler-scoped concerns stay out via `ProjectSwitchHooks`:
 *  - `onExplicitOpen` — the lifecycle handler resets its no-project poll counter;
 *  - `broadcastLoadingState` — renderer spinner channel (needs the BrowserWindow);
 *  - `provenance` / `emitSwitchedEvent` — event attribution; tools pass
 *    `emitSwitchedEvent: false` and return the event through the registry so
 *    it is stamped with agent provenance exactly once.
 */

import type { UnsavedInMemory } from './core-project-notices';
import { closeAllPluginEditorsBounded } from './plugin-editor-lifecycle';
import { type Provenance } from '../../shared/types/domain-events';
import { toProjectRef, type ProjectRef } from '../../shared/types/project-ref';
import {
  LEGACY_PROJECT_REFUSED_CODE,
  openCoreProject,
  openMayWorkLater,
  prepareLegacyOpen,
  REFUSE_LEGACY_IN_CORE_ONLY,
} from './core-project-session';
import { legacyOpenRefusal } from './convert/run-lock';

export interface ProjectSwitchHooks {
  /** Called at entry on an explicit open (handler resets its poll counter). */
  onExplicitOpen?: () => void;
  /** Renderer loading-spinner broadcast (`project:loadingState`). */
  broadcastLoadingState?: (loading: boolean) => void;
  /** Provenance for the `project:switched` event. Default 'user'. */
  provenance?: Provenance;
  /** Set false to suppress the internal event emit (caller emits instead). */
  emitSwitchedEvent?: boolean;
  /** Go on although the open project's last changes could not be saved (they are gone then). */
  discardUnsaved?: boolean;
}

export interface ProjectSwitchResult {
  success: boolean;
  /** S-483: set for a core project (`core:<path>` id); absent for a legacy one. */
  kind?: 'core';
  /** S-483: a core project opened read-only (newer format, recovery, a failed upgrade). */
  readOnly?: boolean;
  /** S-483: the core's machine-readable refusal or failure code. */
  errorCode?: string;
  /** The refusal changed nothing and may be over in a moment: the page offers to try again. */
  mayWorkLater?: true;
  projectPath?: string;
  projectId?: string;
  switchedTab?: boolean;
  error?: string;
  /** The changes that `discardUnsaved` gave up. */
  dropped?: UnsavedInMemory;
}

/**
 * Drain the track pool before a project switch/load.
 * Removes all pool tracks from the engine and resets pool state.
 */
async function drainTrackPool(): Promise<void> {
  try {
    const { getTrackPoolService } = await import('../services/track-pool-service');
    await getTrackPoolService().drain();
  } catch (e: unknown) {
    console.warn('[IPC] Pool drain failed:', e);
  }
}

/**
 * Full cleanup for project switching.
 * Closes the outgoing project's plugin editor windows, drains the track pool
 * and resets plugin ownership so stale track references from the old project
 * don't carry into the new one.
 */
export async function cleanupForProjectSwitch(): Promise<void> {
  // S-591C: the legacy arrangement runtime's release (S-182 / S-184) is gone with that runtime: it returned at once
  // unless the runtime had been built, which it never was once the music DB was retired (D-672).
  // S-046 (D-031): every caller runs projectLoad / projectNew right after this,
  // so close every native plugin/FX editor window of the OUTGOING project
  // first. Bounded and never throws; the engine also closes them on unload,
  // so this is belt-and-braces. Nothing app-side remembers open editors, so
  // none re-open in the next project.
  await closeAllPluginEditorsBounded('project-switch');
  await drainTrackPool();

  // Reset plugin ownership — clear stale track refs, caches, event listeners
  try {
    const { PluginRegistry } = await import('../services/plugin-registry');
    const registry = PluginRegistry.getInstance();
    for (const reg of registry.getActivePlugins()) {
      if (reg.host) {
        const hostImpl = reg.host as import('../services/plugin-host-impl').PluginHostImpl;
        hostImpl._resetForProjectSwitch(null);
      }
    }
    console.log('[IPC] Plugin ownership reset for project switch');
  } catch (e: unknown) {
    console.warn('[IPC] Could not reset plugins during project switch:', e);
  }
}

/** S-483: the core branch of the one open path (doc 12 §2.2), in the legacy result shape. */
async function switchToCoreProject(
  ref: Extract<ProjectRef, { kind: 'core' }>,
  hooks?: ProjectSwitchHooks
): Promise<ProjectSwitchResult> {
  hooks?.onExplicitOpen?.();
  const r = await openCoreProject(ref, {
    broadcastLoadingState: hooks?.broadcastLoadingState,
    emitSwitchedEvent: hooks?.emitSwitchedEvent,
    discardUnsaved: hooks?.discardUnsaved,
  });
  if (!r.success) return { success: false, error: r.error, errorCode: r.errorCode, ...(openMayWorkLater(r.errorCode) ? { mayWorkLater: true as const } : {}) };
  return { success: true, kind: 'core', projectId: r.projectId, projectPath: r.projectPath, switchedTab: true, readOnly: r.readOnly, ...(r.dropped ? { dropped: r.dropped } : {}) };
}

/**
 * Open a project by id or ref: the one open path the `binding:openProject` / `project:open` IPC handlers, the
 * `project_switch` / `project_open` agent tools and engine recovery share.
 * Handler-scoped concerns (no-project poll counter reset, renderer loading spinner) arrive via hooks.
 *
 * A core project (`core:<path>` or a core ref) opens on the engine core. Anything else is a legacy DB id, and D-672
 * refuses every legacy open: the convert run lock first (S-550 G5, CONVERT_RUN_IN_PROGRESS), then
 * `prepareLegacyOpen`'s LEGACY_REFUSED. S-591C removed the legacy-engine-era legacy switch body that used to follow (it
 * was unreachable: `prepareLegacyOpen` never answers ok).
 */
export async function switchToProjectById(
  projectIdOrRef: string | ProjectRef,
  hooks?: ProjectSwitchHooks
): Promise<ProjectSwitchResult> {
  // S-483 (doc 12 §2.2): the kind fork. A core project (`core:<path>` or a core ref) never reaches the legacy steps.
  const ref = toProjectRef(projectIdOrRef);
  if (ref.kind === 'core') return switchToCoreProject(ref, hooks);
  // S-550 (G5, R2-S3): the run lock is checked at the caller too, before the legacy open's own checks.
  const converting = legacyOpenRefusal();
  if (converting) return { success: false, error: converting.error, errorCode: converting.errorCode };
  // D-672: every legacy open is refused. prepareLegacyOpen never answers ok; an ok is refused all the same.
  const legacyReady = await prepareLegacyOpen();
  if (!legacyReady.ok) return { success: false, errorCode: legacyReady.errorCode, error: legacyReady.error };
  return { success: false, errorCode: LEGACY_PROJECT_REFUSED_CODE, error: REFUSE_LEGACY_IN_CORE_ONLY };
}

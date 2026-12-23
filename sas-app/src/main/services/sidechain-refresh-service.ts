/**
 * Bus-DSP refresh — keeps panel-bus duckers AND motion filters current as
 * scenes change.
 *
 * A single DomainEventBus subscriber (the document-dirty-service pattern)
 * watches every mutation that can move kick onsets or reshape the scene —
 * MIDI writes/generation, track add/delete/role/scene changes, scene
 * bars/meter changes — and, after a trailing debounce, re-derives and
 * re-pushes the config for EVERY configured panel bus in the current
 * project via `refreshPanelBusSidechain` / `refreshPanelBusMotion` (riding
 * the per-plugin serialized host chain, so refreshes never race panel calls).
 *
 * Refresh-all-configured (instead of resolving event → scene) is deliberate:
 * event payloads carry mixed id kinds (DB UUIDs vs engine track ids) and not
 * always a scene id, while configured buses are few. One cheap plugin_data
 * scan per debounce window is simpler and self-healing. Motion only needs
 * the two scene-shape events (bars/meter), but re-pushing it on the kick
 * events too is an idempotent no-op-priced write — not worth a second
 * subscriber.
 *
 * BPM changes need no event for the bus DSP: onsets/periods are quarter-notes
 * and the plugins convert per block/sample via the edit's tempo sequence. The
 * ANIMATE rows are the exception — fade animations author seconds-domain
 * volume curves, so 'bpm:changed' re-pushes them back into musical time.
 *
 * This service also refreshes the animate panel's cross-track animations
 * (scene-scoped `plugin_data` key 'animate', refreshAnimations) — same
 * debounce, same refresh-all-configured shape, one subscriber for all
 * scene-shape-sensitive DSP.
 *
 * S-592: on a project of the engine core the DOCUMENT is the trigger and the
 * list. A `core:document-changed` whose scopes can move an animation's inputs
 * (core-animate.ts `isAnimateInputChange`: notes, tracks, roles, a scene's
 * meter or length, the tempo; an undo or another client's write too) starts
 * the debounce; the legacy event types do not (they would double it), and the
 * configured scenes are the document's (`coreAnimateRefreshRows`), never
 * `plugin_data`: nothing here reads the music DB on a core project (D-452).
 * The panel buses whose Duck follows the scene are listed the same way
 * (core-bus-duck-refresh.ts); a bus's Motion needs no refresh there (the core
 * reads the scene's bar and length itself).
 *
 * S-602 (S-599 D33 A2/A5): on a core project the refresh's pushes are derived
 * writes (off the undo stack), so after an undo or a redo they must follow at
 * once: a change that folds a stack move (`stackMove`) runs the refresh
 * immediately, not after the debounce. Refreshes are serialised: a trigger
 * while one runs re-runs once after it. A change whose every actor is the
 * core's derived class (`core:derived`: the refresh's own writes) never
 * triggers one, so a refresh cannot loop on itself. A core project's open
 * (`project:switched`, also after a crash recovery) re-derives once; a
 * reconnect re-reads the document as a resync (`*`), which triggers it too.
 */

import type { DomainEvent } from '../../shared/types/domain-events';
import { DomainEventBus } from './domain-event-bus';
import type { PanelBusBlob } from './plugin-host-mixins/bus';
import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';

/** Events after which kick onsets / loop span / animate inputs may have changed. */
export const SIDECHAIN_REFRESH_EVENT_TYPES: ReadonlySet<string> = new Set([
  'track:midi-written',
  'track:midi-generated',
  'track:created',
  'track:deleted',
  'track:role-changed',
  'track:scene-changed',
  'scene:bars-changed',
  'scene:time-signature-changed',
  'bpm:changed',
]);

const DEFAULT_DEBOUNCE_MS = 300;

/** S-602: the core's logged actor of a derived write (sas_model::log::DERIVED_ACTOR). */
export const CORE_DERIVED_ACTOR = 'core:derived';

/** S-602: a document change made only by derived writes (the refresh's own): it never triggers a refresh. */
export function isOnlyDerivedChange(payload: { actor: string | null; actors: readonly string[] }): boolean {
  const actors = payload.actors.length > 0 ? payload.actors : payload.actor !== null ? [payload.actor] : [];
  return actors.length > 0 && actors.every((a) => a === CORE_DERIVED_ACTOR);
}

export interface SidechainRefreshDeps {
  /** invokePluginHostMethod — injected for tests. */
  invoke: (
    pluginId: string,
    method: string,
    args: unknown[],
    activeSceneId: string | null | undefined
  ) => Promise<unknown>;
  /** Rows of configured buses for the current project. The optional flags
   *  select which DSP to refresh; omitted = sidechain-only (back-compat).
   *  `animate` rows refresh the animate panel's cross-track animations. */
  listConfiguredBuses: () => Array<{
    pluginId: string;
    sceneId: string;
    sidechain?: boolean;
    motion?: boolean;
    animate?: boolean;
  }>;
  debounceMs?: number;
  /** S-592: whether a core project is open (its document is the trigger and the list). Injected for tests. */
  isCoreProject?: () => boolean;
  /** S-592: whether a document change's scopes can move an animation's inputs. Injected for tests. */
  isAnimateInputChange?: (scope: readonly string[]) => boolean;
}

/** Configured = the blob is engaged AND carries a sidechain field. */
export function blobHasSidechain(rawValue: string): boolean {
  try {
    const blob = JSON.parse(rawValue) as Partial<PanelBusBlob> & { sidechain?: unknown };
    return blob?.engaged === true && typeof blob.sidechain === 'object' && blob.sidechain !== null;
  } catch {
    return false;
  }
}

/** Configured = the blob is engaged AND carries a motion field. */
export function blobHasMotion(rawValue: string): boolean {
  try {
    const blob = JSON.parse(rawValue) as Partial<PanelBusBlob> & { motion?: unknown };
    return blob?.engaged === true && typeof blob.motion === 'object' && blob.motion !== null;
  } catch {
    return false;
  }
}

/** Configured = the animate blob carries at least one animation. */
export function blobHasAnimations(rawValue: string): boolean {
  try {
    const blob = JSON.parse(rawValue) as { animations?: unknown };
    return Array.isArray(blob?.animations) && blob.animations.length > 0;
  } catch {
    return false;
  }
}

/** S-592: whether a core project is open (never loads the music DB). */
function defaultIsCoreProject(): boolean {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { isCoreProjectOpen } = require('./core-project-state') as typeof import('./core-project-state');
    return isCoreProjectOpen();
  } catch {
    return false;
  }
}

function defaultIsAnimateInputChange(scope: readonly string[]): boolean {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { isAnimateInputChange } = require('./core-animate') as typeof import('./core-animate');
  return isAnimateInputChange(scope);
}

function defaultListConfiguredBuses(): Array<{
  pluginId: string;
  sceneId: string;
  sidechain?: boolean;
  motion?: boolean;
  animate?: boolean;
}> {
  // S-592: on a core project the document's scenes, never plugin_data (D-452: the music DB is not read there).
  if (defaultIsCoreProject()) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { coreAnimateRefreshRows } = require('./core-animate') as typeof import('./core-animate');
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { coreBusDuckRefreshRows } = require('./core-bus-duck-refresh') as typeof import('./core-bus-duck-refresh');
      return [...coreBusDuckRefreshRows(), ...coreAnimateRefreshRows()];
    } catch {
      return [];
    }
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { projectBindingService } = require('../../music-engine/services/project-binding-service');
    const projectId: string | undefined = projectBindingService.getCurrentProject()?.id;
    if (!projectId) return [];

    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('sidechain-refresh-service: the music DB rows');
  } catch {
    return []; // DB/project not ready — nothing to refresh
  }
}

/**
 * Wire the subscriber. Call once at startup (src/main/index.ts). Returns an
 * unsubscribe/cleanup function (used by tests).
 */
export function initSidechainRefresh(deps?: Partial<SidechainRefreshDeps>): () => void {
  const debounceMs = deps?.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const listConfiguredBuses = deps?.listConfiguredBuses ?? defaultListConfiguredBuses;
  const isCoreProject = deps?.isCoreProject ?? defaultIsCoreProject;
  const isInputChange = deps?.isAnimateInputChange ?? defaultIsAnimateInputChange;
  const invoke =
    deps?.invoke ??
    (async (pluginId: string, method: string, args: unknown[], activeSceneId: string | null | undefined) => {
      const { invokePluginHostMethod } = await import('../ipc-plugin-host');
      return invokePluginHostMethod(pluginId, method, args, activeSceneId);
    });

  let timer: ReturnType<typeof setTimeout> | null = null;
  // S-602: one refresh at a time; a trigger while one runs asks for exactly one more after it.
  let running: Promise<void> | null = null;
  let rerun = false;

  const refreshAll = async (): Promise<void> => {
    for (const row of listConfiguredBuses()) {
      const { pluginId, sceneId } = row;
      // Explicit flags win; a row with NO flags at all is sidechain-only
      // (back-compat with older injected list shapes).
      const wantsSidechain =
        row.sidechain ?? (row.motion === undefined && row.animate === undefined);
      const methods: string[] = [];
      if (wantsSidechain) methods.push('refreshPanelBusSidechain');
      if (row.motion === true) methods.push('refreshPanelBusMotion');
      if (row.animate === true) methods.push('refreshAnimations');
      for (const method of methods) {
        try {
          // activeSceneId is deliberately undefined: the refresh must not
          // repoint the host's active scene (or fire onSceneChanged) for a
          // background scene — both refresh methods are scene-explicit.
          await invoke(pluginId, method, [sceneId], undefined);
        } catch (error) {
          console.warn(
            `[SidechainRefresh] ${method} failed for ${pluginId} scene ${sceneId}:`,
            error instanceof Error ? error.message : error
          );
        }
      }
    }
  };

  const runRefresh = (): Promise<void> => {
    if (running) {
      rerun = true;
      return running;
    }
    const run = (async (): Promise<void> => {
      do {
        rerun = false;
        await refreshAll();
      } while (rerun);
    })().finally(() => {
      if (running === run) running = null;
    });
    running = run;
    return run;
  };

  const debounced = (): void => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void runRefresh();
    }, debounceMs);
  };

  const listener = (event: DomainEvent): void => {
    if (event.type === 'core:document-changed') {
      // S-602: the refresh's own derived writes never trigger it (no loop on a lane's key patch, D33 A2).
      if (event.payload.stackMove !== true && isOnlyDerivedChange(event.payload)) return;
      // S-602 (D33 A2): after an undo or a redo the derived values are re-derived at once (serialised).
      if (event.payload.stackMove === true) {
        if (timer) clearTimeout(timer);
        timer = null;
        void runRefresh();
        return;
      }
      // S-592: on a core project the document's changes are the trigger (an undo and another client's write too).
      if (!isInputChange(event.payload.scope)) return;
    } else if (event.type === 'project:switched') {
      // S-602 (D33 A5): a core project's open (and a recovery's) re-derives once; the legacy path is unchanged.
      if (!isCoreProject()) return;
    } else {
      if (!SIDECHAIN_REFRESH_EVENT_TYPES.has(event.type)) return;
      if (isCoreProject()) return;
    }
    debounced();
  };

  const bus = DomainEventBus.getInstance();
  const unsubscribe = bus.subscribeAll(listener);

  return () => {
    if (timer) clearTimeout(timer);
    timer = null;
    unsubscribe();
  };
}

/**
 * S-158 — the "Freeze ALL" batch (moved out of LoopWorkstation so the whole path is testable):
 * the direction comes from the toggle rule (freeze-toggle.ts) unless the caller forces one (the
 * partial toast's "Unfreeze all"); the scenes run one by one over the same per-scene IPC; the
 * per-scene and project-wide batch bookkeeping (busy direction, stuck) is recorded BEFORE this
 * returns, so the caller's toast and the button's next render already see a stuck scope.
 */

import {
  ALL_SCENES,
  beginFreezeBatch,
  endFreezeBatch,
  freezeToggleIntent,
  type FreezeCounts,
  type FreezeDirection,
} from './freeze-toggle';

/** What `freeze:scene` returns (the fields this batch reads). */
export interface FreezeSceneIpcResult {
  success: boolean;
  done?: string[];
  failed?: string[];
  error?: string;
}

export interface FreezeAllOutcome {
  direction: FreezeDirection;
  /** How many scenes the batch ran over. */
  scenes: number;
  /** Tracks changed. */
  done: number;
  /** One line per track (or scene) that failed. */
  failures: string[];
  /** Frozen tracks across the project once the batch ended. */
  frozenAfter: number;
}

export interface FreezeAllOptions {
  scenes: ReadonlyArray<{ id: string; name: string }>;
  states: Readonly<Record<string, FreezeCounts>>;
  totals: FreezeCounts;
  /** Forced direction (the toast's "Unfreeze all"); default = the toggle rule. */
  direction?: FreezeDirection;
  /** `operationId`: the batch's outer busy state (S-255), passed through to main. */
  freezeScene: (sceneId: string, unfreeze: boolean, operationId?: string) => Promise<FreezeSceneIpcResult>;
  /**
   * S-255 (Steve, D-104): open main's busy state for the WHOLE freeze — Play stays blocked across
   * every scene, never released between two of them. Resolves the operation id (null = none).
   */
  beginOperation?: (label: string, scenes: number) => Promise<string | null>;
  /** Release it: completion, error or cancel (always called once the batch ends). */
  endOperation?: (operationId: string) => Promise<void>;
  /** S-866 A3: asked once with the scenes a freeze pass would run over; false = nothing runs (null outcome). */
  confirm?: (sceneIds: string[]) => Promise<boolean>;
  /** The batch starts (there is something to do). */
  onStart?: () => void;
  /** A scene's batch starts. */
  onScene?: (sceneId: string) => void;
}

/** Run Freeze/Unfreeze ALL. Null = nothing to do (no control, or no scene needs it). */
export async function runFreezeAllBatch(opts: FreezeAllOptions): Promise<FreezeAllOutcome | null> {
  const direction = opts.direction ?? freezeToggleIntent(opts.totals, ALL_SCENES);
  if (!direction) return null;
  const unfreeze = direction === 'unfreeze';
  const targets = opts.scenes.filter((s: { id: string }) => {
    const agg = opts.states[s.id];
    if (!agg || agg.freezable === 0) return false;
    return unfreeze ? agg.frozen > 0 : agg.frozen < agg.freezable;
  });
  if (targets.length === 0) return null;
  if (!unfreeze && opts.confirm && !(await opts.confirm(targets.map((s: { id: string }) => s.id)))) return null;

  beginFreezeBatch(ALL_SCENES, direction);
  opts.onStart?.();
  let done = 0;
  const failures: string[] = [];
  // S-255: unfreeze renders nothing and opens no busy state (S-164); a freeze holds one throughout.
  let operationId: string | null = null;
  try {
    if (!unfreeze && opts.beginOperation) {
      operationId = await opts.beginOperation('Freeze all', targets.length).catch((): null => null);
    }
    for (const scene of targets) {
      beginFreezeBatch(scene.id, direction);
      opts.onScene?.(scene.id);
      let sceneOutcome = { direction, done: 0, failed: 0 };
      try {
        const result = operationId
          ? await opts.freezeScene(scene.id, unfreeze, operationId)
          : await opts.freezeScene(scene.id, unfreeze);
        sceneOutcome = { direction, done: result.done?.length ?? 0, failed: result.failed?.length ?? 0 };
        done += sceneOutcome.done;
        if (!result.success) {
          failures.push(...(result.failed?.length ? result.failed : [result.error ?? `${scene.name}: failed`]));
        }
      } finally {
        endFreezeBatch(scene.id, sceneOutcome, opts.states[scene.id]?.freezable ?? null);
      }
    }
  } finally {
    if (operationId && opts.endOperation) await opts.endOperation(operationId).catch((): void => undefined);
    endFreezeBatch(ALL_SCENES, { direction, done, failed: failures.length }, opts.totals.freezable);
  }
  return {
    direction,
    scenes: targets.length,
    done,
    failures,
    frozenAfter: unfreeze ? opts.totals.frozen - done : opts.totals.frozen + done,
  };
}

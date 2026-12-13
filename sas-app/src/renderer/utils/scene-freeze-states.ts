/**
 * S-124 — the scene ❄ counts (scene tab n/m, the project "Freeze ALL" n/m)
 * tick once per track during a batch: main pushes `freeze:track-changed`
 * after each track's freeze / unfreeze commits, and every push re-reads the
 * derived aggregates.
 *
 * Reads overlap during a batch (a push per track, plus the batch's own
 * refresh), and IPC answers can arrive out of order, so a read applies only
 * when no NEWER read has applied yet. An older answer arriving late would
 * otherwise pull the count backwards (2/7 → 1/7).
 */

export type SceneFreezeStates = Record<string, { frozen: number; freezable: number }>;

export interface SceneFreezeStatesReply {
  success: boolean;
  states?: SceneFreezeStates;
  error?: string;
}

export type SceneFreezeStatesReader = () => Promise<SceneFreezeStatesReply>;

/**
 * Wraps a reader so each call resolves to its states, or to null when the
 * read failed or a newer read already applied (the caller keeps what it has).
 */
export function createLatestSceneFreezeStatesReader(
  read: SceneFreezeStatesReader
): () => Promise<SceneFreezeStates | null> {
  let issued = 0;
  let applied = 0;
  return async (): Promise<SceneFreezeStates | null> => {
    const seq = ++issued;
    const reply = await read();
    if (seq <= applied) return null;
    if (!reply.success || !reply.states) return null;
    applied = seq;
    return reply.states;
  };
}

/** The app's reader: one per renderer (LoopWorkstation is the single consumer). */
export const readLatestSceneFreezeStates = createLatestSceneFreezeStatesReader(
  (): Promise<SceneFreezeStatesReply> => window.electronAPI.projectBinding.getSceneFreezeStates()
);

/**
 * Subscribe to main's per-track freeze push. A preload that predates it (the
 * app has not restarted since the renderer hot-reloaded) is a no-op.
 */
export function subscribeFreezeTrackChanged(
  onChange: (payload: { trackId: string; frozen: boolean }) => void
): () => void {
  return window.electronAPI?.projectBinding?.onFreezeTrackChanged?.(onChange) ?? ((): void => undefined);
}

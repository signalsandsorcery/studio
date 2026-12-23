import { useMemo } from 'react';

/**
 * Which tracks got another sound since a load began.
 *
 * A panel loads its tracks again after an agent's edit or the engine's return, and what it reads then can be older than
 * a Shuffle pressed meanwhile. Putting that older sound back would undo the press.
 * The panel keeps two more of these: for each track's mix, and for the order of its rows.
 */
export interface SoundEdits {
  /** Runs one change of a track's sound, or the save of one. */
  run<T>(dbId: string, work: () => Promise<T>): Promise<T>;
  /**
   * Call this when a load starts, before it reads anything. The result says whether the track's sound changed, or was
   * still being saved, since then: the load must leave that track's sound and its history alone.
   */
  beginLoad(): (dbId: string) => boolean;
}

export function createSoundEdits(): SoundEdits {
  const running = new Map<string, number>();
  /** The step at which a track's last change was done. */
  const doneAt = new Map<string, number>();
  let step = 0;
  return {
    async run(dbId, work) {
      running.set(dbId, (running.get(dbId) ?? 0) + 1);
      try {
        return await work();
      } finally {
        running.set(dbId, (running.get(dbId) ?? 1) - 1);
        doneAt.set(dbId, ++step);
      }
    },
    beginLoad() {
      const startedAt = ++step;
      return dbId => (running.get(dbId) ?? 0) > 0 || (doneAt.get(dbId) ?? 0) > startedAt;
    },
  };
}

export function useSoundEdits(): SoundEdits {
  return useMemo(createSoundEdits, []);
}

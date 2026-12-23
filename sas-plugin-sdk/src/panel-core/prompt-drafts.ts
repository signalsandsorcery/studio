import { useEffect, useMemo } from 'react';
import { trackDataKey } from './panel-helpers';

/**
 * The words a musician is typing into a track's prompt, from the first key until the save is done.
 *
 * One rule for every panel: words that are not saved yet win over a reload. A panel loads its tracks again after Add
 * Track, an agent's edit or the engine's return, and what it reads then is older than what is on the screen.
 */
export interface PromptDrafts {
  /** The musician typed. The words are saved when no key came for the save delay. */
  type(sceneId: string, dbId: string, prompt: string): void;
  /**
   * Call this when a load starts, before it reads anything. The result says what to show for a track that the load
   * read `loaded` for: the typed words, unless they were saved before the load started.
   */
  beginLoad(): (dbId: string, loaded: string) => string;
  /** Saves what is still waiting, now: the scene changes or the panel closes. */
  flush(): void;
  /** The track is deleted: nothing of it is saved any more. */
  forget(dbId: string): void;
}

interface Draft {
  sceneId: string;
  prompt: string;
  timer: ReturnType<typeof setTimeout> | null;
  /** The step at which the save was done; null while it is not. */
  savedAt: number | null;
}

export function createPromptDrafts(
  save: (sceneId: string, dbId: string, prompt: string) => Promise<unknown>,
  delayMs = 500,
): PromptDrafts {
  const drafts = new Map<string, Draft>();
  // Orders "this load started" and "that save was done".
  let step = 0;

  const saveNow = (dbId: string, draft: Draft): void => {
    if (draft.timer) clearTimeout(draft.timer);
    draft.timer = null;
    // A failed save leaves the draft unsaved, so the words stay on the screen.
    save(draft.sceneId, dbId, draft.prompt).then(
      () => { draft.savedAt = ++step; },
      () => {},
    );
  };

  return {
    type(sceneId, dbId, prompt) {
      const previous = drafts.get(dbId);
      if (previous?.timer) clearTimeout(previous.timer);
      const draft: Draft = { sceneId, prompt, timer: null, savedAt: null };
      draft.timer = setTimeout(() => saveNow(dbId, draft), delayMs);
      drafts.set(dbId, draft);
    },
    beginLoad() {
      const startedAt = ++step;
      return (dbId, loaded) => {
        const draft = drafts.get(dbId);
        if (!draft) return loaded;
        return draft.savedAt === null || draft.savedAt > startedAt ? draft.prompt : loaded;
      };
    },
    flush() {
      for (const [dbId, draft] of drafts) if (draft.timer) saveNow(dbId, draft);
    },
    forget(dbId) {
      const draft = drafts.get(dbId);
      if (draft?.timer) clearTimeout(draft.timer);
      drafts.delete(dbId);
    },
  };
}

/** One set of drafts for a panel. What still waits is saved when the scene changes, the panel closes or the page goes. */
export function usePromptDrafts(
  host: { setSceneData(sceneId: string, key: string, value: unknown): Promise<unknown> },
  sceneId: string | null,
): PromptDrafts {
  const drafts = useMemo(
    () => createPromptDrafts((scene, dbId, prompt) => host.setSceneData(scene, trackDataKey(dbId, 'prompt'), prompt)),
    [host],
  );
  useEffect(() => () => drafts.flush(), [drafts, sceneId]);
  useEffect(() => {
    const flush = (): void => drafts.flush();
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', flush);
    return () => {
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', flush);
    };
  }, [drafts]);
  return drafts;
}

import { useCallback, useEffect, useRef } from 'react';

/** What a press that needs a scene says when the song has none chosen. */
export const CHOOSE_A_SCENE = 'Choose a scene first';
/** What it says when the song or its chosen scene changed during the press: nobody can tell which one was meant. */
export const PRESS_AGAIN = ['One moment', 'The song changed just now. Press Play again.', 4000] as const;
/** The page draws the scene it was just given well within this. */
const TAKE_OVER_MS = 2_000;

export interface ChosenSceneArgs {
  /** The scene the page shows as chosen, null while it knows of none. */
  sceneId: string | null;
  /** The scene the deck was told to show. It can be one whose song data the page has not read yet. */
  toldSceneId: string | null;
  /** Names this opening of this song: another value is another song, or the same one opened again. */
  song: string;
  /** Reads the song again and shows it. */
  reload(): Promise<unknown>;
}

/**
 * The page can lag behind the app: an agent or the chat makes a scene and chooses it, and the page reads the song again
 * only when the tools have been quiet for a moment. Two things follow from that.
 *
 * - The deck was told to show a scene the page does not have: the song is read again at once, not after that moment.
 * - A press that needs a scene comes in between: the app is asked which scene is chosen. The page takes it over and the
 *   press counts. Only when the app has none either does the page say so.
 *
 * Give the returned function the press as it should run once the page has the scene. It runs at most once, and not at
 * all when the song or the scene changed meanwhile: then the page says to press again. A second press during the question is part of the first.
 */
export function useChosenScene(args: ChosenSceneArgs): (press: () => void) => Promise<void> {
  const latest = useRef(args);
  latest.current = args;
  const asking = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const unknown = args.sceneId === null ? args.toldSceneId : null;
  useEffect(() => {
    if (unknown) latest.current.reload().catch((error: unknown) => console.error('[useChosenScene] reload failed:', error));
  }, [unknown]);

  return useCallback(async press => {
    if (asking.current) return;
    asking.current = true;
    const { song } = latest.current;
    const same = (): boolean => mounted.current && latest.current.song === song;
    const none = (): void => { window.toast?.warning(CHOOSE_A_SCENE); };
    const again = (): void => { if (mounted.current) window.toast?.info(...PRESS_AGAIN); };
    try {
      const reply = await window.electronAPI?.projectBinding?.getCurrentProject?.();
      if (!same()) { again(); return; }
      const chosen = reply?.success ? reply.project?.active_scene_id ?? null : null;
      if (!chosen) { none(); return; }
      if (latest.current.sceneId === null) await latest.current.reload();
      for (const end = Date.now() + TAKE_OVER_MS; same() && latest.current.sceneId === null && Date.now() < end;) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      if (!same()) again();
      else if (latest.current.sceneId === null) none();
      else if (latest.current.sceneId === chosen) press();
      else again();
    } catch (error) {
      console.error('[useChosenScene] the app did not say which scene is chosen:', error);
      if (same()) none(); else again();
    } finally {
      asking.current = false;
    }
  }, []);
}

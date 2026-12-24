import { useSyncExternalStore } from 'react';

/** A page that is used with a finger: narrow, or on a touch screen, so that a phone on its side is one too. */
const query = (): MediaQueryList | undefined => window.matchMedia?.('(max-width: 639px), (pointer: coarse)');

/** For words that are said once. What stays on the screen uses the hook. */
export const isFingerPage = (): boolean => query()?.matches ?? false;

/** A phone on its side: there is height for one half of the page, not for two. */
export const isLowFingerPage = (): boolean => window.matchMedia?.('(pointer: coarse) and (max-height: 480px)')?.matches ?? false;

const narrowQuery = (): MediaQueryList | undefined => window.matchMedia?.('(max-width: 639px)');
const isNarrowPage = (): boolean => narrowQuery()?.matches ?? false;

function subscribeNarrow(changed: () => void): () => void {
  const list = narrowQuery();
  list?.addEventListener?.('change', changed);
  return () => list?.removeEventListener?.('change', changed);
}

/** A page too narrow for a whole row of buttons: a phone held upright. */
export const useNarrowPage = (): boolean => useSyncExternalStore(subscribeNarrow, isNarrowPage);

function subscribe(changed: () => void): () => void {
  const list = query();
  list?.addEventListener?.('change', changed);
  return () => list?.removeEventListener?.('change', changed);
}

export const useFingerPage = (): boolean => useSyncExternalStore(subscribe, isFingerPage);

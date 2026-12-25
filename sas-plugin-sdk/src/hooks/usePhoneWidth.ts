import { useSyncExternalStore } from 'react';

/** The width below which the rows are laid out for a finger. The style sheet has the same number (Tailwind's `sm`). */
const query = (): MediaQueryList | undefined => (typeof window !== 'undefined' ? window.matchMedia?.('(max-width: 639px)') : undefined);

function subscribe(changed: () => void): () => void {
  const list = query();
  list?.addEventListener?.('change', changed);
  return () => list?.removeEventListener?.('change', changed);
}

export const usePhoneWidth = (): boolean => useSyncExternalStore(subscribe, () => query()?.matches ?? false, () => false);

/**
 * A change that is shown at once and stored a moment later, so that a drag or fast typing is one write and not fifty.
 *
 * It does not wait when the musician turns to something else, which may be Save, Undo, Play or Quit: a press of the
 * pointer, a key held for a shortcut, or the page that goes away stores everything that waits.
 */
export interface StoreSoon {
  /** Stores it now, if it still waits. */
  now(): void;
  /** A newer change takes its place, or the thing is deleted: it is not stored. */
  drop(): void;
}

/** Takes a note back. */
export type Forget = () => void;

interface Waiting { now(): void; within?: string }
const waiting = new Set<Waiting>();

const onPointer = (event: Event): void => {
  for (const one of [...waiting]) {
    if (!(one.within && event.target instanceof Element && event.target.closest(one.within))) one.now();
  }
};
const storeAll = (): void => { for (const one of [...waiting]) one.now(); };
const onKey = (event: KeyboardEvent): void => { if (event.metaKey || event.ctrlKey) storeAll(); };

/** Studio is about to quit. Cancelling the event tells it that something was still waiting. */
const onStoreNow = (event: Event): void => { event.preventDefault(); storeAll(); };

function listen(on: boolean): void {
  if (typeof window === 'undefined') return;
  const change = on ? 'addEventListener' : 'removeEventListener';
  window[change]('pointerdown', onPointer, true);
  window[change]('keydown', onKey as EventListener, true);
  window[change]('pagehide', storeAll);
  window[change]('sas:store-now', onStoreNow);
}

/**
 * `within`: a selector. A press inside it goes on with the same work, so it does not store.
 * `note`: the host's note of the change (`PluginHost.noteEdit`), for the case that the page is gone before it is stored.
 * It is taken back when the change is stored, refused or dropped.
 */
export function storeSoon(store: () => unknown, delayMs: number, within?: string, note?: Forget): StoreSoon {
  const leave = (): boolean => {
    clearTimeout(timer);
    const waited = waiting.delete(one);
    if (waited && waiting.size === 0) listen(false);
    return waited;
  };
  const forget = (): void => { note?.(); };
  const one: Waiting = { now: () => { if (leave()) void Promise.resolve(store()).then(forget, forget); }, within };
  const timer = setTimeout(one.now, delayMs);
  if (waiting.size === 0) listen(true);
  waiting.add(one);
  return { now: one.now, drop: () => { if (leave()) forget(); } };
}

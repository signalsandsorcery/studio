/**
 * S-264 — a newer user Play elsewhere supersedes the arrangement's Play.
 *
 * An arrangement Play can wait a long time before it reaches the engine: queued behind the background
 * prep (S-176), then rendering the arrangement's missing layers itself (pipeline.beforePlay). If the
 * user starts Compose meanwhile, that old Play must not go on to take the output from them (S-256
 * §4a: a stale `arrangement.play` stole a Compose Play → a 15 s TIMEOUT, ~51 s of "Play does
 * nothing"). The deck-play chokepoint (PlaybackRuleEngine.prepareForPlayback) calls in here; the
 * arrangement runtime registers its playback service, which drops a queued Play and stops one in
 * flight before `arrangement.play`.
 *
 * LEAF module (no engine / electron imports), like bus-fx-handoff: with nothing registered every
 * call is a no-op.
 */

export type ArrangementPlaySuperseder = (reason: string) => void;

const superseders = new Set<ArrangementPlaySuperseder>();

/** Register; returns the unregister. */
export function registerArrangementPlaySuperseder(fn: ArrangementPlaySuperseder): () => void {
  superseders.add(fn);
  return (): void => {
    superseders.delete(fn);
  };
}

/** A user Play on a deck is starting: any arrangement Play queued or in flight gives way. Never throws. */
export function supersedeArrangementPlay(reason: string): void {
  for (const fn of [...superseders]) {
    try {
      fn(reason);
    } catch (err: unknown) {
      console.warn('[ArrangementPlaySupersede] superseder threw:', err);
    }
  }
}

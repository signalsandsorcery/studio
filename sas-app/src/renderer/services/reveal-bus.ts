/**
 * S-216 (D-091): the host half of SDK 3.20.0's panel reveal — one renderer-wide bus. The host
 * (compose-reveal.ts) asks every panel to reveal a track; each panel's `host.onRevealRequest`
 * listener ignores tracks it doesn't own, and the owner opens what only it controls (a collapsed
 * group, a drawer tab). The host itself switches the scene, opens the panel and scrolls to the row.
 */
import type { PluginRevealRequest } from '../../shared/types/plugin-sdk.types';

type RevealListener = (request: PluginRevealRequest) => void;

const listeners = new Set<RevealListener>();

/** Subscribe (a panel's host); returns the unsubscribe. */
export function subscribeReveal(listener: RevealListener): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

/** Ask every panel to reveal this track (a listener's failure never stops the others). */
export function emitReveal(request: PluginRevealRequest): void {
  for (const listener of [...listeners]) {
    try {
      listener(request);
    } catch (err) {
      console.warn('[RevealBus] a panel failed to apply a reveal request:', err);
    }
  }
}

/** Tests: how many panels listen. */
export function revealListenerCount(): number {
  return listeners.size;
}

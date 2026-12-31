import { useSyncExternalStore } from 'react';
import type { PluginHost } from '../types/plugin-sdk.types';

/**
 * One creation at a time, over all panels, on a host that asks for it (`PluginHost.oneCreationAtATime`): while a part or a
 * fill is made in one panel, Create waits in every panel. Elsewhere nothing waits, as before.
 *
 * What runs is held here and not read from the rows, because a run goes on when its scene is no longer the one on the page.
 */
const running = new Set<symbol>();
const listeners = new Set<() => void>();
const changed = (): void => { for (const tell of [...listeners]) tell(); };
const subscribe = (tell: () => void): (() => void) => { listeners.add(tell); return () => { listeners.delete(tell); }; };
const never = (): (() => void) => () => undefined;

/** Why Create waits, for its tooltip and for a press that comes all the same. */
export const CREATION_WAITS = 'Another part is being made. Wait until it is ready, or stop it.';

/** From now until the answer is called something is being made. `useGenerationStops` does this for each of its runs. */
export function holdCreation(host: PluginHost): () => void {
  if (!host.oneCreationAtATime) return () => undefined;
  const run = Symbol('creation');
  running.add(run);
  changed();
  return () => { if (running.delete(run)) changed(); };
}

/** Whether something else is being made at this moment: what makes a part asks this first, also when its button was still free. */
export const creationWaits = (host: PluginHost): boolean => host.oneCreationAtATime === true && running.size > 0;

/** The same for the page: true while Create has to wait. */
export function useCreationWaits(host: PluginHost): boolean {
  const waits = (): boolean => creationWaits(host);
  return useSyncExternalStore(host.oneCreationAtATime ? subscribe : never, waits, waits);
}

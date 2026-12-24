/** The panel for loops from words in a Desktop app that is built for trying it: the main process makes, keeps, plays and places the loops. */
import { LOOPS_MANIFEST, loopsPlugin } from '../../../shared/audio/loops-from-words/plugin';
import type { LoopsState, LoopsStudio } from '../../../shared/audio/loops-from-words/studio';
import type { LoopsBridge } from '../../../main/trial/loops-preload';
import type { TrialPanel } from '../../trial-panels';
import { createLoopsPanel } from './LoopsPanel';

export function studioOver(bridge: LoopsBridge): LoopsStudio {
  let state: LoopsState = { underWay: null, left: null };
  let playing: { id: string; ended(): void } | null = null;
  const watchers = new Set<() => void>();
  const show = (next: LoopsState): void => {
    state = next;
    for (const watch of watchers) watch();
  };
  bridge.onChanged(show);
  bridge.state().then(show, (error: unknown) => console.warn('[loops] no state', error));
  bridge.onEnded((id) => {
    if (playing?.id !== id) return;
    const { ended } = playing;
    playing = null;
    ended();
  });
  return {
    state: () => state,
    watch: (changed) => {
      watchers.add(changed);
      return () => { watchers.delete(changed); };
    },
    askUsage: bridge.askUsage,
    batches: bridge.batches,
    make: bridge.make,
    stop: () => { bridge.stop().catch((error: unknown) => console.warn('[loops] not stopped', error)); },
    remove: bridge.remove,
    listen: async (batch, loop, ended) => {
      playing = { id: loop.id, ended };
      await bridge.listen(batch, loop);
    },
    silence: () => {
      playing = null;
      return bridge.silence();
    },
    place: bridge.place,
  };
}

let connected: LoopsStudio | null = null;
/** The main process of an app that was not built for trying has nothing to talk to: the panel then says so. */
const Panel = createLoopsPanel(() => {
  const bridge = (window as unknown as { sasTrialLoops?: LoopsBridge }).sasTrialLoops;
  if (!connected && bridge) connected = studioOver(bridge);
  return connected;
});

export const TRIAL_PANELS: readonly TrialPanel[] = [{
  manifest: LOOPS_MANIFEST,
  subtitle: 'loops from your words, matched to the scene',
  plugin: () => loopsPlugin(Panel),
  connect: () => undefined,
}];

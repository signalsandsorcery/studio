/** The panel for loops from words, as a page that is built for trying it has it. See src/renderer/trial-panels.ts. */
import { harvestAway, type Away, type FromAway } from '../../../shared/audio/loops-from-words/away';
import { LoopMaker, sceneLong } from '../../../shared/audio/loops-from-words/maker';
import { PANEL_ID } from '../../../shared/audio/loops-from-words/name';
import { LOOPS_MANIFEST, loopsPlugin } from '../../../shared/audio/loops-from-words/plugin';
import type { LoopsStudio } from '../../../shared/audio/loops-from-words/studio';
import { createByteStore } from '../../services/browserByteStore';
import { browserTransitionStore } from '../../services/browserTransitionStore';
import type { TrialPanel, TrialStudio } from '../../trial-panels';
import { createLoopsPanel } from './LoopsPanel';

function startWorker(): Away {
  const worker = new Worker(new URL('./loops-worker.ts', import.meta.url), { type: 'module' });
  return {
    post: (message) => worker.postMessage(message),
    hear: (message, broken) => {
      worker.onmessage = ({ data }: MessageEvent<FromAway>): void => message(data);
      worker.onerror = (event): void => broken(Error(event.message || 'The loops could not be measured.'));
    },
    end: () => worker.terminate(),
  };
}

function studioOn({ signedIn, request, stretch, projectId, listen, silence, place }: TrialStudio): LoopsStudio {
  const maker = new LoopMaker({
    signedIn, request, harvest: (audio, plan, signal) => harvestAway(startWorker, audio, plan, stretch, signal),
    store: browserTransitionStore(createByteStore('sas-word-loops'), 'sas-word-loops', 'This loop is not in this browser any more. Create it again.'),
  });
  return {
    state: () => ({ underWay: maker.underWay, left: maker.left }),
    watch: maker.watch,
    askUsage: () => maker.askUsage(),
    batches: (sceneId) => maker.batches(projectId(), sceneId),
    make: (sceneId, wish) => maker.make(projectId(), sceneId, wish),
    stop: maker.stop,
    remove: (batchId) => maker.remove(projectId(), batchId),
    listen: async (batch, loop, ended) => listen(await maker.sound(loop), batch.bars, ended),
    silence,
    place: async (sceneId, bars, name, batch, loop) => place(PANEL_ID, sceneId, name, sceneLong(await maker.sound(loop), batch, bars)),
  };
}

let connected: LoopsStudio | null = null;
const Panel = createLoopsPanel(() => connected);

export const TRIAL_PANELS: readonly TrialPanel[] = [{
  manifest: LOOPS_MANIFEST,
  subtitle: 'loops from your words, matched to the scene',
  plugin: () => loopsPlugin(Panel),
  connect: (studio) => { connected = studioOn(studio); },
}];

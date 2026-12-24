/** The panel for loops from words, as a page that is built for trying it has it. See src/renderer/trial-panels.ts. */
import type { ComponentType } from 'react';
import type { GeneratorPlugin, PluginHost, PluginSettingsSchema, PluginUIProps } from '@signalsandsorcery/plugin-sdk';

import { LoopMaker } from '../../../shared/audio/loops-from-words/maker';
import { PANEL_ID, PANEL_NAME } from '../../../shared/audio/loops-from-words/name';
import { createByteStore } from '../../services/browserByteStore';
import { browserTransitionStore } from '../../services/browserTransitionStore';
import type { TrialPanel } from '../../trial-panels';
import { harvestAway } from './harvest-away';
import { createLoopsPanel, type LoopsStudio } from './LoopsPanel';

const manifest = {
  id: PANEL_ID, displayName: PANEL_NAME, version: '0.1.0', generatorType: 'audio' as const,
  description: 'Loops from your words, in the tempo, key and chords of the scene',
};
let connected: LoopsStudio | null = null;
const Panel = createLoopsPanel(() => connected);

class WordLoopsPlugin implements GeneratorPlugin {
  readonly id = manifest.id;
  readonly displayName = manifest.displayName;
  readonly version = manifest.version;
  readonly description = manifest.description;
  readonly generatorType = manifest.generatorType;
  activate(_host: PluginHost): Promise<void> { return Promise.resolve(); }
  deactivate(): Promise<void> { return Promise.resolve(); }
  getUIComponent(): ComponentType<PluginUIProps> { return Panel; }
  getSettingsSchema(): PluginSettingsSchema | null { return null; }
}

export const TRIAL_PANELS: readonly TrialPanel[] = [{
  manifest,
  subtitle: 'loops from your words, matched to the scene',
  plugin: () => new WordLoopsPlugin(),
  connect: ({ signedIn, request, stretch, projectId, listen, silence, place }) => {
    connected = {
      maker: new LoopMaker({
        signedIn, request, harvest: (audio, plan, signal) => harvestAway(audio, plan, stretch, signal),
        store: browserTransitionStore(createByteStore('sas-word-loops'), 'sas-word-loops', 'This loop is not in this browser any more. Create it again.'),
      }),
      projectId, listen, silence,
      place: (sceneId, name, wav) => place(PANEL_ID, sceneId, name, wav),
    };
  },
}];

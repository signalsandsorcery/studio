/**
 * @signalsandsorcery/freesound — Freesound.org browser panel.
 *
 * Browse freesound.org sounds matching the scene's key/BPM, preview through
 * the cue, one-click add as sampler tracks. BYO credentials (SDK 3.7.0 host
 * credential surface); license-aware imports with persisted attribution.
 */

import type { ComponentType } from 'react';
import type {
  GeneratorPlugin,
  PluginHost,
  PluginManifest,
  PluginSettingsSchema,
  PluginUIProps,
} from '@signalsandsorcery/plugin-sdk';
import manifest from './plugin.json';

class FreesoundPlugin implements GeneratorPlugin {
  readonly id = '@signalsandsorcery/freesound';
  readonly displayName = 'Freesound';
  readonly version = manifest.version;
  readonly description = manifest.description;
  /** 'midi' so createTrack births MIDI tracks for the sampler route. */
  readonly generatorType = 'midi' as const;
  readonly minHostVersion = '3.7.0';

  private host: PluginHost | null = null;

  async activate(host: PluginHost): Promise<void> {
    this.host = host;
  }

  async deactivate(): Promise<void> {
    this.host = null;
  }

  getUIComponent(): ComponentType<PluginUIProps> {
    // Asked for here, not at the top: the app's main process loads this file too and never draws.
    return (require('./FreesoundPanel') as typeof import('./FreesoundPanel')).FreesoundPanel;
  }

  getSettingsSchema(): PluginSettingsSchema | null {
    return null;
  }
}

export default FreesoundPlugin;
export { FreesoundPlugin };
export const freesoundManifest = manifest as PluginManifest;

/**
 * @signalsandsorcery/prompt2audio — Built-in Lyria 4 Prompt-to-Audio Plugin
 *
 * Works on both Web Lab and Desktop Lab (Electron) through PluginHost only.
 */

import type { ComponentType } from 'react';
import type {
  GeneratorPlugin,
  MusicalContext,
  PluginHost,
  PluginSettingsSchema,
  PluginSkill,
  PluginUIProps,
} from '@signalsandsorcery/plugin-sdk';
import prompt2AudioManifest from './plugin.json';

/** Plugin manifest (re-exported so the host registers it from the package root). */
export { prompt2AudioManifest };

export class Prompt2AudioPlugin implements GeneratorPlugin {
  readonly id = '@signalsandsorcery/prompt2audio';
  readonly displayName = 'Prompt to Audio';
  readonly version = prompt2AudioManifest.version;
  readonly description = prompt2AudioManifest.description;
  readonly generatorType = 'audio' as const;
  readonly minHostVersion = '1.0.0';

  private host: PluginHost | null = null;

  async activate(host: PluginHost): Promise<void> {
    this.host = host;
  }

  async deactivate(): Promise<void> {
    this.host = null;
  }

  getUIComponent(): ComponentType<PluginUIProps> {
    // Loaded lazily so main process never imports React UI; Vite web-panels.js rewrites this for browser builds.
    return (require('./Prompt2AudioPanel') as typeof import('./Prompt2AudioPanel')).Prompt2AudioPanel;
  }

  getSettingsSchema(): PluginSettingsSchema | null {
    return null;
  }

  async onSceneChanged(_sceneId: string | null): Promise<void> {
    // Tracks are fetched by the panel on scene change
  }

  onContextChanged(_context: MusicalContext): void {
    // No action required
  }

  getSkills(): PluginSkill[] {
    return [
      {
        id: 'generate_prompt_audio',
        description:
          'Generate an AI song (Lyria 4, default) or 30s audio clip from a text prompt aligned to the active scene tempo, key, and chords, and add it as an unmuted audio track.',
        inputSchema: {
          type: 'object',
          properties: {
            prompt: {
              type: 'string',
              description: 'Description of genre, mood, instruments, groove, and texture.',
            },
            generation: {
              type: 'string',
              enum: ['song', 'clip'],
              description: "'song' (Lyria 4 full track, default) or 'clip' (Lyria 3 30s texture).",
            },
            instrumental: {
              type: 'boolean',
              description: 'Song mode only: true for no vocals (default true).',
            },
            negativePrompt: {
              type: 'string',
              description: 'Optional elements to avoid.',
            },
          },
          required: ['prompt'],
        },
      },
    ];
  }
}

export default Prompt2AudioPlugin;

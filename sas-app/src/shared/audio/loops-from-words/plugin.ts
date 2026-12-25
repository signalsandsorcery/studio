/** The panel as a plug-in of the app. Its drawing is given in: Desktop's main process has none. */
import type { ComponentType } from 'react';
import type { GeneratorPlugin, PluginSkill, PluginUIProps } from '@signalsandsorcery/plugin-sdk';
import { PANEL_ID, PANEL_NAME } from './name';

export const LOOPS_MANIFEST = {
  id: PANEL_ID, displayName: PANEL_NAME, version: '0.1.0', generatorType: 'audio' as const, main: '', builtIn: true,
  description: 'Loops from your words, in the tempo, key and chords of the scene',
  supportedTimeSignatures: '*' as const,
};

/** `skills`: what agents and the `sas` command can do, where the host serves them. */
export const loopsPlugin = (panel: ComponentType<PluginUIProps>, skills: readonly PluginSkill[] = []): GeneratorPlugin => ({
  id: LOOPS_MANIFEST.id,
  displayName: LOOPS_MANIFEST.displayName,
  version: LOOPS_MANIFEST.version,
  description: LOOPS_MANIFEST.description,
  generatorType: LOOPS_MANIFEST.generatorType,
  activate: async () => undefined,
  deactivate: async () => undefined,
  getUIComponent: () => panel,
  getSettingsSchema: () => null,
  getSkills: () => [...skills],
});

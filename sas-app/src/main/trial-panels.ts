/**
 * What a panel that is only being tried has in the main process. This is empty, and every published app has it like this. A
 * build that is made for trying one puts the panel's own file in the place of this one (scripts/build-main.js).
 */
import type { GeneratorPlugin, PluginManifest } from '../shared/types/plugin-sdk.types';

export interface TrialBuiltin { plugin: GeneratorPlugin; manifest: PluginManifest; sortOrder: number; defaultEnabled: boolean }

export const TRIAL_BUILTINS: readonly TrialBuiltin[] = [];

/** Called once, before the window is made. */
export function startTrialPanels(): void {
  // Nothing is being tried.
}

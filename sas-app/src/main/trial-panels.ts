/**
 * What a panel that is only being tried has in the main process. This is empty, and every published app has it like this. A
 * build that is made for trying one puts the panel's own file in the place of this one (scripts/build-main.js).
 */
import type { GeneratorPlugin, PluginManifest } from '../shared/types/plugin-sdk.types';

export interface TrialBuiltin { plugin: GeneratorPlugin; manifest: PluginManifest; sortOrder: number; defaultEnabled: boolean }

export const TRIAL_BUILTINS: readonly TrialBuiltin[] = [];

/** Why the project at this place is not opened or made, or null. A test build leaves the normal Studio's projects alone. */
export function projectRefusal(_file: string, _home: string): string | null {
  return null;
}

/** Called once, before the window is made. */
export function startTrialPanels(): void {
  // Nothing is being tried.
}

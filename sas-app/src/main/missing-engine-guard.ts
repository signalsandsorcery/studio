/**
 * An app packaged from the public source has no audio engine, because the engine's files are not in that source. The
 * app cannot start without it, so it says so, and where a complete copy is, instead of closing with no window.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { getNativeBinaryArchDir, withExecutableExtension } from '../shared/paths';

export const MISSING_ENGINE_REFUSAL =
  'This copy of Signals & Sorcery was built without its audio engine, so it cannot start. ' +
  'Download the complete app from https://signalsandsorcery.com.';

/** Where a packaged app keeps its engine (the engine manager starts this same file; a test keeps them equal). */
export function packagedEnginePath(resourcesPath: string): string {
  return join(resourcesPath, 'sas-core', getNativeBinaryArchDir(), withExecutableExtension('sas-core'));
}

/** The refusal for a packaged app with no engine; null otherwise. A development run reports it in the terminal. */
export function missingEngineRefusal(isPackaged: boolean, resourcesPath: string, exists: (file: string) => boolean = existsSync): string | null {
  return isPackaged && !exists(packagedEnginePath(resourcesPath)) ? MISSING_ENGINE_REFUSAL : null;
}

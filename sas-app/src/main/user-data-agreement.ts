/**
 * #590: on Linux the engine core keeps the recording store in `<app folder>/recordings`, the app folder being
 * `$XDG_CONFIG_HOME/signals-and-sorcery` when that variable is an absolute path, else `~/.config/signals-and-sorcery`
 * (the shared vectors in `services/__tests__/data/core-data-paths.json`). Electron's userData normally is that folder;
 * it differs only when `XDG_CONFIG_HOME` is relative (Chromium may take it as it is, the XDG specification ignores it).
 * Then the core finds no app folder and refuses to record: this says so once at startup, in the log. No override.
 */
import * as path from 'path';
import { type Env } from '../shared/xdg';
import { userDataDirUnder } from './services/core-render-cache';

/** The warning when Electron's userData is not the app folder the core uses; `null` when they agree (or not Linux). */
export function userDataDisagreement(userData: string, homeDir: string, platform: NodeJS.Platform, env: Env): string | null {
  // A lab or test run names its own userData (ELECTRON_USER_DATA_PATH): its HOME and XDG folders are its own too.
  if (platform !== 'linux' || env.ELECTRON_USER_DATA_PATH) return null;
  const expected = userDataDirUnder(homeDir, 'linux', undefined, env);
  if (path.posix.resolve(userData) === expected) return null;
  return `userData is ${userData}, but the engine keeps recordings below ${expected} ` +
    '(XDG_CONFIG_HOME counts only as an absolute path): recording will be refused until they agree.';
}

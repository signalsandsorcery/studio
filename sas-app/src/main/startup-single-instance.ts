/**
 * S-940: the single-instance lock lives in the userData folder, so every env-driven path override must be applied
 * BEFORE `app.requestSingleInstanceLock()`. Otherwise a lab or test run (ELECTRON_USER_DATA_PATH set) takes the lock
 * in the real Signals & Sorcery userData folder, and on Windows collides with the user's running app.
 *
 * On Windows the tools that the app installs for itself lie under %APPDATA%, beside userData and not in it, so a test run
 * that names only its userData would write into the installed Studio's folder. Such a run gets its own there too.
 *
 * Kept free of other imports of the app so `main/index.ts` can call it first thing.
 */
import * as os from 'os';
import * as path from 'path';

/** The slice of Electron's `app` this module touches (a fake in tests). */
export interface SingleInstanceApp {
  setPath(name: 'userData' | 'appData', value: string): void;
  requestSingleInstanceLock(): boolean;
}

/** Whether `dir` is the app data of the person signed in (whatever the environment calls home), or no folder at all. */
function isTheRealAppData(dir: string | undefined, realHome: string): boolean {
  if (!dir || !path.win32.isAbsolute(dir)) return true;
  const inReal = path.win32.relative(path.win32.join(realHome, 'AppData'), dir);
  return !inReal.startsWith('..') && !path.win32.isAbsolute(inReal);
}

/** Apply the env-driven path overrides. Returns the overrides applied (none in production). */
export function applyStartupPathOverrides(
  app: Pick<SingleInstanceApp, 'setPath'>,
  env: NodeJS.ProcessEnv,
  log: (line: string) => void = console.log,
  platform: NodeJS.Platform = process.platform,
  realHome: () => string = () => os.userInfo().homedir,
): Array<{ name: 'userData' | 'appData'; value: string }> {
  const applied: Array<{ name: 'userData' | 'appData'; value: string }> = [];
  // TEST ISOLATION SUPPORT: E2E tests and lab runs use a custom userData path for an isolated electron-store.
  const userData = env.ELECTRON_USER_DATA_PATH;
  if (userData) {
    log(`[TEST_MODE] Using custom userData path: ${userData}`);
    app.setPath('userData', userData);
    applied.push({ name: 'userData', value: userData });
    if (platform === 'win32') {
      // The variables too: shared/paths.ts and the engine read them, not Electron. A run that named its own keeps them.
      for (const [name, folder] of [['APPDATA', 'Roaming'], ['LOCALAPPDATA', 'Local']] as const) {
        if (isTheRealAppData(env[name], realHome())) env[name] = path.win32.join(userData, 'AppData', folder);
      }
      const appData = env.APPDATA!;
      log(`[TEST_MODE] Using custom appData path: ${appData}`);
      app.setPath('appData', appData);
      applied.push({ name: 'appData', value: appData });
    }
  }
  return applied;
}

/** Apply the path overrides, then request the single-instance lock (in that order). */
export function requestSingleInstanceLockAfterPathOverrides(
  app: SingleInstanceApp,
  env: NodeJS.ProcessEnv,
  log: (line: string) => void = console.log,
): boolean {
  applyStartupPathOverrides(app, env, log);
  return app.requestSingleInstanceLock();
}

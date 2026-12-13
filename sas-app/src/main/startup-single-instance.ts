/**
 * S-940: the single-instance lock lives in the userData folder, so every env-driven path override must be applied
 * BEFORE `app.requestSingleInstanceLock()`. Otherwise a lab or test run (ELECTRON_USER_DATA_PATH set) takes the lock
 * in the real Signals & Sorcery userData folder, and on Windows collides with the user's running app.
 *
 * Kept free of other imports so `main/index.ts` can call it first thing.
 */

/** The slice of Electron's `app` this module touches (a fake in tests). */
export interface SingleInstanceApp {
  setPath(name: 'userData', value: string): void;
  requestSingleInstanceLock(): boolean;
}

/** Apply the env-driven path overrides. Returns the overrides applied (none in production). */
export function applyStartupPathOverrides(
  app: Pick<SingleInstanceApp, 'setPath'>,
  env: NodeJS.ProcessEnv,
  log: (line: string) => void = console.log,
): Array<{ name: 'userData'; value: string }> {
  const applied: Array<{ name: 'userData'; value: string }> = [];
  // TEST ISOLATION SUPPORT: E2E tests and lab runs use a custom userData path for an isolated electron-store.
  const userData = env.ELECTRON_USER_DATA_PATH;
  if (userData) {
    log(`[TEST_MODE] Using custom userData path: ${userData}`);
    app.setPath('userData', userData);
    applied.push({ name: 'userData', value: userData });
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

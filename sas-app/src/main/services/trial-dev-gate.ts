/**
 * S-700: the shared gate of the dev-only trial switches (trial-core-guards.ts, trial-offline.ts): a switch is inert
 * unless its env var is set, and ignored in a packaged app. No Electron app object (a test, a CLI) counts as packaged: fail closed.
 */

/** This process: is the app packaged? (Fail closed: true when Electron's app object is absent.) */
export function isPackagedApp(): boolean {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { app } = require('electron') as typeof import('electron');
    return app?.isPackaged !== false;
  } catch {
    return true;
  }
}

/**
 * Started with exactly `--no-plugin-scan`: no plug-in of this computer is looked for. It is honoured in a packaged app too,
 * so that an installer can be tried where nobody's plug-ins may be opened. An ordinary start never has it.
 */
export const NO_PLUGIN_SCAN_FLAG = '--no-plugin-scan';
export const noPluginScanAsked = (argv: readonly string[] = process.argv): boolean => argv.slice(1).includes(NO_PLUGIN_SCAN_FLAG);

/** Pure: a `=1` switch is on, off, or ignored (with why). */
export function oneSwitch(name: string, value: string | undefined, packaged: boolean): { on: boolean; ignored: string | null } {
  if (value === undefined || value.trim() === '') return { on: false, ignored: null };
  if (value.trim() !== '1') return { on: false, ignored: `${name}=${value} is not 1` };
  if (packaged) return { on: false, ignored: `${name} is ignored in a packaged app` };
  return { on: true, ignored: null };
}

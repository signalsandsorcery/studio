/**
 * E12: the headless Linux server (`--server`, or SAS_SERVER=1). The same app with Chromium's headless platform: every
 * tool through the authenticated HTTP API, no display needed. Decided on review: strict API auth (127.0.0.1 is shared
 * by every local user, so a caller must hold this user's token), the API on loopback only, no MCP door (it has no
 * token), no update notice, the dummy audio device unless SAS_SERVER_AUDIO=device, and the app's existing consent
 * policy (SAS_HEADLESS_CONSENT) unchanged.
 */

/** Whether this launch asked for the server mode. */
export function serverModeRequested(argv: readonly string[], env: NodeJS.ProcessEnv): boolean {
  return argv.includes('--server') || env.SAS_SERVER === '1';
}

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

/** Why the server mode cannot start as launched, or null. `ozone` is Chromium's --ozone-platform value. */
export function serverModeProblem(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, ozone: string): string | null {
  if (platform !== 'linux') return 'The Signals & Sorcery server mode runs on Linux only.';
  if (ozone !== 'headless') {
    return 'The Signals & Sorcery server needs Chromium\'s headless platform: start it with ' +
      '/opt/signals-and-sorcery/sas-server (or pass --ozone-platform=headless).';
  }
  const auth = env.SAS_API_AUTH;
  if (auth !== undefined && auth !== '' && auth.toLowerCase() !== 'strict') {
    return `The Signals & Sorcery server always requires the API token: SAS_API_AUTH=${auth} is refused (unset it).`;
  }
  const bind = env.SAS_API_BIND_HOST;
  if (bind !== undefined && bind !== '' && !LOOPBACK.has(bind)) {
    return `The Signals & Sorcery server listens on loopback only: SAS_API_BIND_HOST=${bind} is refused ` +
      '(reach it from another machine through an SSH tunnel).';
  }
  return null;
}

let active = false;

/** Enter the server mode: set the environment the API and the engine read at start. Call before ./index loads. */
export function enterServerMode(env: NodeJS.ProcessEnv): void {
  env.SAS_API_AUTH = 'strict';
  if (env.SAS_SERVER_AUDIO !== 'device') env.SAS_ENGINE_DUMMY_DEVICE = '1';
  active = true;
}

/** Whether this process runs as the server (no MCP door, no update notice). */
export function isServerMode(): boolean {
  return active;
}

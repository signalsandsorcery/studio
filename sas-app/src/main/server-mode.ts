/**
 * Studio without a window (`--server`, or SAS_SERVER=1; `sas start --no-window`), on macOS, Windows and Linux: every
 * tool through the authenticated HTTP API, no Dock icon, no dialog. On Linux it is Chromium's headless platform, so no
 * display is needed. Strict API auth (127.0.0.1 is shared by every local user, so a caller must hold this user's
 * token), the API on loopback only, no MCP door (it has no token), no update notice, and the app's consent policy
 * (SAS_HEADLESS_CONSENT) unchanged. Sound goes to the output device on macOS and Windows and nowhere on Linux;
 * SAS_SERVER_AUDIO=device or =none says otherwise.
 */
import type { Dialog } from 'electron';

/** Whether this launch asked for the server mode. */
export function serverModeRequested(argv: readonly string[], env: NodeJS.ProcessEnv): boolean {
  return argv.includes('--server') || env.SAS_SERVER === '1';
}

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

/** Why the server mode cannot start as launched, or null. `ozone` is Chromium's --ozone-platform value. */
export function serverModeProblem(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, ozone: string): string | null {
  if (platform === 'linux' && ozone !== 'headless') {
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
export function enterServerMode(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): void {
  env.SAS_API_AUTH = 'strict';
  if ((env.SAS_SERVER_AUDIO || (platform === 'linux' ? 'none' : 'device')) !== 'device') env.SAS_ENGINE_DUMMY_DEVICE = '1';
  active = true;
}

/** Whether this process runs as the server (no MCP door, no update notice). */
export function isServerMode(): boolean {
  return active;
}

/**
 * With no window that a person could look at, a dialog would wait for an answer that never comes. So each is answered
 * at once as if it had been closed, and its words go to the log. `someoneLooks` is asked every time: after a person
 * has opened Studio's window the dialogs are the ordinary ones.
 */
export function answerUnseenDialogs(dialog: Dialog, someoneLooks: () => boolean): void {
  const asked = { ask: dialog.showMessageBox, open: dialog.showOpenDialog, save: dialog.showSaveDialog, tell: dialog.showErrorBox };
  const unseen = (...words: unknown[]): boolean => {
    if (someoneLooks()) return false;
    console.warn('[no window] Not shown:', ...words.filter(Boolean));
    return true;
  };
  const optionsOf = (args: unknown[]): Record<string, unknown> => args[args.length - 1] as Record<string, unknown>;
  Object.assign(dialog, {
    showMessageBox: (...args: unknown[]): Promise<unknown> => {
      const { title, message, detail, buttons, cancelId } = optionsOf(args) as Partial<Electron.MessageBoxOptions>;
      if (!unseen(title, message, detail)) return Reflect.apply(asked.ask, dialog, args) as Promise<unknown>;
      return Promise.resolve({ response: cancelId ?? Math.max(0, (buttons?.length ?? 1) - 1), checkboxChecked: false });
    },
    showOpenDialog: (...args: unknown[]): Promise<unknown> => (unseen('a file dialog', optionsOf(args)?.title)
      ? Promise.resolve({ canceled: true, filePaths: [] }) : Reflect.apply(asked.open, dialog, args) as Promise<unknown>),
    showSaveDialog: (...args: unknown[]): Promise<unknown> => (unseen('a file dialog', optionsOf(args)?.title)
      ? Promise.resolve({ canceled: true, filePath: '' }) : Reflect.apply(asked.save, dialog, args) as Promise<unknown>),
    showErrorBox: (title: string, content: string): void => { if (!unseen(title, content)) asked.tell.call(dialog, title, content); },
  });
}

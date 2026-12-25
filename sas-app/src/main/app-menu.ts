/**
 * The application menu (S-099, D-048): Electron's standard menus, with an
 * arrangement-aware Edit menu.
 *
 * Every Edit item (and its accelerator) sends `app:edit-command` to the
 * focused window. The renderer's router (edit-command-router.ts) decides:
 * with the arrangement editor focused it runs the editor's own action (⌘C /
 * ⌘X / ⌘V / ⌥⌘V / ⌘D / Delete / ⌘A, ⌘Z / ⇧⌘Z on the arrangement's undo);
 * anywhere else it asks back over `app:edit-native` and main performs the
 * standard editing command on the page (what the old menu roles did — text
 * fields and the composition behave as before).
 *
 * So ⌘C / ⌘V work whichever way the platform delivers a key equivalent —
 * to the page first (it handles and prevents it; the menu stays quiet) or
 * to the menu first (the menu routes it back to the page).
 */
import { app, BrowserWindow, dialog, ipcMain, Menu, type MessageBoxOptions, type MenuItemConstructorOptions, type WebContents } from 'electron';
import { APP_DISPLAY_NAME } from '../shared/constants/app-display-name';

export const EDIT_COMMANDS = ['undo', 'redo', 'cut', 'copy', 'paste', 'pasteLinked', 'duplicate', 'delete', 'split', 'join', 'selectAll'] as const;
export type EditCommand = (typeof EDIT_COMMANDS)[number];

export function isEditCommand(value: unknown): value is EditCommand {
  return typeof value === 'string' && (EDIT_COMMANDS as readonly string[]).includes(value);
}

/** The standard editing command on a page (null: nothing outside the arrangement editor). */
const NATIVE: Record<EditCommand, ((wc: WebContents) => void) | null> = {
  undo: (wc) => wc.undo(),
  redo: (wc) => wc.redo(),
  cut: (wc) => wc.cut(),
  copy: (wc) => wc.copy(),
  paste: (wc) => wc.paste(),
  pasteLinked: null,
  duplicate: null,
  delete: (wc) => wc.delete(),
  split: null,
  join: null,
  selectAll: (wc) => wc.selectAll(),
};

/** Run the standard editing command on `wc`; false when the command has none. */
export function runNativeEditCommand(wc: WebContents, command: EditCommand): boolean {
  const run = NATIVE[command];
  if (!run) return false;
  run(wc);
  return true;
}

type Send = (command: EditCommand, window: BrowserWindow | null) => void;

const EDIT_ITEMS: ReadonlyArray<{ command: EditCommand; label: string; accelerator?: string } | 'separator'> = [
  { command: 'undo', label: 'Undo', accelerator: 'CmdOrCtrl+Z' },
  { command: 'redo', label: 'Redo', accelerator: 'Shift+CmdOrCtrl+Z' },
  'separator',
  { command: 'cut', label: 'Cut', accelerator: 'CmdOrCtrl+X' },
  { command: 'copy', label: 'Copy', accelerator: 'CmdOrCtrl+C' },
  { command: 'paste', label: 'Paste', accelerator: 'CmdOrCtrl+V' },
  { command: 'pasteLinked', label: 'Paste Linked Copies', accelerator: 'Alt+CmdOrCtrl+V' },
  { command: 'duplicate', label: 'Duplicate', accelerator: 'CmdOrCtrl+D' },
  { command: 'delete', label: 'Delete' },
  'separator',
  // Arrangement clips (S-118, S-117): the editor's own ⌘E / ⌘J; nothing outside it.
  { command: 'split', label: 'Split', accelerator: 'CmdOrCtrl+E' },
  { command: 'join', label: 'Join', accelerator: 'CmdOrCtrl+J' },
  'separator',
  { command: 'selectAll', label: 'Select All', accelerator: 'CmdOrCtrl+A' },
];

/**
 * The Edit menu: each item sends its command to the window it was chosen in. Off the Mac, Redo has its second usual key,
 * Ctrl+Y, on an item that is not shown (its key works all the same).
 */
export function editMenuTemplate(send: Send, platform: NodeJS.Platform): MenuItemConstructorOptions {
  const secondKeys: MenuItemConstructorOptions[] = platform === 'darwin' ? [] : [{
    label: 'Redo',
    accelerator: 'Ctrl+Y',
    visible: false,
    acceleratorWorksWhenHidden: true,
    click: (_menuItem, window): void => send('redo', window instanceof BrowserWindow ? window : BrowserWindow.getFocusedWindow()),
  }];
  return {
    label: 'Edit',
    submenu: EDIT_ITEMS.map((item): MenuItemConstructorOptions =>
      item === 'separator'
        ? { type: 'separator' }
        : {
            label: item.label,
            ...(item.accelerator ? { accelerator: item.accelerator } : {}),
            click: (_menuItem, window): void => {
              send(item.command, window instanceof BrowserWindow ? window : BrowserWindow.getFocusedWindow());
            },
          }
    ).concat(secondKeys),
  };
}

/**
 * The macOS app menu, spelled out (D-769). `role: 'appMenu'` labels About / Hide / Quit with `app.name`, which is the
 * package identity ('signals-and-sorcery' in dev, the bundle name when packaged) and must not change (it names userData
 * and the keychain service). So the labels name APP_DISPLAY_NAME; the items keep their roles and standard accelerators.
 * The bold menu-bar title itself is the bundle name (CFBundleName): macOS ignores this submenu's label.
 */
export function macAppMenuTemplate(): MenuItemConstructorOptions {
  return {
    label: APP_DISPLAY_NAME,
    submenu: [
      { role: 'about', label: `About ${APP_DISPLAY_NAME}` },
      { type: 'separator' },
      { role: 'services', label: 'Services' },
      { type: 'separator' },
      { role: 'hide', label: `Hide ${APP_DISPLAY_NAME}`, accelerator: 'Command+H' },
      { role: 'hideOthers', label: 'Hide Others', accelerator: 'Command+Alt+H' },
      { role: 'unhide', label: 'Show All' },
      { type: 'separator' },
      { role: 'quit', label: `Quit ${APP_DISPLAY_NAME}`, accelerator: 'Command+Q' },
    ],
  };
}

/** The About panel: the display name, not `app.name`. */
export function aboutPanelOptions(version: string): Electron.AboutPanelOptionsOptions {
  return { applicationName: APP_DISPLAY_NAME, applicationVersion: version };
}

/**
 * The View menu of the shipped app: Electron's own, but Reload has no key. It helps when the page hangs; pressed by a
 * slip it would take the page away in the middle of a take. (An item with a role always gets that role's key.)
 */
function viewMenuWithoutReloadKeys(): MenuItemConstructorOptions {
  const reload = (label: string, run: (window: BrowserWindow) => void): MenuItemConstructorOptions => ({
    label,
    click: (_menuItem, window): void => {
      const target = window instanceof BrowserWindow ? window : BrowserWindow.getFocusedWindow();
      if (target) run(target);
    },
  });
  return {
    label: 'View',
    submenu: [
      reload('Reload', (window) => window.webContents.reload()),
      reload('Force Reload', (window) => window.webContents.reloadIgnoringCache()),
      { role: 'toggleDevTools' },
      { type: 'separator' },
      { role: 'resetZoom' },
      { role: 'zoomIn' },
      { role: 'zoomOut' },
      { type: 'separator' },
      { role: 'togglefullscreen' },
    ],
  };
}

/** The Window menu where closing the window quits the app: Close has no key (Ctrl+W); Alt+F4 and the X do it. */
function windowMenuWithoutCloseKey(): MenuItemConstructorOptions {
  return {
    label: 'Window',
    submenu: [
      { role: 'minimize' },
      { role: 'zoom' },
      { label: 'Close', click: (_menuItem, window): void => (window instanceof BrowserWindow ? window : BrowserWindow.getFocusedWindow())?.close() },
    ],
  };
}

/** `app:export-song`: the page opens the Arranger's Export with the song for the player ticked, or says why there is none. */
function askForSongExport(window: BrowserWindow | null): void {
  if (window && !window.isDestroyed()) window.webContents.send('app:export-song');
  else void dialog.showMessageBox({ type: 'info', buttons: ['OK'], message: 'No song is open.', detail: `Open ${APP_DISPLAY_NAME}'s window and a project, then export its song.` });
}

/** The File menu: Electron's own, with the export before it. Never greyed out: chosen without a song, it says what is missing. */
export function fileMenuTemplate(platform: NodeJS.Platform): MenuItemConstructorOptions {
  return {
    label: 'File',
    submenu: [
      {
        label: 'Export Song for the Player…',
        click: (_menuItem, window): void => askForSongExport(window instanceof BrowserWindow ? window : BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0] ?? null),
      },
      { type: 'separator' },
      platform === 'darwin' ? { role: 'close' } : { role: 'quit' },
    ],
  };
}

/** The whole menu bar: the standard menus (as Electron's default), the app menu, the File and the Edit menu ours. */
export function appMenuTemplate(platform: NodeJS.Platform, send: Send, packaged = false): MenuItemConstructorOptions[] {
  return [
    ...(platform === 'darwin' ? [macAppMenuTemplate()] : []),
    fileMenuTemplate(platform),
    editMenuTemplate(send, platform),
    packaged ? viewMenuWithoutReloadKeys() : { role: 'viewMenu' },
    platform === 'darwin' ? { role: 'windowMenu' } : windowMenuWithoutCloseKey(),
  ];
}

/** Send a menu command to a window's page (the renderer's router takes it from there). */
export function sendEditCommand(command: EditCommand, window: BrowserWindow | null): void {
  if (window && !window.isDestroyed()) window.webContents.send('app:edit-command', command);
}

type Control = typeof import('./services/core-recording-store').recordingControl;
let unwatch: (() => void) | undefined;

/** Install the application menu (after app ready). */
export function installAppMenu(control?: Control): void {
  app.setAboutPanelOptions(aboutPanelOptions(app.getVersion()));
  const template = appMenuTemplate(process.platform, sendEditCommand, app.isPackaged);
  let action: (() => Promise<{ ok: boolean }>) | undefined;
  const id = 'stop-confirmed-recording';
  const warn = (): void => dialog.showErrorBox('Recording status unknown',
    'Studio could not confirm that recording stopped. Check the Recorder before starting another take.');
  if (control) {
    template.splice(template.findIndex(m => m.label === 'Edit') + 1, 0, {
      label: 'Recording', submenu: [{
        id, label: 'Stop Recording', enabled: false,
        click: () => {
          const stop = action;
          if (!stop) return;
          action = undefined;
          const item = menu.getMenuItemById(id);
          if (item) item.enabled = false;
          void stop().then(result => { if (!result.ok) warn(); }, warn);
        },
      }],
    });
  }
  const menu = Menu.buildFromTemplate(template);
  Menu.setApplicationMenu(menu);
  unwatch?.();
  unwatch = undefined;
  const item = control && menu.getMenuItemById(id);
  if (control && item) {
    const refresh = (): void => {
      const state = control.read();
      action = state.phase === 'live' ? state.stop : undefined;
      item.enabled = !!action;
      item.label = state.phase === 'unknown' ? 'Recording Status Unknown' :
        state.phase === 'stopping' ? 'Stopping Recording…' : 'Stop Recording';
    };
    const release = control.watch(refresh);
    unwatch = () => { action = undefined; release(); };
    refresh();
  }
  console.log(`[AppMenu] installed (${APP_DISPLAY_NAME}): arrangement-aware Edit menu`);
}

/** `app:edit-native`: the page asks for the standard editing command (focus is not in the arrangement editor). */
export function registerEditMenuHandlers(): void {
  ipcMain.handle('app:edit-native', (event, command: unknown): boolean => {
    if (!isEditCommand(command)) throw new Error(`Unknown edit command: ${String(command)}`);
    return runNativeEditCommand(event.sender, command);
  });
}

type CapturePhase = ReturnType<Control['read']>['phase'];

/** The last window may be gone. Keep the decision in main and never infer a saved take from idle. */
export async function askRecordingClose(
  win: BrowserWindow | null, phase: CapturePhase, read: () => CapturePhase,
): Promise<boolean> {
  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore();
    win.show();
  }
  const ask = (options: MessageBoxOptions) => win && !win.isDestroyed()
    ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options);
  const live = phase === 'live';
  const choice = await ask({
    type: 'warning',
    message: live ? 'Recording is still in progress.' :
      phase === 'unknown' ? 'Recording may still be active.' : 'Recording is starting or stopping.',
    detail: live ? 'Stopping the recording will keep Studio open.' :
      'Studio could not confirm that your take was saved. Keep Studio open while you check.',
    buttons: ['Keep Open', live ? 'Stop Recording' : 'Check Again'],
    cancelId: 0, defaultId: 0,
  });
  if (choice.response !== 1) return false;
  if (live) return true;
  const latest = read();
  await ask({
    type: 'info', buttons: ['OK'],
    message: latest === 'idle' ? 'No active recording is reported. Check your take before quitting again.' :
      latest === 'live' ? 'Recording is active. You can now choose Stop Recording.' :
      'Studio still cannot confirm the recording status. Keep Studio open.',
  });
  return false;
}

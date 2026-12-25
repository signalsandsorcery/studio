/**
 * @jest-environment node
 *
 * The application menu (S-099): the standard menus (as Electron's default)
 * with an arrangement-aware Edit menu, and (D-769) an explicit macOS app menu
 * labelled with the display name: the old role 'appMenu' labelled About /
 * Hide / Quit with app.name, which the old mock set to the display name and
 * so hid that the real menu read the package identity. Every Edit item — clicked or via its
 * accelerator — sends `app:edit-command` to its window; `app:edit-native`
 * runs the standard editing command on the asking page (what the old roles
 * did), and refuses anything else.
 */
import type { MenuItemConstructorOptions } from 'electron';

type Handler = (event: unknown, ...args: unknown[]) => unknown;
const handlers = new Map<string, Handler>();
let focused: unknown = null;
const built: MenuItemConstructorOptions[][] = [];
const setMenu = jest.fn();
const warning = jest.fn();
const prompt = jest.fn();
const setAbout = jest.fn();

jest.mock('electron', () => {
  class BrowserWindow {
    static getFocusedWindow = (): unknown => focused;
    static getAllWindows = (): unknown[] => [];
    destroyed = false;
    webContents = { send: jest.fn() };
    isDestroyed(): boolean {
      return this.destroyed;
    }
  }
  return {
    // The package identity, as in dev: a label built from app.name would show this, never the display name.
    app: {
      name: 'signals-and-sorcery',
      getVersion: (): string => '9.9.9',
      setAboutPanelOptions: (...args: unknown[]): void => setAbout(...args),
    },
    BrowserWindow,
    dialog: { showMessageBox: (...args: unknown[]) => prompt(...args), showErrorBox: (...args: unknown[]) => warning(...args) },
    ipcMain: { handle: (channel: string, fn: Handler): void => void handlers.set(channel, fn) },
    Menu: {
      buildFromTemplate: (template: MenuItemConstructorOptions[]): unknown => {
        built.push(template);
        return { template, getMenuItemById: (id: string) => template.flatMap(m =>
          Array.isArray(m.submenu) ? m.submenu : []).find(m => m.id === id) };
      },
      setApplicationMenu: (...args: unknown[]): void => setMenu(...args),
    },
  };
});

import { BrowserWindow } from 'electron';
import {
  aboutPanelOptions,
  askRecordingClose,
  appMenuTemplate,
  EDIT_COMMANDS,
  editMenuTemplate,
  installAppMenu,
  macAppMenuTemplate,
  registerEditMenuHandlers,
  sendEditCommand,
  type EditCommand,
} from '../app-menu';

type Win = { webContents: { send: jest.Mock }; destroyed: boolean };
const newWindow = (): Win => new (BrowserWindow as unknown as new () => Win)();
const items = (menu: MenuItemConstructorOptions): MenuItemConstructorOptions[] => menu.submenu as MenuItemConstructorOptions[];

beforeEach(() => {
  focused = null;
  built.length = 0;
  setMenu.mockClear();
  setAbout.mockClear();
});

describe('the Edit menu', () => {
  it('lists the editor commands with the standard accelerators (⌥⌘V linked, ⌘D duplicate); no roles', () => {
    const edit = editMenuTemplate(jest.fn(), 'darwin');
    expect(edit.label).toBe('Edit');
    const rows = items(edit).map((i) => (i.type === 'separator' ? '—' : `${i.label}|${i.accelerator ?? ''}|${i.role ?? ''}`));
    expect(rows).toEqual([
      'Undo|CmdOrCtrl+Z|',
      'Redo|Shift+CmdOrCtrl+Z|',
      '—',
      'Cut|CmdOrCtrl+X|',
      'Copy|CmdOrCtrl+C|',
      'Paste|CmdOrCtrl+V|',
      'Paste Linked Copies|Alt+CmdOrCtrl+V|',
      'Duplicate|CmdOrCtrl+D|',
      'Delete||',
      '—',
      'Split|CmdOrCtrl+E|',
      'Join|CmdOrCtrl+J|',
      '—',
      'Select All|CmdOrCtrl+A|',
    ]);
  });

  it('each item sends its command to the window it was chosen in (else the focused one)', () => {
    const send = jest.fn();
    const clickable = items(editMenuTemplate(send, 'darwin')).filter((i) => i.type !== 'separator');
    const win = newWindow();
    const other = newWindow();
    focused = other;
    for (const item of clickable) (item.click as (m: unknown, w: unknown, e: unknown) => void)({}, win, {});
    expect(send.mock.calls.map(([command, w]) => [command, w === win])).toEqual(EDIT_COMMANDS.map((c) => [c, true]));
    send.mockClear();
    const copy = clickable.find((i) => i.label === 'Copy') as MenuItemConstructorOptions;
    (copy.click as (m: unknown, w: unknown, e: unknown) => void)({}, undefined, {}); // no window given
    expect(send).toHaveBeenCalledWith('copy', other);
  });

  it('Windows and Linux: Ctrl+Y is Redo too, on an item that is not shown; the Mac has none', () => {
    const win = newWindow();
    for (const platform of ['win32', 'linux'] as const) {
      const send = jest.fn();
      const edit = appMenuTemplate(platform, send).find((m) => m.label === 'Edit') as MenuItemConstructorOptions;
      const key = items(edit).filter((i) => i.accelerator === 'Ctrl+Y');
      expect(key).toMatchObject([{ label: 'Redo', visible: false, acceleratorWorksWhenHidden: true }]);
      (key[0].click as (m: unknown, w: unknown, e: unknown) => void)({}, win, {});
      expect(send.mock.calls).toEqual([['redo', win]]);
      expect(items(edit).filter((i) => i.visible !== false)).toHaveLength(items(editMenuTemplate(jest.fn(), 'darwin')).length);
    }
    expect(JSON.stringify(appMenuTemplate('darwin', jest.fn()))).not.toContain('Ctrl+Y');
  });

  it('sendEditCommand pushes app:edit-command to a live window only', () => {
    const win = newWindow();
    sendEditCommand('paste', win as never);
    expect(win.webContents.send).toHaveBeenCalledWith('app:edit-command', 'paste');
    win.destroyed = true;
    sendEditCommand('copy', win as never);
    expect(win.webContents.send).toHaveBeenCalledTimes(1);
    expect(() => sendEditCommand('copy', null)).not.toThrow();
  });
});

describe('the macOS app menu (D-769: the display name, never app.name)', () => {
  it('labels About / Hide / Quit "Signals & Sorcery Studio", with the standard roles and accelerators', () => {
    const menu = macAppMenuTemplate();
    expect(menu.label).toBe('Signals & Sorcery Studio');
    expect(menu.role).toBeUndefined(); // role 'appMenu' would label its items with app.name
    const rows = items(menu).map((i) => (i.type === 'separator' ? '—' : `${i.role}|${i.label}|${i.accelerator ?? ''}`));
    expect(rows).toEqual([
      'about|About Signals & Sorcery Studio|',
      '—',
      'services|Services|',
      '—',
      'hide|Hide Signals & Sorcery Studio|Command+H',
      'hideOthers|Hide Others|Command+Alt+H',
      'unhide|Show All|',
      '—',
      'quit|Quit Signals & Sorcery Studio|Command+Q',
    ]);
    expect(JSON.stringify(menu)).not.toContain('signals-and-sorcery');
  });

  it('the About panel names the display name and the app version', () => {
    expect(aboutPanelOptions('1.2.3')).toEqual({ applicationName: 'Signals & Sorcery Studio', applicationVersion: '1.2.3' });
  });
});

describe('the menu bar', () => {
  it("keeps Electron's standard menus around ours (the app menu on macOS only)", () => {
    const roles = (t: MenuItemConstructorOptions[]): string[] => t.map((m) => String(m.role ?? m.label));
    expect(roles(appMenuTemplate('darwin', jest.fn()))).toEqual(['Signals & Sorcery Studio', 'File', 'Edit', 'viewMenu', 'windowMenu']);
    expect(roles(appMenuTemplate('win32', jest.fn()))).toEqual(['File', 'Edit', 'viewMenu', 'Window']);
  });

  it('the shipped app reloads its page from the menu only, and off the Mac no key closes the window (which quits)', () => {
    const window = Object.assign(newWindow(), { close: jest.fn() });
    const page = Object.assign(window.webContents, { reload: jest.fn(), reloadIgnoringCache: jest.fn() });
    const choose = (item: MenuItemConstructorOptions | undefined): void => (item!.click as (a: unknown, b: unknown) => void)(null, window);
    for (const platform of ['darwin', 'win32', 'linux'] as const) {
      const menus = appMenuTemplate(platform, jest.fn(), true);
      const view = items(menus.find((m) => m.label === 'View')!);
      for (const label of ['Reload', 'Force Reload']) {
        const item = view.find((m) => m.label === label);
        expect(item).toMatchObject({ label });
        expect(item).not.toHaveProperty('role'); // a role brings its key with it
        expect(item).not.toHaveProperty('accelerator');
        choose(item);
      }
      expect(view.map((m) => m.role).filter(Boolean)).toEqual(['toggleDevTools', 'resetZoom', 'zoomIn', 'zoomOut', 'togglefullscreen']);
      if (platform === 'darwin') continue;
      const close = items(menus.find((m) => m.label === 'Window')!).find((m) => m.label === 'Close');
      expect(close).not.toHaveProperty('role');
      expect(close).not.toHaveProperty('accelerator');
      choose(close);
    }
    expect(page.reload).toHaveBeenCalledTimes(3);
    expect(page.reloadIgnoringCache).toHaveBeenCalledTimes(3);
    expect(window.close).toHaveBeenCalledTimes(2);
  });

  it("File keeps Electron's own item, and exports the song for the player from the window it was chosen in", () => {
    for (const [platform, role] of [['darwin', 'close'], ['win32', 'quit'], ['linux', 'quit']] as const) {
      const [song, , own] = items(appMenuTemplate(platform, jest.fn()).find((m) => m.label === 'File')!);
      expect(own).toEqual({ role });
      expect(song).toMatchObject({ label: 'Export Song for the Player…' });
      expect(song).not.toHaveProperty('enabled');
      const choose = (window: unknown): void => (song.click as (a: unknown, b: unknown) => void)(null, window);
      const window = newWindow();
      choose(window);
      expect(window.webContents.send).toHaveBeenCalledWith('app:export-song');
      prompt.mockClear();
      choose(undefined);
      expect(prompt).toHaveBeenCalledWith(expect.objectContaining({ message: 'No song is open.' }));
    }
  });

  it('installAppMenu sets the About panel options and the application menu', () => {
    installAppMenu();
    expect(setAbout).toHaveBeenCalledWith({ applicationName: 'Signals & Sorcery Studio', applicationVersion: '9.9.9' });
    expect(setMenu).toHaveBeenCalledTimes(1);
    expect(built[0].map((m) => m.role ?? m.label)).toContain('Edit');
  });
});

describe('app:edit-native (the standard editing fallback)', () => {
  beforeAll(() => registerEditMenuHandlers());

  const sender = (): Record<string, jest.Mock> => ({
    undo: jest.fn(), redo: jest.fn(), cut: jest.fn(), copy: jest.fn(), paste: jest.fn(), delete: jest.fn(), selectAll: jest.fn(),
  });
  const call = (wc: unknown, command: unknown): unknown => (handlers.get('app:edit-native') as Handler)({ sender: wc }, command);

  it('runs the matching webContents command on the asking page', () => {
    const native: Array<[EditCommand, string]> = [
      ['undo', 'undo'], ['redo', 'redo'], ['cut', 'cut'], ['copy', 'copy'], ['paste', 'paste'], ['delete', 'delete'], ['selectAll', 'selectAll'],
    ];
    for (const [command, method] of native) {
      const wc = sender();
      expect(call(wc, command)).toBe(true);
      expect(wc[method]).toHaveBeenCalledTimes(1);
      expect(Object.values(wc).filter((fn) => fn.mock.calls.length > 0)).toHaveLength(1);
    }
  });

  it('Paste Linked / Duplicate have no standard command; anything else is refused', () => {
    const wc = sender();
    expect(call(wc, 'pasteLinked')).toBe(false);
    expect(call(wc, 'duplicate')).toBe(false);
    expect(call(wc, 'split')).toBe(false); // S-118: the editor's own ⌘E / ⌘J
    expect(call(wc, 'join')).toBe(false);
    expect(Object.values(wc).every((fn) => fn.mock.calls.length === 0)).toBe(true);
    expect(() => call(wc, 'reload')).toThrow(/Unknown edit command/);
    expect(() => call(wc, 42)).toThrow(/Unknown edit command/);
  });
});

describe('main-only recording menu', () => {
  it('requires a confirmed take, disables immediately, and reports a lost reply once', async () => {
    let status: 'idle' | 'live' | 'unknown' = 'idle';
    let notify = (): void => {};
    const stop = jest.fn(async () => { throw new Error('lost'); });
    const off = jest.fn();
    installAppMenu({
      read: () => status === 'live' ? { phase: 'live', stop } : { phase: status },
      watch: fn => { notify = fn; return off; },
    });
    const recording = built[0].find(m => m.label === 'Recording');
    expect(recording).toBeDefined();
    const item = items(recording!)[0];
    const choose = item.click as () => void;
    choose();
    expect(stop).not.toHaveBeenCalled();
    status = 'live';
    notify();
    expect(item.enabled).toBe(true);
    choose();
    choose();
    expect(item.enabled).toBe(false);
    status = 'unknown';
    notify();
    await Promise.resolve();
    await Promise.resolve();
    expect(warning).toHaveBeenCalledTimes(1);
    expect(item.label).toMatch(/unknown/i);
    expect(stop).toHaveBeenCalledTimes(1);
    installAppMenu();
    expect(off).toHaveBeenCalledTimes(1);
    expect(built[1].some(m => m.label === 'Recording')).toBe(false);
  });
});

describe('recording confirmation after window loss', () => {
  it('can still offer Stop from main without an attached window', async () => {
    const win = newWindow();
    win.destroyed = true;
    prompt.mockResolvedValueOnce({ response: 1 });
    expect(await askRecordingClose(win as never, 'live', () => 'live')).toBe(true);
    expect(prompt).toHaveBeenLastCalledWith(expect.objectContaining({
      buttons: ['Keep Open', 'Stop Recording'], cancelId: 0, defaultId: 0,
    }));
  });
  it('Check Again reads state only and requires a fresh request even after idle', async () => {
    const read = jest.fn(() => 'idle' as const);
    prompt.mockResolvedValueOnce({ response: 1 }).mockResolvedValueOnce({ response: 0 });
    expect(await askRecordingClose(null, 'unknown', read)).toBe(false);
    expect(read).toHaveBeenCalledTimes(1);
    expect(prompt).toHaveBeenLastCalledWith(expect.objectContaining({ buttons: ['OK'] }));
  });
});

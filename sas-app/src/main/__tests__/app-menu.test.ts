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
const setAbout = jest.fn();

jest.mock('electron', () => {
  class BrowserWindow {
    static getFocusedWindow = (): unknown => focused;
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
    ipcMain: { handle: (channel: string, fn: Handler): void => void handlers.set(channel, fn) },
    Menu: {
      buildFromTemplate: (template: MenuItemConstructorOptions[]): unknown => {
        built.push(template);
        return { template };
      },
      setApplicationMenu: (...args: unknown[]): void => setMenu(...args),
    },
  };
});

import { BrowserWindow } from 'electron';
import {
  aboutPanelOptions,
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
    const edit = editMenuTemplate(jest.fn());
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
    const clickable = items(editMenuTemplate(send)).filter((i) => i.type !== 'separator');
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
    expect(roles(appMenuTemplate('darwin', jest.fn()))).toEqual(['Signals & Sorcery Studio', 'fileMenu', 'Edit', 'viewMenu', 'windowMenu']);
    expect(roles(appMenuTemplate('win32', jest.fn()))).toEqual(['fileMenu', 'Edit', 'viewMenu', 'windowMenu']);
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

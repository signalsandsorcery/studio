/**
 * The Edit menu's router (S-099): with focus in the arrangement pane the menu
 * command becomes the editor's own key (one implementation for menu and
 * keyboard); in a text field — even inside the pane — or anywhere else it is
 * the standard editing command; a key the page already handled isn't run a
 * second time when the menu delivers it too.
 */
import { commandOfKey, DEDUPE_MS, EditCommandRouter, installEditCommandRouter, isComposingKey, type EditCommand } from '../edit-command-router';

let clock = 1000;
let native: jest.Mock;
let song: jest.Mock;
let router: EditCommandRouter;
let editor: HTMLElement;
let rename: HTMLInputElement;
let outside: HTMLButtonElement;
let seen: Array<{ key: string; meta: boolean; ctrl: boolean; shift: boolean; alt: boolean }>;

beforeEach(() => {
  document.body.innerHTML = `
    <div data-own-shortcuts="arrangement" tabindex="-1" id="pane">
      <input id="rename" type="text" />
      <button id="play">Play</button>
      <div data-sas-part="arranger" tabindex="0" id="editor"><div id="cell" tabindex="-1"></div></div>
    </div>
    <textarea id="notes"></textarea>
    <button id="outside">x</button>`;
  editor = document.getElementById('editor') as HTMLElement;
  rename = document.getElementById('rename') as HTMLInputElement;
  outside = document.getElementById('outside') as HTMLButtonElement;
  seen = [];
  editor.addEventListener('keydown', (e: KeyboardEvent) => {
    seen.push({ key: e.key, meta: e.metaKey, ctrl: e.ctrlKey, shift: e.shiftKey, alt: e.altKey });
  });
  native = jest.fn(() => Promise.resolve(true));
  song = jest.fn();
  clock = 1000;
  router = new EditCommandRouter({ native, song, now: () => clock });
});

const mac = (): boolean => /mac/i.test(navigator.platform);

describe('routing', () => {
  it('focus in the editor: every command becomes the editor key (the platform modifier; ⌥ for linked, ⇧ for redo)', () => {
    editor.focus();
    const commands: EditCommand[] = ['undo', 'redo', 'cut', 'copy', 'paste', 'pasteLinked', 'duplicate', 'delete', 'selectAll'];
    for (const c of commands) expect(router.route(c)).toBe('arrangement');
    const m = mac();
    expect(seen).toEqual([
      { key: 'z', meta: m, ctrl: !m, shift: false, alt: false },
      { key: 'z', meta: m, ctrl: !m, shift: true, alt: false },
      { key: 'x', meta: m, ctrl: !m, shift: false, alt: false },
      { key: 'c', meta: m, ctrl: !m, shift: false, alt: false },
      { key: 'v', meta: m, ctrl: !m, shift: false, alt: false },
      { key: 'v', meta: m, ctrl: !m, shift: false, alt: true },
      { key: 'd', meta: m, ctrl: !m, shift: false, alt: false },
      { key: 'Delete', meta: false, ctrl: false, shift: false, alt: false },
      { key: 'a', meta: m, ctrl: !m, shift: false, alt: false },
    ]);
    expect(native).not.toHaveBeenCalled();
  });

  it('focus elsewhere in the pane (a button, a cell) still routes to the editor', () => {
    (document.getElementById('play') as HTMLElement).focus();
    expect(router.route('copy')).toBe('arrangement');
    (document.getElementById('cell') as HTMLElement).focus();
    expect(router.route('paste')).toBe('arrangement');
    expect(seen.map((s) => s.key)).toEqual(['c', 'v']);
  });

  it('a text field — even the rename field inside the pane — and focus outside get the standard command', () => {
    rename.focus();
    expect(router.route('paste')).toBe('native');
    (document.getElementById('notes') as HTMLElement).focus();
    expect(router.route('copy')).toBe('native');
    outside.focus();
    expect(router.route('selectAll')).toBe('native');
    expect(native.mock.calls.map(([c]) => c)).toEqual(['paste', 'copy', 'selectAll']);
    expect(seen).toEqual([]);
  });

  it('Split ⌘E / Join ⌘J (S-118): the editor\'s own keys inside it; nothing outside', () => {
    editor.focus();
    expect(router.route('split')).toBe('arrangement');
    expect(router.route('join')).toBe('arrangement');
    const m = mac();
    expect(seen).toEqual([
      { key: 'e', meta: m, ctrl: !m, shift: false, alt: false },
      { key: 'j', meta: m, ctrl: !m, shift: false, alt: false },
    ]);
    outside.focus();
    expect(router.route('split')).toBe('ignored');
    expect(router.route('join')).toBe('ignored');
    expect(native).not.toHaveBeenCalled();
    expect(commandOfKey({ key: 'e', metaKey: true, ctrlKey: false, shiftKey: false, altKey: false })).toBe('split');
    expect(commandOfKey({ key: 'j', metaKey: false, ctrlKey: true, shiftKey: false, altKey: false })).toBe('join');
  });

  it('Undo and Redo outside a text field are the song\'s, once; in a text field they are the text\'s', () => {
    outside.focus();
    expect(router.route('undo')).toBe('song');
    expect(router.route('redo')).toBe('song');
    outside.blur();
    expect(router.route('undo')).toBe('song');
    expect(song.mock.calls.map(([c]) => c)).toEqual(['undo', 'redo', 'undo']);
    expect(router.route('undo', () => true)).toBe('ignored');
    document.getElementById('notes')!.focus();
    expect(router.route('undo')).toBe('native');
    expect(song).toHaveBeenCalledTimes(3);
  });

  it('Paste Linked / Duplicate outside the editor do nothing (no standard command)', () => {
    outside.focus();
    expect(router.route('pasteLinked')).toBe('ignored');
    expect(router.route('duplicate')).toBe('ignored');
    expect(native).not.toHaveBeenCalled();
  });
});

describe('a key the page already handled runs once', () => {
  const keydown = (init: KeyboardEventInit, prevent: boolean): KeyboardEvent => {
    const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
    if (prevent) e.preventDefault();
    router.onKeyDown(e);
    return e;
  };

  it('a handled ⌘V then the menu Paste within the window → dropped; later (or unhandled) → runs', () => {
    editor.focus();
    keydown({ key: 'v', metaKey: true }, true);
    clock += DEDUPE_MS - 1;
    expect(router.route('paste')).toBe('ignored');
    expect(seen).toEqual([]);

    keydown({ key: 'v', metaKey: true }, true);
    clock += DEDUPE_MS + 1;
    expect(router.route('paste')).toBe('arrangement');

    keydown({ key: 'c', metaKey: true }, false); // the page did NOT handle it (nothing selected): the menu runs it
    expect(router.route('copy')).toBe('arrangement');
    expect(seen.map((s) => s.key)).toEqual(['v', 'c']);
  });

  it('only the same command is deduped, only once; the router ignores its own dispatched keys', () => {
    editor.focus();
    keydown({ key: 'v', metaKey: true, altKey: true }, true); // ⌥⌘V handled
    expect(router.route('paste')).toBe('arrangement'); // a different command
    expect(router.route('pasteLinked')).toBe('ignored');
    expect(router.route('pasteLinked')).toBe('arrangement'); // once
    // Our own dispatched key, prevented by a handler, is not recorded as "the page handled it".
    editor.addEventListener('keydown', (e) => e.preventDefault());
    window.addEventListener('keydown', router.onKeyDown);
    try {
      expect(router.route('copy')).toBe('arrangement');
      expect(router.route('copy')).toBe('arrangement');
    } finally {
      window.removeEventListener('keydown', router.onKeyDown);
    }
  });
});

describe('commandOfKey', () => {
  it('maps the editing keys (either modifier), Backspace = delete, and nothing else', () => {
    expect(commandOfKey({ key: 'C', metaKey: true, ctrlKey: false, shiftKey: false, altKey: false })).toBe('copy');
    expect(commandOfKey({ key: 'z', metaKey: false, ctrlKey: true, shiftKey: true, altKey: false })).toBe('redo');
    expect(commandOfKey({ key: 'v', metaKey: true, ctrlKey: false, shiftKey: false, altKey: true })).toBe('pasteLinked');
    expect(commandOfKey({ key: 'Backspace', metaKey: false, ctrlKey: false, shiftKey: false, altKey: false })).toBe('delete');
    expect(commandOfKey({ key: 'c', metaKey: false, ctrlKey: false, shiftKey: false, altKey: false })).toBeNull();
    expect(commandOfKey({ key: 's', metaKey: true, ctrlKey: false, shiftKey: false, altKey: false })).toBeNull();
    expect(commandOfKey({ key: 'v', metaKey: true, ctrlKey: false, shiftKey: true, altKey: false })).toBeNull();
  });
});

describe('installEditCommandRouter', () => {
  afterEach(() => {
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  it('subscribes to the menu, routes its commands, and uninstalls cleanly; a no-op without the bridge', () => {
    expect(() => installEditCommandRouter()()).not.toThrow();
    let deliver: ((command: string) => void) | null = null;
    const off = jest.fn();
    const nativeCall = jest.fn(() => Promise.resolve(true));
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      editMenu: {
        onCommand: (cb: (command: string) => void): (() => void) => {
          deliver = cb;
          return off;
        },
        native: nativeCall,
      },
    };
    const uninstall = installEditCommandRouter();
    outside.focus();
    deliver!('copy');
    deliver!('not-a-command');
    expect(nativeCall).toHaveBeenCalledTimes(1);
    expect(nativeCall).toHaveBeenCalledWith('copy');
    editor.focus();
    deliver!('selectAll');
    expect(seen.map((s) => s.key)).toEqual(['a']);
    uninstall();
    expect(off).toHaveBeenCalled();
  });
});

it("a key that belongs to an input method: on Android Enter is the field's, though the keyboard still has the last word open", () => {
  const open = { isComposing: true, keyCode: 13 };
  expect(isComposingKey(open)).toBe(true);
  const agent = jest.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Linux; Android 14) Chrome/113.0 Mobile');
  expect(isComposingKey(open)).toBe(false);
  expect(isComposingKey({ isComposing: true, keyCode: 27 })).toBe(true);
  expect(isComposingKey({ isComposing: false, keyCode: 229 })).toBe(true);
  agent.mockRestore();
});

/**
 * @jest-environment jsdom
 *
 * Which shortcuts run depends on what has focus. A click leaves focus on a slider or a menu, and neither takes typed
 * text: every shortcut works there. A text field keeps its own undo; saving, opening and the settings work there too.
 */
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { fireEvent, render } from '@testing-library/react';
import React from 'react';
import { useKeyboardShortcuts } from '../useKeyboardShortcuts';

const EVENTS = ['openSettings', 'showShortcuts', 'project:save-shortcut', 'project:save-as-shortcut', 'project:open-shortcut', 'edit:undo', 'edit:redo'];
let heard: string[] = [];
const hear = (e: Event): void => { heard.push(e.type); };

let listed: string[] = [];
const Page = (): React.ReactElement => {
  listed = useKeyboardShortcuts().map((s) => s.description);
  return (
    <>
      <input data-testid="slider" type="range" />
      <input data-testid="tick" type="checkbox" />
      <select data-testid="menu" />
      <input data-testid="text" type="text" />
      <textarea data-testid="prompt" />
      <div data-own-shortcuts="arrangement"><button data-testid="arrangement">clip</button></div>
      <div data-own-shortcuts><button data-testid="window">pack</button></div>
    </>
  );
};

type Web = { electronAPI?: unknown };
const before = (window as unknown as Web).electronAPI;
beforeEach(() => { heard = []; for (const n of EVENTS) window.addEventListener(n, hear); });
afterEach(() => { for (const n of EVENTS) window.removeEventListener(n, hear); (window as unknown as Web).electronAPI = before; });

/** One press; true when the page took the key, so that the browser does not. */
const press = (el: Element, key: string, shiftKey = false): boolean => !fireEvent.keyDown(el, { key, shiftKey, metaKey: true, ctrlKey: true });

const APP_KEYS: Array<[string, boolean, string]> = [
  ['s', false, 'project:save-shortcut'], ['s', true, 'project:save-as-shortcut'], ['o', false, 'project:open-shortcut'], [',', false, 'openSettings'],
];

describe('shortcuts follow what has focus', () => {
  it.each(['slider', 'tick', 'menu'])('every shortcut works while a %s has focus', async (id) => {
    const el = render(<Page />).getByTestId(id);
    for (const [key, shift, event] of [...APP_KEYS, ['z', false, 'edit:undo'], ['z', true, 'edit:redo']] as typeof APP_KEYS) {
      heard = [];
      expect(press(el, key, shift)).toBe(true);
      await Promise.resolve();
      expect(heard).toEqual([event]);
    }
  });

  it.each(['text', 'prompt'])('a %s field keeps its own undo; save, open and settings work there', async (id) => {
    const el = render(<Page />).getByTestId(id);
    for (const shift of [false, true]) expect(press(el, 'z', shift)).toBe(false);
    expect(heard).toEqual([]);
    for (const [key, shift, event] of APP_KEYS) {
      heard = [];
      expect(press(el, key, shift)).toBe(true);
      await Promise.resolve();
      expect(heard).toEqual([event]);
    }
  });

  it('the arrangement editor keeps its undo and gives up save; a window on top keeps every key', async () => {
    const page = render(<Page />);
    expect(press(page.getByTestId('arrangement'), 'z')).toBe(false);
    expect(press(page.getByTestId('arrangement'), 's')).toBe(true);
    await Promise.resolve();
    expect(heard).toEqual(['project:save-shortcut']);
    expect(press(page.getByTestId('window'), 's')).toBe(false);
    expect(heard).toHaveLength(1);
  });

  it('on the Web the full reload stays the browser\'s, and the list does not name it', () => {
    const page = render(<Page />);
    expect(press(page.getByTestId('slider'), 'r', true)).toBe(true);
    expect(listed).toContain('Check the connection to the audio engine');
    (window as unknown as Web).electronAPI = { capabilities: { isWeb: true } };
    page.rerender(<Page />);
    expect(press(page.getByTestId('slider'), 'r', true)).toBe(false);
    expect(listed).not.toContain('Check the connection to the audio engine');
  });
});

import React from 'react';
import { fireEvent, render } from '@testing-library/react';
import { useKeyboardShortcuts } from '../useKeyboardShortcuts';

const dispatch = jest.fn(() => Promise.resolve());
jest.mock('../../commands', () => ({ ...jest.requireActual<object>('../../commands'), commandBus: () => ({ dispatch }) }));

const Keys: React.FC = () => { useKeyboardShortcuts(); return <input aria-label="words" />; };
const asked = (): unknown[] => dispatch.mock.calls.map((call: unknown[]) => call[0]);

/** A page on `platform`; `web` as the browser's own host says it. */
function open(platform: string, web: boolean): HTMLElement {
  jest.spyOn(window.navigator, 'platform', 'get').mockReturnValue(platform);
  (window as unknown as { electronAPI: unknown }).electronAPI = { capabilities: { isWeb: web } };
  return render(<Keys />).getByLabelText('words');
}
beforeEach(() => dispatch.mockClear());
afterEach(() => jest.restoreAllMocks());

it.each(['Win32', 'Linux x86_64'])('Ctrl+Y is Redo in a browser on %s, once', (platform) => {
  const words = open(platform, true);
  expect(fireEvent.keyDown(document.body, { key: 'y', ctrlKey: true })).toBe(false); // the browser does not get it
  expect(asked()).toEqual(['ui.history.redo']);
  fireEvent.keyDown(words, { key: 'y', ctrlKey: true }); // a field's own
  expect(asked()).toHaveLength(1);
});

it('the Mac and Desktop keep theirs: no second key there', () => {
  open('MacIntel', true);
  fireEvent.keyDown(document.body, { key: 'y', metaKey: true });
  fireEvent.keyDown(document.body, { key: 'y', ctrlKey: true });
  expect(asked()).toEqual([]);
});

it('on Desktop the menu has Ctrl+Y, so the page does not answer it too', () => {
  open('Win32', false);
  fireEvent.keyDown(document.body, { key: 'y', ctrlKey: true });
  expect(asked()).toEqual([]);
});

it("an input method's Escape closes no window", () => {
  const words = open('Win32', true);
  fireEvent.keyDown(words, { key: 'Escape', keyCode: 229 });
  fireEvent.keyDown(words, { key: 'Escape', isComposing: true });
  expect(asked()).toEqual([]);
  fireEvent.keyDown(words, { key: 'Escape' });
  expect(asked()).toEqual(['ui.modals.close']);
});

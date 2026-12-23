import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { AppMenuButton } from '../AppMenuButton';

const showMenu = jest.fn();
const press = (key: string, more: object = {}): void => { fireEvent.keyDown(document.body, { key, ...more }); };
const letGo = (key: string, more: object = {}): void => { fireEvent.keyUp(document.body, { key, ...more }); };

beforeEach(() => {
  showMenu.mockReset().mockResolvedValue(undefined);
  (window as unknown as { electronAPI: unknown }).electronAPI = { window: { showMenu } };
});

it('opens the application menu under itself, and says so until the menu is closed', async () => {
  let closed: () => void = () => undefined;
  showMenu.mockReturnValue(new Promise<void>((resolve) => { closed = resolve; }));
  render(<AppMenuButton />);
  const button = screen.getByRole('button', { name: 'Menu' });
  button.getBoundingClientRect = () => ({ left: 4, bottom: 36 }) as DOMRect;
  fireEvent.click(button);
  expect(showMenu).toHaveBeenCalledWith(4, 36);
  expect(button.getAttribute('aria-expanded')).toBe('true');
  await act(async () => closed());
  expect(button.getAttribute('aria-expanded')).toBe('false');
});

it('Alt let go alone and F10 open it', async () => {
  render(<AppMenuButton />);
  await act(async () => { press('Alt', { altKey: true }); press('Alt', { altKey: true, repeat: true }); letGo('Alt'); });
  expect(showMenu).toHaveBeenCalledTimes(1);
  await act(async () => press('F10'));
  expect(showMenu).toHaveBeenCalledTimes(2);
});

it('Alt held for something else opens nothing, nor does Shift+F10', async () => {
  render(<AppMenuButton />);
  const uses: Array<() => void> = [
    () => { press('ArrowLeft', { altKey: true }); letGo('ArrowLeft', { altKey: true }); },
    () => { fireEvent.wheel(document.body, { altKey: true }); },
    () => { fireEvent.pointerDown(document.body, { altKey: true }); },
    () => { fireEvent.blur(window); },
  ];
  for (const use of uses) {
    await act(async () => { press('Alt', { altKey: true }); use(); letGo('Alt'); });
  }
  await act(async () => { press('Alt', { altKey: true, ctrlKey: true }); letGo('Alt'); press('F10', { shiftKey: true }); letGo('Alt'); });
  expect(showMenu).not.toHaveBeenCalled();
});

it('listens to nothing once it is gone', async () => {
  render(<AppMenuButton />).unmount();
  await act(async () => press('F10'));
  expect(showMenu).not.toHaveBeenCalled();
});

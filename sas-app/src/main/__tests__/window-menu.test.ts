/** @jest-environment node */
type Handler = (event: unknown, ...args: unknown[]) => unknown;
const handlers = new Map<string, Handler>();
let menu: { popup: jest.Mock } | null = null;
jest.mock('electron', () => ({
  ipcMain: { handle: (channel: string, fn: Handler): void => void handlers.set(channel, fn) },
  Menu: { getApplicationMenu: () => menu },
}));
import { registerWindowHandlers } from '../ipc-handlers/window';

it('opens the application menu itself at the place asked for, zoom included, and answers when it closes', async () => {
  const window = { webContents: { getZoomFactor: () => 1.5 } };
  registerWindowHandlers(window as never);
  const show = handlers.get('window:menu')!;
  await show({}, 4, 36); // no menu yet: nothing happens
  menu = { popup: jest.fn() };
  let answered = false;
  const answer = Promise.resolve(show({}, 4, 36)).then(() => { answered = true; });
  await Promise.resolve();
  expect(answered).toBe(false);
  expect(menu.popup).toHaveBeenCalledWith({ window, x: 6, y: 54, callback: expect.any(Function) });
  menu.popup.mock.calls[0][0].callback();
  await answer;
  await expect(Promise.resolve().then(() => show({}, 'x', 1))).rejects.toThrow('position');
});

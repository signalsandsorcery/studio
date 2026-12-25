/** @jest-environment node */
const mockRun = jest.fn((_file: string, _words: string[], done: (error: Error | null, out: string, err: string) => void) => done(null, '', ''));
const mockOpenExternal = jest.fn();
const mockHandlers = new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>();
jest.mock('child_process', () => ({ ...jest.requireActual('child_process'), execFile: mockRun }));
jest.mock('electron', () => ({ shell: { openExternal: mockOpenExternal }, dialog: {}, ipcMain: { handle: (name: string, run: never) => mockHandlers.set(name, run) } }));
jest.mock('../surge-manager', () => ({ surgeManager: {} }));
jest.mock('../services/analytics', () => ({}));

import { registerSetupSystemHandlers } from '../handlers/setup-system';

it("the address of the Mac's sound settings goes to one program as one word, whatever is in it", async () => {
  registerSetupSystemHandlers();
  for (const address of ['x-apple.systempreferences:com.apple.preference.sound', 'x-apple.systempreferences:a"; touch /x; "$(b) c']) {
    await mockHandlers.get('open:external')!({}, address);
    expect(mockRun).toHaveBeenLastCalledWith('/usr/bin/open', [address], expect.any(Function));
  }
  expect(mockOpenExternal).not.toHaveBeenCalled();
});

/** A plug-in's question is answered by a person: with nobody to ask, the answer is no. */
const windows: Array<{ isDestroyed(): boolean }> = [];
const showMessageBox = jest.fn();
jest.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => windows }, dialog: { showMessageBox } }));

import { ProgressFeedbackMethods } from '../plugin-host-mixins/progress-feedback';

class Core { pluginId = 'test'; }
const host = new (ProgressFeedbackMethods(Core as never) as unknown as new () => { confirmAction(title: string, message: string): Promise<boolean> })();

beforeEach(() => { windows.length = 0; showMessageBox.mockReset(); jest.spyOn(console, 'warn').mockImplementation(() => undefined); });

it('is yes only when OK was pressed', async () => {
  windows.push({ isDestroyed: () => false });
  for (const [response, answer] of [[1, true], [0, false]] as const) {
    showMessageBox.mockResolvedValueOnce({ response });
    expect(await host.confirmAction('Delete?', 'All of it')).toBe(answer);
  }
});

it('is no without a window, with one that is gone, and when the dialog fails', async () => {
  expect(await host.confirmAction('Delete?', 'All of it')).toBe(false);
  windows.push({ isDestroyed: () => true });
  expect(await host.confirmAction('Delete?', 'All of it')).toBe(false);
  expect(showMessageBox).not.toHaveBeenCalled();
  windows[0] = { isDestroyed: () => false };
  showMessageBox.mockRejectedValueOnce(new Error('no display'));
  expect(await host.confirmAction('Delete?', 'All of it')).toBe(false);
});

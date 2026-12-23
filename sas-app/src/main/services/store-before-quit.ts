import type { IpcMain, WebContents } from 'electron';

/** The page gets this long to answer; one that hangs must not hold the quit. */
const ANSWER_MS = 1_500;

/**
 * Asks the page to store what it shows and has not stored yet: words still being typed, a note drawn a moment ago.
 * Resolves when the page says it is done, or when it does not answer.
 */
export function storeBeforeQuit(ipc: Pick<IpcMain, 'on' | 'removeListener'>, page: Pick<WebContents, 'send' | 'isDestroyed'> | undefined, answerMs = ANSWER_MS): Promise<void> {
  if (!page || page.isDestroyed()) return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      ipc.removeListener('app:stored', done);
      resolve();
    };
    const timer = setTimeout(done, answerMs);
    ipc.on('app:stored', done);
    page.send('app:store-now');
  });
}

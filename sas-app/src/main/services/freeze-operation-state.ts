/**
 * Desktop's side of the freeze-operation busy state (shared/freeze/freeze-operation-state.ts): the main process owns it
 * and pushes every change to its windows, where each Play surface subscribes.
 */

import { setFreezeOperationPush } from '../../shared/freeze/freeze-operation-state';
import type { FreezeOperationSnapshot } from '../../shared/types/freeze-operation.types';

export * from '../../shared/freeze/freeze-operation-state';

export const FREEZE_OPERATION_CHANNEL = 'freeze:operation';

/** Best effort: without a window (tests, a headless run) there is nobody to tell. */
setFreezeOperationPush((snapshot: FreezeOperationSnapshot): void => {
  void (async (): Promise<void> => {
    try {
      const { BrowserWindow } = await import('electron');
      for (const win of BrowserWindow.getAllWindows()) {
        win.webContents.send(FREEZE_OPERATION_CHANNEL, snapshot);
      }
    } catch {
      /* headless: no window */
    }
  })();
});

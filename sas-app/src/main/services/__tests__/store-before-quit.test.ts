import { EventEmitter } from 'node:events';
import { describe, expect, it, jest } from '@jest/globals';
import { storeBeforeQuit } from '../store-before-quit';

describe('storeBeforeQuit', () => {
  const page = (send: (channel: string) => void, gone = false) => ({ send, isDestroyed: () => gone }) as never;

  it('waits until the page says that its changes are stored', async () => {
    const ipc = new EventEmitter();
    let stored = false;
    await storeBeforeQuit(ipc as never, page((channel) => {
      expect(channel).toBe('app:store-now');
      setTimeout(() => { stored = true; ipc.emit('app:stored'); }, 20);
    }), 5_000);
    expect(stored).toBe(true);
    expect(ipc.listenerCount('app:stored')).toBe(0);
  });

  it('a page that hangs, and a window that is gone, do not hold the quit', async () => {
    const ipc = new EventEmitter();
    await storeBeforeQuit(ipc as never, page(() => undefined), 20);
    expect(ipc.listenerCount('app:stored')).toBe(0);
    const send = jest.fn();
    await storeBeforeQuit(ipc as never, page(send, true), 5_000);
    await storeBeforeQuit(ipc as never, undefined, 5_000);
    expect(send).not.toHaveBeenCalled();
  });
});

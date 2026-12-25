import { expect, it, jest } from '@jest/globals';
import type { SongPublishBridge } from '../../../../shared/types/song-publish.types';
import { overBridge } from '../use-publishing';

it('Desktop’s bridge says how far it is while the song is made, and Cancel stops it', async () => {
  let tell: ((progress: { percent: number; message: string }) => void) | null = null;
  let end!: (reply: { ok: false; error: string }) => void;
  const bridge = {
    context: jest.fn(), state: jest.fn(), takeDown: jest.fn(), stop: jest.fn(async () => undefined),
    start: jest.fn(() => new Promise((resolve) => { end = resolve; })),
    onProgress: (callback: typeof tell) => { tell = callback; return () => { tell = null; }; },
  };
  const [heard, abort] = [jest.fn(), new AbortController()];
  const reply = overBridge(bridge as unknown as SongPublishBridge).publish({ title: 'x', listed: false }, heard, abort.signal);
  tell!({ percent: 40, message: 'Mixing the song' });
  expect(heard).toHaveBeenCalledWith(40, 'Mixing the song');
  expect(bridge.stop).not.toHaveBeenCalled();
  abort.abort();
  expect(bridge.stop).toHaveBeenCalledTimes(1);
  end({ ok: false, error: 'cancelled' });
  expect(await reply).toEqual({ ok: false, error: 'cancelled' });
  expect(tell).toBeNull();
});

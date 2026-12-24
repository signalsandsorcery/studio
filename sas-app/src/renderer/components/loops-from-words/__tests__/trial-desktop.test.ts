import type { LoopsBridge } from '../../../../main/trial/loops-preload';
import type { KeptLoop, LoopBatch } from '../../../../shared/audio/loops-from-words/maker';
import type { LoopsState } from '../../../../shared/audio/loops-from-words/studio';
import { studioOver } from '../trial-desktop';

it('shows what the main process says, and knows when the loop it plays is over', async () => {
  let [changed, over] = [(_state: LoopsState): void => undefined, (_id: string): void => undefined];
  const bridge = {
    state: async () => ({ underWay: null, left: { left: 3, songsLeft: null } }),
    onChanged: (callback: typeof changed) => { changed = callback; }, onEnded: (callback: typeof over) => { over = callback; },
    listen: jest.fn(async () => undefined), silence: jest.fn(async () => undefined), stop: jest.fn(async () => undefined),
  } as unknown as LoopsBridge;
  const studio = studioOver(bridge);
  const seen = jest.fn();
  const leave = studio.watch(seen);
  await Promise.resolve();
  expect([seen.mock.calls.length, studio.state().left?.left]).toEqual([1, 3]);
  changed({ underWay: null, left: { left: 2, songsLeft: null } });
  expect([seen.mock.calls.length, studio.state().left?.left]).toEqual([2, 2]);
  leave();
  changed({ underWay: null, left: null });
  expect(seen).toHaveBeenCalledTimes(2);

  const ended = jest.fn();
  await studio.listen({} as LoopBatch, { id: 'a' } as KeptLoop, ended);
  over('b');
  expect(ended).not.toHaveBeenCalled();
  over('a');
  over('a');
  expect(ended).toHaveBeenCalledTimes(1);
  await studio.listen({} as LoopBatch, { id: 'a' } as KeptLoop, ended);
  await studio.silence();
  over('a');
  expect(ended).toHaveBeenCalledTimes(1);
});

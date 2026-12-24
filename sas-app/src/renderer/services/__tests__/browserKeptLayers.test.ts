/** The layers made last are not made again, and never outlive a change of what they are made from. */
import type { BrowserPluginTrack } from '../browserPluginState';
import type { BrowserSceneRecord } from '../browserProjectPersistence';
import type { RingingSound } from '../browserFreezeRender';
import { keptLayer } from '../browserLayerSound';

const track = (id: string, sha256 = 'a'): BrowserPluginTrack =>
  ({ id, sceneId: 's', pluginId: 'p', name: id, contentType: 'sample', meta: { sample: sha256 } }) as unknown as BrowserPluginTrack;
const scene = (bars = 4): BrowserSceneRecord => ({ id: 's', bars, timeSignature: '4/4', updatedAt: '' });
const sound = (megabytes: number): RingingSound => ({ loop: { numberOfChannels: 2, length: (megabytes * 1024 * 1024) / 8 } as unknown as AudioBuffer });

it('a layer is made once, and again after a change of its sound, its scene or the tempo', async () => {
  const render = jest.fn(async () => sound(1));
  const first = await keptLayer(track('one'), scene(), 120, 48000, render);
  expect(await keptLayer(track('one'), scene(), 120, 48000, render)).toBe(first);
  expect(render).toHaveBeenCalledTimes(1);
  await keptLayer(track('one', 'b'), scene(), 120, 48000, render);
  await keptLayer(track('one', 'b'), scene(8), 120, 48000, render);
  await keptLayer(track('one', 'b'), scene(8), 90, 48000, render);
  await keptLayer(track('one', 'b'), scene(8), 90, 44100, render);
  expect(render).toHaveBeenCalledTimes(5);
});

it('keeps the ones used last, up to a limit, and always the newest', async () => {
  // Nothing plays: what is not kept is gone.
  const gone = jest.spyOn(WeakRef.prototype, 'deref').mockReturnValue(undefined);
  const render = jest.fn(async () => sound(40));
  for (const id of ['a', 'b', 'a', 'c']) await keptLayer(track(id), scene(), 100, 48000, render);
  expect(render).toHaveBeenCalledTimes(3);
  await keptLayer(track('a'), scene(), 100, 48000, render);
  // a was used after b, so b went.
  expect(render).toHaveBeenCalledTimes(3);
  await keptLayer(track('b'), scene(), 100, 48000, render);
  expect(render).toHaveBeenCalledTimes(4);
  await keptLayer(track('huge'), scene(), 100, 48000, async () => sound(500));
  expect((await keptLayer(track('huge'), scene(), 100, 48000, render))!.loop.length).toBe(sound(500).loop.length);
  gone.mockRestore();
});

it('what the song that plays still holds is not made again, however much that is', async () => {
  const render = jest.fn(async () => sound(40));
  const song = [];
  for (const id of ['p', 'q', 'r', 's']) song.push(await keptLayer(track(id), scene(), 100, 48000, render));
  for (const [i, id] of ['p', 'q', 'r', 's'].entries()) expect(await keptLayer(track(id), scene(), 100, 48000, render)).toBe(song[i]);
  expect(render).toHaveBeenCalledTimes(4);
  await keptLayer(track('p', 'changed'), scene(), 100, 48000, render);
  expect(render).toHaveBeenCalledTimes(5);
  // An export at another rate makes its own, and what plays is still there.
  await keptLayer(track('q'), scene(), 100, 96000, render);
  expect(render).toHaveBeenCalledTimes(6);
  expect(await keptLayer(track('q'), scene(), 100, 48000, render)).toBe(song[1]);
  expect(render).toHaveBeenCalledTimes(6);
});

it('a layer that could not be made is tried again', async () => {
  await expect(keptLayer(track('bad'), scene(), 120, 48000, async () => { throw new Error('missing'); })).rejects.toThrow('missing');
  expect(await keptLayer(track('bad'), scene(), 120, 48000, async () => sound(1))).not.toBeNull();
});

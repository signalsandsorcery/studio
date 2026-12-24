/** A song can play while a file is made of it. */
import { renderSong } from '../browserSongExport';
import { makePart, type SongPlan } from '../browserSongMix';

jest.mock('../browserSongMix', () => ({ ...jest.requireActual('../browserSongMix'), makePart: jest.fn(async () => { throw Error('asked'); }) }));

it('the tracks of a file are asked for behind those of the song that plays', async () => {
  Object.assign(globalThis, { AudioBuffer: class {} });
  const layers = [{ track: { sceneId: 'a' }, runs: [{ startFrame: 0, endFrame: 48_000 }] }];
  const plan = { layers, sampleRate: 48_000, frames: 48_000 } as unknown as SongPlan;
  await expect(renderSong(plan, 0, new AbortController().signal, () => undefined)).rejects.toThrow('asked');
  expect(jest.mocked(makePart).mock.calls[0][2]).toMatchObject({ turn: 'later' });
});

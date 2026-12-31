/** The list of sounds is asked for as the page loads. When that fails, the drums must not stay silent until a reload. */
import type { TrackControlState } from '../browserAudioEngine';
import { initSamplerCatalog, offlineVoice, trackVoiceId } from '../browserGrimoireSampler';

jest.mock('../browserGrimoireControl', () => ({ ...jest.requireActual('../browserGrimoireControl'), usesGrimoire: () => true }));
jest.mock('../browserSamplePackCache', () => ({
  fetchAndCacheSamplePack: jest.fn(async () => ({ ok: true, bytes: new Uint8Array([1, 2, 3, 4]) })),
}));

const track = (pluginId: string, presetId?: string): TrackControlState =>
  ({ pluginId, presetId, volume: 1, pan: 0, muted: false, solo: false }) as TrackControlState;
const DRUMS = track('@signalsandsorcery/drum-generator');
const pack = {
  packId: 'kit', category: 'drums', format: 'wav', byteSize: 4, sha256: 'a'.repeat(64), baseUrl: '/studio/sampler/',
  slices: { 'kick-1': { offsetBytes: 0, lengthBytes: 4, label: 'kick' } },
};
const fetched = jest.fn();

beforeAll(() => Object.assign(globalThis, { AudioWorkletNode: class {}, fetch: fetched }));

it('asks again when a sound is wanted, once for all that wait, and says so in words while it fails', async () => {
  fetched.mockRejectedValue(new TypeError('offline'));
  await initSamplerCatalog();
  expect(fetched).toHaveBeenCalledTimes(1);

  // A synth needs no list.
  await expect(offlineVoice(track('@signalsandsorcery/bass-generator'))).resolves.toMatchObject({ drums: false });
  expect(fetched).toHaveBeenCalledTimes(1);

  await expect(offlineVoice(DRUMS)).rejects.toThrow("This track's sound could not be downloaded. Check your connection, then try again");
  expect(fetched).toHaveBeenCalledTimes(2);

  fetched.mockResolvedValue({ ok: true, json: async () => ({ packs: [pack] }) });
  const [voice, id] = await Promise.all([offlineVoice(DRUMS), trackVoiceId(DRUMS)]);
  expect(fetched).toHaveBeenCalledTimes(3);
  expect(id).toBe('grimoire:kick-1');
  expect(voice).toMatchObject({ drums: true, zones: [{ low: 0, high: 127, root: 60 }] });

  await offlineVoice(DRUMS);
  expect(fetched).toHaveBeenCalledTimes(3);
});

it('re-fetches packs.json once and recovers when an open tab holds a stale pack manifest (SIZE_MISMATCH)', async () => {
  const { fetchAndCacheSamplePack } = jest.requireMock('../browserSamplePackCache') as {
    fetchAndCacheSamplePack: jest.Mock;
  };
  const oldPack = {
    packId: 'old-kit', category: 'drums', format: 'wav', byteSize: 4, sha256: 'b'.repeat(64), baseUrl: '/studio/sampler/',
    slices: { 'kick-stale': { offsetBytes: 0, lengthBytes: 4, label: 'kick' } },
  };
  const newPack = {
    packId: 'new-kit', category: 'drums', format: 'wav', byteSize: 4, sha256: 'c'.repeat(64), baseUrl: '/studio/sampler/',
    slices: { 'kick-stale': { offsetBytes: 0, lengthBytes: 4, label: 'kick' } },
  };

  fetched.mockReset();
  fetchAndCacheSamplePack.mockClear();
  fetched.mockResolvedValueOnce({ ok: true, json: async () => ({ packs: [oldPack] }) });
  await initSamplerCatalog();
  expect(fetched).toHaveBeenCalledTimes(1);

  fetchAndCacheSamplePack
    .mockResolvedValueOnce({ ok: false, code: 'SIZE_MISMATCH', error: 'Expected 4 bytes, received 511' })
    .mockResolvedValueOnce({ ok: true, bytes: new Uint8Array([9, 8, 7, 6]) });
  fetched.mockResolvedValueOnce({ ok: true, json: async () => ({ packs: [newPack] }) });

  const voice = await offlineVoice({ ...DRUMS, presetId: 'grimoire:kick-stale' });
  expect(fetched).toHaveBeenCalledTimes(2);
  expect(fetchAndCacheSamplePack).toHaveBeenCalledTimes(2);
  expect(voice).toMatchObject({ drums: true, zones: [{ low: 0, high: 127, root: 60 }] });
});

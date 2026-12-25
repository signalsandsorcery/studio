/** The page at another address than its first one: its list of sounds still names the first, and the sounds are found. */
process.env.STUDIO_HOME = '/lab/';
const downloaded = jest.fn(async (_pack: { baseUrl: string }) => ({ ok: true, bytes: new Uint8Array([1, 2, 3, 4]) }));
jest.mock('../browserGrimoireControl', () => ({ ...jest.requireActual('../browserGrimoireControl'), usesGrimoire: () => true }));
jest.mock('../browserSamplePackCache', () => ({ fetchAndCacheSamplePack: (pack: { baseUrl: string }) => downloaded(pack) }));

const pack = (packId: string, baseUrl: string): object => ({
  packId, category: 'drums', format: 'wav', byteSize: 4, sha256: 'a'.repeat(64), baseUrl,
  slices: { [`${packId}-1`]: { offsetBytes: 0, lengthBytes: 4, label: 'kick' } },
});

afterAll(() => { delete process.env.STUDIO_HOME; });

it('the sounds come from beside the page, and none from a folder that is not its own', async () => {
  const fetched = jest.fn(async (_url: string) => ({ ok: true, json: async () => ({ packs: [pack('elsewhere', '/other/sampler/'), pack('kit', '/studio/sampler/')] }) }));
  Object.assign(globalThis, { AudioWorkletNode: class {}, fetch: fetched });
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { initSamplerCatalog, offlineVoice, trackVoiceId } = require('../browserGrimoireSampler') as typeof import('../browserGrimoireSampler');
  await initSamplerCatalog();
  expect(fetched.mock.calls[0]![0]).toBe('/lab/sampler/packs.json');
  const drums = { pluginId: '@signalsandsorcery/drum-generator', volume: 1, pan: 0, muted: false, solo: false } as Parameters<typeof offlineVoice>[0];
  expect(await trackVoiceId(drums)).toBe('grimoire:kit-1');
  await offlineVoice(drums);
  expect(downloaded.mock.calls.map(([asked]) => asked.baseUrl)).toEqual(['/lab/sampler/']);
});

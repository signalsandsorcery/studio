import { parseWavHeader, buildWav, type WavFmt } from '../../../shared/audio/loop-wav';
import { asWav } from '../browserSamples';

const wav = (bitsPerSample: number, audioFormat = 1): Uint8Array => {
  const fmt: WavFmt = {
    audioFormat, channels: 1, sampleRate: 44_100, bitsPerSample, blockAlign: bitsPerSample / 8,
    byteRate: (44_100 * bitsPerSample) / 8, dataStart: 44, dataSize: 0, fmtChunkSize: 16,
  };
  return buildWav(fmt, new Uint8Array(bitsPerSample));
};
const aiff = Uint8Array.from([...'FORM\0\0\0\x04AIFF'].map((c) => c.charCodeAt(0)));

describe('a picked file', () => {
  const decode = jest.fn(async () => { throw Error('EncodingError'); });
  beforeEach(() => {
    decode.mockClear();
    (globalThis as Record<string, unknown>).OfflineAudioContext = class { decodeAudioData = decode; };
  });
  afterEach(() => { delete (globalThis as Record<string, unknown>).OfflineAudioContext; });

  it.each([['a 32-bit WAV', wav(32)], ['a 64-bit float WAV', wav(64, 3)], ['an AIFF', aiff]])('%s is read by the engine, at its own rate', async (_, file) => {
    const made = wav(32, 3);
    const read = jest.fn(async () => made);
    expect(await asWav(file, { read })).toBe(made);
    expect(read).toHaveBeenCalledWith(file);
    expect(decode).not.toHaveBeenCalled();
    expect(parseWavHeader(made).sampleRate).toBe(44_100);
  });

  it('that every part of Studio reads stays as it is, and one of another kind goes to the browser', async () => {
    const read = jest.fn(async () => null);
    const plain = wav(24);
    expect(await asWav(plain, { read })).toBe(plain);
    const flac = Uint8Array.from([...'fLaC and more'].map((c) => c.charCodeAt(0)));
    await expect(asWav(flac, { read })).rejects.toThrow('this browser cannot read the file as audio');
    expect(read).not.toHaveBeenCalled();
    // A WAV the engine does not read (a compressed one) still gets the browser's try.
    await expect(asWav(wav(32), { read })).rejects.toThrow('this browser cannot read the file as audio');
    expect(decode).toHaveBeenCalledTimes(2);
  });

  it('says so when the reader did not load, and is not converted by the browser instead', async () => {
    const read = jest.fn(async () => { throw Error('could not be loaded'); });
    await expect(asWav(wav(32), { read })).rejects.toThrow('could not be loaded');
    expect(decode).not.toHaveBeenCalled();
  });
});

import { buildWav, decodeSamples, encodeSamples, parseWavHeader, tileWav, windowWav, type WavFmt } from '../loop-wav';

const format = (bitsPerSample: number): WavFmt => ({
  audioFormat: 1, channels: 1, sampleRate: 100, bitsPerSample, blockAlign: bitsPerSample / 8, byteRate: (100 * bitsPerSample) / 8,
  dataStart: 44, dataSize: 0, fmtChunkSize: 16,
});
/** Every 8- and 16-bit value; of the 24-bit ones, every 251st with both ends. */
function values(bits: number): Uint8Array {
  const width = bits / 8;
  const all = 2 ** bits;
  const list: number[] = [];
  for (let v = 0; v < all; v += bits === 24 ? 251 : 1) list.push(v);
  list.push(all / 2 - 1, all / 2, all - 1);
  return Uint8Array.from(list.flatMap((v) => Array.from({ length: width }, (_, k) => (v >> (8 * k)) & 255)));
}

describe.each([8, 16, 24])('%i-bit samples', (bits) => {
  const fmt = format(bits);
  const same = (a: Uint8Array, b: Uint8Array): boolean => Buffer.compare(a, b) === 0;

  it('come back exactly when nothing changed them', () => {
    const bytes = values(bits);
    expect(same(encodeSamples(decodeSamples(bytes, fmt), fmt), bytes)).toBe(true);
  });

  it('are the same in every copy of a repeated loop, and outside a fade', () => {
    // Two seconds from the loud half.
    const width = bits / 8;
    const from = Math.floor(2 ** (bits - 2) / (bits === 24 ? 251 : 1)) * width;
    const loud = values(bits).slice(from, from + 200 * width);
    const bytes = Uint8Array.from({ length: 200 * width }, (_, i) => loud[i % loud.length]);
    const wav = buildWav(fmt, bytes);
    const read = parseWavHeader(wav);
    const audio = (w: Uint8Array): Uint8Array => w.subarray(44);
    const twice = audio(tileWav(wav, read, 4));
    expect(same(twice.subarray(0, bytes.length), bytes) && same(twice.subarray(bytes.length), bytes)).toBe(true);
    const faded = audio(windowWav(wav, read, 0, 2, { fadeOutSec: 0.1 }));
    expect(same(faded.subarray(0, 190 * (bits / 8)), bytes.subarray(0, 190 * (bits / 8)))).toBe(true);
  });

  it('stop at the ends of the scale', () => {
    const [low, high] = decodeSamples(encodeSamples(Float64Array.from([-1.5, 1.5]), fmt), fmt);
    expect(low).toBe(-1);
    expect(high).toBe(1 - 2 ** (1 - bits));
  });
});

it('a WAV whose chunk sizes lie is searched for its sound, and 20 MB without any is refused quickly', () => {
  const wav = buildWav(format(16), new Uint8Array(400));
  new DataView(wav.buffer).setUint32(16, 0xffffff00, true);
  expect(parseWavHeader(wav)).toMatchObject({ sampleRate: 100, dataStart: 44, dataSize: 400 });
  const none = new Uint8Array(20 * 1024 * 1024);
  none.set(wav.subarray(0, 36));
  const from = performance.now();
  expect(() => parseWavHeader(none)).toThrow('missing data chunk');
  expect(performance.now() - from).toBeLessThan(1000);
});

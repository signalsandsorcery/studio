/** The page's master: what the desktop tool's own tests (sas-native-tools/audio-tool/tests/master.rs) ask of it. */
import { integratedLoudness, kWeightedPower, loudnessRange, truePeakDb } from '../loudness';
import { makeMaster, type MasterSettings } from '../master';
import { resample } from '../resample';

const RATE = 48_000;
const pace = (): void => undefined;
const sine = (hz: number, level: number, seconds: number, rate = RATE): Float32Array => Float32Array.from({ length: seconds * rate }, (_, i) => level * Math.sin((2 * Math.PI * hz * i) / rate));
/** Drum-like hits over a bass and a chord, different on each side. */
const programme = (level: number): Float32Array[] => [0, 1].map((side) => Float32Array.from({ length: 6 * RATE }, (_, i) => {
  const t = i / RATE;
  const beat = t % 0.5;
  return level * (Math.sin(2 * Math.PI * 55 * t) * 0.3 + Math.sin(2 * Math.PI * (440 + 110 * side) * t) * 0.15 + Math.sin(2 * Math.PI * 1800 * beat) * Math.exp(-beat * 60) * 0.9);
}));
const loudnessOf = (sound: readonly Float32Array[]): number => integratedLoudness(kWeightedPower(sound, RATE), RATE)!;
const master = (sound: readonly Float32Array[], settings: Partial<MasterSettings> = {}) => makeMaster(sound, RATE, { targetLufs: -14, ceilingDbtp: -1, bitDepth: 24, ...settings }, pace);

describe('a master', () => {
  it.each([['streaming', -14, 24], ['loud', -9, 16], ['loud', -9, 32]] as const)('%s has its loudness and stays under the ceiling, %d LUFS at %d bits', async (_, targetLufs, bitDepth) => {
    const { channels, input, output, dither, warnings } = await master(programme(0.5), { targetLufs, bitDepth });
    expect(Math.abs(loudnessOf(channels) - targetLufs)).toBeLessThanOrEqual(0.1);
    expect(truePeakDb(channels)!).toBeLessThanOrEqual(-1 + 0.1);
    expect(output.truePeakDbtp!).toBeLessThanOrEqual(-1);
    expect(output.lufsI!).toBeCloseTo(loudnessOf(channels), 3);
    expect(input.lufsI!).toBeCloseTo(loudnessOf(programme(0.5)), 3);
    expect(output.plrDb!).toBeCloseTo(output.truePeakDbtp! - output.lufsI!, 6);
    expect(dither).toBe(bitDepth === 32 ? 'none' : 'tpdf');
    expect(warnings.map(({ code }) => code)).not.toContain('TARGET_MISSED');
    if (bitDepth !== 32) expect(channels[0].every((x) => Number.isInteger(x * 2 ** (bitDepth - 1)))).toBe(true);
  });

  it('is the one the desktop audio tool makes: its numbers and its samples', async () => {
    const { channels: [left, right], input, output, gainReduction } = await master(programme(0.5), { targetLufs: -9, bitDepth: 32 });
    for (const [mine, its] of [[input.lufsI, -17.21], [input.truePeakDbtp, -4.73], [output.lufsI, -8.99], [output.truePeakDbtp, -1.02], [gainReduction.peakDb, 6.32], [gainReduction.meanDb, 1.11]]) {
      expect(Math.abs(mine! - its!)).toBeLessThan(0.006);
    }
    for (const [at, l, r] of [[12345, 0.5555851, 0.4272932], [24010, 0.5643309, 0.5784317], [24031, 0.6583922, 0.6357417], [150000, -0.2847361, -0.486075], [287999, -0.0170564, -0.020462]]) {
      expect(left[at]).toBeCloseTo(l, 5);
      expect(right[at]).toBeCloseTo(r, 5);
    }
  });

  it('of a quiet tone is that tone, only louder', async () => {
    const tone = sine(1000, 0.05, 3);
    const { channels, gainReduction } = await master([tone, tone], { bitDepth: 32 });
    expect(gainReduction).toEqual({ peakDb: 0, meanDb: 0 });
    const gain = channels[0][1012] / tone[1012];
    expect(channels[0].every((x, i) => Math.abs(x - tone[i] * gain) < 1e-6)).toBe(true);
  });

  it('that cannot reach its loudness says so and still holds the ceiling', async () => {
    const { output, warnings } = await master(programme(0.5), { targetLufs: -6, ceilingDbtp: -20 });
    expect(warnings.map(({ code }) => code)).toEqual(expect.arrayContaining(['HEAVY_LIMITING', 'TARGET_MISSED']));
    expect(output.truePeakDbtp!).toBeLessThanOrEqual(-20);
  });

  // Nothing below asks how the peaks are found: only that every one that is over is held, however hard the limiter works.
  it.each([[-24, -1, 0.01, 0.02], [-9, -1, 0.01, 0.02], [-6, -20, 0.01, 0.02], [-3, -6, 0.001, 0.1]])('at %d LUFS holds a peak that lies between two samples of a quiet song at %d dBTP', async (targetLufs, ceilingDbtp, quiet, loud) => {
    const sound = Float32Array.from({ length: 2 * RATE }, (_, i) => quiet * Math.sin(i / 20));
    // Signs as the sinc has them: between the two middle samples every one of them adds to the peak.
    for (let at = 5000; at < sound.length - 100; at += 9973) for (let k = 0; k < 8; k++) sound[at - k] = sound[at + 1 + k] = k % 2 === 0 ? loud : -loud;
    const { channels, output, warnings } = await master([sound, sound], { targetLufs, ceilingDbtp, bitDepth: 32 });
    expect(output.truePeakDbtp!).toBeLessThanOrEqual(ceilingDbtp);
    expect(output.truePeakDbtp!).toBeGreaterThanOrEqual(truePeakDb(channels)!);
    // The limiter saw them all: the passes after it had next to nothing to mend.
    const lowered = warnings.find(({ code }) => code === 'TRUE_PEAK_TRIM')?.message.match(/[\d.]+(?= dB)/)?.[0] ?? 0;
    expect(Number(lowered)).toBeLessThan(0.3);
  });

  it('of silence is refused, and it stops when it is told to', async () => {
    await expect(master([new Float32Array(RATE), new Float32Array(RATE)])).rejects.toThrow('silent');
    await expect(makeMaster(programme(0.5), RATE, { targetLufs: -14, ceilingDbtp: -1, bitDepth: 24 }, () => { throw Error('stop'); })).rejects.toThrow('stop');
  });
});

it('the loudness range is that of the middle of the sound', () => {
  const power = (db: number): number => 10 ** ((db + 0.691) / 10);
  expect(loudnessRange([...Array<number>(50).fill(power(-20)), ...Array<number>(50).fill(power(-30)), power(-90)])).toBeCloseTo(10, 6);
  expect(loudnessRange([0, power(-90)])).toBeNull();
});

describe.each([44_100, 96_000])('another sample rate, %d Hz', (to) => {
  it('is the same tone, in time and in level', async () => {
    const [made] = await resample([sine(1000, 0.5, 1)], RATE, to, pace);
    expect(made).toHaveLength(to);
    const wanted = sine(1000, 0.5, 1, to);
    // Away from the ends, where the tone begins and stops at once.
    let most = 0;
    for (let i = 2000; i < to - 2000; i += 1) most = Math.max(most, Math.abs(made[i] - wanted[i]));
    expect(20 * Math.log10(most)).toBeLessThan(-120);
  });
});

it('what a lower rate cannot hold is left out, not folded back', async () => {
  const [made] = await resample([sine(23_000, 0.5, 1)], RATE, 44_100, pace);
  expect(20 * Math.log10(Math.max(...made.subarray(2000, 40_000).map(Math.abs)))).toBeLessThan(-120);
});

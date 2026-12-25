/** The loudness of known tones, as ITU-R BS.1770 and EBU Tech 3341 give it. */
import { BETWEEN, hitLoudness, integratedLoudness, kWeightedPower, PEAK_REACH, truePeakDb } from '../loudness';

const RATE = 48_000;
const tone = (hz: number, db: number, seconds: number, phase = 0): Float32Array => {
  const level = 10 ** (db / 20);
  return Float32Array.from({ length: seconds * RATE }, (_, i) => level * Math.sin((2 * Math.PI * hz * i) / RATE + phase));
};
const joined = (...parts: Float32Array[]): Float32Array => Float32Array.from(parts.flatMap((part) => [...part]));
const stereo = (x: Float32Array): number | null => integratedLoudness(kWeightedPower([x, x], RATE), RATE);

describe('integrated loudness', () => {
  it('of a 1 kHz tone on both sides is its level, and 3 LU less on one side', () => {
    expect(stereo(tone(1000, -23, 5))).toBeCloseTo(-23, 1);
    const one = tone(1000, -23, 5);
    expect(integratedLoudness(kWeightedPower([one, new Float32Array(one.length)], RATE), RATE)).toBeCloseTo(-26, 1);
  });
  it('leaves out what is far below the rest', () => {
    // EBU Tech 3341 lets a meter be 0.1 LU off here.
    expect(Math.abs(stereo(joined(tone(1000, -36, 4), tone(1000, -23, 20), tone(1000, -36, 4)))! + 23)).toBeLessThanOrEqual(0.1);
  });
  it('counts a low note less, and a bright one more', () => {
    expect(stereo(tone(40, -23, 3))!).toBeLessThan(-26);
    expect(stereo(tone(6000, -23, 3))!).toBeGreaterThan(-21);
  });
  it('is nothing in silence', () => {
    expect(stereo(new Float32Array(RATE))).toBeNull();
    expect(truePeakDb([new Float32Array(RATE)])).toBeNull();
  });
});

it('the true peak is found between the samples', () => {
  // A quarter of the sample rate, half way between: no sample is higher than -3 dB.
  const between = tone(RATE / 4, 0, 0.1, Math.PI / 4);
  expect(Math.max(...between)).toBeCloseTo(Math.SQRT1_2, 3);
  expect(truePeakDb([between])!).toBeGreaterThan(-0.4);
  expect(truePeakDb([between])!).toBeLessThan(0.4);
});

it('the true peak is found where both samples beside it are under half of the largest one', () => {
  // Every sample pushes the place half way between 199 and 200 up, except the two beside it, which are quiet.
  const x = new Float32Array(400);
  for (let n = 192; n < 208; n++) x[n] = 0.5 * Math.sign(Math.sin(Math.PI * (199.5 - n)) / (199.5 - n));
  x[199] = x[200] = 0.24;
  const plain = Math.max(...Array.from(x, (_, i) => Math.max(...BETWEEN.map((taps) =>
    Math.abs(taps.reduce((sum, tap, t) => sum + tap * (x[i + PEAK_REACH - t] ?? 0), 0))))));
  expect(plain).toBeGreaterThan(0.5);
  expect(truePeakDb([x])).toBeCloseTo(20 * Math.log10(plain), 9);
});

it('the numbers are those of the desktop audio tool for the same sound', () => {
  const clicks = Float32Array.from({ length: RATE }, (_, i) => (i % 4801 < 3 ? 0.5 : 0));
  expect(stereo(clicks)).toBeCloseTo(-32.36, 2);
  expect(truePeakDb([clicks, clicks])).toBeCloseTo(-5.37, 2);
});

it('the loudness of hits is that of the middle one, not of what lies between them', () => {
  const quiet = new Float32Array(RATE / 2);
  const hit = (db: number): Float32Array => joined(tone(1000, db, 0.1), quiet);
  const power = kWeightedPower([joined(quiet, hit(-20), hit(-10), hit(-40))], RATE);
  const at = [0.5, 1.1, 1.7];
  expect(hitLoudness(power, RATE, at)).toBeCloseTo(hitLoudness(power, RATE, [0.5])!, 6);
  expect(hitLoudness(power, RATE, [3])).toBeNull();
});

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { kickEventLoudness } from '../kick-event-loudness';

/**
 * The numbers a match on the kick goes by. A scene's level is set from them, so another number is another mix: they are
 * pinned to a thousandth of a dB, whatever the arithmetic is moved to.
 */
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kick-loudness-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

/** A drum hit as recorded ones are: a click, a body that falls from 180 to 48 Hz, and a tail; `gain` per hit, one every half second. */
function kicks(rate: number, gains: readonly number[], channels: ReadonlyArray<number> = [1], tail = 0.12): string {
  const frames = Math.round(rate * (gains.length * 0.5 + 0.3));
  const mono = new Float64Array(frames);
  gains.forEach((gain, hit) => {
    let phase = 0;
    let noise = 12345;
    for (let i = 0; i < rate * 0.45; i++) {
      const t = i / rate;
      phase += (2 * Math.PI * (48 + 132 * Math.exp(-t / 0.03))) / rate;
      noise = (noise * 1103515245 + 12345) % 2147483648;
      const click = (noise / 1073741824 - 1) * 0.5 * Math.exp(-t / 0.002);
      const at = Math.round((0.1 + hit * 0.5) * rate) + i;
      if (at < frames) mono[at] += gain * (Math.sin(phase) * Math.exp(-t / tail) + click) * 0.6;
    }
  });
  const data = Buffer.alloc(frames * channels.length * 4);
  mono.forEach((x, i) => channels.forEach((side, c) => data.writeFloatLE(x * side, (i * channels.length + c) * 4)));
  const head = Buffer.alloc(44);
  head.write('RIFF', 0); head.writeUInt32LE(36 + data.length, 4); head.write('WAVEfmt ', 8); head.writeUInt32LE(16, 16);
  head.writeUInt16LE(3, 20); head.writeUInt16LE(channels.length, 22); head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * channels.length * 4, 28); head.writeUInt16LE(channels.length * 4, 32); head.writeUInt16LE(32, 34);
  head.write('data', 36); head.writeUInt32LE(data.length, 40);
  const file = path.join(dir, `${rate}-${gains.join('_')}-${channels.join('_')}-${tail}.wav`);
  fs.writeFileSync(file, Buffer.concat([head, data]));
  return file;
}
const at = (hits: number): number[] => Array.from({ length: hits }, (_, i) => 0.1 + i * 0.5);

describe('how loud a kick is', () => {
  it.each([
    ['48 kHz', 48_000, [1], -12.2866],
    ['44.1 kHz', 44_100, [1], -12.2812],
    ['96 kHz', 96_000, [1], -12.3030],
    ['stereo', 48_000, [1, 1], -9.2763],
    ['more to the left', 48_000, [1, 0.25], -12.0233],
  ] as const)('%s', (_name, rate, channels, level) => {
    expect(kickEventLoudness(kicks(rate, [1, 1, 1], channels), at(3))).toBeCloseTo(level, 3);
  });

  it('is that of the middle hit, so a ghost hit or a fill does not count', () => {
    const plain = kickEventLoudness(kicks(48_000, [1, 1, 1]), at(3))!;
    expect(kickEventLoudness(kicks(48_000, [1, 0.1, 1]), at(3))).toBeCloseTo(plain, 1);
    // Of two hits, halfway between them.
    expect(kickEventLoudness(kicks(48_000, [1, 0.5]), at(2))! - plain).toBeCloseTo(-3.01, 1);
  });

  it('does not grow with a long tail, and is null where nothing is heard', () => {
    const [short, long] = [0.12, 0.4].map(tail => kickEventLoudness(kicks(48_000, [1], [1], tail), at(1))!);
    expect(long - short).toBeLessThan(2.5);
    expect(kickEventLoudness(kicks(48_000, [0]), at(1))).toBeNull();
    expect(kickEventLoudness(kicks(48_000, [1]), [])).toBeNull();
    expect(kickEventLoudness(kicks(48_000, [1]), [99])).toBeNull();
  });
});

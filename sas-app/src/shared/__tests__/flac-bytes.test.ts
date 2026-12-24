import { createHash } from 'crypto';
import { encodeFlac } from '../audio/flac';

/** Sounds that lead to every way of writing a block, whole and cut short. */
function sounds(): [Int16Array, Int16Array][] {
  let seed = 1;
  const noise = (most: number): number => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return ((seed >>> 0) % (2 * most + 1)) - most;
  };
  let walk = 0;
  const kinds: ((at: number) => number)[] = [
    () => 0,
    () => noise(32_767),
    () => noise(9),
    (at) => Math.abs(((at * 360) % 60_000) - 30_000) - 15_000,
    (at) => (at % 2 ? 32_767 : -32_768),
    () => (walk = Math.max(-32_000, Math.min(32_000, walk + noise(500)))),
    (at) => (at % 300 === 7 ? noise(32_767) : 0),
    (at) => ((at * at) % 5000) + noise(20),
  ];
  // In the many short ones, two ways of writing are often equally long: then the same one has to be taken.
  const lengths = [1, 5, 4096, 9001, ...Array.from({ length: 60 }, (_, i) => 16 * (i + 1))];
  return kinds.flatMap((kind) => lengths.map((frames): [Int16Array, Int16Array] => {
    const left = Int16Array.from({ length: frames }, (_, at) => kind(at));
    return [left, left.map((value, at) => Math.trunc((value * (at % 700)) / 700))];
  }));
}

it('a sound becomes the same bytes in every version: a published song is known by them', async () => {
  const hash = createHash('sha256');
  for (const [left, right] of sounds()) hash.update((await encodeFlac(left, right)).bytes);
  expect(hash.digest('hex')).toBe('c9b3b4823c698927720b19c9870c546192d1ff8749b449bd54dc64ff2f6a869b');
});

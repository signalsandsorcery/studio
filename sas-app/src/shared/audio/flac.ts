/**
 * Lossless FLAC of a 16-bit stereo sound at 48 kHz, as the song player reads it: STREAMINFO only, blocks of 4096 frames, fixed
 * predictors, left/right or mid/side for each block, Rice codes in up to 16 parts. The same samples are always the same bytes.
 */
export const FLAC_BLOCK = 4096;
const RATE = 48_000;
const MOST_PARTS = 4;
const HEAD = 42;

const crcTable = (poly: number, width: number): Uint16Array => Uint16Array.from({ length: 256 }, (_, byte) => {
  const [top, mask] = [1 << (width - 1), (1 << width) - 1];
  let crc = byte << (width - 8);
  for (let i = 0; i < 8; i += 1) crc = (crc & top ? (crc << 1) ^ poly : crc << 1) & mask;
  return crc;
});
const CRC8 = crcTable(0x07, 8);
const CRC16 = crcTable(0x8005, 16);

/** Writes numbers of any width, one after the other, into bytes. */
class BitWriter {
  private held = 0;
  private count = 0;
  constructor(readonly bytes: Uint8Array<ArrayBuffer>, public at: number) {}

  /** The lowest `width` bits of `value`, up to 24. */
  put(value: number, width: number): void {
    this.held = (this.held << width) | (value & ((1 << width) - 1));
    this.count += width;
    while (this.count >= 8) {
      this.count -= 8;
      this.bytes[this.at] = this.held >>> this.count;
      this.at += 1;
    }
    this.held &= (1 << this.count) - 1;
  }

  zeros(count: number): void {
    let left = count;
    for (; left > 16; left -= 16) this.put(0, 16);
    this.put(0, left);
  }

  /** Fill the last byte with zeros. */
  end(): void {
    if (this.count) this.put(0, 8 - this.count);
  }
}

/** One channel of a block, worked out but not written yet: which way is shorter is known only when all are. */
interface Subframe { bits: number; write(to: BitWriter): void }

/** The largest Rice parameter there is, and so how many numbers are kept of a part: one sum for each. */
const MOST_K = 14;
const KS = MOST_K + 1;

/** What a part's codes take, in the sums of its numbers: by which parameters are tried, and the best of them. */
function bestK(sums: Float64Array, part: number, count: number): [bits: number, k: number] {
  const mean = Math.floor(sums[part * KS] / Math.max(1, count));
  const guess = Math.min(MOST_K, 32 - Math.clz32(mean));
  let best: [number, number] = [Infinity, 0];
  for (let k = Math.max(0, guess - 2); k <= Math.min(MOST_K, guess + 2); k += 1) {
    const bits = count * (1 + k) + sums[part * KS + k];
    if (bits < best[0]) best = [bits, k];
  }
  return best;
}

/** How to cut the residual into parts, and each part's parameter. Every number is added up once, in the smallest parts: the larger ones are sums of those. */
function planRice(folded: Uint32Array, size: number, order: number): { parts: number; bits: number; ks: number[] } {
  let most = 0;
  while (most < MOST_PARTS && !(size % (2 << most)) && size >> (most + 1) > order) most += 1;
  const sums = new Float64Array(KS << most);
  for (let part = 0; part < 1 << most; part += 1) {
    const [from, to] = [Math.max(0, part * (size >> most) - order), (part + 1) * (size >> most) - order];
    for (let k = 0; k < KS; k += 1) {
      let sum = 0;
      for (let i = from; i < to; i += 1) sum += folded[i] >>> k;
      sums[part * KS + k] = sum;
      if (!sum) break;
    }
  }
  let best = { parts: 0, bits: Infinity, ks: [] as number[] };
  for (let tried = most; tried >= 0; tried -= 1) {
    const ks: number[] = [];
    let bits = 6;
    for (let part = 0; part < 1 << tried; part += 1) {
      const [partBits, k] = bestK(sums, part, (size >> tried) - (part ? 0 : order));
      ks.push(k);
      bits += 4 + partBits;
    }
    // Of two that take the same, the one with fewer parts.
    if (bits <= best.bits) best = { parts: tried, bits, ks };
    for (let part = 0; 2 * part < (1 << tried) - 1; part += 1) {
      for (let k = 0; k < KS; k += 1) sums[part * KS + k] = sums[2 * part * KS + k] + sums[(2 * part + 1) * KS + k];
    }
  }
  return best;
}

function subframe(samples: Int32Array, width: number): Subframe {
  const size = samples.length;
  if (samples.every((value) => value === samples[0])) return { bits: 8 + width, write: (to) => { to.put(0, 8); to.put(samples[0], width); } };
  // What the predictor of each order leaves over is the difference between neighbours in what the one before left.
  let [order, cost, left] = [0, Infinity, samples];
  let rest = samples;
  for (let tried = 0; tried <= Math.min(4, size - 1); tried += 1) {
    if (tried) {
      const next = new Int32Array(rest.length - 1);
      for (let i = 0; i < next.length; i += 1) next[i] = rest[i + 1] - rest[i];
      rest = next;
    }
    let sum = 0;
    for (let i = 0; i < rest.length; i += 1) sum += Math.abs(rest[i]);
    if (sum < cost) [order, cost, left] = [tried, sum, rest];
  }
  const folded = new Uint32Array(left.length);
  for (let i = 0; i < left.length; i += 1) folded[i] = (left[i] << 1) ^ (left[i] >> 31);
  const { parts, bits: coded, ks: plan } = planRice(folded, size, order);
  const bits = coded + 8 + order * width;
  if (bits >= 8 + size * width) {
    return { bits: 8 + size * width, write: (to) => { to.put(2, 8); for (let i = 0; i < size; i += 1) to.put(samples[i], width); } };
  }
  return {
    bits,
    write: (to) => {
      to.put((8 | order) << 1, 8);
      for (let i = 0; i < order; i += 1) to.put(samples[i], width);
      to.put(0, 2);
      to.put(parts, 4);
      for (const [part, k] of plan.entries()) {
        to.put(k, 4);
        const end = (part + 1) * (size >> parts) - order;
        for (let i = Math.max(0, part * (size >> parts) - order); i < end; i += 1) {
          const zeros = folded[i] >>> k;
          if (zeros + 1 + k <= 24) {
            to.put((1 << k) | (folded[i] & ((1 << k) - 1)), zeros + 1 + k);
          } else {
            to.zeros(zeros);
            to.put(1, 1);
            to.put(folded[i], k);
          }
        }
      }
    },
  };
}

/** A block's number, written as UTF-8 writes a letter. */
function blockNumber(index: number): number[] {
  if (index < 0x80) return [index];
  const count = index < 0x800 ? 2 : index < 0x10000 ? 3 : 4;
  return Array.from({ length: count }, (_, i) => (i ? 0x80 | ((index >> (6 * (count - 1 - i))) & 0x3f) : (0xff00 >> count) & 0xff | (index >> (6 * (count - 1)))));
}

function writeBlock(bytes: Uint8Array<ArrayBuffer>, at: number, index: number, left: Int32Array, right: Int32Array): number {
  const size = left.length;
  const mid = left.map((value, i) => (value + right[i]) >> 1);
  const side = left.map((value, i) => value - right[i]);
  const apart = [subframe(left, 16), subframe(right, 16)];
  const together = [subframe(mid, 16), subframe(side, 17)];
  const joined = together[0].bits + together[1].bits < apart[0].bits + apart[1].bits;
  const head = [0xff, 0xf8, ((size === FLAC_BLOCK ? 12 : 7) << 4) | 10, ((joined ? 10 : 1) << 4) | 8, ...blockNumber(index)];
  if (size !== FLAC_BLOCK) head.push((size - 1) >> 8, (size - 1) & 0xff);
  head.push(head.reduce((crc, byte) => CRC8[crc ^ byte], 0));
  bytes.set(head, at);
  const to = new BitWriter(bytes, at + head.length);
  for (const one of joined ? together : apart) one.write(to);
  to.end();
  let crc = 0;
  for (let i = at; i < to.at; i += 1) crc = ((crc << 8) & 0xffff) ^ CRC16[(crc >> 8) ^ bytes[i]];
  bytes[to.at] = crc >> 8;
  bytes[to.at + 1] = crc & 0xff;
  return to.at + 2;
}

const SHIFTS = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
const SINES = Int32Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) | 0);

/** The MD5 of a sound, which FLAC keeps in its head. A browser has none of its own. */
class Md5 {
  private readonly sum = Int32Array.of(0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476);

  /** `words`: whole blocks of 16. */
  add(words: Int32Array): void {
    const { sum } = this;
    for (let from = 0; from < words.length; from += 16) {
      let [a, b, c, d] = sum;
      for (let i = 0; i < 64; i += 1) {
        const round = i >> 4;
        const mixed = round === 0 ? (b & c) | (~b & d) : round === 1 ? (d & b) | (~d & c) : round === 2 ? b ^ c ^ d : c ^ (b | ~d);
        const word = round === 0 ? i : round === 1 ? (5 * i + 1) & 15 : round === 2 ? (3 * i + 5) & 15 : (7 * i) & 15;
        const turned = (a + mixed + SINES[i] + words[from + word]) | 0;
        const shift = SHIFTS[round * 4 + (i & 3)];
        [a, d, c, b] = [d, c, b, (b + ((turned << shift) | (turned >>> (32 - shift)))) | 0];
      }
      sum[0] += a; sum[1] += b; sum[2] += c; sum[3] += d;
    }
  }

  bytes(): Uint8Array {
    const out = new DataView(new ArrayBuffer(16));
    this.sum.forEach((word, i) => out.setInt32(4 * i, word, true));
    return new Uint8Array(out.buffer);
  }
}

function md5(left: Int16Array, right: Int16Array): Uint8Array {
  const words = new Int32Array(((left.length + 2 + 15) >> 4) * 16 + 16);
  const used = ((left.length + 2) >> 4) * 16 + 16;
  for (let i = 0; i < left.length; i += 1) words[i] = (left[i] & 0xffff) | (right[i] << 16);
  words[left.length] = 0x80;
  words[used - 2] = (left.length * 32) | 0;
  words[used - 1] = Math.floor((left.length * 32) / 2 ** 32);
  const sum = new Md5();
  sum.add(words.subarray(0, used));
  return sum.bytes();
}

export interface Flac {
  bytes: Uint8Array<ArrayBuffer>;
  /** Where each block begins in `bytes`. */
  blocks: number[];
}

/** `pace` is called after each block, so that a page can draw meanwhile. */
export async function encodeFlac(left: Int16Array, right: Int16Array, pace: () => Promise<void> | void = () => undefined): Promise<Flac> {
  const frames = left.length;
  if (!frames || right.length !== frames) throw Error('A sound needs two sides of the same length.');
  const bytes = new Uint8Array(HEAD + frames * 4 + Math.ceil(frames / FLAC_BLOCK) * 24);
  const blocks: number[] = [];
  let [at, least, most] = [HEAD, Infinity, 0];
  for (let start = 0; start < frames; start += FLAC_BLOCK) {
    blocks.push(at);
    const end = Math.min(frames, start + FLAC_BLOCK);
    const next = writeBlock(bytes, at, blocks.length - 1, Int32Array.from(left.subarray(start, end)), Int32Array.from(right.subarray(start, end)));
    [least, most, at] = [Math.min(least, next - at), Math.max(most, next - at), next];
    const waited = pace();
    if (waited) await waited;
  }
  const head = new DataView(bytes.buffer);
  bytes.set([0x66, 0x4c, 0x61, 0x43, 0x80, 0, 0, 34]);
  const block = Math.min(frames, FLAC_BLOCK);
  head.setUint16(8, block);
  head.setUint16(10, block);
  head.setUint32(12, (least << 8) | (most >> 16));
  head.setUint16(16, most & 0xffff);
  head.setUint32(18, (RATE << 12) | (1 << 9) | (15 << 4) | Math.floor(frames / 2 ** 32));
  head.setUint32(22, frames >>> 0);
  bytes.set(md5(left, right), 26);
  return { bytes: bytes.slice(0, at), blocks };
}

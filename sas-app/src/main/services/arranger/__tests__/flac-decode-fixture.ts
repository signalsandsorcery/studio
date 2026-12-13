/**
 * S-877 test helper: a small FLAC DECODER, written from RFC 9639 independently of flac-encoder.ts, for the subset a
 * FLAC stream may hold without LPC (CONSTANT, VERBATIM and FIXED subframes, Rice method 0 and 1 with escapes, all four
 * channel assignments, wasted bits, fixed or variable block size). It checks both CRCs and the STREAMINFO MD5, so a
 * stream it decodes is a correct stream, not only one the encoder agrees with. Tests only.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';

class BitReader {
  pos = 0; // bit position
  constructor(readonly b: Uint8Array) {}
  bit(): number {
    const v = (this.b[this.pos >> 3] >> (7 - (this.pos & 7))) & 1;
    this.pos++;
    return v;
  }
  bits(n: number): number {
    let v = 0;
    for (let i = 0; i < n; i++) v = v * 2 + this.bit();
    return v;
  }
  signed(n: number): number {
    const v = this.bits(n);
    return n > 0 && v >= 2 ** (n - 1) ? v - 2 ** n : v;
  }
  unary(): number {
    let q = 0;
    while (this.bit() === 0) q++;
    return q;
  }
  align(): void {
    this.pos = (this.pos + 7) & ~7;
  }
  get byte(): number {
    return this.pos >> 3;
  }
}

function crc(bytes: Uint8Array, from: number, to: number, width: 8 | 16): number {
  const poly = width === 8 ? 0x07 : 0x8005;
  const top = 1 << (width - 1);
  const mask = (1 << width) - 1;
  let c = 0;
  for (let i = from; i < to; i++) {
    c ^= bytes[i] << (width - 8);
    for (let k = 0; k < 8; k++) c = c & top ? ((c << 1) ^ poly) & mask : (c << 1) & mask;
  }
  return c;
}

export interface DecodedFlac {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  totalFrames: number;
  /** Per channel, integer samples. */
  samples: Int32Array[];
  md5Ok: boolean;
}

function residual(r: BitReader, blockSize: number, order: number, out: number[]): void {
  const method = r.bits(2);
  if (method > 1) throw new Error(`residual method ${method}`);
  const paramBits = method === 0 ? 4 : 5;
  const escape = method === 0 ? 15 : 31;
  const porder = r.bits(4);
  const parts = 1 << porder;
  for (let j = 0; j < parts; j++) {
    const count = (blockSize >> porder) - (j === 0 ? order : 0);
    const k = r.bits(paramBits);
    if (k === escape) {
      const n = r.bits(5);
      for (let i = 0; i < count; i++) out.push(r.signed(n));
      continue;
    }
    for (let i = 0; i < count; i++) {
      const u = r.unary() * 2 ** k + r.bits(k);
      out.push(u % 2 === 0 ? u / 2 : -(u + 1) / 2);
    }
  }
}

function subframe(r: BitReader, blockSize: number, bps: number): number[] {
  if (r.bit() !== 0) throw new Error('subframe pad bit');
  const type = r.bits(6);
  let wasted = 0;
  if (r.bit() === 1) wasted = r.unary() + 1;
  const n = bps - wasted;
  let x: number[];
  if (type === 0) {
    const v = r.signed(n);
    x = new Array(blockSize).fill(v);
  } else if (type === 1) {
    x = [];
    for (let i = 0; i < blockSize; i++) x.push(r.signed(n));
  } else if (type >= 8 && type <= 12) {
    const order = type - 8;
    x = [];
    for (let i = 0; i < order; i++) x.push(r.signed(n));
    const res: number[] = [];
    residual(r, blockSize, order, res);
    for (let i = 0; i < res.length; i++) {
      const t = x.length;
      const p =
        order === 0 ? 0 :
        order === 1 ? x[t - 1] :
        order === 2 ? 2 * x[t - 1] - x[t - 2] :
        order === 3 ? 3 * x[t - 1] - 3 * x[t - 2] + x[t - 3] :
        4 * x[t - 1] - 6 * x[t - 2] + 4 * x[t - 3] - x[t - 4];
      x.push(p + res[i]);
    }
  } else {
    throw new Error(`subframe type ${type} (LPC is not decoded here)`);
  }
  return wasted ? x.map((v) => v * 2 ** wasted) : x;
}

export function decodeFlac(file: string): DecodedFlac {
  const b = new Uint8Array(fs.readFileSync(file));
  if (Buffer.from(b.subarray(0, 4)).toString('ascii') !== 'fLaC') throw new Error('not FLAC');
  let p = 4;
  let info: { rate: number; channels: number; bps: number; total: number; md5: string } | null = null;
  for (;;) {
    const last = b[p] & 0x80;
    const type = b[p] & 0x7f;
    const len = (b[p + 1] << 16) | (b[p + 2] << 8) | b[p + 3];
    if (type === 0) {
      const r = new BitReader(b.subarray(p + 4, p + 4 + len));
      r.bits(16 + 16 + 24 + 24);
      const rate = r.bits(20);
      const channels = r.bits(3) + 1;
      const bps = r.bits(5) + 1;
      const total = r.bits(36);
      const md5 = Buffer.from(b.subarray(p + 4 + 18, p + 4 + 34)).toString('hex');
      info = { rate, channels, bps, total, md5 };
    }
    p += 4 + len;
    if (last) break;
  }
  if (!info) throw new Error('no STREAMINFO');
  const samples = Array.from({ length: info.channels }, () => [] as number[]);
  const r = new BitReader(b);
  r.pos = p * 8;
  while (r.byte < b.length) {
    const start = r.byte;
    if (r.bits(14) !== 0x3ffe) throw new Error(`no frame sync at byte ${start}`);
    r.bits(2);
    const bsCode = r.bits(4);
    const rateCode = r.bits(4);
    const assign = r.bits(4);
    const ssCode = r.bits(3);
    r.bits(1);
    // UTF-8 coded number
    const lead = r.bits(8);
    let extra = 0;
    for (let m = 0x80; lead & m && m > 1; m >>= 1) extra++;
    for (let i = 1; i < extra; i++) r.bits(8);
    let blockSize: number;
    if (bsCode === 1) blockSize = 192;
    else if (bsCode >= 2 && bsCode <= 5) blockSize = 576 * 2 ** (bsCode - 2);
    else if (bsCode === 6) blockSize = r.bits(8) + 1;
    else if (bsCode === 7) blockSize = r.bits(16) + 1;
    else if (bsCode >= 8) blockSize = 256 * 2 ** (bsCode - 8);
    else throw new Error('reserved block size');
    if (rateCode === 12) r.bits(8);
    else if (rateCode === 13 || rateCode === 14) r.bits(16);
    const bps = ssCode === 0 ? info.bps : ({ 1: 8, 2: 12, 4: 16, 5: 20, 6: 24, 7: 32 } as Record<number, number>)[ssCode];
    const headEnd = r.byte;
    if (r.bits(8) !== crc(b, start, headEnd, 8)) throw new Error(`frame header CRC at byte ${start}`);
    const chans = assign < 8 ? assign + 1 : 2;
    const sub: number[][] = [];
    for (let c = 0; c < chans; c++) {
      const side = (assign === 8 && c === 1) || (assign === 9 && c === 0) || (assign === 10 && c === 1);
      sub.push(subframe(r, blockSize, bps + (side ? 1 : 0)));
    }
    r.align();
    const footAt = r.byte;
    if (r.bits(16) !== crc(b, start, footAt, 16)) throw new Error(`frame CRC-16 at byte ${start}`);
    let out = sub;
    if (assign === 8) out = [sub[0], sub[0].map((l, i) => l - sub[1][i])];
    else if (assign === 9) out = [sub[0].map((s, i) => s + sub[1][i]), sub[1]];
    else if (assign === 10) {
      const L: number[] = [];
      const R: number[] = [];
      for (let i = 0; i < blockSize; i++) {
        const side = sub[1][i];
        const mid = sub[0][i] * 2 + (side & 1);
        L.push((mid + side) / 2);
        R.push((mid - side) / 2);
      }
      out = [L, R];
    }
    out.forEach((ch, c) => samples[c].push(...ch));
  }
  const md5 = crypto.createHash('md5');
  const n = samples[0].length;
  const bytesPer = Math.ceil(info.bps / 8);
  const raw = Buffer.alloc(n * info.channels * bytesPer);
  for (let f = 0, o = 0; f < n; f++) for (let c = 0; c < info.channels; c++, o += bytesPer) raw.writeIntLE(samples[c][f], o, bytesPer);
  md5.update(raw);
  return {
    sampleRate: info.rate,
    channels: info.channels,
    bitsPerSample: info.bps,
    totalFrames: info.total,
    samples: samples.map((s) => Int32Array.from(s)),
    md5Ok: md5.digest('hex') === info.md5,
  };
}

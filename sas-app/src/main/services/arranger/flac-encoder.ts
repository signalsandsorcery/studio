/**
 * S-877 (D-694 / D-698): a small lossless FLAC encoder for the `stempack/0` exporter (stempack-export.ts). The bundled
 * sas-audio-tool writes WAV only, and no FLAC library is in node_modules, so the app writes FLAC itself: it is our own
 * code (no third-party licence to carry), and only the subset a stem needs.
 *
 * What it writes (RFC 9639, the FLAC format):
 *   - `fLaC`, one STREAMINFO block (the last metadata block): block size 4096, the frame size range, the rate, the
 *     channel count, 24 bits per sample, the total frame count and the MD5 of the samples (patched in at `close`);
 *   - one frame per 4096 frames (the last one shorter), fixed block size, its number UTF-8 coded, CRC-8 header and
 *     CRC-16 footer;
 *   - per channel a CONSTANT, FIXED (orders 0 to 4, the cheapest) or VERBATIM subframe; a stereo frame is coded as
 *     left / right or left / side, whichever is smaller; residuals Rice coded with 5-bit parameters (method 1) and the
 *     cheapest partition order up to 8.
 * No LPC, no wasted bits, no escape partitions: the output is larger than `flac -8` makes, never different in samples.
 *
 * Samples come in as float in [-1, 1) (interleaved, chunk by chunk) and are stored as 24-bit integers
 * `round(x * 2^23)`, clamped to [-2^23, 2^23 - 1]; a decoder reads `s / 2^23` (stempack SPEC 10). Pure but for the one
 * file descriptor it writes.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';

export const FLAC_BITS_PER_SAMPLE = 24;
export const FLAC_BLOCK_SIZE = 4096;
const FULL_SCALE = 1 << (FLAC_BITS_PER_SAMPLE - 1); // 8388608
const MAX_PARTITION_ORDER = 8;
const MAX_RICE_PARAM = 30; // method 1: 5-bit parameters, 31 is the escape code

/** Float sample → the 24-bit integer FLAC stores (and whether it clipped). */
export function quantize24(x: number): number {
  const s = Math.round(x * FULL_SCALE);
  return s > FULL_SCALE - 1 ? FULL_SCALE - 1 : s < -FULL_SCALE ? -FULL_SCALE : s;
}

// ---------------------------------------------------------------------------------------------------------------
// CRCs
// ---------------------------------------------------------------------------------------------------------------

const CRC8_TABLE = new Uint8Array(256);
const CRC16_TABLE = new Uint16Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let b = 0; b < 8; b++) c = c & 0x80 ? ((c << 1) ^ 0x07) & 0xff : (c << 1) & 0xff;
  CRC8_TABLE[i] = c;
  let d = i << 8;
  for (let b = 0; b < 8; b++) d = d & 0x8000 ? ((d << 1) ^ 0x8005) & 0xffff : (d << 1) & 0xffff;
  CRC16_TABLE[i] = d;
}

export function crc8(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = 0;
  for (let i = start; i < end; i++) c = CRC8_TABLE[c ^ bytes[i]];
  return c;
}

export function crc16(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = 0;
  for (let i = start; i < end; i++) c = ((c << 8) & 0xffff) ^ CRC16_TABLE[(c >> 8) ^ bytes[i]];
  return c;
}

// ---------------------------------------------------------------------------------------------------------------
// Bits
// ---------------------------------------------------------------------------------------------------------------

class BitWriter {
  private buf = new Uint8Array(1 << 16);
  private pos = 0; // bytes complete
  private acc = 0; // pending bits (fewer than 8)
  private nacc = 0;

  private ensure(extra: number): void {
    if (this.pos + extra <= this.buf.length) return;
    let n = this.buf.length * 2;
    while (n < this.pos + extra) n *= 2;
    const next = new Uint8Array(n);
    next.set(this.buf.subarray(0, this.pos));
    this.buf = next;
  }

  /** `n` (0 to 32) low bits of a non-negative `v`, most significant first. */
  bits(v: number, n: number): void {
    if (n === 0) return;
    if (n > 24) {
      this.bits(Math.floor(v / 2 ** 24), n - 24);
      this.bits(v % 2 ** 24, 24);
      return;
    }
    this.ensure(5);
    this.acc = this.acc * 2 ** n + (v & ((1 << n) - 1 || 0xffffffff));
    this.nacc += n;
    while (this.nacc >= 8) {
      this.nacc -= 8;
      this.buf[this.pos++] = Math.floor(this.acc / 2 ** this.nacc) & 0xff;
      this.acc %= 2 ** this.nacc;
    }
  }

  /** A signed value in `n` bits, two's complement. */
  signed(v: number, n: number): void {
    this.bits(v < 0 ? v + 2 ** n : v, n);
  }

  /** `q` zeros then a one. */
  unary(q: number): void {
    while (q >= 24) {
      this.bits(0, 24);
      q -= 24;
    }
    this.bits(1, q + 1);
  }

  alignByte(): void {
    if (this.nacc > 0) this.bits(0, 8 - this.nacc);
  }

  get length(): number {
    return this.pos;
  }

  bytes(): Uint8Array {
    return this.buf.subarray(0, this.pos);
  }

  reset(): void {
    this.pos = 0;
    this.acc = 0;
    this.nacc = 0;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Subframes
// ---------------------------------------------------------------------------------------------------------------

const zigzag = (r: number): number => (r >= 0 ? 2 * r : -2 * r - 1);

/** The order-`order` fixed predictor's residual of `x` (from sample `order` on). */
function fixedResidual(x: Int32Array | Float64Array, order: number, out: Float64Array): void {
  const n = x.length;
  for (let i = order; i < n; i++) {
    let r: number;
    switch (order) {
      case 0: r = x[i]; break;
      case 1: r = x[i] - x[i - 1]; break;
      case 2: r = x[i] - 2 * x[i - 1] + x[i - 2]; break;
      case 3: r = x[i] - 3 * x[i - 1] + 3 * x[i - 2] - x[i - 3]; break;
      default: r = x[i] - 4 * x[i - 1] + 6 * x[i - 2] - 4 * x[i - 3] + x[i - 4]; break;
    }
    out[i - order] = r;
  }
}

/**
 * The cheapest Rice parameter for one partition of zigzagged residuals (each < 2^30), and its bits. The parameter is
 * searched around log2 of the mean, where the optimum lies.
 */
function riceFor(u: Uint32Array, from: number, to: number): { k: number; bits: number } {
  const count = to - from;
  if (count === 0) return { k: 0, bits: 0 };
  let sum = 0;
  for (let i = from; i < to; i++) sum += u[i];
  const mean = sum / count;
  const guess = mean > 1 ? Math.min(MAX_RICE_PARAM, Math.floor(Math.log2(mean))) : 0;
  let bestK = 0;
  let bestBits = Infinity;
  for (let k = Math.max(0, guess - 1); k <= Math.min(MAX_RICE_PARAM, guess + 1); k++) {
    let bits = count * (k + 1);
    for (let i = from; i < to; i++) bits += u[i] >>> k;
    if (bits < bestBits) {
      bestBits = bits;
      bestK = k;
    }
  }
  return { k: bestK, bits: bestBits };
}

interface ResidualPlan {
  partitionOrder: number;
  params: number[];
  bits: number;
}

function planResidual(u: Uint32Array, blockSize: number, predOrder: number): ResidualPlan {
  let best: ResidualPlan | null = null;
  for (let p = 0; p <= MAX_PARTITION_ORDER; p++) {
    const parts = 1 << p;
    if (blockSize % parts !== 0) break;
    const per = blockSize / parts;
    if (per <= predOrder) break;
    const params: number[] = [];
    let bits = 2 + 4; // coding method + partition order
    for (let j = 0; j < parts; j++) {
      const from = j === 0 ? 0 : j * per - predOrder;
      const to = (j + 1) * per - predOrder;
      const r = riceFor(u, from, to);
      params.push(r.k);
      bits += 5 + r.bits;
    }
    if (!best || bits < best.bits) best = { partitionOrder: p, params, bits };
  }
  return best as ResidualPlan;
}

type SubframePlan =
  | { kind: 'constant'; bits: number }
  | { kind: 'verbatim'; bits: number }
  | { kind: 'fixed'; order: number; u: Uint32Array; plan: ResidualPlan; bits: number };

/**
 * CONSTANT when every sample is equal; else the fixed order with the smallest residual (sum of |r|, as the reference
 * encoder picks a fixed order), Rice planned, unless VERBATIM is smaller.
 */
function planSubframe(x: Int32Array | Float64Array, bps: number): SubframePlan {
  const n = x.length;
  let constant = true;
  for (let i = 1; i < n && constant; i++) if (x[i] !== x[0]) constant = false;
  if (constant) return { kind: 'constant', bits: 8 + bps };
  const res = new Float64Array(n);
  let bestOrder = 0;
  let bestSum = Infinity;
  for (let order = 0; order <= 4 && order < n; order++) {
    fixedResidual(x, order, res);
    let sum = 0;
    for (let i = 0; i < n - order; i++) sum += Math.abs(res[i]);
    if (sum < bestSum) {
      bestSum = sum;
      bestOrder = order;
    }
  }
  fixedResidual(x, bestOrder, res);
  const u = new Uint32Array(n - bestOrder);
  for (let i = 0; i < u.length; i++) u[i] = zigzag(res[i]);
  const plan = planResidual(u, n, bestOrder);
  const bits = 8 + bestOrder * bps + plan.bits;
  const verbatim = 8 + n * bps;
  return bits < verbatim ? { kind: 'fixed', order: bestOrder, u, plan, bits } : { kind: 'verbatim', bits: verbatim };
}

function writeSubframe(w: BitWriter, x: Int32Array | Float64Array, bps: number, sf: SubframePlan): void {
  if (sf.kind === 'constant') {
    w.bits(0, 8); // pad 0, type 000000, no wasted bits
    w.signed(x[0], bps);
    return;
  }
  if (sf.kind === 'verbatim') {
    w.bits(0b00000010, 8);
    for (let i = 0; i < x.length; i++) w.signed(x[i], bps);
    return;
  }
  w.bits((0b001000 | sf.order) << 1, 8);
  for (let i = 0; i < sf.order; i++) w.signed(x[i], bps);
  w.bits(1, 2); // Rice, 5-bit parameters
  w.bits(sf.plan.partitionOrder, 4);
  const parts = 1 << sf.plan.partitionOrder;
  const per = x.length / parts;
  for (let j = 0; j < parts; j++) {
    const k = sf.plan.params[j];
    w.bits(k, 5);
    const from = j === 0 ? 0 : j * per - sf.order;
    const to = (j + 1) * per - sf.order;
    const mask = k === 0 ? 0 : 2 ** k - 1;
    for (let i = from; i < to; i++) {
      const v = sf.u[i];
      w.unary(v >>> k);
      if (k > 0) w.bits(v & mask, k);
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The stream
// ---------------------------------------------------------------------------------------------------------------

/** The STREAMINFO sample-rate code for the frame header (0 = read it from STREAMINFO). */
function rateCode(rate: number): number {
  const codes: Record<number, number> = { 88200: 1, 176400: 2, 192000: 3, 8000: 4, 16000: 5, 22050: 6, 24000: 7, 32000: 8, 44100: 9, 48000: 10, 96000: 11 };
  return codes[rate] ?? 0;
}

/** The frame number, UTF-8 coded (RFC 9639 9.1.5): up to 31 bits in 1 to 6 bytes. */
function utf8Number(w: BitWriter, n: number): void {
  if (n < 0x80) {
    w.bits(n, 8);
    return;
  }
  const nb = n < 0x800 ? 2 : n < 0x10000 ? 3 : n < 0x200000 ? 4 : n < 0x4000000 ? 5 : 6;
  const lead = (0xff << (8 - nb)) & 0xff;
  w.bits(lead | Math.floor(n / 2 ** (6 * (nb - 1))), 8);
  for (let i = nb - 2; i >= 0; i--) w.bits(0x80 | (Math.floor(n / 2 ** (6 * i)) & 0x3f), 8);
}

export interface FlacWriterOptions {
  sampleRate: number;
  channels: number;
  /** The stream's frame count, known up front (STREAMINFO's total samples). */
  totalFrames: number;
}

export interface FlacWriteReport {
  frames: number;
  bytes: number;
  /** Samples beyond [-1, 1 - 2^-23] that were clamped. */
  clippedSamples: number;
  md5: string;
}

/**
 * Writes one FLAC file, chunk by chunk. `write` takes interleaved float frames (any count); `close` pads with silence
 * up to `totalFrames` (a short input) and refuses more than that, then writes the last frame and the STREAMINFO.
 */
export class FlacFileWriter {
  private readonly fd: number;
  private readonly w = new BitWriter();
  private readonly pending: Int32Array[];
  private pendingFrames = 0;
  private written = 0;
  private frameNumber = 0;
  private bytes = 0;
  private minFrame = Infinity;
  private maxFrame = 0;
  private clipped = 0;
  private readonly md5 = crypto.createHash('md5');
  private closed = false;

  constructor(private readonly file: string, private readonly opts: FlacWriterOptions) {
    if (opts.channels < 1 || opts.channels > 8) throw new Error(`FLAC: ${opts.channels} channels`);
    if (!Number.isInteger(opts.totalFrames) || opts.totalFrames < 0) throw new Error(`FLAC: totalFrames ${opts.totalFrames}`);
    this.pending = Array.from({ length: opts.channels }, () => new Int32Array(FLAC_BLOCK_SIZE));
    this.fd = fs.openSync(file, 'wx');
    const head = Buffer.alloc(4 + 4 + 34);
    head.write('fLaC', 0, 'ascii');
    head[4] = 0x80; // last metadata block, type 0 (STREAMINFO)
    head.writeUIntBE(34, 5, 3);
    this.out(head);
  }

  private out(b: Uint8Array): void {
    let off = 0;
    while (off < b.length) off += fs.writeSync(this.fd, b, off, b.length - off);
    this.bytes += b.length;
  }

  write(interleaved: Float32Array | Float64Array): void {
    if (this.closed) throw new Error('FLAC: write after close');
    const ch = this.opts.channels;
    const frames = Math.floor(interleaved.length / ch);
    if (this.written + this.pendingFrames + frames > this.opts.totalFrames) {
      throw new Error(`FLAC: more than the ${this.opts.totalFrames} frames declared`);
    }
    for (let f = 0; f < frames; f++) {
      for (let c = 0; c < ch; c++) {
        const x = interleaved[f * ch + c];
        const s = quantize24(x);
        if (s !== Math.round(x * FULL_SCALE)) this.clipped++;
        this.pending[c][this.pendingFrames] = s;
      }
      this.pendingFrames++;
      if (this.pendingFrames === FLAC_BLOCK_SIZE) this.flush();
    }
  }

  private flush(): void {
    const n = this.pendingFrames;
    if (n === 0) return;
    const ch = this.opts.channels;
    const bps = FLAC_BITS_PER_SAMPLE;
    const block = this.pending.map((p) => p.subarray(0, n));
    // MD5 of the samples, interleaved, little-endian, 3 bytes each
    const raw = Buffer.alloc(n * ch * 3);
    for (let f = 0, o = 0; f < n; f++) for (let c = 0; c < ch; c++, o += 3) raw.writeIntLE(block[c][f], o, 3);
    this.md5.update(raw);

    // channel coding: independent, or left / side for stereo when smaller
    let assignment = ch - 1;
    let plans: SubframePlan[];
    let signals: Array<Int32Array | Float64Array> = block;
    const bpsOf: number[] = new Array(ch).fill(bps);
    const indep = block.map((x) => planSubframe(x, bps));
    plans = indep;
    if (ch === 2) {
      const side = new Float64Array(n);
      for (let i = 0; i < n; i++) side[i] = block[0][i] - block[1][i];
      const sidePlan = planSubframe(side, bps + 1);
      if (indep[0].bits + sidePlan.bits < indep[0].bits + indep[1].bits) {
        assignment = 0b1000; // left / side
        plans = [indep[0], sidePlan];
        signals = [block[0], side];
        bpsOf[1] = bps + 1;
      }
    }

    const w = this.w;
    w.reset();
    w.bits(0xfff8, 16); // sync + reserved + fixed block size
    const fullBlock = n === FLAC_BLOCK_SIZE;
    w.bits(fullBlock ? 0b1100 : 0b0111, 4); // 4096, or 16-bit (n - 1) after the number
    w.bits(rateCode(this.opts.sampleRate), 4);
    w.bits(assignment, 4);
    w.bits(0b110, 3); // 24 bits per sample
    w.bits(0, 1);
    utf8Number(w, this.frameNumber);
    if (!fullBlock) w.bits(n - 1, 16);
    const head = w.bytes();
    w.bits(crc8(head), 8);
    for (let c = 0; c < ch; c++) writeSubframe(w, signals[c], bpsOf[c], plans[c]);
    w.alignByte();
    const frame = w.bytes();
    w.bits(crc16(frame), 16);
    const all = w.bytes();
    this.out(all);
    this.minFrame = Math.min(this.minFrame, all.length);
    this.maxFrame = Math.max(this.maxFrame, all.length);
    this.frameNumber++;
    this.written += n;
    this.pendingFrames = 0;
  }

  close(): FlacWriteReport {
    if (this.closed) throw new Error('FLAC: closed twice');
    try {
      // a short input is padded with silence up to the declared length
      const ch = this.opts.channels;
      while (this.written + this.pendingFrames < this.opts.totalFrames) {
        const room = Math.min(FLAC_BLOCK_SIZE - this.pendingFrames, this.opts.totalFrames - this.written - this.pendingFrames);
        this.write(new Float32Array(room * ch));
      }
      this.flush();
      const md5 = this.md5.digest();
      const info = Buffer.alloc(34);
      info.writeUInt16BE(FLAC_BLOCK_SIZE, 0);
      info.writeUInt16BE(FLAC_BLOCK_SIZE, 2);
      info.writeUIntBE(this.frameNumber > 0 ? this.minFrame : 0, 4, 3);
      info.writeUIntBE(this.maxFrame, 7, 3);
      // 20 bits rate, 3 bits channels - 1, 5 bits bps - 1, then 36 bits total samples (4 here, 32 below)
      const total = this.opts.totalFrames;
      const hi = this.opts.sampleRate * 2 ** 12 + (ch - 1) * 2 ** 9 + (FLAC_BITS_PER_SAMPLE - 1) * 2 ** 4 + Math.floor(total / 2 ** 32);
      info.writeUInt32BE(hi, 10);
      info.writeUInt32BE(total % 2 ** 32, 14);
      md5.copy(info, 18);
      fs.writeSync(this.fd, info, 0, 34, 8);
      return { frames: this.written, bytes: this.bytes, clippedSamples: this.clipped, md5: md5.toString('hex') };
    } finally {
      this.closed = true;
      fs.closeSync(this.fd);
    }
  }

  /** Close without finishing (an error path): the caller removes the file. */
  abandon(): void {
    if (this.closed) return;
    this.closed = true;
    fs.closeSync(this.fd);
  }

  get path(): string {
    return this.file;
  }
}

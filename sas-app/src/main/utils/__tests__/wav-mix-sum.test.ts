/**
 * Unit tests for `mixWavs` `mode: 'sum'` (added for equal-power transition
 * mixing). The legacy `average` mode is covered by `wav-mix.test.ts`; these
 * tests verify:
 *   - sum mode SUMS rather than averages,
 *   - peak-scales to full-scale ONLY when the sum would clip (preserving the
 *     relative balance between lanes),
 *   - the default mode is unchanged (still averages), so existing callers and
 *     processor-free plans are byte-identical.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { mixWavs } from '../wav-mix';

let tmpDir: string;
beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wav-mix-sum-'));
});
afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function writeWav16(filePath: string, samples: number[]): void {
  const channels = 1;
  const bytesPerSample = 2;
  const dataBytes = samples.length * bytesPerSample;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(44100, 24);
  buf.writeUInt32LE(44100 * channels * bytesPerSample, 28);
  buf.writeUInt16LE(channels * bytesPerSample, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < samples.length; i++) buf.writeInt16LE(samples[i], 44 + i * 2);
  fs.writeFileSync(filePath, buf);
}

function readWav16(filePath: string): number[] {
  const buf = fs.readFileSync(filePath);
  // data starts at 44 for our canonical 16-byte-fmt writer.
  const out: number[] = [];
  for (let off = 44; off + 2 <= buf.length; off += 2) out.push(buf.readInt16LE(off));
  return out;
}

describe("mixWavs mode: 'sum'", () => {
  it('sums samples instead of averaging when no clipping occurs', async () => {
    const a = path.join(tmpDir, 'a.wav');
    const b = path.join(tmpDir, 'b.wav');
    const out = path.join(tmpDir, 'sum.wav');
    writeWav16(a, [10000, 10000, 10000]);
    writeWav16(b, [5000, 5000, 5000]);

    await mixWavs([a, b], out, { mode: 'sum' });

    // Sum = 15000 (average would be 7500).
    expect(readWav16(out)).toEqual([15000, 15000, 15000]);
  });

  it('peak-scales the whole mix to full-scale when the sum would clip', async () => {
    const a = path.join(tmpDir, 'a2.wav');
    const b = path.join(tmpDir, 'b2.wav');
    const out = path.join(tmpDir, 'sum2.wav');
    // 20000 + 20000 = 40000 > 32767 → scale = 32767/40000.
    writeWav16(a, [20000, 20000]);
    writeWav16(b, [20000, 20000]);

    await mixWavs([a, b], out, { mode: 'sum' });

    const samples = readWav16(out);
    // Peak lands exactly at full-scale (no hard clip past it).
    for (const s of samples) expect(s).toBe(32767);
  });

  it('preserves the relative balance between lanes when peak-scaling', async () => {
    const a = path.join(tmpDir, 'a3.wav');
    const b = path.join(tmpDir, 'b3.wav');
    const out = path.join(tmpDir, 'sum3.wav');
    // Frame 0 sum = 30000+10000 = 40000 (clips → scale 32767/40000 = 0.819175).
    // Frame 1 sum = 10000+0 = 10000 → 10000*0.819175 ≈ 8192.
    writeWav16(a, [30000, 10000]);
    writeWav16(b, [10000, 0]);

    await mixWavs([a, b], out, { mode: 'sum' });

    const samples = readWav16(out);
    expect(samples[0]).toBe(32767); // 40000 * 0.819175
    expect(samples[1]).toBe(Math.round(10000 * (32767 / 40000))); // ≈ 8192 — same scale factor
  });

  it('scales symmetric negative peaks without hard-clipping past sampleMin', async () => {
    const a = path.join(tmpDir, 'a4.wav');
    const b = path.join(tmpDir, 'b4.wav');
    const out = path.join(tmpDir, 'sum4.wav');
    writeWav16(a, [-20000]);
    writeWav16(b, [-20000]); // sum -40000, |peak| 40000 → scale 32767/40000

    await mixWavs([a, b], out, { mode: 'sum' });

    const samples = readWav16(out);
    expect(samples[0]).toBe(Math.round(-40000 * (32767 / 40000))); // -32767, within [-32768, 32767]
    expect(samples[0]).toBeGreaterThanOrEqual(-32768);
  });

  it("default mode still averages (legacy / byte-identical for processor-free plans)", async () => {
    const a = path.join(tmpDir, 'a5.wav');
    const b = path.join(tmpDir, 'b5.wav');
    const outDefault = path.join(tmpDir, 'avg-default.wav');
    const outExplicit = path.join(tmpDir, 'avg-explicit.wav');
    writeWav16(a, [10000, 8000]);
    writeWav16(b, [5000, 4000]);

    await mixWavs([a, b], outDefault); // no opts → average
    await mixWavs([a, b], outExplicit, { mode: 'average' });

    expect(readWav16(outDefault)).toEqual([7500, 6000]); // mean
    // Default and explicit-average produce identical bytes.
    expect(fs.readFileSync(outDefault)).toEqual(fs.readFileSync(outExplicit));
  });
});

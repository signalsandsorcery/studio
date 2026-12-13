/** @jest-environment node */
import { validateFinalizedCaptureWav as parse, CaptureWavError } from '../core-recording-wav';
function header(format = 1, bits = 16, channels = 1, frames = 3n, rf64 = false): { bytes: Buffer; size: bigint; pad: number } {
  const align = channels * bits / 8; const data = frames * BigInt(align); const size = 80n + data + (data & 1n);
  const b = Buffer.alloc(80); b.write(rf64 ? 'RF64' : 'RIFF'); b.writeUInt32LE(rf64 ? 0xffffffff : Number(size - 8n), 4); b.write('WAVE', 8);
  b.write(rf64 ? 'ds64' : 'JUNK', 12); b.writeUInt32LE(28, 16); b.writeBigUInt64LE(size - 8n, 20); b.writeBigUInt64LE(data, 28); b.writeBigUInt64LE(frames, 36);
  b.write('fmt ', 48); b.writeUInt32LE(16, 52); b.writeUInt16LE(format, 56); b.writeUInt16LE(channels, 58); b.writeUInt32LE(44100, 60);
  b.writeUInt32LE(44100 * align, 64); b.writeUInt16LE(align, 68); b.writeUInt16LE(bits, 70); b.write('data', 72); b.writeUInt32LE(rf64 ? 0xffffffff : Number(data), 76);
  return { bytes: b, size, pad: 0 };
}
it.each([[1,16,'pcm16'],[1,24,'pcm24'],[3,32,'float32']] as const)('validates actual mono/stereo encoding %s/%s', (format,bits,encoding) => {
  for (const channels of [1,2]) for (const rf64 of [false,true]) {
    const h = header(format,bits,channels,3n,rf64);
    expect(parse(h.bytes,h.size,h.pad)).toMatchObject({ encoding,channels,sampleRate:44100,frames:3,durationMs:3*1000/44100 });
  }
});
it('validates RF64 big counts without huge allocation', () => {
  const h = header(3,32,2,0x100000000n,true);
  expect(parse(h.bytes,h.size)).toMatchObject({ container:'RF64',frames:0x100000000,dataBytes:0x800000000 });
});
it('requires exact finalized size and odd pad, never clamps truncated/preallocated payload', () => {
  const h = header(1,24,1,3n);
  expect(() => parse(h.bytes,h.size)).toThrow(CaptureWavError);
  expect(() => parse(h.bytes,h.size,1)).toThrow(CaptureWavError);
  expect(() => parse(h.bytes,h.size-1n,0)).toThrow(CaptureWavError);
  expect(() => parse(h.bytes,h.size+4096n,0)).toThrow(CaptureWavError);
  expect(parse(h.bytes,h.size,0).frames).toBe(3);
});
it.each([0,8,12,16,48,52,56,58,60,64,68,70,72,76])('rejects corrupt capture header field at %s', offset => {
  const h = header(); h.bytes.fill(0,offset,offset+2);
  expect(() => parse(h.bytes,h.size,0)).toThrow(CaptureWavError);
});
it.each([4,20,28,36,44,76])('rejects inconsistent RF64 field at %s', offset => {
  const h = header(1,16,1,3n,true); h.bytes[offset] ^= 1;
  expect(() => parse(h.bytes,h.size)).toThrow(CaptureWavError);
});
it('rejects high-bit magic aliases and unsafe count conversions', () => {
  const h = header(); h.bytes[0] |= 128; expect(() => parse(h.bytes,h.size)).toThrow(CaptureWavError);
  const huge = header(3,32,2,BigInt(Number.MAX_SAFE_INTEGER),true);
  expect(() => parse(huge.bytes,huge.size)).toThrow(CaptureWavError);
});
it('accepts empty finalized payload without inventing duration or timing', () => {
  const h = header(1,16,1,0n); expect(parse(h.bytes,h.size)).toMatchObject({frames:0,durationMs:0});
  expect(parse(h.bytes,h.size)).not.toHaveProperty('chunkIndex'); expect(parse(h.bytes,h.size)).not.toHaveProperty('timing');
});

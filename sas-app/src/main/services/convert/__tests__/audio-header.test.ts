/**
 * @jest-environment node
 *
 * S-615: a cloned file's duration from its header alone (stage A's "clip longer than its file" check): WAV with
 * leading chunks, AIFF/AIFF-C, and null for anything it cannot read for certain.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { audioFileHeader, audioFileSeconds, audioHeaderOf, audioSecondsOfHeader } from '../audio-header';

function wav(frames: number, rate: number, channels: number, bits: number, junk = 0): Buffer {
  const align = (channels * bits) / 8;
  const chunks: Buffer[] = [];
  if (junk > 0) chunks.push(Buffer.concat([Buffer.from('JUNK'), u32le(junk), Buffer.alloc(junk + (junk & 1))]));
  const fmt = Buffer.alloc(16);
  fmt.writeUInt16LE(1, 0);
  fmt.writeUInt16LE(channels, 2);
  fmt.writeUInt32LE(rate, 4);
  fmt.writeUInt32LE(rate * align, 8);
  fmt.writeUInt16LE(align, 12);
  fmt.writeUInt16LE(bits, 14);
  chunks.push(Buffer.concat([Buffer.from('fmt '), u32le(16), fmt]));
  chunks.push(Buffer.concat([Buffer.from('data'), u32le(frames * align), Buffer.alloc(frames * align)]));
  const body = Buffer.concat(chunks);
  return Buffer.concat([Buffer.from('RIFF'), u32le(4 + body.length), Buffer.from('WAVE'), body]);
}
function u32le(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n, 0);
  return b;
}
/** 44100 as an 80-bit extended, big endian (the AIFF COMM sampleRate). */
const RATE_44100 = Buffer.from([0x40, 0x0e, 0xac, 0x44, 0, 0, 0, 0, 0, 0]);
function aiff(frames: number, kind: 'AIFF' | 'AIFC' = 'AIFF'): Buffer {
  const comm = Buffer.alloc(18);
  comm.writeUInt16BE(2, 0);
  comm.writeUInt32BE(frames, 2);
  comm.writeUInt16BE(16, 6);
  RATE_44100.copy(comm, 8);
  const c = Buffer.concat([Buffer.from('COMM'), Buffer.from([0, 0, 0, 18]), comm]);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(4 + c.length, 0);
  return Buffer.concat([Buffer.from('FORM'), size, Buffer.from(kind), c]);
}

describe('audioSecondsOfHeader', () => {
  it('reads WAV frames / rate from fmt + data, past leading chunks', () => {
    expect(audioSecondsOfHeader(wav(96000, 48000, 2, 16))).toBe(2);
    expect(audioSecondsOfHeader(wav(44100, 44100, 1, 24, 37))).toBe(1);
  });
  it('reads AIFF and AIFF-C COMM frames at the 80-bit rate', () => {
    expect(audioSecondsOfHeader(aiff(88200))).toBe(2);
    expect(audioSecondsOfHeader(aiff(22050, 'AIFC'))).toBe(0.5);
  });
  it('null for anything else or a header without what it needs', () => {
    expect(audioSecondsOfHeader(Buffer.from('ID3 not a wav at all'))).toBeNull();
    expect(audioSecondsOfHeader(Buffer.alloc(4))).toBeNull();
    const noFmt = wav(10, 48000, 2, 16).subarray(0, 12);
    expect(audioSecondsOfHeader(noFmt)).toBeNull();
  });
  it('audioFileSeconds reads a file, and is null for a missing one', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's615-hdr-'));
    try {
      const f = path.join(dir, 'a.wav');
      fs.writeFileSync(f, wav(4800, 48000, 2, 16));
      expect(audioFileSeconds(f)).toBe(0.1);
      expect(audioFileSeconds(path.join(dir, 'none.wav'))).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it('S-615 r3 NIT: a data size past the end of the file counts only the frames that are there', () => {
    const full = wav(48000, 48000, 1, 16);
    const cut = full.subarray(0, full.length - 2 * 24000); // half the frames missing; the header still says 48000
    expect(audioHeaderOf(cut)).toEqual({ rate: 48000, frames: 48000 }); // the header alone cannot tell
    expect(audioHeaderOf(cut, cut.length)).toEqual({ rate: 48000, frames: 24000 });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's620-hdr-'));
    try {
      const f = path.join(dir, 'cut.wav');
      fs.writeFileSync(f, cut);
      expect(audioFileHeader(f)).toEqual({ rate: 48000, frames: 24000 });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

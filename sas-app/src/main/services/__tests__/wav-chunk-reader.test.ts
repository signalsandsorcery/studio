/**
 * Tests for the dependency-free RIFF/WAVE chunk reader. Buffers are built
 * by hand so we exercise the exact byte offsets the parser reads, including
 * truncated and malformed inputs (which must resolve to "nothing found", not
 * throw).
 */

import { describe, it, expect } from '@jest/globals';
import { readWavChunks } from '../wav-chunk-reader';

// ── byte-buffer builders ────────────────────────────────────────────────────
function chunk(id: string, data: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.write(id, 0, 'latin1');
  header.writeUInt32LE(data.length, 4);
  const pad = data.length % 2 === 1 ? Buffer.from([0]) : Buffer.alloc(0);
  return Buffer.concat([header, data, pad]);
}
function riff(...chunks: Buffer[]): Buffer {
  const body = Buffer.concat([Buffer.from('WAVE', 'latin1'), ...chunks]);
  const header = Buffer.alloc(8);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(body.length, 4);
  return Buffer.concat([header, body]);
}
function fmtData(sampleRate: number): Buffer {
  const b = Buffer.alloc(16);
  b.writeUInt16LE(1, 0); // PCM
  b.writeUInt16LE(2, 2); // channels
  b.writeUInt32LE(sampleRate, 4);
  return b;
}
function smplData(midiUnityNote: number, loops: Array<{ start: number; end: number }> = []): Buffer {
  const head = Buffer.alloc(36);
  head.writeUInt32LE(midiUnityNote, 12);
  head.writeUInt32LE(loops.length, 28);
  const loopBufs = loops.map((l) => {
    const b = Buffer.alloc(24);
    b.writeUInt32LE(l.start, 8);
    b.writeUInt32LE(l.end, 12);
    return b;
  });
  return Buffer.concat([head, ...loopBufs]);
}
function instData(unshifted: number, low = 0, high = 127): Buffer {
  const b = Buffer.alloc(8);
  b.writeUInt8(unshifted, 0);
  b.writeUInt8(low, 3);
  b.writeUInt8(high, 4);
  return b;
}
function acidData(oneShot: boolean, rootNote: number): Buffer {
  const b = Buffer.alloc(24);
  b.writeUInt32LE(oneShot ? 0x01 : 0x00, 0);
  b.writeUInt16LE(rootNote, 4);
  return b;
}

describe('readWavChunks', () => {
  it('reads the smpl MIDIUnityNote', () => {
    const buf = riff(chunk('fmt ', fmtData(44100)), chunk('smpl', smplData(60)), chunk('data', Buffer.alloc(4)));
    const out = readWavChunks(buf);
    expect(out.smpl?.midiUnityNote).toBe(60);
    expect(out.sampleRate).toBe(44100);
  });

  it('reads smpl loop points (sample frames)', () => {
    const buf = riff(chunk('smpl', smplData(57, [{ start: 1000, end: 2000 }])));
    const out = readWavChunks(buf);
    expect(out.smpl?.loops).toEqual([{ start: 1000, end: 2000 }]);
  });

  it('reads the inst UnshiftedNote + key range', () => {
    const buf = riff(chunk('inst', instData(48, 36, 72)), chunk('data', Buffer.alloc(2)));
    const out = readWavChunks(buf);
    expect(out.inst).toEqual({ unshiftedNote: 48, lowNote: 36, highNote: 72 });
  });

  it('reads the acid one-shot flag + root note', () => {
    const oneShot = readWavChunks(riff(chunk('acid', acidData(true, 0))));
    expect(oneShot.acid?.oneShot).toBe(true);
    const pitched = readWavChunks(riff(chunk('acid', acidData(false, 62))));
    expect(pitched.acid).toEqual({ oneShot: false, rootNote: 62 });
  });

  it('handles all three chunks present, in any order', () => {
    const buf = riff(
      chunk('acid', acidData(false, 64)),
      chunk('fmt ', fmtData(48000)),
      chunk('smpl', smplData(60)),
      chunk('inst', instData(62)),
    );
    const out = readWavChunks(buf);
    expect(out.smpl?.midiUnityNote).toBe(60);
    expect(out.inst?.unshiftedNote).toBe(62);
    expect(out.acid?.rootNote).toBe(64);
    expect(out.sampleRate).toBe(48000);
  });

  it('handles odd-length chunks (RIFF even-padding)', () => {
    // A 3-byte junk chunk before smpl forces the padded-advance path.
    const buf = riff(chunk('junk', Buffer.from([1, 2, 3])), chunk('smpl', smplData(55)));
    expect(readWavChunks(buf).smpl?.midiUnityNote).toBe(55);
  });

  it('returns {} for a non-WAV buffer', () => {
    expect(readWavChunks(Buffer.from('not a wav file at all'))).toEqual({});
    expect(readWavChunks(Buffer.alloc(4))).toEqual({});
  });

  it('does not throw on a truncated smpl chunk', () => {
    // Declare a smpl chunk but cut the buffer short.
    const full = riff(chunk('smpl', smplData(60)));
    const truncated = full.subarray(0, full.length - 20);
    expect(() => readWavChunks(truncated)).not.toThrow();
  });

  it('ignores a smpl note out of MIDI range', () => {
    const buf = riff(chunk('smpl', smplData(200)));
    expect(buf && readWavChunks(buf).smpl).toBeUndefined();
  });
});

import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { concatenateWavs } from '../wav-concat';

/**
 * Build a minimal valid PCM WAV buffer with the given parameters and PCM body.
 * Format: 16-bit PCM, mono, 44.1kHz unless overridden.
 */
function buildWav(opts: {
  pcm: Buffer;
  numChannels?: number;
  sampleRate?: number;
  bitsPerSample?: number;
}): Buffer {
  const numChannels = opts.numChannels ?? 1;
  const sampleRate = opts.sampleRate ?? 44100;
  const bitsPerSample = opts.bitsPerSample ?? 16;
  const blockAlign = (numChannels * bitsPerSample) / 8;
  const byteRate = sampleRate * blockAlign;

  const fmtSize = 16;
  const dataSize = opts.pcm.length;
  const riffSize = 4 + (8 + fmtSize) + (8 + dataSize);

  const buf = Buffer.alloc(8 + riffSize);
  let off = 0;
  buf.write('RIFF', off, 'ascii'); off += 4;
  buf.writeUInt32LE(riffSize, off); off += 4;
  buf.write('WAVE', off, 'ascii'); off += 4;
  // fmt chunk
  buf.write('fmt ', off, 'ascii'); off += 4;
  buf.writeUInt32LE(fmtSize, off); off += 4;
  buf.writeUInt16LE(1, off); off += 2; // PCM
  buf.writeUInt16LE(numChannels, off); off += 2;
  buf.writeUInt32LE(sampleRate, off); off += 4;
  buf.writeUInt32LE(byteRate, off); off += 4;
  buf.writeUInt16LE(blockAlign, off); off += 2;
  buf.writeUInt16LE(bitsPerSample, off); off += 2;
  // data chunk
  buf.write('data', off, 'ascii'); off += 4;
  buf.writeUInt32LE(dataSize, off); off += 4;
  opts.pcm.copy(buf, off);
  return buf;
}

interface ParsedWav {
  numChannels: number;
  sampleRate: number;
  bitsPerSample: number;
  pcm: Buffer;
}

/** Parse the test outputs back into a comparable structure. */
function parseWav(buf: Buffer): ParsedWav {
  expect(buf.toString('ascii', 0, 4)).toBe('RIFF');
  expect(buf.toString('ascii', 8, 12)).toBe('WAVE');

  let off = 12;
  let numChannels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let pcm = Buffer.alloc(0);

  while (off + 8 <= buf.length) {
    const tag = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    if (tag === 'fmt ') {
      numChannels = buf.readUInt16LE(off + 8 + 2);
      sampleRate = buf.readUInt32LE(off + 8 + 4);
      bitsPerSample = buf.readUInt16LE(off + 8 + 14);
    } else if (tag === 'data') {
      pcm = Buffer.from(buf.subarray(off + 8, off + 8 + size));
      break;
    }
    off += 8 + size + (size % 2);
  }
  return { numChannels, sampleRate, bitsPerSample, pcm };
}

describe('concatenateWavs', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wav-concat-test-'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('concatenates two clips with repeatCount=1 each in order', async () => {
    const clipA = path.join(tmpDir, 'a.wav');
    const clipB = path.join(tmpDir, 'b.wav');
    const out = path.join(tmpDir, 'out.wav');

    const pcmA = Buffer.from([0x01, 0x00, 0x02, 0x00, 0x03, 0x00, 0x04, 0x00]);
    const pcmB = Buffer.from([0xaa, 0x00, 0xbb, 0x00, 0xcc, 0x00, 0xdd, 0x00]);

    await fs.writeFile(clipA, buildWav({ pcm: pcmA }));
    await fs.writeFile(clipB, buildWav({ pcm: pcmB }));

    await concatenateWavs(
      [
        { filePath: clipA, repeatCount: 1 },
        { filePath: clipB, repeatCount: 1 },
      ],
      out,
    );

    const parsed = parseWav(await fs.readFile(out));
    expect(parsed.numChannels).toBe(1);
    expect(parsed.sampleRate).toBe(44100);
    expect(parsed.bitsPerSample).toBe(16);
    expect(parsed.pcm).toEqual(Buffer.concat([pcmA, pcmB]));
  });

  it('respects repeatCount: scene-a x2 then scene-b x1', async () => {
    const clipA = path.join(tmpDir, 'a.wav');
    const clipB = path.join(tmpDir, 'b.wav');
    const out = path.join(tmpDir, 'out.wav');

    const pcmA = Buffer.from([0x10, 0x00, 0x20, 0x00]);
    const pcmB = Buffer.from([0x99, 0x00, 0x88, 0x00]);

    await fs.writeFile(clipA, buildWav({ pcm: pcmA }));
    await fs.writeFile(clipB, buildWav({ pcm: pcmB }));

    await concatenateWavs(
      [
        { filePath: clipA, repeatCount: 2 },
        { filePath: clipB, repeatCount: 1 },
      ],
      out,
    );

    const parsed = parseWav(await fs.readFile(out));
    expect(parsed.pcm).toEqual(Buffer.concat([pcmA, pcmA, pcmB]));
  });

  it('writes a valid RIFF header whose size matches the actual file length', async () => {
    const clipA = path.join(tmpDir, 'a.wav');
    const out = path.join(tmpDir, 'out.wav');
    const pcmA = Buffer.alloc(64, 0x42);

    await fs.writeFile(clipA, buildWav({ pcm: pcmA }));
    await concatenateWavs([{ filePath: clipA, repeatCount: 4 }], out);

    const buf = await fs.readFile(out);
    const declaredRiffSize = buf.readUInt32LE(4);
    // RIFF size = file length - 8 (the "RIFF" tag and the size field itself)
    expect(declaredRiffSize).toBe(buf.length - 8);

    const parsed = parseWav(buf);
    expect(parsed.pcm.length).toBe(pcmA.length * 4);
  });

  it('clamps repeatCount values < 1 to 1', async () => {
    const clipA = path.join(tmpDir, 'a.wav');
    const out = path.join(tmpDir, 'out.wav');
    const pcmA = Buffer.from([0x01, 0x00, 0x02, 0x00]);

    await fs.writeFile(clipA, buildWav({ pcm: pcmA }));
    await concatenateWavs([{ filePath: clipA, repeatCount: 0 }], out);

    const parsed = parseWav(await fs.readFile(out));
    expect(parsed.pcm).toEqual(pcmA);
  });

  it('throws when input formats mismatch', async () => {
    const clipA = path.join(tmpDir, 'a.wav');
    const clipB = path.join(tmpDir, 'b.wav');
    const out = path.join(tmpDir, 'out.wav');

    await fs.writeFile(
      clipA,
      buildWav({ pcm: Buffer.from([0x00, 0x00, 0x01, 0x00]), sampleRate: 44100 }),
    );
    await fs.writeFile(
      clipB,
      buildWav({ pcm: Buffer.from([0x00, 0x00, 0x01, 0x00]), sampleRate: 48000 }),
    );

    await expect(
      concatenateWavs(
        [
          { filePath: clipA, repeatCount: 1 },
          { filePath: clipB, repeatCount: 1 },
        ],
        out,
      ),
    ).rejects.toThrow(/format mismatch/);
  });

  it('throws on empty clips array', async () => {
    const out = path.join(tmpDir, 'out.wav');
    await expect(concatenateWavs([], out)).rejects.toThrow(/empty/);
  });

  it('handles a single clip with multiple repeats', async () => {
    const clipA = path.join(tmpDir, 'a.wav');
    const out = path.join(tmpDir, 'out.wav');
    const pcmA = Buffer.from([0xde, 0xad, 0xbe, 0xef]);

    await fs.writeFile(clipA, buildWav({ pcm: pcmA }));
    await concatenateWavs([{ filePath: clipA, repeatCount: 3 }], out);

    const parsed = parseWav(await fs.readFile(out));
    expect(parsed.pcm).toEqual(Buffer.concat([pcmA, pcmA, pcmA]));
  });

  it('accepts WAVE_FORMAT_EXTENSIBLE mixed with vanilla PCM when PCM bytes are compatible', async () => {
    // Regression: transition renders failed with "WAV format mismatch at
    // clip 2 (silence-4beat.wav)" because the legacy engine stems use vanilla
    // 16-byte fmt chunks (audioFormat=0x0001) while sas_processor chops
    // (via Python soundfile) write WAVE_FORMAT_EXTENSIBLE 40-byte fmt
    // chunks (audioFormat=0xFFFE) for 24-bit PCM. The PCM bytes are
    // identical, so concat must accept the mix instead of bytewise-rejecting.
    const vanilla = path.join(tmpDir, 'vanilla.wav');
    const extensible = path.join(tmpDir, 'extensible.wav');
    const out = path.join(tmpDir, 'out.wav');

    // Vanilla PCM stereo 24-bit @ 44100, 1 frame of zeros (3 bytes/sample × 2ch)
    const pcm = Buffer.alloc(6, 0);
    await fs.writeFile(vanilla, buildWav({
      pcm,
      numChannels: 2,
      sampleRate: 44100,
      bitsPerSample: 24,
    }));
    await fs.writeFile(extensible, buildExtensibleWav({
      pcm,
      numChannels: 2,
      sampleRate: 44100,
      bitsPerSample: 24,
    }));

    // Order matches the production failure: chop first (becomes reference),
    // silence (vanilla) second.
    await concatenateWavs(
      [
        { filePath: extensible, repeatCount: 1 },
        { filePath: vanilla, repeatCount: 1 },
      ],
      out,
    );

    // Output should contain both PCM payloads concatenated.
    const parsed = parseWav(await fs.readFile(out));
    expect(parsed.pcm).toEqual(Buffer.concat([pcm, pcm]));
    expect(parsed.numChannels).toBe(2);
    expect(parsed.sampleRate).toBe(44100);
    expect(parsed.bitsPerSample).toBe(24);
  });

  it('still rejects channel-count or sample-rate or bit-depth differences', async () => {
    // Belt-and-suspenders: the EXTENSIBLE fix mustn't allow ACTUAL
    // PCM-layout mismatches through.
    const a = path.join(tmpDir, 'a.wav');
    const b = path.join(tmpDir, 'b.wav');
    const out = path.join(tmpDir, 'out.wav');

    // Same fmt encoding (vanilla) but different channels — must reject.
    await fs.writeFile(a, buildWav({ pcm: Buffer.alloc(2, 0), numChannels: 1, bitsPerSample: 16 }));
    await fs.writeFile(b, buildWav({ pcm: Buffer.alloc(4, 0), numChannels: 2, bitsPerSample: 16 }));

    await expect(
      concatenateWavs(
        [
          { filePath: a, repeatCount: 1 },
          { filePath: b, repeatCount: 1 },
        ],
        out,
      ),
    ).rejects.toThrow(/format mismatch/);
  });
});

/**
 * Build a WAV with WAVE_FORMAT_EXTENSIBLE (audioFormat=0xFFFE) — the form
 * Python's `soundfile` writes by default for 24-bit PCM. fmt chunk is 40
 * bytes (16 standard + 24 extension: cbSize, validBits, channelMask, GUID).
 */
function buildExtensibleWav(opts: {
  pcm: Buffer;
  numChannels: number;
  sampleRate: number;
  bitsPerSample: number;
}): Buffer {
  const { pcm, numChannels, sampleRate, bitsPerSample } = opts;
  const blockAlign = (numChannels * bitsPerSample) / 8;
  const byteRate = sampleRate * blockAlign;

  // KSDATAFORMAT_SUBTYPE_PCM GUID: 00000001-0000-0010-8000-00AA00389B71
  const PCM_SUBTYPE_GUID = Buffer.from([
    0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10, 0x00,
    0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71,
  ]);

  const fmtSize = 40;        // 16 PCM core + 2 cbSize + 22 extension
  const dataSize = pcm.length;
  const riffSize = 4 + (8 + fmtSize) + (8 + dataSize);

  const buf = Buffer.alloc(8 + riffSize);
  let off = 0;
  buf.write('RIFF', off, 'ascii'); off += 4;
  buf.writeUInt32LE(riffSize, off); off += 4;
  buf.write('WAVE', off, 'ascii'); off += 4;
  buf.write('fmt ', off, 'ascii'); off += 4;
  buf.writeUInt32LE(fmtSize, off); off += 4;
  buf.writeUInt16LE(0xfffe, off); off += 2;     // WAVE_FORMAT_EXTENSIBLE
  buf.writeUInt16LE(numChannels, off); off += 2;
  buf.writeUInt32LE(sampleRate, off); off += 4;
  buf.writeUInt32LE(byteRate, off); off += 4;
  buf.writeUInt16LE(blockAlign, off); off += 2;
  buf.writeUInt16LE(bitsPerSample, off); off += 2;
  buf.writeUInt16LE(22, off); off += 2;          // cbSize
  buf.writeUInt16LE(bitsPerSample, off); off += 2; // valid bits per sample
  buf.writeUInt32LE(0x3, off); off += 4;         // dwChannelMask (FL+FR for stereo)
  PCM_SUBTYPE_GUID.copy(buf, off); off += 16;
  buf.write('data', off, 'ascii'); off += 4;
  buf.writeUInt32LE(dataSize, off); off += 4;
  pcm.copy(buf, off);
  return buf;
}

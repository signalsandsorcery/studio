/**
 * Synthetic WAV builder for sample-pipeline tests.
 *
 * NOTE: this is a shared fixture, not a test suite — jest `testMatch` only
 * picks up `*.test.ts`, so this file is never run on its own.
 *
 * Builds a PCM WAV from a list of segments (sine tone or silence) so tests can
 * exercise trailing-silence detection / whole-bar snapping without committing
 * binary fixtures.
 */

export interface WavSegment {
  durationSec: number;
  /** Peak amplitude 0..1 (0 = silence). */
  amp: number;
  /** Sine frequency in Hz (ignored when amp === 0). */
  freq?: number;
}

export interface MakeWavOptions {
  sampleRate?: number;
  channels?: number;
  bits?: 16 | 24;
  segments: WavSegment[];
}

export function makeWavBuffer(opts: MakeWavOptions): Buffer {
  const sampleRate = opts.sampleRate ?? 44100;
  const channels = opts.channels ?? 2;
  const bits = opts.bits ?? 16;
  const bytesPerSample = bits / 8;

  // Build a mono float track from the segments, then interleave to N channels.
  const mono: number[] = [];
  let phase = 0;
  for (const seg of opts.segments) {
    const frames = Math.round(seg.durationSec * sampleRate);
    const inc = (2 * Math.PI * (seg.freq ?? 220)) / sampleRate;
    for (let i = 0; i < frames; i++) {
      const v = seg.amp === 0 ? 0 : seg.amp * Math.sin(phase);
      phase += inc;
      mono.push(v);
    }
  }

  const data = Buffer.alloc(mono.length * channels * bytesPerSample);
  let off = 0;
  for (const v of mono) {
    const clamped = Math.max(-1, Math.min(1, v));
    for (let c = 0; c < channels; c++) {
      if (bits === 16) {
        data.writeInt16LE(Math.round(clamped * 32767), off);
        off += 2;
      } else {
        const s = Math.round(clamped * 8388607);
        data[off] = s & 0xff;
        data[off + 1] = (s >> 8) & 0xff;
        data[off + 2] = (s >> 16) & 0xff;
        off += 3;
      }
    }
  }

  const blockAlign = channels * bytesPerSample;
  const byteRate = sampleRate * blockAlign;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bits, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

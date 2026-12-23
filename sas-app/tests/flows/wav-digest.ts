import { createHash } from 'node:crypto';

/** What a decoded WAV holds: the format, a digest of its PCM bytes, and the level per channel. */
export interface WavDigest {
  format: 'pcm' | 'float';
  channels: number;
  sampleRate: number;
  bits: number;
  frames: number;
  /** sha256 of the `data` chunk bytes only (headers and metadata chunks are excluded). */
  pcmSha256: string;
  peak: number[];
  rms: number[];
}

/** Decode a RIFF/WAVE file (PCM 16/24/32 or float 32, incl. WAVE_FORMAT_EXTENSIBLE). Throws on anything else. */
export function digestWav(buf: Buffer): WavDigest {
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') throw Error('not a RIFF/WAVE file');
  let fmt: { tag: number; channels: number; rate: number; bits: number } | null = null;
  let data: Buffer | null = null;
  for (let at = 12; at + 8 <= buf.length; ) {
    const id = buf.toString('ascii', at, at + 4);
    const size = buf.readUInt32LE(at + 4);
    const body = buf.subarray(at + 8, Math.min(buf.length, at + 8 + size));
    if (id === 'fmt ') {
      let tag = body.readUInt16LE(0);
      if (tag === 0xfffe) tag = body.readUInt16LE(24);
      fmt = { tag, channels: body.readUInt16LE(2), rate: body.readUInt32LE(4), bits: body.readUInt16LE(14) };
    } else if (id === 'data') {
      data = body;
    }
    at += 8 + size + (size & 1);
  }
  if (!fmt || !data) throw Error('missing fmt or data chunk');
  const float = fmt.tag === 3;
  if (!(fmt.tag === 1 && [16, 24, 32].includes(fmt.bits)) && !(float && fmt.bits === 32)) {
    throw Error(`unsupported WAV format tag ${fmt.tag} at ${fmt.bits} bits`);
  }
  const step = fmt.bits / 8;
  const frames = Math.floor(data.length / (step * fmt.channels));
  const peak = new Array<number>(fmt.channels).fill(0);
  const sq = new Array<number>(fmt.channels).fill(0);
  for (let f = 0; f < frames; f++) {
    for (let c = 0; c < fmt.channels; c++) {
      const o = (f * fmt.channels + c) * step;
      const v = float ? data.readFloatLE(o)
        : fmt.bits === 16 ? data.readInt16LE(o) / 32768
          : fmt.bits === 24 ? data.readIntLE(o, 3) / 8388608
            : data.readInt32LE(o) / 2147483648;
      peak[c] = Math.max(peak[c], Math.abs(v));
      sq[c] += v * v;
    }
  }
  return {
    format: float ? 'float' : 'pcm',
    channels: fmt.channels,
    sampleRate: fmt.rate,
    bits: fmt.bits,
    frames,
    pcmSha256: createHash('sha256').update(data.subarray(0, frames * step * fmt.channels)).digest('hex'),
    peak,
    rms: sq.map(s => (frames ? Math.sqrt(s / frames) : 0)),
  };
}

/** A mono 16-bit PCM WAV of one sine tone: a sound a test can make on any machine, with no preset or sample pack. */
export function sineWav(seconds: number, hz: number, sampleRate = 44100): Buffer {
  const frames = Math.round(seconds * sampleRate);
  const buf = Buffer.alloc(44 + frames * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + frames * 2, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24); buf.writeUInt32LE(sampleRate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(frames * 2, 40);
  for (let i = 0; i < frames; i++) buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * hz * i) / sampleRate) * 16000), 44 + i * 2);
  return buf;
}

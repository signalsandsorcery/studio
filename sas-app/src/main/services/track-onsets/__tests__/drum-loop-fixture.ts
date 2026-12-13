/**
 * S-411 fixture (not a suite: jest only runs `*.test.ts`): a synthetic drum loop as a 16-bit PCM WAV — kick on
 * beats 0 and 4, snare on 2 and 6, closed hats on every eighth, each hit a short decaying burst at a known amplitude.
 */
import * as fs from 'fs';

export interface DrumLoopSpec {
  bpm: number;
  /** Quarter-note beats in the loop (8 = two bars of 4/4). */
  beats: number;
  sampleRate?: number;
  channels?: number;
  kickAmp?: number;
  snareAmp?: number;
  hatAmp?: number;
}

export interface DrumLoop {
  samples: Float32Array;
  sampleRate: number;
  /** The hits written, in beats. */
  kicks: number[];
  snares: number[];
  hats: number[];
}

/** A deterministic noise source (the fixture must be byte-identical run to run). */
function noise(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return (): number => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return ((s >>> 0) / 0xffffffff) * 2 - 1;
  };
}

export function makeDrumLoop(spec: DrumLoopSpec): DrumLoop {
  const sampleRate = spec.sampleRate ?? 44100;
  const secPerBeat = 60 / spec.bpm;
  const frames = Math.round(spec.beats * secPerBeat * sampleRate);
  const out = new Float32Array(frames);
  const add = (beat: number, amp: number, kind: 'kick' | 'snare' | 'hat'): void => {
    const start = Math.round(beat * secPerBeat * sampleRate);
    const decay = kind === 'kick' ? 0.05 : kind === 'snare' ? 0.04 : 0.01;
    const len = Math.round(decay * 8 * sampleRate);
    const rnd = noise(start + (kind === 'kick' ? 1 : kind === 'snare' ? 2 : 3));
    for (let i = 0; i < len && start + i < frames; i++) {
      const t = i / sampleRate;
      const env = Math.exp(-t / decay);
      const v = kind === 'kick' ? Math.sin(2 * Math.PI * 60 * t) : kind === 'snare' ? 0.7 * rnd() + 0.3 * Math.sin(2 * Math.PI * 190 * t) : rnd();
      out[start + i] += amp * env * v;
    }
  };
  const kicks = [0, 4].filter((b) => b < spec.beats);
  const snares = [2, 6].filter((b) => b < spec.beats);
  const hats: number[] = [];
  for (let e = 0; e < spec.beats * 2; e++) hats.push(e / 2);
  for (const b of kicks) add(b, spec.kickAmp ?? 0.9, 'kick');
  for (const b of snares) add(b, spec.snareAmp ?? 0.7, 'snare');
  for (const b of hats) add(b, spec.hatAmp ?? 0.15, 'hat');
  return { samples: out, sampleRate, kicks, snares, hats };
}

/** Repeat a loop's pattern for every 8 beats (an 8-bar loop = the 2-bar pattern four times). */
export function makeDrumLoopBars(spec: DrumLoopSpec): DrumLoop {
  const unit = makeDrumLoop({ ...spec, beats: 8 });
  const reps = Math.ceil(spec.beats / 8);
  const frames = Math.round(spec.beats * (60 / spec.bpm) * unit.sampleRate);
  const out = new Float32Array(frames);
  for (let r = 0; r < reps; r++) out.set(unit.samples.subarray(0, Math.min(unit.samples.length, frames - r * unit.samples.length)), r * unit.samples.length);
  const shift = (beats: number[]): number[] => Array.from({ length: reps }, (_, r) => beats.map((b) => b + r * 8)).flat().filter((b) => b < spec.beats);
  return { samples: out, sampleRate: unit.sampleRate, kicks: shift(unit.kicks), snares: shift(unit.snares), hats: shift(unit.hats) };
}

/** Write mono samples as an interleaved 16-bit PCM WAV with `channels` identical channels. */
export function writePcm16Wav(filePath: string, samples: Float32Array, sampleRate: number, channels: number = 2): void {
  const dataBytes = samples.length * channels * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * 2, 28);
  buf.writeUInt16LE(channels * 2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  let off = 44;
  for (let i = 0; i < samples.length; i++) {
    const v = Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767);
    for (let c = 0; c < channels; c++) {
      buf.writeInt16LE(v, off);
      off += 2;
    }
  }
  fs.writeFileSync(filePath, buf);
}

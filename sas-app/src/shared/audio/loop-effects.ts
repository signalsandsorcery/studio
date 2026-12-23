/**
 * The loops panel's transition effects on a WAV in memory. A port of `sas-native-tools/audio-tool/src/chop.rs` in the
 * order the desktop runs it (`sample-effect-render.ts`): cut to the bars, then one effect. The length never changes.
 */
import { buildWav, decodeSamples, encodeSamples, parseWavHeader, type WavFmt } from './loop-wav';

export const LOOP_EFFECTS = ['stutter', 'chopped', 'filter', 'tape-stop', 'delay'] as const;

export interface LoopEffect {
  effect: (typeof LOOP_EFFECTS)[number];
  bars: number;
  bpm: number;
  repeats?: number;
  slices?: number;
  filterType?: 'highpass' | 'lowpass';
  startHz?: number;
  endHz?: number;
  tapeDirection?: 'stop' | 'start';
  tapeSpanSeconds?: number;
  delayBeats?: number;
  feedback?: number;
  mix?: number;
}

/** Interleaved samples. */
interface Sound { data: Float64Array; channels: number; frames: number; rate: number }

/** Frames between the filter's coefficient updates. */
const SWEEP_BLOCK = 16;

function reverse({ data, channels, frames }: Sound): Float64Array {
  const out = new Float64Array(data.length);
  for (let i = 0; i < frames; i++) for (let c = 0; c < channels; c++) out[i * channels + c] = data[(frames - 1 - i) * channels + c];
  return out;
}

/** The first piece, `repeats` times; the few frames left over are silent. */
function stutter({ data, channels, frames }: Sound, repeats: number): Float64Array {
  const piece = Math.floor(frames / repeats) * channels;
  const out = new Float64Array(data.length);
  for (let k = 0; k < repeats; k++) out.set(data.subarray(0, piece), k * piece);
  return out;
}

/** A Butterworth filter (RBJ cookbook) whose cutoff moves exponentially from `startHz` to `endHz`. */
function sweep({ data, channels, frames, rate }: Sound, lowpass: boolean, startHz: number, endHz: number): Float64Array {
  const out = new Float64Array(data.length);
  const state = new Float64Array(channels * 2);
  let b0 = 0, b1 = 0, a1 = 0, a2 = 0;
  for (let i = 0; i < frames; i++) {
    if (i % SWEEP_BLOCK === 0) {
      const at = frames > 1 ? i / (frames - 1) : 0;
      const w = 2 * Math.PI * Math.min(0.45 * rate, Math.max(1, startHz * (endHz / startHz) ** at)) / rate;
      const cos = Math.cos(w), alpha = Math.sin(w) / Math.SQRT2, a0 = 1 + alpha;
      b0 = (lowpass ? 1 - cos : 1 + cos) / 2 / a0;
      b1 = (lowpass ? 1 - cos : -(1 + cos)) / a0;
      a1 = -2 * cos / a0;
      a2 = (1 - alpha) / a0;
    }
    for (let c = 0; c < channels; c++) {
      const x = data[i * channels + c];
      const y = b0 * x + state[c * 2];
      state[c * 2] = b1 * x - a1 * y + state[c * 2 + 1];
      state[c * 2 + 1] = b0 * x - a2 * y;
      out[i * channels + c] = y;
    }
  }
  return out;
}

/** The tape slows to a halt at the last frame, or winds up from rest at the first. */
function tape({ data, channels, frames }: Sound, stop: boolean, spanFrames: number): Float64Array {
  const out = new Float64Array(data.length);
  const span = Math.min(frames, Math.max(1, Math.round(spanFrames)));
  for (let t = 0; t < frames; t++) {
    const u = t - (frames - span);
    const p = stop ? (u < 0 ? t : t - u * u / (2 * span)) : t < span ? t * t / (2 * span) : t - span / 2;
    const i = Math.floor(p), next = Math.min(i + 1, frames - 1);
    for (let c = 0; c < channels; c++) {
      const a = data[i * channels + c];
      out[t * channels + c] = a + (data[next * channels + c] - a) * (p - i);
    }
  }
  return out;
}

/** The dry sound at full level, plus echoes at `mix`. */
function echo({ data, channels, rate }: Sound, seconds: number, feedback: number, mix: number): Float64Array {
  const back = Math.max(1, Math.round(seconds * rate)) * channels;
  const wet = new Float64Array(data.length);
  const out = Float64Array.from(data);
  for (let i = back; i < data.length; i++) {
    wet[i] = data[i - back] + feedback * wet[i - back];
    out[i] += mix * wet[i];
  }
  return out;
}

const positive = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0;

/** Why `spec` cannot be rendered, or null. */
export function loopEffectProblem(spec: unknown): string | null {
  const s = (spec ?? {}) as Partial<Record<keyof LoopEffect, unknown>>;
  if (!LOOP_EFFECTS.some(e => e === s.effect)) return `spec.effect must be one of ${LOOP_EFFECTS.join(', ')}`;
  if (!positive(s.bars) || !positive(s.bpm)) return 'spec.bars and spec.bpm must be positive numbers';
  for (const key of ['repeats', 'slices'] as const) {
    if (s[key] !== undefined && !(positive(s[key]) && Number.isInteger(s[key]) && s[key] <= 1024)) return `spec.${key} must be a whole number from 1 to 1024`;
  }
  for (const key of ['startHz', 'endHz', 'tapeSpanSeconds', 'delayBeats'] as const) {
    if (s[key] !== undefined && !positive(s[key])) return `spec.${key} must be a positive number`;
  }
  for (const [key, max] of [['feedback', 0.95], ['mix', 1]] as const) {
    const value = s[key];
    if (value !== undefined && !(typeof value === 'number' && value >= 0 && value <= max)) return `spec.${key} must be from 0 to ${max}`;
  }
  return null;
}

/** `wav` cut (or filled with silence) to the spec's 4/4 bars, with its effect, as 32-bit float at its own rate. */
export function renderLoopEffect(wav: Uint8Array, spec: LoopEffect): Uint8Array {
  const from = parseWavHeader(wav);
  const { channels, sampleRate: rate } = from;
  const frames = Math.round(spec.bars * 240 / spec.bpm * rate);
  const have = Math.min(frames, Math.floor(from.dataSize / from.blockAlign));
  const data = new Float64Array(frames * channels);
  data.set(decodeSamples(wav.subarray(from.dataStart, from.dataStart + have * from.blockAlign), from));
  const sound: Sound = { data, channels, frames, rate };
  let out: Float64Array;
  switch (spec.effect) {
    case 'stutter': out = stutter(sound, spec.repeats ?? 8); break;
    case 'chopped': out = stutter({ ...sound, data: reverse(sound) }, spec.slices ?? 4); break;
    case 'filter': out = sweep(sound, spec.filterType === 'lowpass', spec.startHz ?? 20, spec.endHz ?? 2400); break;
    case 'tape-stop': out = tape(sound, spec.tapeDirection !== 'start', (spec.tapeSpanSeconds ?? 240 / spec.bpm) * rate); break;
    case 'delay': out = echo(sound, 60 / spec.bpm * (spec.delayBeats ?? 0.75), spec.feedback ?? 0.45, spec.mix ?? 0.5); break;
  }
  const fmt: WavFmt = {
    audioFormat: 3, channels, sampleRate: rate, byteRate: rate * channels * 4, blockAlign: channels * 4,
    bitsPerSample: 32, dataStart: 44, dataSize: out.length * 4, fmtChunkSize: 16,
  };
  return buildWav(fmt, encodeSamples(out, fmt));
}

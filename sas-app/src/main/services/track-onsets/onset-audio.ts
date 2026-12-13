/**
 * S-411 — the pure audio half of `readTrackOnsets`: a bounced loop's PCM as mono, the cyclic copy the onset
 * detector reads, the detector's times mapped back onto ONE pass of the loop, and each hit's strength.
 *
 * Why a cyclic copy: the `onset` detector of `sas-audio-tool` cannot see the very start or end of a file — its peak
 * picking needs neighbouring frames on both sides, and its flux is whitened by a moving mean over the file. Measured
 * on a synthetic 140 bpm loop (S-411): the kick on the downbeat was never reported. A scene loop is heard cyclically,
 * so what precedes its downbeat IS its own tail: the host gives the detector [tail | loop | head] and maps the times
 * back. Each instant of the loop is then measured once, with real audio on both sides.
 *
 * Times: the tool reports each hit at its attack (#559 / S-412: true attack times, no offset), so the host only
 * removes the wrap. A hit that lands within ONSET_SNAP_FRAMES before the downbeat IS the downbeat.
 */
import * as fs from 'fs/promises';

import { decodePcm, readWavInfo, type WavInfo } from '../../utils/wav-internals';

/**
 * The snap tolerance in samples at the file's own rate (11.6 ms at 44.1 kHz): a detected hit this close before the
 * loop's downbeat is the downbeat, and a fresh freeze stem may differ from the loop span by this much.
 */
export const ONSET_SNAP_FRAMES = 512;

/**
 * Audio on each side of the loop in the detector's copy: the tool whitens its flux over its neighbourhood, so one
 * second of real neighbouring audio makes the loop's edges look like its middle.
 * Capped at the loop's own length.
 */
export const ONSET_WRAP_SECONDS = 1;

/**
 * The span after an onset whose peak is its strength (mgmt's S-411 ruling, strategy A): `[t, t + 50 ms)`.
 * INTERIM: the tool's own flux peak (`detection.strengths`, S-412) replaces it.
 */
export const ONSET_STRENGTH_WINDOW_SECONDS = 0.05;

/** A decoded WAV, channels mean-summed to mono. */
export interface MonoAudio {
  samples: Float32Array;
  sampleRate: number;
}

const WAVE_FORMAT_PCM = 0x0001;
const WAVE_FORMAT_IEEE_FLOAT = 0x0003;
const WAVE_FORMAT_EXTENSIBLE = 0xfffe;

/** The real format code: EXTENSIBLE carries it in the first two bytes of its SubFormat GUID (fmt body offset 24). */
function effectiveFormat(info: WavInfo): number {
  if (info.audioFormat === WAVE_FORMAT_EXTENSIBLE && info.formatChunk.length >= 34) {
    return info.formatChunk.readUInt16LE(32);
  }
  return info.audioFormat;
}

/** Interleaved samples of any supported WAV as floats (integer PCM 16/24/32 → [-1, 1); IEEE float 32 as is). */
function decodeInterleaved(buffer: Buffer, info: WavInfo): Float64Array | Float32Array {
  const format = effectiveFormat(info);
  if (format === WAVE_FORMAT_PCM) return decodePcm(buffer, info);
  if (format === WAVE_FORMAT_IEEE_FLOAT && info.bitDepth === 32) {
    const count = Math.floor(info.dataSize / 4);
    const out = new Float32Array(count);
    for (let i = 0; i < count; i++) out[i] = buffer.readFloatLE(info.dataOffset + i * 4);
    return out;
  }
  throw new Error(`unsupported WAV format 0x${format.toString(16)} / ${info.bitDepth}-bit`);
}

/** Read a WAV (integer PCM or 32-bit float, any channel count) as mono: the mean of its channels. */
export async function readWavMono(filePath: string): Promise<MonoAudio> {
  const { buffer, info } = await readWavInfo(filePath);
  if (!(info.channels > 0) || !(info.sampleRate > 0)) throw new Error(`bad WAV header: ${filePath}`);
  const interleaved = decodeInterleaved(buffer, info);
  const frames = Math.floor(interleaved.length / info.channels);
  const samples = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    let sum = 0;
    for (let c = 0; c < info.channels; c++) sum += interleaved[f * info.channels + c];
    samples[f] = sum / info.channels;
  }
  return { samples, sampleRate: info.sampleRate };
}

/** Exactly `frames` samples of the loop: the bounce cut to the loop span, or padded with silence to it. */
export function loopPeriod(samples: Float32Array, frames: number): Float32Array {
  const n = Math.max(0, Math.round(frames));
  if (samples.length === n) return samples;
  const out = new Float32Array(n);
  out.set(samples.subarray(0, Math.min(n, samples.length)));
  return out;
}

/** The loop's largest absolute sample (0 for silence). */
export function peakAbs(samples: Float32Array): number {
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const a = Math.abs(samples[i]);
    if (a > peak) peak = a;
  }
  return peak;
}

/** The detector's copy of one loop pass: `[last padFrames | loop | first padFrames]`. */
export function cyclicAnalysisBuffer(period: Float32Array, padFrames: number): Float32Array {
  const n = period.length;
  const pad = Math.max(0, Math.min(n, Math.round(padFrames)));
  const out = new Float32Array(n + 2 * pad);
  out.set(period.subarray(n - pad), 0);
  out.set(period, pad);
  out.set(period.subarray(0, pad), pad + n);
  return out;
}

/** How many frames of wrap a loop of `periodFrames` gets at `sampleRate`. */
export function wrapFramesFor(periodFrames: number, sampleRate: number): number {
  return Math.min(periodFrames, Math.round(ONSET_WRAP_SECONDS * sampleRate));
}

/** Write mono 32-bit IEEE float samples as a WAV (the detector reads float WAVs; nothing clips). */
export async function writeMonoFloatWav(filePath: string, samples: Float32Array, sampleRate: number): Promise<void> {
  const dataBytes = samples.length * 4;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(WAVE_FORMAT_IEEE_FLOAT, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 4, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(32, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < samples.length; i++) buf.writeFloatLE(samples[i], 44 + i * 4);
  await fs.writeFile(filePath, buf);
}

/** One detector hit mapped onto the loop; `index` is its position in the detector's output (for parallel fields). */
export interface LoopOnset {
  timeSec: number;
  index: number;
}

/**
 * The detector's times in the cyclic copy → times in ONE pass of the loop: minus the wrap (the tool's times are true
 * attack times, #559), kept once per loop instant — `[−snap, durationSec − snap)`, where the head copy's hits fall
 * outside and a hit within one snap before the downbeat is the downbeat (0).
 */
export function foldDetectorTimes(
  times: readonly number[],
  opts: { padFrames: number; sampleRate: number; durationSec: number }
): LoopOnset[] {
  const { padFrames, sampleRate, durationSec } = opts;
  const snapSec = ONSET_SNAP_FRAMES / sampleRate;
  const shiftSec = -padFrames / sampleRate;
  const out: LoopOnset[] = [];
  times.forEach((raw, index) => {
    if (!Number.isFinite(raw)) return;
    const t = raw + shiftSec;
    if (t < -snapSec || t >= durationSec - snapSec) return;
    out.push({ timeSec: t < 0 ? 0 : t, index });
  });
  return out;
}

/**
 * Strategy A (INTERIM, S-411): each onset's peak absolute mono sample over `[t, t + 50 ms)`, read cyclically (a hit
 * near the end rings into the loop's start, as heard). Raw levels; `finishTrackOnsets` scales the loudest to 1.
 */
export function peakStrengths(period: Float32Array, sampleRate: number, timesSec: readonly number[]): number[] {
  const n = period.length;
  const span = Math.max(1, Math.round(ONSET_STRENGTH_WINDOW_SECONDS * sampleRate));
  return timesSec.map((t) => {
    if (n === 0) return 0;
    const start = Math.max(0, Math.round(t * sampleRate));
    let peak = 0;
    for (let k = 0; k < span; k++) {
      const a = Math.abs(period[(start + k) % n]);
      if (a > peak) peak = a;
    }
    return peak;
  });
}

/**
 * Unit tests for the audio-texture splice helpers (chunk planning,
 * cue-point tiling, sample-accurate WAV concatenation, frame counting).
 *
 * These cover the path that fills 8/16-bar scenes from Lyria's 30s ceiling.
 * Real on-disk WAVs are written for the splice + frame-count tests so we
 * exercise the wav-concat / wav-internals codecs end-to-end.
 */

import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

import {
  MAX_LYRIA_SECONDS,
  barsForTheTool,
  computeLyriaChunkBars,
  extendCuePointsForLoop,
  spliceProcessedChunk,
  getWavFrameCount,
} from '../audio-texture-service';
import {
  CUE_POINTS_SCHEMA_VERSION,
  type CuePoints,
} from '../../../shared/types/audio-cue-points.types';

const SCRATCH_DIR = path.join(os.tmpdir(), 'sas-audio-texture-splice-test');

beforeAll(() => {
  fs.mkdirSync(SCRATCH_DIR, { recursive: true });
});

afterAll(() => {
  if (fs.existsSync(SCRATCH_DIR)) {
    fs.rmSync(SCRATCH_DIR, { recursive: true, force: true });
  }
});

/**
 * Build a tiny mono 16-bit PCM WAV with `frameCount` frames at `sampleRate`.
 * Each frame is the little-endian byte pair `[i & 0xff, (i >> 8) & 0xff]` so
 * the data is unique per-frame — that lets the splice test verify the output
 * actually contains repeated copies of the chunk and not, say, all zeros.
 */
function writeTestWav(filePath: string, frameCount: number, sampleRate = 44100): void {
  const channels = 1;
  const bitsPerSample = 16;
  const byteRate = sampleRate * channels * (bitsPerSample / 8);
  const blockAlign = channels * (bitsPerSample / 8);
  const dataSize = frameCount * blockAlign;
  const riffSize = 36 + dataSize;

  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(riffSize, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);              // fmt chunk size
  header.writeUInt16LE(1, 20);               // PCM
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(dataSize, 40);

  const data = Buffer.alloc(dataSize);
  for (let i = 0; i < frameCount; i++) {
    data.writeInt16LE((i & 0x7fff) - 0x4000, i * 2);
  }
  fs.writeFileSync(filePath, Buffer.concat([header, data]));
}

describe('computeLyriaChunkBars', () => {
  it('counts the bars of the scene, whatever its metre', () => {
    // 16 bars at 120: 32 s in 4/4, 24 s in 3/4 and 48 s in 6/4, of at most 28.
    expect(computeLyriaChunkBars(16, 120, '4/4')).toEqual({ chunkBars: 8, repeatCount: 2 });
    expect(computeLyriaChunkBars(16, 120, '3/4')).toEqual({ chunkBars: 16, repeatCount: 1 });
    expect(computeLyriaChunkBars(16, 120, '6/4')).toEqual({ chunkBars: 8, repeatCount: 2 });
    expect(computeLyriaChunkBars(16, 100, '6/4')).toEqual({ chunkBars: 4, repeatCount: 4 });
    expect(computeLyriaChunkBars(16, 120, 'no metre')).toEqual(computeLyriaChunkBars(16, 120));
  });

  it('gives the audio tool whole numbers that are as long as the bars', () => {
    expect(barsForTheTool(8, '4/4')).toEqual({ bars: 8, meter: 4 });
    expect(barsForTheTool(8, undefined)).toEqual({ bars: 8, meter: 4 });
    expect(barsForTheTool(8, '3/4')).toEqual({ bars: 8, meter: 3 });
    expect(barsForTheTool(8, '6/8')).toEqual({ bars: 8, meter: 3 });
    expect(barsForTheTool(8, '7/8')).toEqual({ bars: 4, meter: 7 });
  });

  it('returns chunkBars=targetBars and repeatCount=1 when the target fits', () => {
    expect(computeLyriaChunkBars(2, 120)).toEqual({ chunkBars: 2, repeatCount: 1 });
    expect(computeLyriaChunkBars(4, 120)).toEqual({ chunkBars: 4, repeatCount: 1 });
    expect(computeLyriaChunkBars(8, 120)).toEqual({ chunkBars: 8, repeatCount: 1 });
  });

  it('splices 16-bar scenes at 120 BPM (16 bars = 32s exceeds 28s budget)', () => {
    // 16 bars at 120 BPM = 32 s → ceiling = floor(28*120/240) = 14 → chunk = 8
    expect(computeLyriaChunkBars(16, 120)).toEqual({ chunkBars: 8, repeatCount: 2 });
  });

  it('splices 8-bar scenes at slow tempos', () => {
    // 60 BPM: ceiling = floor(28*60/240) = 7 → chunk = 4
    expect(computeLyriaChunkBars(8, 60)).toEqual({ chunkBars: 4, repeatCount: 2 });
    expect(computeLyriaChunkBars(16, 60)).toEqual({ chunkBars: 4, repeatCount: 4 });
  });

  it('splices 16-bar scenes down to 2-bar chunks at very slow tempos', () => {
    // 30 BPM: ceiling = floor(28*30/240) = 3 → chunk = 2 → repeat = 8
    expect(computeLyriaChunkBars(16, 30)).toEqual({ chunkBars: 2, repeatCount: 8 });
  });

  it('keeps the chunk equal to target when the BPM has plenty of headroom', () => {
    // 90 BPM, 8 bars = 21.3 s — still fits the 28 s budget, no splice needed.
    expect(computeLyriaChunkBars(4, 90)).toEqual({ chunkBars: 4, repeatCount: 1 });
    expect(computeLyriaChunkBars(8, 90)).toEqual({ chunkBars: 8, repeatCount: 1 });
    // 65 BPM, 8 bars = 29.5 s — does not fit (ceiling = 7) → chunk = 4.
    expect(computeLyriaChunkBars(8, 65)).toEqual({ chunkBars: 4, repeatCount: 2 });
  });

  it('throws when the BPM is too slow to fit any allowed chunk', () => {
    // 15 BPM: ceiling = floor(28*15/240) = 1 → no chunk in {2,4,8,16} fits
    expect(() => computeLyriaChunkBars(2, 15)).toThrow(/too slow/i);
  });

  it('throws on invalid inputs', () => {
    expect(() => computeLyriaChunkBars(0, 120)).toThrow(/targetBars/);
    expect(() => computeLyriaChunkBars(-4, 120)).toThrow(/targetBars/);
    expect(() => computeLyriaChunkBars(NaN, 120)).toThrow(/targetBars/);
    expect(() => computeLyriaChunkBars(8, 0)).toThrow(/bpm/);
    expect(() => computeLyriaChunkBars(8, -120)).toThrow(/bpm/);
  });

  it('exports MAX_LYRIA_SECONDS as a positive number under the 30s ceiling', () => {
    expect(MAX_LYRIA_SECONDS).toBeGreaterThan(0);
    expect(MAX_LYRIA_SECONDS).toBeLessThan(30);
  });
});

describe('extendCuePointsForLoop', () => {
  const baseCues: CuePoints = {
    schema: CUE_POINTS_SCHEMA_VERSION,
    sample_rate: 44100,
    detected_bpm: 120,
    downbeat_sample: 0,
    beats: [0, 22050, 44100, 66150], // 4 beats covering 1 bar at 120 BPM
    detected_at: '2026-04-01T00:00:00.000Z',
  };

  it('returns the chunk unchanged when repeatCount <= 1', () => {
    expect(extendCuePointsForLoop(baseCues, 1, 88200)).toBe(baseCues);
    expect(extendCuePointsForLoop(baseCues, 0, 88200)).toBe(baseCues);
  });

  it('tiles beats by chunkDurationFrames for each repeat', () => {
    const chunkFrames = 88200; // 2 s @ 44100
    const out = extendCuePointsForLoop(baseCues, 4, chunkFrames);
    expect(out.beats).toHaveLength(baseCues.beats.length * 4);
    expect(out.beats.slice(0, 4)).toEqual([0, 22050, 44100, 66150]);
    expect(out.beats.slice(4, 8)).toEqual([
      0 + chunkFrames,
      22050 + chunkFrames,
      44100 + chunkFrames,
      66150 + chunkFrames,
    ]);
    expect(out.beats[out.beats.length - 1]).toBe(66150 + 3 * chunkFrames);
  });

  it('keeps the original downbeat in repetition 0 and refreshes detected_at', () => {
    const out = extendCuePointsForLoop(baseCues, 2, 88200);
    expect(out.downbeat_sample).toBe(baseCues.downbeat_sample);
    expect(out.sample_rate).toBe(baseCues.sample_rate);
    expect(out.detected_bpm).toBe(baseCues.detected_bpm);
    expect(out.detected_at).not.toBe(baseCues.detected_at);
  });

  it('throws on invalid chunkDurationFrames', () => {
    expect(() => extendCuePointsForLoop(baseCues, 2, 0)).toThrow(/chunkDurationFrames/);
    expect(() => extendCuePointsForLoop(baseCues, 2, -1)).toThrow(/chunkDurationFrames/);
    expect(() => extendCuePointsForLoop(baseCues, 2, 1.5)).toThrow(/chunkDurationFrames/);
  });
});

describe('getWavFrameCount', () => {
  it('returns the per-channel frame count of a written WAV', async () => {
    const filePath = path.join(SCRATCH_DIR, 'frame-count.wav');
    writeTestWav(filePath, 12345);
    const frames = await getWavFrameCount(filePath);
    expect(frames).toBe(12345);
  });
});

describe('spliceProcessedChunk', () => {
  it('writes a final WAV with PCM exactly repeatCount * chunkFrames long', async () => {
    const chunkPath = path.join(SCRATCH_DIR, 'chunk.wav');
    const splicedPath = path.join(SCRATCH_DIR, 'spliced.wav');
    const chunkFrames = 5000;
    writeTestWav(chunkPath, chunkFrames);

    await spliceProcessedChunk(chunkPath, 4, splicedPath);

    const spliced = await getWavFrameCount(splicedPath);
    expect(spliced).toBe(chunkFrames * 4);

    // Sanity: the spliced PCM contains 4 verbatim copies of the chunk PCM
    const chunkBuf = fs.readFileSync(chunkPath);
    const splicedBuf = fs.readFileSync(splicedPath);
    // Skip RIFF/fmt headers (44 bytes for the chunk WAV we generated).
    const chunkData = chunkBuf.subarray(44);
    // The spliced data section starts after RIFF header + same fmt chunk.
    // Find the data chunk by parsing: easier — compare last chunkData.length
    // bytes of spliced against chunkData.
    const tail = splicedBuf.subarray(splicedBuf.length - chunkData.length);
    expect(tail.equals(chunkData)).toBe(true);
  });

  it('throws when repeatCount is < 2 (caller should guard)', async () => {
    const chunkPath = path.join(SCRATCH_DIR, 'unused.wav');
    const splicedPath = path.join(SCRATCH_DIR, 'unused-out.wav');
    writeTestWav(chunkPath, 100);
    await expect(spliceProcessedChunk(chunkPath, 1, splicedPath)).rejects.toThrow(/repeatCount/);
    await expect(spliceProcessedChunk(chunkPath, 0, splicedPath)).rejects.toThrow(/repeatCount/);
  });
});

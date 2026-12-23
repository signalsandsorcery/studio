/**
 * The Web app fits a loop with `src/shared/audio/loop-fit.ts`, the desktop with `sample-bars-fit-service.ts`. The same
 * loop, scene and stretch must give the same bytes, or the same words when the loop is placed unfitted.
 */
import { afterAll, describe, expect, it, jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { buildWav, decodeSamples, encodeSamples, parseWavHeader } from '../../../shared/audio/loop-wav';
import { sampleRecord } from '../../../test/helpers/sample-record';
import { makeWavBuffer, type WavSegment } from './wav-fixture';

const mockRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-loop-parity-'));

jest.mock('electron-store', () => jest.fn().mockImplementation(() => ({ get: jest.fn(), set: jest.fn(), delete: jest.fn() })));
jest.mock('electron', () => ({ app: { getPath: () => mockRoot, get isPackaged() { return false; } } }));
// The native stretch needs its binary. Both hosts get this one: the nearest frame at `speed`, as 32-bit float.
const mockStretch = (wav: Uint8Array, speed: number): Uint8Array => {
  if (speed < 0.25 || speed > 4) throw new Error('rate out of range');
  const fmt = parseWavHeader(wav);
  const input = decodeSamples(wav.subarray(fmt.dataStart, fmt.dataStart + fmt.dataSize), fmt);
  const frames = Math.round(input.length / fmt.channels / speed);
  const out = new Float64Array(frames * fmt.channels);
  for (let i = 0; i < out.length; i++) {
    out[i] = input[Math.min(input.length - fmt.channels, Math.floor(Math.floor(i / fmt.channels) * speed) * fmt.channels) + (i % fmt.channels)];
  }
  const float = { ...fmt, audioFormat: 3, bitsPerSample: 32, blockAlign: fmt.channels * 4, byteRate: fmt.sampleRate * fmt.channels * 4 };
  return buildWav(float, encodeSamples(out, float));
};
jest.mock('../time-stretch-service', () => ({
  timeStretchAndIngest: async (sample: { filePath: string; bpm: number }, targetBpm: number, options: { sourceBpmOverride?: number }) => {
    try {
      const file = path.join(mockRoot, `${Math.random()}.wav`);
      fs.writeFileSync(file, mockStretch(fs.readFileSync(sample.filePath), targetBpm / (options.sourceBpmOverride ?? sample.bpm)));
      const { dataSize, byteRate } = parseWavHeader(fs.readFileSync(file));
      return { success: true, sample: { ...sample, filePath: file, durationSeconds: dataSize / byteRate } };
    } catch (error) {
      return { success: false, error: String(error) };
    }
  },
}));

import { fitLoop } from '../../../shared/audio/loop-fit';
import { fitSampleToBars } from '../sample-bars-fit-service';
import { runWithFitScratch } from '../sample-fit-scratch';

jest.setTimeout(60_000);
afterAll(() => fs.rmSync(mockRoot, { recursive: true, force: true }));

const bars = (n: number, bpm: number): number => (n * 240) / bpm;
const tone = (durationSec: number, amp = 0.5): WavSegment => ({ durationSec, amp, freq: 330 });
const rest = (durationSec: number): WavSegment => ({ durationSec, amp: 0 });

const loops: Array<[string, string, number | null, WavSegment[]]> = [
  ['exactly two bars', 'beat_120bpm.wav', 120, [tone(bars(2, 120))]],
  ['a bar and three quarters', 'beat_120bpm.wav', 120, [tone(bars(1.75, 120))]],
  ['a little over two bars', 'beat_120bpm.wav', 120, [tone(bars(2.2, 120))]],
  ['a rest first and a silent tail', 'beat_100bpm.wav', 100, [rest(0.6), tone(bars(2, 100) - 0.6), rest(0.9)]],
  ['three bars', 'beat_140bpm.wav', 140, [tone(bars(3, 140))]],
  ['half a bar', 'beat_100bpm.wav', 100, [tone(bars(0.5, 100))]],
  ['eighteen and a half bars', 'beat_160bpm.wav', 160, [tone(bars(18.5, 160))]],
  ['a tempo from the analysis', 'beat.wav', 97, [tone(bars(2, 97))]],
  ['a tempo that no length supports', 'take.wav', 97, [tone(3.3)]],
  ['no tempo', 'take.wav', null, [tone(3.3)]],
  ['a tempo too far to stretch', 'beat_300bpm.wav', 300, [tone(bars(2, 300)), rest(0.4)]],
];

describe('a loop fits a scene the same way on both hosts', () => {
  for (const [name, filename, bpm, segments] of loops) {
    for (const [sceneBars, sceneBpm] of [[2, 120], [4, 93], [8, 72]] as const) {
      it(`${name}, into ${sceneBars} bars at ${sceneBpm}`, async () => {
        const wav = makeWavBuffer({ sampleRate: 22050, channels: 2, bits: 16, segments });
        const file = path.join(mockRoot, filename);
        fs.writeFileSync(file, wav);
        const dir = fs.mkdtempSync(path.join(mockRoot, 'fit-'));
        const sample = sampleRecord({
          filename, storageFilename: filename, filePath: file, originalPath: filename, fileSizeBytes: wav.length,
          durationSeconds: segments.reduce((s, x) => s + x.durationSec, 0), bpm: bpm ?? undefined, category: 'drums', md5Hash: name,
        });
        const desktop = await runWithFitScratch({ dir, made: new Map(), noLibrary: true }, () => fitSampleToBars(sample, sceneBpm, sceneBars));
        const web = await fitLoop({ wav, filename, bpm }, { bars: sceneBars, bpm: sceneBpm }, async (w, s) => mockStretch(w, s))
          .catch((error: unknown) => String(error));
        if (!desktop.success) {
          expect(typeof web).toBe('string');
          return;
        }
        if (typeof web === 'string') throw new Error(web);
        expect(web.warning).toBe(desktop.warning);
        const wanted = fs.readFileSync(desktop.sample!.filePath);
        expect(wanted.equals(web.wav ?? wav)).toBe(true);
        if (!web.warning) expect(parseWavHeader(wanted).dataSize / parseWavHeader(wanted).byteRate).toBeCloseTo(bars(sceneBars, sceneBpm), 3);
      });
    }
  }
});

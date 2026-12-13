/** `chopWavRange` silence-pads to the requested window when asked. */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { makeWavBuffer } from './wav-fixture';
import { chopWavRange, probeWavDurationSec, parseWavHeader, decodeSamples } from '../wav-loop-trim';

let dir: string;
let src: string;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-chop-pad-'));
  src = path.join(dir, 'one-second.wav');
  fs.writeFileSync(src, makeWavBuffer({ sampleRate: 44100, channels: 2, bits: 16, segments: [{ durationSec: 1.0, amp: 0.5, freq: 220 }] }));
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

function tailIsSilent(file: string, fromSec: number): boolean {
  const buf = fs.readFileSync(file);
  const fmt = parseWavHeader(buf);
  const s = decodeSamples(buf.slice(fmt.dataStart, fmt.dataStart + fmt.dataSize), fmt);
  for (let i = Math.round(fromSec * fmt.sampleRate) * fmt.channels; i < s.length; i++) {
    if (s[i] !== 0) return false;
  }
  return true;
}

describe('chopWavRange padToEnd', () => {
  it('clamps at end-of-file by default', async () => {
    const out = path.join(dir, 'clamped.wav');
    await chopWavRange(src, out, 0, 2.0);
    expect(probeWavDurationSec(out)).toBeCloseTo(1.0, 3);
  });

  it('appends digital silence to reach the window when padToEnd is set', async () => {
    const out = path.join(dir, 'padded.wav');
    await chopWavRange(src, out, 0, 2.0, { padToEnd: true });
    expect(probeWavDurationSec(out)).toBeCloseTo(2.0, 3);
    expect(tailIsSilent(out, 1.0)).toBe(true);
    expect(tailIsSilent(out, 0.5)).toBe(false);
  });

  it('pads relative to a non-zero start', async () => {
    const out = path.join(dir, 'padded-offset.wav');
    await chopWavRange(src, out, 0.5, 1.5, { padToEnd: true });
    expect(probeWavDurationSec(out)).toBeCloseTo(1.0, 3);
    expect(tailIsSilent(out, 0.5)).toBe(true);
  });
});

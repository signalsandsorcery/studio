/**
 * Unit tests for `measureContentLength` (two-sided audible-content detection)
 * and `chopWavRange` (frame-aligned window extraction) — the WAV primitives the
 * content-length-driven loop stretch relies on.
 *
 * Uses real temp WAV files built by the synthetic-WAV fixture (tone + silence),
 * so the RMS detector and decode/encode paths run for real (no mocks).
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
  measureContentLength,
  chopWavRange,
  chopWavToDuration,
  probeWavDurationSec,
} from '../wav-loop-trim';
import { makeWavBuffer, type MakeWavOptions } from './wav-fixture';

describe('measureContentLength', () => {
  let tmpDir: string;
  let counter = 0;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-measure-test-'));
  });
  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function writeWav(opts: MakeWavOptions): string {
    const p = path.join(tmpDir, `m-${counter++}.wav`);
    fs.writeFileSync(p, makeWavBuffer(opts));
    return p;
  }

  it('measures leading + trailing silence and the content span', async () => {
    const file = writeWav({
      segments: [
        { durationSec: 0.5, amp: 0 }, // leading silence
        { durationSec: 2.0, amp: 0.5, freq: 220 }, // content
        { durationSec: 1.0, amp: 0 }, // trailing silence
      ],
    });

    const m = await measureContentLength(file);
    expect(m).not.toBeNull();
    expect(m!.fileDurationSec).toBeCloseTo(3.5, 1);
    expect(m!.contentStartSec).toBeGreaterThan(0.45);
    expect(m!.contentStartSec).toBeLessThan(0.55);
    expect(m!.contentEndSec).toBeGreaterThan(2.45);
    expect(m!.contentEndSec).toBeLessThan(2.56);
    expect(m!.contentSpanSec).toBeCloseTo(2.0, 1);
  });

  it('reports near-zero leading silence and full span for a clean loop', async () => {
    const file = writeWav({ segments: [{ durationSec: 2.0, amp: 0.5, freq: 220 }] });
    const m = await measureContentLength(file);
    expect(m).not.toBeNull();
    expect(m!.contentStartSec).toBeLessThan(0.05);
    expect(m!.contentSpanSec).toBeGreaterThan(1.95);
    expect(m!.contentSpanSec).toBeLessThanOrEqual(2.01);
  });

  it('returns a zero-span measurement for a fully-silent file', async () => {
    const file = writeWav({ segments: [{ durationSec: 1.0, amp: 0 }] });
    const m = await measureContentLength(file);
    expect(m).not.toBeNull();
    expect(m!.contentSpanSec).toBe(0);
  });

  it('works on mono files', async () => {
    const file = writeWav({
      channels: 1,
      segments: [
        { durationSec: 0.3, amp: 0 },
        { durationSec: 1.5, amp: 0.5, freq: 330 },
      ],
    });
    const m = await measureContentLength(file);
    expect(m).not.toBeNull();
    expect(m!.contentStartSec).toBeGreaterThan(0.25);
    expect(m!.contentSpanSec).toBeCloseTo(1.5, 1);
  });

  it('returns null for a missing / unreadable file', async () => {
    const m = await measureContentLength(path.join(tmpDir, 'does-not-exist.wav'));
    expect(m).toBeNull();
  });
});

describe('chopWavRange', () => {
  let tmpDir: string;
  let counter = 0;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-chop-test-'));
  });
  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function writeWav(opts: MakeWavOptions): string {
    const p = path.join(tmpDir, `c-${counter++}.wav`);
    fs.writeFileSync(p, makeWavBuffer(opts));
    return p;
  }

  it('extracts an interior window of the requested duration', async () => {
    const input = writeWav({ segments: [{ durationSec: 4.0, amp: 0.5, freq: 220 }] });
    const out = path.join(tmpDir, 'range.wav');
    await chopWavRange(input, out, 0.5, 2.5);
    expect(probeWavDurationSec(out)).toBeCloseTo(2.0, 2);
  });

  it('clamps the end to the file length', async () => {
    const input = writeWav({ segments: [{ durationSec: 4.0, amp: 0.5, freq: 220 }] });
    const out = path.join(tmpDir, 'clamp.wav');
    await chopWavRange(input, out, 3.0, 10.0); // end far past EOF
    expect(probeWavDurationSec(out)).toBeCloseTo(1.0, 2);
  });

  it('matches chopWavToDuration for the startSec=0 case', async () => {
    const input = writeWav({ segments: [{ durationSec: 3.0, amp: 0.5, freq: 220 }] });
    const a = path.join(tmpDir, 'range0.wav');
    const b = path.join(tmpDir, 'dur.wav');
    await chopWavRange(input, a, 0, 1.5);
    await chopWavToDuration(input, b, 1.5);
    expect(fs.readFileSync(a).equals(fs.readFileSync(b))).toBe(true);
  });
});

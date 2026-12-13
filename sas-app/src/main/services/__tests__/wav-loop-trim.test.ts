/**
 * Unit tests for `computeSilenceSnap` — the trailing-silence whole-bar snap that
 * keeps time-stretched loops on-grid.
 *
 * Uses real temp WAV files built by the synthetic-WAV fixture (tone + silence),
 * so the RMS detector and decode paths run for real (no mocks).
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { computeSilenceSnap } from '../wav-loop-trim';
import { makeWavBuffer, type MakeWavOptions } from './wav-fixture';

describe('computeSilenceSnap', () => {
  let tmpDir: string;
  let counter = 0;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-snap-test-'));
  });
  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function writeWav(opts: MakeWavOptions): string {
    const p = path.join(tmpDir, `snap-${counter++}.wav`);
    fs.writeFileSync(p, makeWavBuffer(opts));
    return p;
  }

  it('snaps a 2-bar loop with a 1.1s silent tail down to exactly 2 bars (funkcity case)', async () => {
    const barSec = (4 * 60) / 75; // 3.2s @ 75 BPM
    const file = writeWav({
      sampleRate: 44100,
      channels: 2,
      bits: 16,
      segments: [
        { durationSec: 6.3, amp: 0.5, freq: 220 }, // ~1.969 bars of content
        { durationSec: 1.1, amp: 0 }, // trailing silence
      ],
    });

    const res = await computeSilenceSnap(file, 7.4, barSec);

    expect(res.snappedBars).toBe(2);
    expect(res.trimToSec).toBeCloseTo(2 * barSec, 2); // 6.4s
    expect(res.contentEndSec).toBeGreaterThan(6.2);
    expect(res.contentEndSec).toBeLessThan(6.45);
  });

  it('leaves a genuinely odd-length (2.3-bar) loop untouched', async () => {
    const barSec = (4 * 60) / 75;
    const contentSec = 2.3 * barSec;
    const file = writeWav({
      segments: [
        { durationSec: contentSec, amp: 0.5, freq: 220 },
        { durationSec: 0.3, amp: 0 },
      ],
    });

    const res = await computeSilenceSnap(file, contentSec + 0.3, barSec);

    expect(res.trimToSec).toBeNull();
    expect(res.snappedBars).toBeNull();
  });

  it('does not snap a clean whole-bar loop with no trailing silence', async () => {
    const barSec = (4 * 60) / 120; // 2.0s
    const file = writeWav({
      segments: [{ durationSec: 2 * barSec, amp: 0.5, freq: 220 }],
    });

    const res = await computeSilenceSnap(file, 2 * barSec, barSec);

    expect(res.trimToSec).toBeNull();
  });

  it('snaps when the tail is just within tolerance of a whole bar', async () => {
    const barSec = (4 * 60) / 120; // 2.0s
    const contentSec = 1.99 * barSec;
    const file = writeWav({
      segments: [
        { durationSec: contentSec, amp: 0.5, freq: 220 },
        { durationSec: 0.6, amp: 0 },
      ],
    });

    const res = await computeSilenceSnap(file, contentSec + 0.6, barSec);

    expect(res.snappedBars).toBe(2);
    expect(res.trimToSec).toBeCloseTo(2 * barSec, 2);
  });

  it('treats a quiet (-40 dBFS) decay tail as content, not silence', async () => {
    const barSec = (4 * 60) / 120; // 2.0s
    // Loud 2 bars, then a -40 dBFS decay extending to ~2.3 bars (no true silence).
    const file = writeWav({
      segments: [
        { durationSec: 2 * barSec, amp: 0.5, freq: 220 },
        { durationSec: 0.3 * barSec, amp: 0.01, freq: 220 }, // -40 dBFS, above the -60 floor
      ],
    });
    const total = 2.3 * barSec;

    const res = await computeSilenceSnap(file, total, barSec);

    // Content (including the audible decay) runs to the end → nothing to trim.
    expect(res.trimToSec).toBeNull();
  });

  it('returns no snap for an all-silent clip', async () => {
    const barSec = (4 * 60) / 120;
    const file = writeWav({ segments: [{ durationSec: 4.0, amp: 0 }] });

    const res = await computeSilenceSnap(file, 4.0, barSec);

    expect(res.trimToSec).toBeNull();
  });

  it('works on mono 24-bit WAVs (decodeSamples reuse across formats)', async () => {
    const barSec = (4 * 60) / 75;
    const file = writeWav({
      sampleRate: 48000,
      channels: 1,
      bits: 24,
      segments: [
        { durationSec: 6.3, amp: 0.5, freq: 220 },
        { durationSec: 1.1, amp: 0 },
      ],
    });

    const res = await computeSilenceSnap(file, 7.4, barSec);

    expect(res.snappedBars).toBe(2);
    expect(res.trimToSec).toBeCloseTo(2 * barSec, 2);
  });

  it('returns no snap for a non-WAV / unreadable file (fail-safe)', async () => {
    const bogus = path.join(tmpDir, 'not-a-wav.txt');
    fs.writeFileSync(bogus, 'totally not audio');
    const res = await computeSilenceSnap(bogus, 4.0, 2.0);
    expect(res.trimToSec).toBeNull();
  });
});

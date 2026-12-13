/**
 * Unit tests for the GROOVE span of `measureContentLength` — the relative-floor
 * detection that excludes a quiet trailing decay/ring-out tail so a
 * "N bars of groove + a half-bar decay" loop measures N whole bars (the fix for
 * the off-grid "pause before it loops" on fractional loops).
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { measureContentLength } from '../wav-loop-trim';
import { makeWavBuffer, type MakeWavOptions } from './wav-fixture';

const BAR_SEC = 2.0; // 120 BPM

describe('measureContentLength — groove span (decay-tail exclusion)', () => {
  let tmpDir: string;
  let counter = 0;
  beforeAll(() => { tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-groove-')); });
  afterAll(() => { fs.rmSync(tmpDir, { recursive: true, force: true }); });

  function writeWav(opts: MakeWavOptions): string {
    const p = path.join(tmpDir, `g-${counter++}.wav`);
    fs.writeFileSync(p, makeWavBuffer(opts));
    return p;
  }

  it('excludes a quiet half-bar decay tail from the groove span', async () => {
    // 4 bars of groove (amp 0.5 ≈ -9 dBFS RMS) + a half-bar decay (amp 0.03 ≈ -33 dBFS).
    const file = writeWav({
      segments: [
        { durationSec: 4 * BAR_SEC, amp: 0.5, freq: 220 }, // 8.0s groove
        { durationSec: 0.5 * BAR_SEC, amp: 0.03, freq: 220 }, // 1.0s decay tail
      ],
    });
    const m = await measureContentLength(file);
    expect(m).not.toBeNull();
    // The decay is above the -60 dBFS silence floor → counted by contentSpan...
    expect(m!.contentSpanSec / BAR_SEC).toBeGreaterThan(4.3); // ~4.5 bars
    // ...but excluded from the groove span → ~4 whole bars.
    expect(m!.grooveSpanSec / BAR_SEC).toBeGreaterThan(3.9);
    expect(m!.grooveSpanSec / BAR_SEC).toBeLessThan(4.15);
    expect(m!.grooveEndSec).toBeLessThan(m!.contentEndSec - 0.3);
  });

  it('leaves a clean whole-bar loop unchanged (groove span ≈ content span)', async () => {
    const file = writeWav({ segments: [{ durationSec: 4 * BAR_SEC, amp: 0.5, freq: 220 }] });
    const m = await measureContentLength(file);
    expect(m).not.toBeNull();
    expect(m!.grooveSpanSec).toBeCloseTo(m!.contentSpanSec, 1);
    expect(m!.grooveSpanSec / BAR_SEC).toBeGreaterThan(3.95);
  });

  it('treats a digital-silence tail the same as a decay (both excluded)', async () => {
    const file = writeWav({
      segments: [
        { durationSec: 4 * BAR_SEC, amp: 0.5, freq: 220 },
        { durationSec: 1.0, amp: 0 }, // silence
      ],
    });
    const m = await measureContentLength(file);
    expect(m).not.toBeNull();
    expect(m!.grooveSpanSec / BAR_SEC).toBeGreaterThan(3.9);
    expect(m!.grooveSpanSec / BAR_SEC).toBeLessThan(4.15);
  });

  it('reports leading silence in groove start too', async () => {
    const file = writeWav({
      segments: [
        { durationSec: 0.5, amp: 0 },
        { durationSec: 4 * BAR_SEC, amp: 0.5, freq: 220 },
      ],
    });
    const m = await measureContentLength(file);
    expect(m).not.toBeNull();
    expect(m!.grooveStartSec).toBeGreaterThan(0.45);
    expect(m!.grooveStartSec).toBeLessThan(0.56);
  });
});

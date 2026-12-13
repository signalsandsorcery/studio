/**
 * S-009 / D-006 — tempo confidence + musical length for arbitrary loop imports.
 * Steve: "if we are confident of the BPM and its the 80% of 2 bars it would
 * make sense to append 20% silence ... if its 110% of two bars and we are sure
 * of the bpm, then we need to trim" · "support *any bar length" · odd whole
 * lengths: "Pad to 1/2/4/8/16".
 */
import { describe, it, expect } from '@jest/globals';
import {
  planLoopLength,
  decideLoopTempo,
  musicalLengthSec,
  wholeToleranceBars,
  gridLengthBars,
} from '../loop-length-plan';
import { parseFilenameBpm, listFilenameBpmCandidates } from '../loop-bpm-label';

const secFor = (bars: number, bpm: number): number => (bars * 240) / bpm;

describe('parseFilenameBpm — Splice tempo-synced exports', () => {
  it('reads the decimal rendered tempo (`_94_000bpm`, `94.000bpm`)', () => {
    expect(parseFilenameBpm('fps_drum_100_starve_snap_94_000bpm.wav')).toBe(94);
    expect(parseFilenameBpm('KVIP_Fngr_Cyms_D_120_02_124_000bpm.wav')).toBe(124);
    expect(parseFilenameBpm('loop_94.000bpm.wav')).toBe(94);
    expect(parseFilenameBpm('loop_92_500bpm.wav')).toBe(92.5);
  });
  it('the LAST explicit/decimal token wins (rendered tempo follows the original)', () => {
    expect(parseFilenameBpm('FPV3_Kit2_Percussion_A#m_90bpm_94_000bpm.wav')).toBe(94);
    expect(parseFilenameBpm('RO_043_JerryCansCJNCGroove8_4-4_125bpm_L05_T02_Dry_120bpm.wav')).toBe(120);
    expect(parseFilenameBpm('tabla_loop_130bpm_1_22_138_000bpm.wav')).toBe(138);
    expect(parseFilenameBpm('RO_066_OpenKitSplayedSticks_4-4_168bpm_L05_T02_Dry_170bpm.wav')).toBe(170);
  });
  it('ignores a pitch suffix and the pack tempo before the label', () => {
    expect(parseFilenameBpm('KSHMR_150_drum_loop_150bpm_-6steps.wav')).toBe(150);
    expect(parseFilenameBpm('CAP_85_drum_loop_lofi_clouds_no_kick_89bpm.wav')).toBe(89);
    expect(parseFilenameBpm('JP_ET_drum_loop_water_bottle_percussion_close_wet_110_90bpm.wav')).toBe(90);
  });
  it('a decimal pair does not also count its integer half as a bare token', () => {
    const c = listFilenameBpmCandidates('SO_DD_90_drum_loop_94_000bpm.wav');
    expect(c.map((x) => `${x.kind}:${x.bpm}`)).toEqual(['bare:90', 'decimal:94']);
  });
});

describe('planLoopLength — every length band up to 16 bars, and beyond (D-006 / D-007)', () => {
  // [bars, action, loopBars] at 120 BPM. D-007: trim when over ≤ ⅛ of the lower
  // musical length (inclusive), else pad up; whole-but-odd counts pad up FIRST.
  const cases: Array<[number, 'exact' | 'pad' | 'trim' | 'chop', number]> = [
    [0.1, 'pad', 0.25], // shorter than ¼ bar → padded to ¼ (and repeated to fill)
    [0.25, 'exact', 0.25],
    [0.26, 'trim', 0.25], // inside ¼ ± 1/64 but > 1 ms over
    [0.3, 'pad', 0.5], // over ¼ by 0.05 > ⅛·¼
    [0.5, 'exact', 0.5],
    [0.75, 'pad', 1],
    [1, 'exact', 1],
    [1.1, 'trim', 1], // over 0.1 ≤ ⅛
    [1.125, 'trim', 1], // exactly ⅛ over → trim (inclusive)
    [1.2, 'pad', 2],
    [1.3, 'pad', 2],
    [1.6, 'pad', 2], // Steve: 80% of 2 bars → append 20% silence
    [2, 'exact', 2],
    [2.2, 'trim', 2], // Steve: 110% of 2 bars → trim
    [2.25, 'trim', 2], // exactly ⅛ over (inclusive)
    [2.5, 'pad', 4], // over ½ bar > ⅛·2 → pad up, never cut real bars
    [3, 'pad', 4], // D-006: whole-but-odd pads up
    [3.25, 'pad', 4],
    [3.97, 'pad', 4], // render jitter, 1/32 bar short → silence to bar 4
    [4.03, 'trim', 4], // render jitter, > 1 ms over → trimmed with the fade
    [4.5, 'trim', 4], // 4 bars + half-bar decay (exactly ⅛·4)
    [4.9, 'pad', 8], // over 0.9 > ⅛·4
    [4.95, 'pad', 8], // ≈ 5 whole bars → pad (never trim a whole bar)
    [5, 'pad', 8],
    [6, 'pad', 8],
    [7, 'pad', 8],
    [7.5, 'pad', 8],
    [8, 'exact', 8],
    [8.3, 'trim', 8],
    [9, 'pad', 16],
    [9.5, 'pad', 16],
    [12, 'pad', 16],
    [15.5, 'pad', 16],
    [16, 'exact', 16],
    [16.4, 'trim', 16],
    [17, 'chop', 16], // a whole count past 16 can't pad up → first 16 bars
    [18.5, 'chop', 16], // over 2.5 > ⅛·16
    [32, 'chop', 16],
  ];
  it.each(cases)('%p bars → %s to %p', (bars, action, loopBars) => {
    const plan = planLoopLength(secFor(bars, 120), 120);
    expect(plan).not.toBeNull();
    expect(plan!.action).toBe(action);
    expect(plan!.loopBars).toBe(loopBars);
  });

  it('pins the accepted ⅛-trim cliff below a whole 9: 8.93 trims to 8, 8.95 (a whole 9 ± 1/16) pads to 16', () => {
    // The whole band of 9 starts at 9 − 1/16 = 8.9375 bars; whole-but-odd is
    // checked FIRST, so the plan jumps from "trim to 8" to "pad to 16" there.
    expect(planLoopLength(secFor(8.93, 120), 120)).toMatchObject({ action: 'trim', loopBars: 8 });
    expect(planLoopLength(secFor(8.9375, 120), 120)).toMatchObject({ action: 'pad', loopBars: 16 });
    expect(planLoopLength(secFor(8.95, 120), 120)).toMatchObject({ action: 'pad', loopBars: 16 });
  });

  it('the whole/exact band is (1/16)·min(1, m) bars: ¼ ± 1/64, ½ ± 1/32, ≥ 1 bar ± 1/16', () => {
    expect(wholeToleranceBars(0.25)).toBeCloseTo(1 / 64, 12);
    expect(wholeToleranceBars(0.5)).toBeCloseTo(1 / 32, 12);
    expect(wholeToleranceBars(1)).toBeCloseTo(1 / 16, 12);
    expect(wholeToleranceBars(16)).toBeCloseTo(1 / 16, 12);
    expect(gridLengthBars(0.25 + 1 / 70)).toBe(0.25);
    expect(gridLengthBars(0.25 + 1 / 50)).toBeNull();
    expect(gridLengthBars(0.5 - 1 / 40)).toBe(0.5);
    expect(gridLengthBars(0.5 - 1 / 25)).toBeNull();
    expect(gridLengthBars(3.05)).toBe(3);
    expect(gridLengthBars(17)).toBe(17);
    expect(gridLengthBars(2.5)).toBeNull();
  });

  it('a sample-exact file is `exact`; > 1 ms over is `trim` (5 ms fade), > 1 ms short is `pad`', () => {
    const two = secFor(2, 94); // 5.106… s
    expect(planLoopLength(two, 94)!.action).toBe('exact');
    expect(planLoopLength(two + 0.0009, 94)!.action).toBe('exact');
    expect(planLoopLength(two - 0.0009, 94)!.action).toBe('exact');
    expect(planLoopLength(two + 0.002, 94)).toMatchObject({ action: 'trim', loopBars: 2 });
    expect(planLoopLength(two - 0.002, 94)).toMatchObject({ action: 'pad', loopBars: 2 });
  });

  it('rejects non-positive input', () => {
    expect(planLoopLength(0, 120)).toBeNull();
    expect(planLoopLength(4, 0)).toBeNull();
  });
});

describe('musicalLengthSec — the FILE length wins when it is whole bars', () => {
  it('a well-cut 8-bar file stays 8 bars even if bars 2–8 are silent (sparse pattern)', () => {
    expect(musicalLengthSec(secFor(8, 120), secFor(1, 120), 120)).toBeCloseTo(secFor(8, 120), 6);
  });
  it('a render with a silent tail is measured to its last audible sample', () => {
    expect(musicalLengthSec(4.5, 4.01, 120)).toBeCloseTo(4.01, 6);
    // 10 ms past bar 2 (window-granular content end) → trimmed at bar 2 with the fade
    expect(planLoopLength(musicalLengthSec(4.5, 4.01, 120), 120)).toMatchObject({ action: 'trim', loopBars: 2 });
  });
  it('no trailing silence → the file length', () => {
    expect(musicalLengthSec(4.6, 4.6, 120)).toBe(4.6);
    expect(musicalLengthSec(4.6, undefined, 120)).toBe(4.6);
  });
});

describe('decideLoopTempo — confidence', () => {
  it('a filename label on a whole-bar file is HIGH confidence', () => {
    const d = decideLoopTempo({ originalPath: '/x/a_90bpm_94_000bpm.wav', mirBpm: 188, fileSec: secFor(4, 94) });
    expect(d).toMatchObject({ bpm: 94, source: 'filename', confidence: 'high', mirAgrees: true, onGrid: true });
  });
  it('a label is trusted on its own (MEDIUM) even when the length has a tail and MIR disagrees', () => {
    const d = decideLoopTempo({ originalPath: '/x/loop_120bpm.wav', mirBpm: 97, fileSec: secFor(4.5, 120) });
    expect(d).toMatchObject({ bpm: 120, confidence: 'medium', onGrid: false });
  });
  it('with two labels, the one the file length corroborates wins', () => {
    const d = decideLoopTempo({ originalPath: '/x/loop_120bpm_125bpm.wav', mirBpm: null, fileSec: secFor(8, 120) });
    expect(d.bpm).toBe(120);
  });
  it('a single bare token needs corroboration', () => {
    expect(decideLoopTempo({ originalPath: '/x/JRICK_150_drum.wav', mirBpm: null, fileSec: secFor(4, 150) }).bpm).toBe(150);
    const d = decideLoopTempo({ originalPath: '/x/take_85_vox.wav', mirBpm: 97, fileSec: 3.1 });
    expect(d.confidence).toBe('none');
  });
  it('MIR only: an octave error is folded and the file length refines the tempo', () => {
    // 2 bars @94 = 5.106s; MIR read half-time 47.1 → 94, nearest the project tempo
    const d = decideLoopTempo({ originalPath: '/x/perc_loop.wav', mirBpm: 188.2, fileSec: secFor(2, 94), targetBpm: 94 });
    expect(d).toMatchObject({ bpm: 94, source: 'mir', confidence: 'medium' });
  });
  it('MIR only: a render with a SILENT tail is corroborated by its content end', () => {
    // 2 bars @120 + 0.5 s of silence = 2.25 bars of file, content ends on bar 3
    const d = decideLoopTempo({ originalPath: '/x/perc_loop.wav', mirBpm: 120, fileSec: 4.5, contentEndSec: 4.01 });
    expect(d).toMatchObject({ bpm: 120, source: 'mir', onGrid: true });
  });
  it('MIR only, non-musical length, but MIR matches the PROJECT tempo → LOW: fit at the project tempo, no stretch', () => {
    const d = decideLoopTempo({ originalPath: '/x/three-and-a-quarter.wav', mirBpm: 60.1, fileSec: secFor(3.25, 120), targetBpm: 120 });
    expect(d).toMatchObject({ bpm: 120, source: 'mir', confidence: 'low' });
  });
  it('sub-bar lengths count on the grid: a labeled ½-bar loop is HIGH confidence', () => {
    const d = decideLoopTempo({ originalPath: '/x/hat_loop_120bpm.wav', mirBpm: null, fileSec: secFor(0.5, 120) });
    expect(d).toMatchObject({ bpm: 120, confidence: 'high', onGrid: true });
    expect(planLoopLength(secFor(0.5, 120), 120)).toMatchObject({ action: 'exact', loopBars: 0.5 });
  });
  it('MIR only: ½- and ¼-bar files corroborate MIR (no 1-bar @ double-time misread)', () => {
    // 1 s = ½ bar @120 (or 1 bar @240): the sub-bar reading nearest the project tempo wins
    expect(decideLoopTempo({ originalPath: '/x/shaker.wav', mirBpm: 120, fileSec: 1, targetBpm: 120 })).toMatchObject({
      bpm: 120,
      source: 'mir',
      onGrid: true,
    });
    // 0.5 s = ¼ bar @120
    expect(decideLoopTempo({ originalPath: '/x/tick.wav', mirBpm: 119.6, fileSec: 0.5, targetBpm: 120 })).toMatchObject({
      bpm: 120,
      source: 'mir',
    });
  });
  it('MIR only on a non-musical length is NOT confident', () => {
    const d = decideLoopTempo({ originalPath: '/x/perc_loop.wav', mirBpm: 97.3, fileSec: 3.1 });
    expect(d).toMatchObject({ bpm: null, confidence: 'none' });
  });
});

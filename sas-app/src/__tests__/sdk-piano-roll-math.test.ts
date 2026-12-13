/**
 * Pure coordinate / transform math for the SDK piano-roll. These helpers are
 * exported precisely so the geometry can be checked without a DOM, and the
 * interaction tests (sdk-piano-roll.test.tsx) lean on them being correct.
 * sas-app consumes the built SDK via the @signalsandsorcery/plugin-sdk file:
 * dep, so this exercises the shipped dist exactly as the panels do.
 *
 * `resizeNoteDuration` and `centerScrollTop` have dedicated suites
 * (sdk-piano-roll-resize / -centering); this file owns cellToPx / pxToCell /
 * transposeNotes / pitchToName.
 */
import {
  cellToPx,
  pxToCell,
  transposeNotes,
  pitchToName,
  PX_PER_BEAT,
  ROW_HEIGHT,
} from '@signalsandsorcery/plugin-sdk';
import type { PluginMidiNote } from '@signalsandsorcery/plugin-sdk';

describe('cellToPx (cell → pixel)', () => {
  it('maps startBeat to left at PX_PER_BEAT and pitch to top from the top row (hi)', () => {
    // hi = top visible pitch; the hi row sits at top 0.
    expect(cellToPx(84, 0, 84)).toEqual({ left: 0, top: 0 });
    // pitch 60, two semitones below 84 → wait, 24 rows down.
    expect(cellToPx(60, 2, 84)).toEqual({ left: 2 * PX_PER_BEAT, top: (84 - 60) * ROW_HEIGHT });
  });

  it('is linear in both axes', () => {
    expect(cellToPx(70, 4, 84)).toEqual({ left: 96, top: 168 });
  });
});

describe('pxToCell (pixel → snapped cell)', () => {
  it('inverts cellToPx for on-grid, in-range inputs', () => {
    const hi = 84;
    for (const [pitch, beat] of [[60, 2], [72, 0], [48, 7], [84, 15]] as const) {
      const { left, top } = cellToPx(pitch, beat, hi);
      expect(pxToCell(left, top, hi, 1, 4, 4)).toEqual({ pitch, startBeat: beat });
    }
  });

  it('snaps the beat to the nearest step', () => {
    // 60px = beat 2.5. snap 1 → 3 (round half up); snap 0.5 keeps 2.5.
    expect(pxToCell(60, 0, 84, 1, 4, 4).startBeat).toBe(3);
    expect(pxToCell(60, 0, 84, 0.5, 4, 4).startBeat).toBe(2.5);
    // 30px = beat 1.25. snap 0.25 keeps it; snap 1 rounds to 1.
    expect(pxToCell(30, 0, 84, 0.25, 4, 4).startBeat).toBe(1.25);
    expect(pxToCell(30, 0, 84, 1, 4, 4).startBeat).toBe(1);
  });

  it('clamps the beat to [0, totalBeats - snap]', () => {
    // 4 bars × 4 = 16 beats → last legal start at snap 1 is 15.
    expect(pxToCell(99999, 0, 84, 1, 4, 4).startBeat).toBe(15);
    // 2 bars × 4 = 8 beats, snap 0.25 → last legal start 7.75.
    expect(pxToCell(99999, 0, 84, 0.25, 2, 4).startBeat).toBe(7.75);
    // Negative x clamps to 0.
    expect(pxToCell(-500, 0, 84, 1, 4, 4).startBeat).toBe(0);
  });

  it('clamps the pitch to [0, 127]', () => {
    // y above the top row (negative) maps above hi → clamps to the MIDI max 127.
    expect(pxToCell(0, -1000, 84, 1, 4, 4).pitch).toBe(127);
    // y far below the bottom → pitch clamps to 0.
    expect(pxToCell(0, 999999, 84, 1, 4, 4).pitch).toBe(0);
  });

  it('floors the pitch row (top of a row is that pitch, bottom is still that pitch)', () => {
    const hi = 84;
    expect(pxToCell(0, 0, hi, 1, 4, 4).pitch).toBe(84); // row 0
    expect(pxToCell(0, ROW_HEIGHT - 1, hi, 1, 4, 4).pitch).toBe(84); // still row 0
    expect(pxToCell(0, ROW_HEIGHT, hi, 1, 4, 4).pitch).toBe(83); // row 1
  });
});

describe('transposeNotes (octave / semitone shift)', () => {
  const n = (pitch: number, over: Partial<PluginMidiNote> = {}): PluginMidiNote => ({
    pitch,
    startBeat: 0,
    durationBeats: 1,
    velocity: 100,
    channel: 0,
    ...over,
  });

  it('shifts every note by the given semitones', () => {
    const out = transposeNotes([n(60), n(48)], 12);
    expect(out.map((x) => x.pitch)).toEqual([72, 60]);
  });

  it('clamps at the top (127) without dropping notes', () => {
    const out = transposeNotes([n(120), n(60)], 12);
    expect(out.map((x) => x.pitch)).toEqual([127, 72]); // 132 → 127
    expect(out).toHaveLength(2);
  });

  it('clamps at the bottom (0) without dropping notes', () => {
    const out = transposeNotes([n(5), n(60)], -12);
    expect(out.map((x) => x.pitch)).toEqual([0, 48]); // -7 → 0
    expect(out).toHaveLength(2);
  });

  it('preserves all non-pitch fields and does not mutate the input', () => {
    const input = [n(60, { startBeat: 2, durationBeats: 0.5, velocity: 77, channel: 3 })];
    const out = transposeNotes(input, 12);
    expect(out[0]).toEqual({ pitch: 72, startBeat: 2, durationBeats: 0.5, velocity: 77, channel: 3 });
    expect(input[0].pitch).toBe(60); // input untouched (new array + new objects)
    expect(out).not.toBe(input);
    expect(out[0]).not.toBe(input[0]);
  });

  it('returns an empty array unchanged', () => {
    expect(transposeNotes([], 12)).toEqual([]);
  });
});

describe('pitchToName (MIDI pitch → scientific note name)', () => {
  it('names natural notes with the right octave (60 = C4)', () => {
    expect(pitchToName(60)).toBe('C4');
    expect(pitchToName(69)).toBe('A4'); // A440
    expect(pitchToName(72)).toBe('C5');
  });

  it('names sharps', () => {
    expect(pitchToName(61)).toBe('C#4');
    expect(pitchToName(66)).toBe('F#4');
  });

  it('handles the extremes of the MIDI range', () => {
    expect(pitchToName(0)).toBe('C-1');
    expect(pitchToName(127)).toBe('G9');
  });
});

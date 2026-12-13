/**
 * Lane waveforms and fade envelopes (S-100): the level a zoom picks, peaks
 * across the loop wrap, the envelope (the export's equal-power breakpoints ×
 * gain), and waveform columns tiled by each lowered piece's loop position —
 * phase segments and guests included — scaled by the envelope.
 */
import { describe, expect, it } from 'vitest';

import { equalPowerFade } from '@signalsandsorcery/arranger-contract';

import { buildTimelineModel } from '../editor/model';
import {
  DISPLAY_PEAK,
  displayGain,
  MAX_DISPLAY_GAIN_DB,
  envelopeAt,
  fadeGain,
  fadeHandleRect,
  formatFadeLength,
  peakRange,
  pickLevel,
  runEnvelope,
  waveColumns,
  type PeakLevel,
  type StemPeaks,
} from '../editor/waveform';
import { applyAll, CATALOG, seeded, T, V } from './fixtures';

/**
 * a's 4-bar loop (16 qn) at 100 frames per beat. At 100 frames per peak,
 * bucket i peaks at ±(i + 1)/100 — so a column's peak names the loop beat
 * it reads. The 400-frame level is the same pass, coarser.
 */
function level(spp: number): PeakLevel {
  const n = Math.ceil(1600 / spp);
  const max = new Float32Array(n).map((_, i) => ((i + 1) * spp) / 100 / 100);
  return { samplesPerPeak: spp, min: max.map((v) => -v), max };
}
const PEAKS: StemPeaks = { loopFrames: 1600, sampleRate: 48000, levels: [level(400), level(100)] };
/** The loop beat a column's peak names. */
const loopBeat = (max: number, gain = 1) => Math.round((max / gain) * 100) - 1;

describe('peaks: level by zoom, ranges across the wrap', () => {
  it('picks the coarsest level whose buckets fit in a pixel, else the finest', () => {
    const levels = { loopFrames: 1600, sampleRate: 48000, levels: [level(400), level(100), level(200)] };
    expect(pickLevel(levels, 10)!.samplesPerPeak).toBe(100); // zoomed in past the finest
    expect(pickLevel(levels, 250)!.samplesPerPeak).toBe(200);
    expect(pickLevel(levels, 5000)!.samplesPerPeak).toBe(400);
    expect(pickLevel({ loopFrames: 1600, sampleRate: 48000, levels: [] }, 100)).toBeNull();
  });

  it('a range crossing the loop end reads its tail and its head', () => {
    const fine = level(100);
    const r = peakRange(fine, 1600, 1550, 1650); // loop beats 15 and 0
    expect([r.min, r.max].map((v) => Number(v.toFixed(4)))).toEqual([-0.16, 0.16]);
    expect(Number(peakRange(fine, 1600, 1600 + 250, 1600 + 260).max.toFixed(4))).toBe(0.03); // a later pass: bucket 2
    expect(Number(peakRange(fine, 1600, 0, 5000).max.toFixed(4))).toBe(0.16); // longer than a pass: all of it
  });
});

describe('the envelope a run plays with', () => {
  const env = { startBeat: 0, endBeat: 16, fadeInBeats: 4, fadeOutBeats: 8, gain: 0.5 };

  it("is the export's equal-power breakpoints × gain, linear between them", () => {
    for (const p of equalPowerFade(0, 4, 'in')) expect(envelopeAt(env, p.beat)).toBeCloseTo(0.5 * p.gain, 9);
    for (const p of equalPowerFade(8, 16, 'out')) expect(envelopeAt(env, p.beat)).toBeCloseTo(0.5 * p.gain, 9);
    const [a, b] = equalPowerFade(0, 4, 'in').slice(3, 5);
    expect(envelopeAt(env, (a.beat + b.beat) / 2)).toBeCloseTo((0.5 * (a.gain + b.gain)) / 2, 9);
    expect(envelopeAt(env, 6)).toBe(0.5); // between the fades: the run's level
    expect([fadeGain(0, 'in'), fadeGain(1, 'in'), fadeGain(0, 'out'), fadeGain(1, 'out')]).toEqual([0, 1, 1, 0]);
  });

  it('fades only at true edges, clamped to the run; a dragged handle previews', () => {
    const model = buildTimelineModel(
      applyAll(seeded(['sc_a', 'sc_a']), [
        { op: 'set_layer_fade', variantId: V('arr:v1'), trackId: T('t_a_kick'), fadeInBeats: 40, fadeOutBeats: 4 },
        { op: 'set_layer_gain', variantId: V('arr:v1'), trackId: T('t_a_kick'), gainDb: -6 },
      ]),
      CATALOG
    );
    const [first] = model.runs.get(T('t_a_kick'))!; // carries on into the second a
    expect(runEnvelope(first)).toEqual({ startBeat: 0, endBeat: 16, fadeInBeats: 16, fadeOutBeats: 0, gain: Math.pow(10, -6 / 20) });
    expect(runEnvelope(first, { edge: 'in', beats: 2 }).fadeInBeats).toBe(2);
  });
});

describe('waveform columns', () => {
  it('tile each lowered piece from its loop position — a phase segment restarts the loop', () => {
    // An 8-bar verse; bars 7–8 of the kick play loop bars 1–2 again (S-098).
    const doc = applyAll(seeded(['sc_a']), [
      { op: 'set_variant_length', variantId: V('arr:v1'), lengthBars: 8 },
      { op: 'set_layer_phase', variantId: V('arr:v1'), trackId: T('t_a_kick'), phase: null, segments: [{ fromBar: 7, offsetBeats: 0 }] },
    ]);
    const [run] = buildTimelineModel(doc, CATALOG).runs.get(T('t_a_kick'))!;
    expect(run.pieces).toEqual([
      { startBeat: 0, endBeat: 24, sourceOffsetBeats: 0 },
      { startBeat: 24, endBeat: 32, sourceOffsetBeats: 0 },
    ]);
    const cols = waveColumns(run, runEnvelope(run), PEAKS, 1, 0, 100);
    expect(cols).toHaveLength(32);
    const at = (x: number) => cols.find((c) => c.x === x)!;
    // Beat 5 reads loop beat 5; beat 17 wraps to loop beat 1; beat 25 is loop beat 1 again (the segment), not 9.
    expect([5, 17, 25].map((x) => loopBeat(at(x).max))).toEqual([5, 1, 1]);
    expect(at(25).min).toBeCloseTo(-at(25).max, 9);
  });

  it('scale by the fade under them, so the fade shapes the waveform', () => {
    const doc = applyAll(seeded(['sc_a']), [{ op: 'set_layer_fade', variantId: V('arr:v1'), trackId: T('t_a_kick'), fadeOutBeats: 4 }]);
    const [run] = buildTimelineModel(doc, CATALOG).runs.get(T('t_a_kick'))!;
    const env = runEnvelope(run);
    const cols = waveColumns(run, env, PEAKS, 1, 0, 16);
    const col = cols.find((c) => c.x === 14)!; // beat 14.5: loop beat 14, 2.5 beats into the 4-beat fade out
    expect(col.max).toBeCloseTo(0.15 * fadeGain(2.5 / 4, 'out'), 6);
    expect(cols.find((c) => c.x === 3)!.max).toBeCloseTo(0.04, 6); // before the fade: full level
  });

  it('a guest reads from its own run start (run-anchored), at the zoom-picked level', () => {
    // a's kick as a guest in the chorus, from its bar 3 (beat 24): it starts its loop there.
    const doc = applyAll(seeded(['sc_a', 'sc_b']), [{ op: 'set_layer_play', variantId: V('arr:v2'), trackId: T('t_a_kick'), play: { mask: '00111111' } }]);
    const guest = buildTimelineModel(doc, CATALOG).runs.get(T('t_a_kick'))!.find((r) => r.guest)!;
    expect(guest.pieces[0]).toEqual({ startBeat: 24, endBeat: 48, sourceOffsetBeats: 0 });
    const fine = waveColumns(guest, runEnvelope(guest), PEAKS, 1, 0, 100);
    expect(loopBeat(fine.find((c) => c.x === 25)!.max)).toBe(1);
    // Zoomed out (4 beats a pixel): the 400-frame level, one bucket per column.
    const coarse = waveColumns(guest, runEnvelope(guest), PEAKS, 0.25, 0, 100);
    expect(coarse.map((c) => Number(c.max.toFixed(4)))).toEqual([0.04, 0.08, 0.12, 0.16, 0.04, 0.08]);
  });

  it('nothing without a loop length or usable peaks', () => {
    const [run] = buildTimelineModel(seeded(['sc_a']), CATALOG).runs.get(T('t_a_kick'))!;
    expect(waveColumns(run, runEnvelope(run), { loopFrames: 1600, sampleRate: 48000, levels: [] }, 1, 0, 100)).toEqual([]);
    expect(waveColumns({ ...run, loopBeats: 0 }, runEnvelope(run), PEAKS, 1, 0, 100)).toEqual([]);
  });
});

describe('fade handles and readouts', () => {
  it('sit at the fade end on the top edge — at the corner with no fade — inside the run', () => {
    const doc = applyAll(seeded(['sc_a']), [{ op: 'set_layer_fade', variantId: V('arr:v1'), trackId: T('t_a_kick'), fadeInBeats: 4 }]);
    const [run] = buildTimelineModel(doc, CATALOG).runs.get(T('t_a_kick'))!;
    const env = runEnvelope(run);
    expect(fadeHandleRect(run, env, 'in', 10, 2)).toEqual({ x: 36.5, y: 2, size: 7 });
    expect(fadeHandleRect(run, env, 'out', 10, 2)).toEqual({ x: 152, y: 2, size: 7 });
    expect(fadeHandleRect(run, env, 'in', 0.5, 2)).toBeNull(); // 8 px: too narrow to draw both
    expect(fadeHandleRect({ ...run, continuesIn: true }, env, 'in', 10, 2)).toBeNull();
  });

  it('say lengths the way people count them', () => {
    expect(
      [
        [8, 4],
        [6, 4],
        [1, 4],
        [0.5, 4],
        [4.5, 3],
        [3, Infinity],
        [0, 4],
      ].map(([beats, qpb]) => formatFadeLength(beats, qpb))
    ).toEqual(['2 bars', '1 bar 2 beats', '1 beat', '0.5 beats', '1 bar 1.5 beats', '3 beats', 'none']);
  });
});

describe('fade shapes and the gain envelope in the drawing (S-102)', () => {
  it('a lane’s shapes and envelope reach the run; the envelope is dB-linear, the fades their own curve', () => {
    const doc = applyAll(seeded(['sc_a']), [
      { op: 'set_layer_fade', variantId: V('arr:v1'), trackId: T('t_a_kick'), fadeInBeats: 4, fadeInCurve: 'linear', fadeOutBeats: 4, fadeOutCurve: 'exponential' },
      { op: 'set_layer_gain_envelope', variantId: V('arr:v1'), trackId: T('t_a_kick'), points: [{ beat: 4, db: 0 }, { beat: 12, db: -12 }] },
    ]);
    const [run] = buildTimelineModel(doc, CATALOG).runs.get(T('t_a_kick'))!;
    expect([run.fadeInCurve, run.fadeOutCurve, run.gainPoints]).toEqual(['linear', 'exponential', [{ beat: 4, db: 0 }, { beat: 12, db: -12 }]]);
    const env = runEnvelope(run);
    expect(envelopeAt(env, 2)).toBeCloseTo(0.5, 9); // halfway through a LINEAR fade in, 0 dB
    expect(envelopeAt(env, 8)).toBeCloseTo(10 ** (-6 / 20), 9); // halfway down the ramp: −6 dB
    expect(envelopeAt(env, 14)).toBeCloseTo(10 ** (-12 / 20) * fadeGain(0.5, 'out', 'exponential'), 9);
    expect(fadeGain(0.5, 'out', 'exponential')).toBeCloseTo(0.125, 9);
  });
});

describe('the display scale (S-116): quiet stems read clearly', () => {
  const flat = (amp: number, n = 16): StemPeaks => ({
    loopFrames: n * 100,
    sampleRate: 48000,
    levels: [{ samplesPerPeak: 100, min: new Float32Array(n).fill(-amp), max: new Float32Array(n).fill(amp) }],
  });

  it('normalises a stem to its own peak, at most +24 dB; silence stays as it is', () => {
    const quiet = flat(10 ** (-16 / 20)); // a typical stem peaking at −16 dBFS
    expect(displayGain(quiet)).toBeCloseTo(DISPLAY_PEAK / 10 ** (-16 / 20), 5);
    expect(20 * Math.log10(displayGain(flat(0.001)))).toBeCloseTo(MAX_DISPLAY_GAIN_DB, 9); // −60 dBFS: capped
    expect(displayGain(flat(0))).toBe(1);
    expect(displayGain(flat(1))).toBeCloseTo(DISPLAY_PEAK, 9); // a hot stem just fits
  });
});

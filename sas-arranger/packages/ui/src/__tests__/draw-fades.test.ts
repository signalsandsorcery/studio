/**
 * The lane painter's fades and waveforms (S-100): the fade curve is the
 * export's equal-power breakpoints (shaded above), the handles sit on the
 * runs' top corners, a run with peaks draws one waveform column per pixel —
 * a run without them stays the flat run. (The 64 × 60 paint budget, with a
 * waveform on every lane, is paint-budget.perf.test.ts.)
 */
import { describe, expect, it } from 'vitest';

import {
  equalPowerFade,
  type ArrangementDoc,
} from '@signalsandsorcery/arranger-contract';

import { drawLanes, type LaneDrawInput } from '../editor/draw';
import { buildRowLayout, buildTimelineModel } from '../editor/model';
import { fadeGain, type StemPeaks } from '../editor/waveform';
import { DEFAULT_THEME } from '../theme';
import { applyAll, CATALOG, seeded, T, V } from './fixtures';

interface Call {
  name: string;
  args: unknown[];
  fillStyle: unknown;
  strokeStyle: unknown;
}

function recordingContext(): { ctx: CanvasRenderingContext2D; calls: Call[] } {
  const calls: Call[] = [];
  const state = { fillStyle: '' as unknown, strokeStyle: '' as unknown, globalAlpha: 1, font: '', lineWidth: 1 };
  const ctx = new Proxy(state as unknown as CanvasRenderingContext2D, {
    get(_target, prop: string) {
      if (prop in state) return (state as Record<string, unknown>)[prop];
      return (...args: unknown[]) => {
        calls.push({ name: prop, args, fillStyle: state.fillStyle, strokeStyle: state.strokeStyle });
        return prop === 'measureText' ? { width: 6 } : undefined;
      };
    },
    set(_target, prop: string, value) {
      (state as Record<string, unknown>)[prop] = value;
      return true;
    },
  });
  return { ctx, calls };
}

const TH = DEFAULT_THEME;
const sizes = { rowHeight: 22, groupHeight: 20 };
const PEAKS = (loopFrames: number): StemPeaks => {
  const n = Math.ceil(loopFrames / 64);
  const max = new Float32Array(n).map((_, i) => 0.25 + 0.5 * Math.abs(Math.sin(i / 7)));
  return { loopFrames, sampleRate: 48000, levels: [{ samplesPerPeak: 64, min: max.map((v) => -v), max }] };
};

function paint(doc: ArrangementDoc, extra: Partial<LaneDrawInput> = {}) {
  const model = buildTimelineModel(doc, CATALOG);
  const layout = buildRowLayout(model, new Set(), sizes);
  const { ctx, calls } = recordingContext();
  drawLanes(ctx, { model, layout, pxPerBeat: 10, theme: TH, viewport: { x: 0, y: 0, width: 2000, height: 400 }, selection: new Set(), ...extra });
  return { calls, model, layout };
}

/** The path points of each stroke drawn in `style` (moveTo/lineTo since its beginPath). */
function strokes(calls: Call[], style: string): Array<Array<[number, number]>> {
  const out: Array<Array<[number, number]>> = [];
  let path: Array<[number, number]> = [];
  for (const c of calls) {
    if (c.name === 'beginPath') path = [];
    else if (c.name === 'moveTo' || c.name === 'lineTo') path.push([c.args[0] as number, c.args[1] as number]);
    else if (c.name === 'stroke' && c.strokeStyle === style) out.push(path);
  }
  return out;
}

describe('fades as curves', () => {
  const faded = () =>
    applyAll(seeded(), [{ op: 'set_layer_fade', variantId: V('arr:v1'), trackId: T('t_a_kick'), fadeInBeats: 4, fadeOutBeats: 8 }]);

  it("each fade is the export's equal-power curve (17 breakpoints) over the run", () => {
    const { calls, layout } = paint(faded());
    const top = layout.byTrack.get(T('t_a_kick'))!.top + 2;
    const h = 22 - 4;
    const px = (points: Array<{ beat: number; gain: number }>) => points.map((p): [number, number] => [p.beat * 10, top + h * (1 - p.gain)]);
    expect(strokes(calls, TH.fadeCurve)).toEqual([px(equalPowerFade(0, 4, 'in')), px(equalPowerFade(8, 16, 'out'))]);
    // The part a fade takes away is shaded (the background, over the run).
    expect(calls.filter((c) => c.name === 'fill' && c.fillStyle === TH.background)).toHaveLength(2);
  });

  it('a dragged handle previews its new length on the run itself', () => {
    const { model } = paint(faded());
    const run = model.runs.get(T('t_a_kick'))![0];
    const { calls } = paint(faded(), { preview: { fade: { run, edge: 'in', beats: 2 } } });
    const [fadeIn] = strokes(calls, TH.fadeCurve);
    expect(fadeIn[fadeIn.length - 1][0]).toBe(20); // 2 beats, not 4
  });

  it('handles at every run’s top corners when fades are allowed (and only then)', () => {
    const handles = (c: Call[]) => c.filter((x) => x.name === 'fillRect' && x.fillStyle === TH.fadeHandle && x.args[2] === 7);
    const on = paint(faded(), { fadeHandles: true });
    const kickTop = on.layout.byTrack.get(T('t_a_kick'))!.top + 2;
    const kick = handles(on.calls).filter((c) => c.args[1] === kickTop);
    expect(kick.map((c) => c.args[0])).toEqual([36.5, 76.5]); // at the fade in's end (40) and the fade out's start (80)
    expect(handles(on.calls)).toHaveLength(2 * [...on.model.runs.values()].flat().length);
    expect(handles(paint(faded()).calls)).toHaveLength(0);
  });
});

describe('waveforms in the runs', () => {
  it('one column per pixel of a run with peaks, in the wave colour; runs without peaks stay flat', () => {
    const { calls, layout } = paint(seeded(), { peaks: { [T('t_a_kick')]: PEAKS(1600) } });
    const kickRow = layout.byTrack.get(T('t_a_kick'))!;
    const rects = calls.filter((c) => c.name === 'rect');
    expect(rects).toHaveLength(160); // the verse's kick: 16 beats × 10 px
    expect(rects.every((c) => (c.args[1] as number) >= kickRow.top + 2 && (c.args[1] as number) + (c.args[3] as number) <= kickRow.top + 20)).toBe(true);
    expect(calls.filter((c) => c.name === 'fill' && c.fillStyle === TH.laneWave)).toHaveLength(1);
    const flat = paint(seeded());
    expect(flat.calls.filter((c) => c.name === 'rect' || c.fillStyle === TH.laneWave)).toHaveLength(0);
  });

  it('only the columns in the viewport', () => {
    const { calls } = paint(seeded(), { peaks: { [T('t_a_kick')]: PEAKS(1600) }, viewport: { x: 100, y: 0, width: 30, height: 400 } });
    const xs = calls.filter((c) => c.name === 'rect').map((c) => c.args[0] as number);
    expect([Math.min(...xs), Math.max(...xs), xs.length]).toEqual([100, 129, 30]);
  });
});

describe('the gain envelope in the lanes (S-102)', () => {
  it('a run with gain points draws its envelope line (the editor’s dB scale); others none', () => {
    const doc = applyAll(seeded(), [
      { op: 'set_layer_gain_envelope', variantId: V('arr:v1'), trackId: T('t_a_kick'), points: [{ beat: 4, db: 0 }, { beat: 12, db: -24 }] },
    ]);
    const { calls, layout } = paint(doc);
    const top = layout.byTrack.get(T('t_a_kick'))!.top + 2;
    const lines = strokes(calls, TH.gainLine);
    // Held from the run start, down the ramp, held to the end: 0 dB sits a third of the way down, −24 dB at the bottom.
    expect(lines).toEqual([
      [
        [0, top + 6],
        [40, top + 6],
        [120, top + 18],
        [160, top + 18],
      ],
    ]);
    expect(strokes(paint(seeded()).calls, TH.gainLine)).toEqual([]);
  });
});

describe('the display scale in the lanes (S-116)', () => {
  // A quiet stem: −16 dBFS everywhere (a 4-bar loop, 1600 frames).
  const quiet: StemPeaks = { loopFrames: 1600, sampleRate: 48000, levels: [{ samplesPerPeak: 100, min: new Float32Array(16).fill(-0.158), max: new Float32Array(16).fill(0.158) }] };
  const heights = (calls: Call[]) => calls.filter((c) => c.name === 'rect').map((c) => Number((c.args[3] as number).toFixed(2)));

  it('normalised by default: a −16 dBFS stem draws near full height, not ±1.3 px', () => {
    const normal = heights(paint(seeded(), { peaks: { [T('t_a_kick')]: quiet } }).calls);
    const linear = heights(paint(seeded(), { peaks: { [T('t_a_kick')]: quiet }, waveScale: 'linear' }).calls);
    // Row h = 18 → half = 8 px: the linear shape is ±1.26 px, the normalised one ±7.6 px (0.95 of the row).
    expect([Math.max(...linear), Math.max(...normal)]).toEqual([2.53, 15.2]);
  });

  it('fades and gain still shape the normalised waveform (fade × gain × the display scale)', () => {
    const doc = applyAll(seeded(), [
      { op: 'set_layer_fade', variantId: V('arr:v1'), trackId: T('t_a_kick'), fadeInBeats: 8 },
      { op: 'set_layer_gain', variantId: V('arr:v1'), trackId: T('t_a_kick'), gainDb: -6 },
    ]);
    const { calls } = paint(doc, { peaks: { [T('t_a_kick')]: quiet } });
    const rects = calls.filter((c) => c.name === 'rect');
    const at = (x: number) => rects.find((c) => c.args[0] === x)!.args[3] as number;
    const g = 10 ** (-6 / 20);
    expect(at(120)).toBeCloseTo(15.2 * g, 1); // past the fade: the lane's −6 dB on the normalised shape
    expect(at(40) / at(120)).toBeCloseTo(fadeGain(4.05 / 8, 'in'), 2); // halfway up the fade in
  });
});

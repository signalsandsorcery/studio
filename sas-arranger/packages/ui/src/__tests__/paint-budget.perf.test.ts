/**
 * The performance budget: 64 instances × 60 lanes builds and paints inside a
 * frame — the flat lanes, and waveforms + fades + handles on every lane, fully
 * zoomed out and in.
 *
 * Honest and not flaky (S-116b): warm-up paints first (JIT, the peaks caches),
 * then the MEDIAN of many paints — one slow frame (a GC, the OS scheduling us
 * onto an efficiency core) can't fail it, a genuine regression moves the
 * median. The painter's own work is timed against a no-op context: a real
 * canvas's calls are cheap next to it. This file runs ALONE, after the rest
 * of the ui suite (`vitest.perf.config.ts`, `npm test`), so sibling test
 * files never share the CPU with it. Isolated medians are ~2–4 ms @0.9
 * px/beat and ~1–2 ms @12 on an M-series laptop — 16 ms is the frame budget.
 */
import { describe, expect, it } from 'vitest';

import {
  applyOps,
  asArrangementId,
  seedOps,
  type ArrangementDoc,
  type Op,
  type SceneCatalog,
  type SceneId,
  type TrackId,
  type VariantId,
} from '@signalsandsorcery/arranger-contract';

import { drawLanes, type LaneDrawInput } from '../editor/draw';
import { buildRowLayout, buildTimelineModel } from '../editor/model';
import type { StemPeaks } from '../editor/waveform';
import { DEFAULT_THEME } from '../theme';

const FRAME_MS = 16;
const sizes = { rowHeight: 22, groupHeight: 20 };
const nothing = (): undefined => undefined;
const noop = new Proxy({} as CanvasRenderingContext2D, { get: () => nothing, set: () => true });

/** The median of `runs` timings of `fn` (ms), after `warmup` untimed calls. */
function medianMs(fn: () => void, runs = 25, warmup = 3): number {
  for (let i = 0; i < warmup; i++) fn();
  const times: number[] = [];
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    fn();
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  return times[Math.floor(times.length / 2)];
}

const report = (label: string, ms: number): void => {
  if (process.env.SAS_PERF) console.info(`${label}: median ${ms.toFixed(2)} ms`);
};

/** 6 scenes × 10 tracks = 60 lanes; 64 instances of 8 bars cycling the scenes (two meters); guests painted across. */
function bigArrangement(): { doc: ArrangementDoc; catalog: SceneCatalog } {
  const catalog: SceneCatalog = { scenes: [], tracks: [] };
  for (let s = 0; s < 6; s++) {
    catalog.scenes.push({ id: `s${s}` as SceneId, name: `scene ${s}`, loopBars: 4 << (s % 2), meter: s === 5 ? '3/4' : '4/4' });
    for (let t = 0; t < 10; t++) catalog.tracks.push({ id: `s${s}t${t}` as TrackId, homeSceneId: `s${s}` as SceneId, name: `track ${s}.${t}` });
  }
  const order = [...Array(64).keys()].map((k) => `s${k % 6}` as SceneId);
  const ops: Op[] = seedOps(catalog, order, { arrangementId: asArrangementId('big'), projectId: 'p' });
  for (let k = 0; k < 64; k++) {
    const variantId = `big:v${k + 1}` as VariantId;
    ops.push({ op: 'set_variant_length', variantId, lengthBars: 8 });
    ops.push({ op: 'set_layer_play', variantId, trackId: `s${(k + 1) % 6}t0` as TrackId, play: { mask: '00111100' } });
    ops.push({ op: 'set_layer_fade', variantId, trackId: `s${k % 6}t1` as TrackId, fadeInBeats: 4 });
  }
  const result = applyOps(null, ops, { catalog });
  expect(result.dropped).toEqual([]);
  return { doc: result.doc!, catalog };
}

/** The same size, every lane faded and with a waveform (a 4-bar loop at 120 bpm, 48 kHz, four peak levels). */
function wavedArrangement(): { doc: ArrangementDoc; catalog: SceneCatalog; peaks: Record<string, StemPeaks> } {
  const catalog: SceneCatalog = { scenes: [], tracks: [] };
  const peaks: Record<string, StemPeaks> = {};
  const level = (spp: number) => ({
    samplesPerPeak: spp,
    min: new Float32Array(Math.ceil(384000 / spp)).fill(-0.5),
    max: new Float32Array(Math.ceil(384000 / spp)).fill(0.5),
  });
  const shared: StemPeaks = { loopFrames: 384000, sampleRate: 48000, levels: [64, 256, 1024, 4096].map(level) };
  for (let s = 0; s < 6; s++) {
    catalog.scenes.push({ id: `s${s}` as SceneId, name: `scene ${s}`, loopBars: 4, meter: '4/4' });
    for (let t = 0; t < 10; t++) {
      catalog.tracks.push({ id: `s${s}t${t}` as TrackId, homeSceneId: `s${s}` as SceneId, name: `track ${s}.${t}` });
      peaks[`s${s}t${t}`] = shared;
    }
  }
  const order = [...Array(64).keys()].map((k) => `s${k % 6}` as SceneId);
  const ops: Op[] = seedOps(catalog, order, { arrangementId: asArrangementId('big'), projectId: 'p' });
  for (let k = 0; k < 64; k++) {
    const variantId = `big:v${k + 1}` as VariantId;
    ops.push({ op: 'set_variant_length', variantId, lengthBars: 8 });
    for (let t = 0; t < 10; t++) ops.push({ op: 'set_layer_fade', variantId, trackId: `s${k % 6}t${t}` as TrackId, fadeInBeats: 2, fadeOutBeats: 4 });
  }
  const result = applyOps(null, ops, { catalog });
  expect(result.dropped).toEqual([]);
  return { doc: result.doc!, catalog, peaks };
}

describe('performance budget (64 instances × 60 lanes)', () => {
  it('builds the model well inside a quarter second, and paints a full zoomed-out viewport inside a frame', () => {
    const { doc, catalog } = bigArrangement();
    const model = buildTimelineModel(doc, catalog);
    expect(model.instances).toHaveLength(64);
    expect(model.groups.flatMap((g) => g.tracks)).toHaveLength(60);
    const buildMs = medianMs(() => buildTimelineModel(doc, catalog), 7, 1);
    report('model build', buildMs);
    expect(buildMs).toBeLessThan(250);
    const layout = buildRowLayout(model, new Set(), sizes);
    const input: LaneDrawInput = {
      model,
      layout,
      pxPerBeat: 0.9, // the whole song on screen: the worst case
      theme: DEFAULT_THEME,
      viewport: { x: 0, y: 0, width: 1920, height: 1400 },
      selection: new Set(),
      preview: { paint: { trackId: 's0t0' as TrackId, from: { instanceIndex: 3, bar: 2 }, to: { instanceIndex: 40, bar: 5 }, value: true } },
    };
    const paintMs = medianMs(() => drawLanes(noop, input));
    report('paint (flat lanes) @0.9', paintMs);
    expect(paintMs).toBeLessThan(FRAME_MS);
  });

  it('paints a full viewport of waveforms, fades and handles inside a frame, zoomed out and in', () => {
    const { doc, catalog, peaks } = wavedArrangement();
    const model = buildTimelineModel(doc, catalog);
    const layout = buildRowLayout(model, new Set(), sizes);
    for (const pxPerBeat of [0.9, 12]) {
      const input: LaneDrawInput = { model, layout, pxPerBeat, theme: DEFAULT_THEME, viewport: { x: 0, y: 0, width: 1920, height: 1400 }, selection: new Set(), peaks, fadeHandles: true };
      const ms = medianMs(() => drawLanes(noop, input));
      report(`paint (waveforms) @${pxPerBeat}`, ms);
      expect(ms).toBeLessThan(FRAME_MS);
    }
  });

  it('a host that sends ONE fine level: the coarser levels are derived once, not per run', () => {
    const { doc, catalog, peaks } = wavedArrangement();
    const fine = peaks['s0t0'];
    const single: StemPeaks = { loopFrames: fine.loopFrames, sampleRate: fine.sampleRate, levels: [fine.levels[0]] }; // 64 frames a peak only
    const onlyFine = Object.fromEntries(Object.keys(peaks).map((k) => [k, single]));
    const model = buildTimelineModel(doc, catalog);
    const layout = buildRowLayout(model, new Set(), sizes);
    const input: LaneDrawInput = { model, layout, pxPerBeat: 0.9, theme: DEFAULT_THEME, viewport: { x: 0, y: 0, width: 1920, height: 1400 }, selection: new Set(), peaks: onlyFine, fadeHandles: true };
    const ms = medianMs(() => drawLanes(noop, input));
    report('paint (one fine level) @0.9', ms);
    expect(ms).toBeLessThan(FRAME_MS);
  });
});

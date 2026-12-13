/**
 * The canvas painters against a recording context (jsdom has no canvas). The
 * performance budget lives in paint-budget.perf.test.ts (run alone).
 */
import { describe, expect, it } from 'vitest';

import {
  applyOps,
  type VariantId,
} from '@signalsandsorcery/arranger-contract';

import { drawLanes, drawRuler } from '../editor/draw';
import { buildRowLayout, buildTimelineModel } from '../editor/model';
import { DEFAULT_THEME } from '../theme';
import { CATALOG, scenarioDoc, seeded, T } from './fixtures';

interface Call {
  name: string;
  args: unknown[];
  fillStyle: unknown;
  strokeStyle: unknown;
  globalAlpha: number;
}

/** A CanvasRenderingContext2D stand-in that records every call with the style in force. */
function recordingContext(): { ctx: CanvasRenderingContext2D; calls: Call[] } {
  const calls: Call[] = [];
  const state = { fillStyle: '' as unknown, strokeStyle: '' as unknown, globalAlpha: 1, font: '', lineWidth: 1 };
  const record =
    (name: string) =>
    (...args: unknown[]): unknown => {
      calls.push({ name, args, fillStyle: state.fillStyle, strokeStyle: state.strokeStyle, globalAlpha: state.globalAlpha });
      if (name === 'measureText') return { width: String(args[0]).length * 6 };
      if (name === 'createLinearGradient') return { addColorStop: () => undefined };
      return undefined;
    };
  const ctx = new Proxy(state as unknown as CanvasRenderingContext2D, {
    get(_target, prop: string) {
      if (prop in state) return (state as Record<string, unknown>)[prop];
      return record(prop);
    },
    set(_target, prop: string, value) {
      (state as Record<string, unknown>)[prop] = value;
      return true;
    },
  });
  return { ctx, calls };
}

const sizes = { rowHeight: 22, groupHeight: 20 };
const T_ = DEFAULT_THEME;

describe('drawLanes', () => {
  it('paints home runs solid, guests outlined, fades as wedges, and phase-jump markers', () => {
    const model = buildTimelineModel(scenarioDoc('guest-run'), CATALOG);
    const layout = buildRowLayout(model, new Set(), sizes);
    const { ctx, calls } = recordingContext();
    drawLanes(ctx, { model, layout, pxPerBeat: 10, theme: T_, viewport: { x: 0, y: 0, width: 2000, height: 400 }, selection: new Set() });
    const kickRow = layout.byTrack.get(T('t_a_kick'))!;
    const kickRects = calls.filter((c) => c.name === 'fillRect' && c.args[1] === kickRow.top + 2 && (c.fillStyle === T_.on || c.fillStyle === T_.guest));
    // Home in a (0–24 beats): solid "on"; guest in b, b′, c: "guest" at reduced alpha, plus outlines.
    expect(kickRects.map((c) => [c.args[0], c.fillStyle, c.globalAlpha])).toEqual([
      [1, T_.on, 1],
      [241, T_.guest, 0.55],
      [481, T_.guest, 0.55],
      [761, T_.guest, 0.55],
    ]);
    expect(calls.filter((c) => c.name === 'strokeRect' && c.args[1] === kickRow.top + 2.5)).toHaveLength(3);
    // Two phase jumps at beat 48 (b's kick and lead re-anchor): amber triangles.
    const jumps = calls.filter((c) => c.name === 'fill' && c.fillStyle === T_.phaseJump);
    expect(jumps).toHaveLength(2);
  });

  it('only paints what is in the viewport', () => {
    const model = buildTimelineModel(scenarioDoc('guest-run'), CATALOG);
    const layout = buildRowLayout(model, new Set(), sizes);
    const { ctx, calls } = recordingContext();
    // Just the 3/4 bridge (beats 76–88 at 10 px/beat) and just its two lanes.
    drawLanes(ctx, { model, layout, pxPerBeat: 10, theme: T_, viewport: { x: 770, y: 190, width: 100, height: 46 }, selection: new Set() });
    const runRects = calls.filter((c) => c.name === 'fillRect' && (c.fillStyle === T_.on || c.fillStyle === T_.guest));
    expect(runRects.every((c) => (c.args[0] as number) + (c.args[2] as number) >= 770)).toBe(true);
    expect(runRects.every((c) => (c.args[1] as number) >= 190)).toBe(true);
  });

  it('draws the paint brush preview and selection tint', () => {
    const model = buildTimelineModel(seeded(), CATALOG);
    const layout = buildRowLayout(model, new Set(), sizes);
    const { ctx, calls } = recordingContext();
    drawLanes(ctx, {
      model,
      layout,
      pxPerBeat: 10,
      theme: T_,
      viewport: { x: 0, y: 0, width: 1000, height: 300 },
      selection: new Set([model.instances[1].id]),
      preview: { paint: { trackId: T('t_a_kick'), from: { instanceIndex: 1, bar: 1 }, to: { instanceIndex: 2, bar: 2 }, value: true } },
    });
    const brush = calls.find((c) => c.name === 'fillRect' && c.fillStyle === T_.paintOn)!;
    expect(brush.args.slice(0, 1).concat(brush.args[2])).toEqual([160, (48 + 6 - 16) * 10]);
    expect(calls.some((c) => c.name === 'fillRect' && c.fillStyle === T_.selection && c.args[0] === 160)).toBe(true);
  });
});

describe('drawRuler', () => {
  it('numbers bars and emphasises instance downbeats', () => {
    const model = buildTimelineModel(seeded(), CATALOG);
    const { ctx, calls } = recordingContext();
    drawRuler(ctx, model, 10, T_, { x: 0, width: 1000, height: 18 });
    const labels = calls.filter((c) => c.name === 'fillText').map((c) => [c.args[0], c.fillStyle]);
    expect(labels.filter(([, style]) => style === T_.textStrong).map(([text]) => text)).toEqual(['1', '5', '13']);
    expect(labels.map(([text]) => text)).toEqual(['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12', '13', '14', '15', '16']);
  });
});

describe('placed treatments (Phase 6)', () => {
  it('a replacing band, an added tag, a riser ramp — and the selected one outlined in the accent', () => {
    const d = applyOps(seeded(['sc_a', 'sc_b']), [
      { op: 'set_treatment', variantId: 'arr:v1' as VariantId, trackId: T('t_a_kick'), treatment: { id: 'f', type: 'fill_roll8', bar: 4 } },
      { op: 'set_treatment', variantId: 'arr:v1' as VariantId, trackId: T('t_a_bass'), treatment: { id: 'c', type: 'crash_wash', bar: 2 } },
      { op: 'set_treatment', variantId: 'arr:v1' as VariantId, trackId: T('t_b_lead'), treatment: { id: 'r', type: 'asset_riser', bar: 4 } },
    ]).doc!;
    const model = buildTimelineModel(d, CATALOG);
    const layout = buildRowLayout(model, new Set(), sizes);
    const { ctx, calls } = recordingContext();
    drawLanes(ctx, {
      model,
      layout,
      pxPerBeat: 12,
      theme: T_,
      viewport: { x: 0, y: 0, width: 2000, height: 1000 },
      selection: new Set(),
      selectedTreatment: { instanceId: 'arr:i1' as never, trackId: T('t_a_kick'), treatmentId: 'f' },
    });
    const kick = layout.byTrack.get(T('t_a_kick'))!;
    // The fill: a band over bar 4 (beats 12–16) in the lower half, labelled R8.
    expect(calls.some((c) => c.name === 'fillRect' && c.fillStyle === T_.treatment && c.args[0] === 145 && (c.args[1] as number) > kick.top + 8)).toBe(true);
    expect(calls.some((c) => c.name === 'fillText' && c.args[0] === 'R8')).toBe(true);
    // The crash: a short tag in the add colour; the riser: a filled path.
    expect(calls.some((c) => c.name === 'fillRect' && c.fillStyle === T_.treatmentAdd && c.args[2] === 22)).toBe(true);
    expect(calls.some((c) => c.name === 'fill' && c.fillStyle === T_.treatmentAdd)).toBe(true);
    const outlines = calls.filter((c) => c.name === 'strokeRect' && c.strokeStyle === T_.accent);
    expect(outlines).toHaveLength(1);
  });

  it('the ruler tints the looped instance', () => {
    const d = seeded(['sc_a', 'sc_b']);
    const model = buildTimelineModel(d, CATALOG);
    const { ctx, calls } = recordingContext();
    drawRuler(ctx, model, 12, T_, { x: 0, width: 2000, height: 18 }, 'arr:i2' as never);
    expect(calls.filter((c) => c.name === 'fillRect' && c.fillStyle === T_.loopRegion).map((c) => c.args)).toEqual([[192, 0, 384, 18]]);
  });
});

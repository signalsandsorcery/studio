/**
 * The default loop is subtle (S-191): hosts loop the whole arrangement by
 * default, so a loop that covers it draws no band on the ruler and no wash on
 * the lanes — just the markers and a faint edge; a narrowed loop keeps the
 * full shading (S-177).
 */
import { describe, expect, it } from 'vitest';

import { drawLanes, drawRuler } from '../editor/draw';
import { coversWholeArrangement, type ArrangerLoop } from '../editor/loop';
import { buildRowLayout, buildTimelineModel } from '../editor/model';
import { DEFAULT_THEME } from '../theme';
import { CATALOG, seeded } from './fixtures';

const ZOOM = 10;
// verse 16 + chorus 32 + bridge 12 = 60 beats.
const model = buildTimelineModel(seeded(), CATALOG);
const layout = buildRowLayout(model, new Set(), { rowHeight: 22, groupHeight: 20 });

type Fill = { x: number; w: number; style: unknown; alpha: number };
function paint(draw: (ctx: CanvasRenderingContext2D) => void): Fill[] {
  const fills: Fill[] = [];
  const state = { fillStyle: '' as unknown, globalAlpha: 1, strokeStyle: '' as unknown, lineWidth: 1, font: '' };
  const ctx = new Proxy(state as unknown as CanvasRenderingContext2D, {
    get: (_t, prop: string) =>
      prop in state
        ? (state as Record<string, unknown>)[prop]
        : (...args: number[]) => {
            if (prop === 'fillRect') fills.push({ x: args[0], w: args[2], style: state.fillStyle, alpha: state.globalAlpha });
          },
    set: (_t, prop: string, v) => {
      (state as Record<string, unknown>)[prop] = v;
      return true;
    },
  });
  draw(ctx);
  return fills.filter((f) => f.style === DEFAULT_THEME.loopRegion || f.style === DEFAULT_THEME.loopMarker);
}
const ruler = (loop: ArrangerLoop) => paint((ctx) => drawRuler(ctx, model, ZOOM, DEFAULT_THEME, { x: 0, width: 1000, height: 18 }, null, loop));
const lanes = (loop: ArrangerLoop) =>
  paint((ctx) => drawLanes(ctx, { model, layout, pxPerBeat: ZOOM, theme: DEFAULT_THEME, viewport: { x: 0, y: 0, width: 1000, height: 400 }, selection: new Set(), loop }));

describe('the whole-arrangement loop is subtle', () => {
  it('what counts as the whole arrangement: from 0 to (at least) the end', () => {
    expect([
      [0, 60],
      [0, 64],
      [4, 60],
      [0, 56],
    ].map(([startBeat, endBeat]) => coversWholeArrangement({ startBeat, endBeat }, model.totalBeats))).toEqual([true, true, false, false]);
  });

  it('no band on the ruler, no wash on the lanes — a faint line at each edge', () => {
    const whole = { startBeat: 0, endBeat: 60, enabled: true };
    expect(ruler(whole)).toEqual([]);
    const fills = lanes(whole);
    expect(fills.filter((f) => f.style === DEFAULT_THEME.loopRegion)).toEqual([]);
    const edges = fills.filter((f) => f.style === DEFAULT_THEME.loopMarker && f.w === 1);
    expect(edges.map((f) => f.x)).toEqual([0, 600]);
    const narrowEdge = lanes({ startBeat: 16, endBeat: 48, enabled: true }).find((f) => f.style === DEFAULT_THEME.loopMarker)!;
    for (const edge of edges) expect(edge.alpha).toBeLessThan(narrowEdge.alpha / 2);
    // Off: fainter still.
    const off = lanes({ ...whole, enabled: false }).filter((f) => f.style === DEFAULT_THEME.loopMarker);
    expect(Math.max(...off.map((f) => f.alpha))).toBeLessThan(Math.min(...edges.map((f) => f.alpha)));
  });

  it('a narrowed loop keeps the full shading (S-177)', () => {
    expect(ruler({ startBeat: 16, endBeat: 48, enabled: true }).map((f) => [f.x, f.w, f.style, f.alpha])).toEqual([[160, 320, DEFAULT_THEME.loopRegion, 1]]);
    expect(lanes({ startBeat: 0, endBeat: 48, enabled: true }).some((f) => f.style === DEFAULT_THEME.loopRegion && f.w === 480)).toBe(true);
  });
});

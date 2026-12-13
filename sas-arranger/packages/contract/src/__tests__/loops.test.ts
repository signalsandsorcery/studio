/**
 * Bar-loop geometry — the TypeScript authority the brain and the web grid
 * share. LOOP_VECTORS is shared VERBATIM with
 * sas-gateway/tests/test_arranger_loop_treatment.py (render compiler) and
 * sas-app/src/main/services/arranger/__tests__/ableton-mix-export-loops.test.ts
 * (Ableton exporter): all three implementations must agree on every repeat.
 */
import { describe, expect, it } from 'vitest';

import { loopGeometry, loopRange, loopSourceBarAt, loopWindow } from '../loops';

type LoopVector = [
  bar: number,
  params: Record<string, number>,
  stemBars: number,
  lengthBars: number,
  expected: [startBar: number, endBar: number, windowBars: number, srcBar: number] | null,
];

const LOOP_VECTORS: LoopVector[] = [
  [5, { bars: 4, window_bars: 1, src_bar: 1 }, 8, 16, [5, 8, 1, 1]],
  [3, { bars: 3, window_bars: 2, src_bar: 5 }, 8, 16, [3, 5, 2, 5]],
  [6, { window_bars: 2 }, 8, 16, [6, 7, 2, 6]],
  [14, {}, 8, 16, [14, 14, 1, 6]],
  [15, { bars: 8, window_bars: 99, src_bar: 8 }, 4, 16, [15, 16, 4, 1]],
  [8, { window_bars: 2, src_bar: 8 }, 8, 16, [8, 9, 2, 7]],
  [17, { bars: 2 }, 8, 16, null],
  [0, {}, 8, 16, null],
];

describe('loop geometry', () => {
  it.each(LOOP_VECTORS)(
    'matches the compiler + exporter: bar=%s params=%j stemBars=%s lengthBars=%s',
    (bar, params, stemBars, lengthBars, expected) => {
      const t = { bar, params };
      const range = loopRange(t, lengthBars);
      expect({ range, window: range ? loopWindow(t, stemBars) : null }).toEqual(
        expected === null
          ? { range: null, window: null }
          : {
              range: { startBar: expected[0], endBar: expected[1] },
              window: { windowBars: expected[2], srcBar: expected[3] },
            }
      );
      const geometry = loopGeometry(t, lengthBars, stemBars);
      expect(geometry).toEqual(
        expected === null
          ? null
          : { startBar: expected[0], endBar: expected[1], windowBars: expected[2], srcBar: expected[3] }
      );
    }
  );

  it('reads the source bar played at each block bar, repeating the window from each downbeat', () => {
    const geometry = loopGeometry({ bar: 3, params: { bars: 5, window_bars: 2, src_bar: 5 } }, 16, 8)!;
    expect([2, 3, 4, 5, 6, 7, 8].map((bar) => loopSourceBarAt(geometry, bar))).toEqual([
      null, 5, 6, 5, 6, 5, null,
    ]);
  });

  it('treats a missing params object as a one-bar, in-phase loop', () => {
    expect(loopGeometry({ bar: 11 }, 16, 8)).toEqual({ startBar: 11, endBar: 11, windowBars: 1, srcBar: 3 });
  });
});

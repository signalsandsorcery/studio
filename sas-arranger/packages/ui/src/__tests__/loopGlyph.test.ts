/**
 * Loop glyph geometry (brain-0.19.0): the grid paints exactly the bars the
 * render replaces, with a tick on every repeat's downbeat.
 */
import { describe, expect, it } from 'vitest';

import { loopGlyph } from '../grid/loopGlyph';

describe('loopGlyph', () => {
  it('spans the replaced bars and ticks every window from the first downbeat', () => {
    // Block starts at qn 64; bars 5–8 replay a 1-bar window.
    expect(loopGlyph({ bar: 5, params: { bars: 4, window_bars: 1, src_bar: 1 } }, 64, 4, 16, 8)).toEqual({
      startQn: 80,
      endQn: 96,
      repeatStartsQn: [80, 84, 88, 92],
      srcBar: 1,
      follows: false,
    });
  });

  it('marks harmonic-hold mirrors and ragged final repeats', () => {
    const glyph = loopGlyph(
      { bar: 3, params: { bars: 3, window_bars: 2, src_bar: 5, follows: 's_sc_a_2' } },
      0,
      4,
      16,
      8
    );
    expect(glyph).toEqual({ startQn: 8, endQn: 20, repeatStartsQn: [8, 16], srcBar: 5, follows: true });
  });

  it('clamps to the block and ignores loops that start outside it', () => {
    expect(loopGlyph({ bar: 15, params: { bars: 8 } }, 0, 3, 16, 4)?.endQn).toBe(48);
    expect(loopGlyph({ bar: 17, params: { bars: 2 } }, 0, 4, 16, 8)).toBeNull();
  });
});

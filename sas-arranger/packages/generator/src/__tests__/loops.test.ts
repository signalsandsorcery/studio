/**
 * Bar loops (brain-0.19.0) — the block-level rules in loops.ts: validation,
 * the harmonic hold and its mirror pieces, carving drops, idempotence, and a
 * seeded property sweep proving every piece is plain compiler geometry that
 * replays exactly the held source bar.
 */
import { loopGeometry, loopSourceBarAt } from '@signalsandsorcery/arranger-contract';
import { describe, expect, it } from 'vitest';

import {
  enforceLoops,
  isHarmonicStem,
  isMirrorPiece,
  runsFromCells,
  runsFromLanes,
  type BlockTreatmentLike,
  type LoopContext,
} from '../loops';

type T = BlockTreatmentLike & { params?: Record<string, number | string> };

const loop = (stem_ref: string, bar: number, bars: number, window_bars: number, src_bar: number): T => ({
  stem_ref,
  bar,
  type: 'loop',
  params: { bars, window_bars, src_bar },
});

function ctx(runs: Record<string, Array<[number, number]>>, overrides: Partial<LoopContext> = {}): LoopContext {
  return {
    lengthBars: 16,
    stemBars: 8,
    runs: new Map(Object.entries(runs)),
    harmonicRefs: new Set(['bass', 'pads', 'keys']),
    fillRefs: new Set(['fill']),
    ...overrides,
  };
}

/** block bar → source bar, for every loop piece on `ref` (throws on overlap). */
function sourceMap(treatments: T[], ref: string, lengthBars = 16, stemBars = 8): Map<number, number> {
  const map = new Map<number, number>();
  for (const t of treatments) {
    if (t.type !== 'loop' || t.stem_ref !== ref) continue;
    const g = loopGeometry(t, lengthBars, stemBars)!;
    for (let bar = g.startBar; bar <= g.endBar; bar++) {
      if (map.has(bar)) throw new Error(`overlapping loop pieces on ${ref} at bar ${bar}`);
      map.set(bar, loopSourceBarAt(g, bar)!);
    }
  }
  return map;
}

describe('isHarmonicStem', () => {
  it('trusts the family tag, falls back to the role, and never holds fills or assets', () => {
    expect(isHarmonicStem({ role: 'kicks', family: 'harmonic' })).toBe(true);
    expect(isHarmonicStem({ role: 'bass', family: 'neutral' })).toBe(false);
    expect(isHarmonicStem({ role: 'pad', family: null })).toBe(true);
    expect(isHarmonicStem({ role: 'snare-standard', family: null })).toBe(false);
    expect(isHarmonicStem({ role: 'vocals' })).toBe(true);
    expect(isHarmonicStem({ role: 'keys', family: 'harmonic', layer_kind: 'fill' })).toBe(false);
    expect(isHarmonicStem({ role: 'keys', family: 'harmonic', asset_kind: 'hit' })).toBe(false);
    expect(isHarmonicStem({ role: null, family: null })).toBe(false);
  });
});

describe('runs', () => {
  it('reads lanes with exclusive exits, clamps to the block, and merges touching runs', () => {
    const runs = runsFromLanes(
      [
        { stem_ref: 'a', enter_bar: 1, exit_bar: 5 },
        { stem_ref: 'a', enter_bar: 5 },
        { stem_ref: 'b', enter_bar: 3, exit_bar: 7 },
        { stem_ref: 'b', enter_bar: 10, exit_bar: 99 },
        { stem_ref: 'c', enter_bar: 9, exit_bar: 9 },
      ],
      16
    );
    expect(runs.get('a')).toEqual([[1, 16]]);
    expect(runs.get('b')).toEqual([[3, 6], [10, 16]]);
    expect(runs.has('c')).toBe(false);
  });

  it('reads grid cells', () => {
    expect(runsFromCells('0110011100')).toEqual([[2, 3], [6, 8]]);
    expect(runsFromCells('1111')).toEqual([[1, 4]]);
    expect(runsFromCells('0000')).toEqual([]);
  });
});

describe('authored loop validation', () => {
  it('drops loops outside the section, on fills, or starting on silence — with notes', () => {
    const input = [loop('kick', 17, 2, 1, 1), loop('fill', 7, 2, 1, 1), loop('kick', 3, 2, 1, 1)];
    const out = enforceLoops(input, ctx({ kick: [[9, 16]], fill: [[1, 16]] }, { nameOf: (r) => `${r}1` }));
    expect(out.treatments).toEqual([]);
    // Loops are judged in timeline order (bar, then stem_ref).
    expect(out.dropped).toEqual([input[2], input[1], input[0]]);
    expect(out.repairs).toEqual([
      'loop on kick1 at bar 3: the layer is silent at bar 3 — dropped',
      'loop on fill1 at bar 7: fill layers only sound in their final bars and cannot loop — dropped',
      'loop on kick1 at bar 17: starts outside the section — dropped',
    ]);
  });

  it('clamps a loop to the audible run it starts in and shrinks the window to fit', () => {
    const out = enforceLoops([loop('kick', 5, 8, 4, 3)], ctx({ kick: [[1, 6], [9, 16]] }));
    expect(out.treatments).toEqual([
      { stem_ref: 'kick', bar: 5, type: 'loop', params: { bars: 2, window_bars: 2, src_bar: 3 } },
    ]);
    expect(out.repairs).toEqual(['loop on kick at bar 5: clamped to bars 5–6 where the layer plays']);
    expect([...out.coverage.get('kick')!]).toEqual([5, 6]);
  });

  it('keeps one loop per layer per bar (the later overlapping loop drops)', () => {
    const out = enforceLoops([loop('kick', 7, 4, 1, 1), loop('kick', 5, 4, 1, 2)], ctx({ kick: [[1, 16]] }));
    expect(out.treatments).toEqual([loop('kick', 5, 4, 1, 2)]);
    expect(out.repairs).toEqual(['loop on kick at bar 7: overlaps another loop on kick — dropped']);
  });
});

describe('harmonic hold', () => {
  it('mirrors a harmonic loop onto every other harmonic layer playing there, never onto drums', () => {
    const out = enforceLoops(
      [loop('bass', 13, 4, 2, 3)],
      ctx({ bass: [[1, 16]], pads: [[1, 16]], keys: [[1, 8]], kick: [[1, 16]] })
    );
    expect(out.treatments).toEqual([
      loop('bass', 13, 4, 2, 3),
      { stem_ref: 'pads', bar: 13, type: 'loop', params: { bars: 4, window_bars: 2, src_bar: 3, follows: 'bass' } },
    ]);
    expect(isMirrorPiece(out.treatments[1])).toBe(true);
    expect(out.coverage.has('kick')).toBe(false);
    expect(out.coverage.has('keys')).toBe(false); // silent under the hold
    expect(sourceMap(out.treatments as T[], 'pads')).toEqual(sourceMap(out.treatments as T[], 'bass'));
  });

  it('splits a mirror that enters mid-window into a head piece plus a re-aligned loop', () => {
    const out = enforceLoops([loop('bass', 9, 8, 2, 3)], ctx({ bass: [[1, 16]], pads: [[10, 13], [15, 16]] }));
    const pads = (out.treatments as T[]).filter((t) => t.stem_ref === 'pads');
    expect(pads).toEqual([
      { stem_ref: 'pads', bar: 10, type: 'loop', params: { bars: 1, window_bars: 1, src_bar: 4, follows: 'bass' } },
      { stem_ref: 'pads', bar: 11, type: 'loop', params: { bars: 3, window_bars: 2, src_bar: 3, follows: 'bass' } },
      { stem_ref: 'pads', bar: 15, type: 'loop', params: { bars: 2, window_bars: 2, src_bar: 3, follows: 'bass' } },
    ]);
    const bass = sourceMap(out.treatments as T[], 'bass');
    for (const [bar, src] of sourceMap(out.treatments as T[], 'pads')) expect(src).toBe(bass.get(bar));
  });

  it('drops a harmonic loop that repeats a different source bar, keeps a compatible one unmirrored', () => {
    const clash = enforceLoops(
      [loop('bass', 13, 4, 1, 1), loop('pads', 15, 2, 1, 2)],
      ctx({ bass: [[1, 16]], pads: [[1, 16]] }, { nameOf: (r) => `${r}1` })
    );
    expect(clash.dropped).toEqual([loop('pads', 15, 2, 1, 2)]);
    expect(clash.repairs).toEqual([
      'loop on pads1 at bar 15: repeats a different source bar than the harmonic loop on bass1 at bar 15 (harmony holds together) — dropped',
    ]);
    expect(sourceMap(clash.treatments as T[], 'pads')).toEqual(new Map([[13, 1], [14, 1], [15, 1], [16, 1]]));

    // pads authored its own loop on the SAME source bars: kept as authored,
    // mirrored only where it does not already loop (bars 13-14).
    const compatible = enforceLoops(
      [loop('bass', 13, 4, 2, 3), loop('pads', 15, 2, 2, 3)],
      ctx({ bass: [[1, 16]], pads: [[1, 16]] })
    );
    expect(compatible.dropped).toEqual([]);
    expect(compatible.treatments).toEqual([
      loop('bass', 13, 4, 2, 3),
      loop('pads', 15, 2, 2, 3),
      { stem_ref: 'pads', bar: 13, type: 'loop', params: { bars: 2, window_bars: 2, src_bar: 3, follows: 'bass' } },
    ]);
  });

  it('lets drum loops and harmonic holds coexist independently', () => {
    const out = enforceLoops(
      [loop('kick', 13, 4, 1, 8), loop('bass', 13, 4, 1, 1)],
      ctx({ kick: [[1, 16]], bass: [[1, 16]], pads: [[1, 16]] })
    );
    expect(out.dropped).toEqual([]);
    expect(sourceMap(out.treatments as T[], 'kick').get(13)).toBe(8);
    expect(sourceMap(out.treatments as T[], 'pads').get(16)).toBe(1);
  });
});

describe('carving treatments inside loops', () => {
  it('drops fills/sweeps overlapping looped (or mirrored) bars and keeps additive overlays', () => {
    const fill: T = { stem_ref: 'bass', bar: 16, type: 'fill_roll16' };
    const sweep: T = { stem_ref: 'pads', bar: 11, type: 'lp_sweep', params: { bars: 3 } };
    const early: T = { stem_ref: 'pads', bar: 4, type: 'stutter' };
    const wash: T = { stem_ref: 'pads', bar: 13, type: 'impact_hit' };
    const out = enforceLoops(
      [fill, sweep, early, wash, loop('bass', 13, 4, 1, 1)],
      ctx({ bass: [[1, 16]], pads: [[1, 16]] })
    );
    expect(out.dropped).toEqual([fill, sweep]);
    expect(out.treatments.slice(0, 3)).toEqual([early, wash, loop('bass', 13, 4, 1, 1)]);
    expect(out.repairs).toEqual([
      'fill_roll16 on bass at bar 16 sits inside a loop — dropped',
      'lp_sweep on pads at bar 11 sits inside a loop — dropped',
    ]);
  });
});

describe('stability', () => {
  it('is idempotent and discards stale mirrors whose owner is gone', () => {
    const c = ctx({ bass: [[1, 16]], pads: [[3, 16]], keys: [[1, 16]] });
    const once = enforceLoops([loop('bass', 5, 6, 2, 1), loop('keys', 5, 2, 2, 1)], c);
    const twice = enforceLoops(once.treatments as T[], c);
    expect(twice.treatments).toEqual(once.treatments);
    expect(twice.repairs).toEqual([]);

    const ownerless = (once.treatments as T[]).filter((t) => t.stem_ref !== 'bass' && t.stem_ref !== 'keys');
    expect(ownerless.length).toBeGreaterThan(0);
    expect(enforceLoops(ownerless, c).treatments).toEqual([]);
  });

  it('keeps input order for kept items and sorts mirrors last', () => {
    const a: T = { stem_ref: 'kick', bar: 2, type: 'gap' };
    const b: T = { stem_ref: 'kick', bar: 1, type: 'crash_wash' };
    const out = enforceLoops([a, loop('keys', 9, 2, 1, 1), b], ctx({ kick: [[1, 16]], keys: [[1, 16]], pads: [[1, 16]], bass: [[9, 16]] }));
    expect(out.treatments.map((t) => `${t.stem_ref}:${t.type}`)).toEqual([
      'kick:gap', 'keys:loop', 'kick:crash_wash', 'bass:loop', 'pads:loop',
    ]);
  });
});

describe('property sweep (seeded)', () => {
  function mulberry32(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const REFS = ['kick', 'hats', 'bass', 'pads', 'keys', 'fill'];
  const HARMONIC = new Set(['bass', 'pads', 'keys']);

  it('every piece is exact compiler geometry, inside its runs, and the hold is honoured bar for bar', () => {
    for (let seed = 1; seed <= 400; seed++) {
      const rand = mulberry32(seed);
      const int = (lo: number, hi: number): number => lo + Math.floor(rand() * (hi - lo + 1));
      const lengthBars = [4, 8, 16, 32][int(0, 3)];
      const stemBars = [2, 4, 8][int(0, 2)];
      const runs: Record<string, Array<[number, number]>> = {};
      for (const ref of REFS) {
        const cells = Array.from({ length: lengthBars }, () => (rand() < 0.7 ? '1' : '0')).join('');
        const r = runsFromCells(cells);
        if (r.length > 0) runs[ref] = r;
      }
      const input: T[] = [];
      for (let k = int(0, 6); k > 0; k--) {
        const ref = REFS[int(0, REFS.length - 1)];
        input.push(loop(ref, int(0, lengthBars + 1), int(1, 8), int(1, 3), int(1, stemBars + 1)));
        if (rand() < 0.3) input.push({ stem_ref: ref, bar: int(1, lengthBars), type: 'fill_roll8' });
      }
      const c = ctx(runs, { lengthBars, stemBars, harmonicRefs: HARMONIC });
      const out = enforceLoops(input, c);
      const treatments = out.treatments as T[];

      const holds = new Map<number, number>();
      for (const t of treatments) {
        if (t.type !== 'loop') continue;
        const params = t.params as Record<string, number>;
        const g = loopGeometry(t, lengthBars, stemBars);
        // The compiler/exporter read exactly the params we wrote — no clamping left.
        expect(g, `seed ${seed}`).toEqual({
          startBar: t.bar,
          endBar: t.bar + params.bars - 1,
          windowBars: params.window_bars,
          srcBar: params.src_bar,
        });
        expect(runs[t.stem_ref]?.some(([a, b]) => a <= g!.startBar && g!.endBar <= b), `seed ${seed}`).toBe(true);
        expect(t.stem_ref).not.toBe('fill');
        if (isMirrorPiece(t)) expect(HARMONIC.has(t.stem_ref)).toBe(true);
      }
      for (const ref of REFS) {
        const map = sourceMap(treatments, ref, lengthBars, stemBars); // throws on overlap
        if (!HARMONIC.has(ref)) continue;
        for (const [bar, src] of map) {
          const held = holds.get(bar);
          if (held !== undefined) expect(src, `seed ${seed} bar ${bar}`).toBe(held);
          holds.set(bar, src);
        }
      }
      // Every harmonic layer audible on a held bar is looping that bar.
      for (const ref of HARMONIC) {
        const map = sourceMap(treatments, ref, lengthBars, stemBars);
        for (const [a, b] of runs[ref] ?? []) {
          for (let bar = a; bar <= b; bar++) {
            if (holds.has(bar)) expect(map.get(bar), `seed ${seed} ${ref} bar ${bar}`).toBe(holds.get(bar));
          }
        }
      }
      // No carving treatment survives on a looped bar of its layer.
      for (const t of treatments) {
        if (t.type !== 'fill_roll8') continue;
        expect(out.coverage.get(t.stem_ref)?.has(t.bar) ?? false, `seed ${seed}`).toBe(false);
      }
      expect(enforceLoops(treatments, c).treatments, `seed ${seed} idempotent`).toEqual(treatments);
    }
  });
});

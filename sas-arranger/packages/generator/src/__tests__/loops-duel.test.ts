/**
 * Bar loops in Section Duels (brain-0.19.0): the `hold` knob (loop the
 * closing bars / play through), escalation when there is no room, loop rules
 * re-applied when a challenger changes the lanes, and duel-apply keeping the
 * winning hold through plan.matrix.
 */
import { loopGeometry, loopSourceBarAt } from '@signalsandsorcery/arranger-contract';
import { describe, expect, it } from 'vitest';

import { duelApply, duelChallenger } from '../duel';
import type { BundleManifest } from '../manifest';
import { lowerMatrix, type ArrangementMatrix, type MatrixTreatment } from '../matrix';

const stem = (
  name: string,
  role: string,
  family: 'neutral' | 'harmonic',
  lufs: number,
  extra: Record<string, unknown> = {}
) => ({
  content_hash: `${'0'.repeat(52)}${name.padEnd(12, 'x').slice(0, 12)}`,
  track_id: `t_${name}`,
  name,
  role,
  family,
  volume: 0.8,
  pan: 0,
  lufs_i: lufs,
  ...extra,
});

function manifest(): BundleManifest {
  return {
    manifest_version: 'bundle/0',
    project: { title: 'Loop duels', bpm: 120, canonical_sample_rate: 48000 },
    files: [],
    scenes: [
      {
        scene_id: 'sc_a', name: 'groove', position: 0, bars: 8, time_signature: '4/4',
        key: 'C minor', genre: 'techno',
        stems: [
          stem('kick', 'kicks', 'neutral', -12),
          stem('hats', 'hats', 'neutral', -19),
          stem('bass', 'bass', 'harmonic', -14),
          stem('pads', 'pads', 'harmonic', -20),
          stem('keys', 'keys', 'harmonic', -18),
          stem('fillx', 'kicks', 'neutral', -14, { layer_kind: 'fill' }),
        ],
      },
      {
        scene_id: 'sc_b', name: 'lift', position: 1, bars: 8, time_signature: '4/4',
        key: 'C minor', genre: 'techno',
        stems: [stem('kick2', 'kicks', 'neutral', -12), stem('chords', 'chords', 'harmonic', -17)],
      },
    ],
    performance_stack: [
      { position: 0, scene_id: 'sc_a', repeat_count: 1 },
      { position: 1, scene_id: 'sc_b', repeat_count: 1 },
    ],
  };
}

const HARMONIC = new Set(['s_sc_a_2', 's_sc_a_3', 's_sc_a_4', 's_sc_b_1']);
const ON = (n: number): string => '1'.repeat(n);
const OFF = (n: number): string => '0'.repeat(n);

function matrix(treatments?: MatrixTreatment[]): ArrangementMatrix {
  return {
    sections: [
      { label: 'groove', scene: 'S1', bars: 16 },
      { label: 'drop', scene: 'S2', bars: 8 },
    ],
    grid: {
      L01: ON(16) + OFF(8), L02: ON(16) + OFF(8), L03: ON(16) + OFF(8), L04: ON(16) + OFF(8),
      L05: OFF(8) + ON(8) + OFF(8), L06: ON(16) + OFF(8), L07: OFF(16) + ON(8), L08: OFF(16) + ON(8),
    },
    ...(treatments ? { treatments } : {}),
  };
}
const BASS_HOLD: MatrixTreatment = {
  layer: 'L03', section: 1, bar: 13, type: 'loop', params: { bars: 4, window_bars: 2, src_bar: 3 },
};

const lowered = (treatments?: MatrixTreatment[]): any =>
  lowerMatrix(manifest(), 'ab'.repeat(32), 9, matrix(treatments)).contract;
const loopsOf = (section: any): any[] => (section.treatments ?? []).filter((t: any) => t.type === 'loop');

function runsOf(section: any): Map<string, Array<[number, number]>> {
  const runs = new Map<string, Array<[number, number]>>();
  for (const lane of section.lanes) {
    const end = lane.exit_bar !== undefined ? lane.exit_bar - 1 : section.length_bars;
    runs.set(lane.stem_ref, [...(runs.get(lane.stem_ref) ?? []), [lane.enter_bar, end]]);
  }
  return runs;
}

function sourceMaps(section: any): Map<string, Map<number, number>> {
  const maps = new Map<string, Map<number, number>>();
  for (const t of loopsOf(section)) {
    const g = loopGeometry(t, section.length_bars, 8)!;
    const map = maps.get(t.stem_ref) ?? new Map<number, number>();
    for (let bar = g.startBar; bar <= g.endBar; bar++) {
      if (map.has(bar)) throw new Error(`overlap on ${t.stem_ref} bar ${bar}`);
      map.set(bar, loopSourceBarAt(g, bar)!);
    }
    maps.set(t.stem_ref, map);
  }
  return maps;
}

/** Loops sit on audible runs and every harmonic lane on a held bar replays it. */
function expectLoopRules(section: any, label: string): void {
  const runs = runsOf(section);
  const maps = sourceMaps(section);
  for (const t of loopsOf(section)) {
    const end = t.bar + Number(t.params.bars) - 1;
    expect((runs.get(t.stem_ref) ?? []).some(([s, e]) => s <= t.bar && end <= e), `${label} ${t.stem_ref}@${t.bar}`).toBe(true);
  }
  const held = new Map<number, number>();
  for (const [ref, map] of maps) {
    if (!HARMONIC.has(ref)) continue;
    for (const [bar, src] of map) {
      expect(held.get(bar) ?? src, `${label} bar ${bar}`).toBe(src);
      held.set(bar, src);
    }
  }
  for (const [ref, list] of runs) {
    if (!HARMONIC.has(ref)) continue;
    for (const [s, e] of list) {
      for (let bar = s; bar <= e; bar++) {
        if (held.has(bar)) expect(maps.get(ref)?.get(bar), `${label} ${ref} bar ${bar}`).toBe(held.get(bar));
      }
    }
  }
}

describe('hold knob', () => {
  const parent = lowered();

  it('loops the closing bars over the SAME lanes, deterministically', () => {
    const r = duelChallenger(parent, { blockId: 'blk_01', round: 1, vary: 'hold', side: 'b' });
    expect(r.provenance).toMatchObject({ vary_requested: 'hold', vary_applied: 'hold', escalations: 0 });
    expect(JSON.stringify(r.section.lanes)).toBe(JSON.stringify(parent.blocks[0].lanes));
    const loops = loopsOf(r.section);
    expect(loops.length).toBeGreaterThan(0);
    for (const t of loops) expect(t.bar + t.params.bars - 1).toBe(16);
    expectLoopRules(r.section, 'hold');
    expect(JSON.stringify(duelChallenger(parent, { blockId: 'blk_01', round: 1, vary: 'hold', side: 'b' }))).toBe(
      JSON.stringify(r)
    );
  });

  it('varies span, window, source and target across rounds and sides', () => {
    const specs = new Set<string>();
    for (let round = 1; round <= 8; round++) {
      for (const side of ['a', 'b'] as const) {
        const r = duelChallenger(parent, { blockId: 'blk_01', round, vary: 'hold', side });
        expectLoopRules(r.section, `round ${round}${side}`);
        specs.add(JSON.stringify(loopsOf(r.section).map((t) => [t.stem_ref, t.bar, t.params])));
      }
    }
    expect(specs.size).toBeGreaterThan(3);
  });

  it('plays a looping incumbent straight through, keeping every other treatment', () => {
    const looped = lowered([BASS_HOLD]);
    const incumbent = looped.blocks[0];
    const r = duelChallenger(looped, { blockId: 'blk_01', round: 1, vary: 'hold', side: 'b' });
    expect(r.provenance.vary_applied).toBe('hold');
    expect(loopsOf(r.section)).toEqual([]);
    expect(JSON.stringify(r.section.lanes)).toBe(JSON.stringify(incumbent.lanes));
    expect(r.section.treatments).toEqual(incumbent.treatments.filter((t: any) => t.type !== 'loop'));
  });

  it('escalates to another knob when the section is too short to hold', () => {
    const short = lowerMatrix(manifest(), 'ab'.repeat(32), 9, {
      sections: [
        { label: 'hit', scene: 'S1', bars: 2 },
        { label: 'groove', scene: 'S1', bars: 14 },
      ],
      grid: { L01: ON(16), L02: ON(16), L03: ON(16), L04: ON(16), L05: ON(16), L06: ON(16), L07: OFF(16), L08: OFF(16) },
    }).contract as any;
    const r = duelChallenger(short, { blockId: 'blk_01', round: 1, vary: 'hold', side: 'b' });
    expect(r.provenance.vary_requested).toBe('hold');
    expect(r.provenance.vary_applied).not.toBe('hold');
    expect(r.provenance.escalations).toBeGreaterThan(0);
  });
});

describe('lane-changing challengers keep the loop rules', () => {
  const looped = lowered([BASS_HOLD]);

  it('re-clamps loops to the new lanes and re-derives the harmonic hold', () => {
    let changed = 0;
    for (const vary of ['everything', 'entry'] as const) {
      for (let round = 1; round <= 6; round++) {
        for (const side of ['a', 'b'] as const) {
          const r = duelChallenger(looped, { blockId: 'blk_01', round, vary, side });
          expectLoopRules(r.section, `${vary} ${round}${side}`);
          const laneRefs = new Set((r.section.lanes as any[]).map((l) => l.stem_ref));
          for (const t of loopsOf(r.section)) expect(laneRefs.has(t.stem_ref)).toBe(true);
          if (JSON.stringify(r.section.lanes) !== JSON.stringify(looped.blocks[0].lanes)) changed += 1;
        }
      }
    }
    expect(changed).toBeGreaterThan(0);
  });
});

describe('duel-apply keeps a winning hold', () => {
  it('patches the hold into plan.matrix and re-lowers to the same source bars', () => {
    const parent = lowered();
    for (let round = 1; round <= 4; round++) {
      const recipe = duelChallenger(parent, { blockId: 'blk_01', round, vary: 'hold', side: 'b' });
      const child = duelApply(parent, 'p', [{ block_id: 'blk_01', duel_id: 'd', round, recipe }], manifest()) as any;
      expect(child.plan.duel.applied[0].matrix_patched).toBe(true);
      expect(JSON.stringify(child.plan.matrix.treatments ?? [])).not.toContain('follows');
      const relowered = lowerMatrix(manifest(), 'ab'.repeat(32), 9, child.plan.matrix).contract as any;
      expect(sourceMaps(relowered.blocks[0]), `round ${round}`).toEqual(sourceMaps(recipe.section));
    }
  });
});

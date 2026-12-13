/**
 * Bar loops in the LLM matrix path (brain-0.19.0): normalization defaults and
 * clamps, harmonic-hold mirrors on the blocks (never in the snapshot), rule
 * drops recorded as repairs, the seam-fill interplay, prompts, verbal edits,
 * locks, the duel patch round-trip, a re-pushed shorter scene loop, and a
 * seeded sweep over random grids + LLM-shaped treatment lists.
 */
import { loopGeometry, loopSourceBarAt } from '@signalsandsorcery/arranger-contract';
import { describe, expect, it } from 'vitest';

import type { BundleManifest } from '../manifest';
import {
  applyMatrixOps,
  buildEditPrompt,
  buildMatrixPrompt,
  buildRedesignPrompt,
  enforceLocks,
  layerTable,
  lowerMatrix,
  patchMatrixSection,
  unchangedSections,
  type ArrangementMatrix,
  type MatrixTreatment,
  type TreatmentType,
} from '../matrix';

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

function manifest(sceneBars = 8): BundleManifest {
  return {
    manifest_version: 'bundle/0',
    project: { title: 'Loops', bpm: 120, canonical_sample_rate: 48000 },
    files: [],
    scenes: [
      {
        scene_id: 'sc_a', name: 'groove', position: 0, bars: sceneBars, time_signature: '4/4',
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

const KICK = 's_sc_a_0';
const BASS = 's_sc_a_2';
const PADS = 's_sc_a_3';
const KEYS = 's_sc_a_4';
const HARMONIC = new Set([BASS, PADS, KEYS, 's_sc_b_1']);
const ON = (n: number): string => '1'.repeat(n);
const OFF = (n: number): string => '0'.repeat(n);

function baseMatrix(treatments?: MatrixTreatment[], grid: Record<string, string> = {}): ArrangementMatrix {
  return {
    sections: [
      { label: 'groove', scene: 'S1', bars: 16 },
      { label: 'drop', scene: 'S2', bars: 8 },
    ],
    grid: {
      L01: ON(16) + OFF(8),
      L02: ON(16) + OFF(8),
      L03: ON(16) + OFF(8),
      L04: ON(16) + OFF(8),
      L05: OFF(8) + ON(8) + OFF(8),
      L06: ON(16) + OFF(8),
      L07: OFF(16) + ON(8),
      L08: OFF(16) + ON(8),
      ...grid,
    },
    ...(treatments ? { treatments } : {}),
  };
}

const BASS_HOLD: MatrixTreatment = {
  layer: 'L03', section: 1, bar: 13, type: 'loop', params: { bars: 4, window_bars: 2, src_bar: 3 },
};

function lower(treatments?: MatrixTreatment[], grid?: Record<string, string>, m = manifest()) {
  return lowerMatrix(m, 'ab'.repeat(32), 5, baseMatrix(treatments, grid));
}
const handle = (id: string): string => layerTable(manifest()).layers.find((l) => l.id === id)!.handle;
const snapshot = (c: Record<string, unknown>): any[] => (c.plan as any).matrix.treatments ?? [];
const groove = (c: Record<string, unknown>): any => (c.blocks as any[])[0];
const loopsOf = (block: any): any[] => (block.treatments ?? []).filter((t: any) => t.type === 'loop');

/** block bar → source bar per stem_ref for a block's loop pieces. */
function sourceMaps(block: any, stemBars: number): Map<string, Map<number, number>> {
  const maps = new Map<string, Map<number, number>>();
  for (const t of loopsOf(block)) {
    const g = loopGeometry(t, block.length_bars, stemBars)!;
    const map = maps.get(t.stem_ref) ?? new Map<number, number>();
    for (let bar = g.startBar; bar <= g.endBar; bar++) {
      if (map.has(bar)) throw new Error(`overlap on ${t.stem_ref} bar ${bar}`);
      map.set(bar, loopSourceBarAt(g, bar)!);
    }
    maps.set(t.stem_ref, map);
  }
  return maps;
}

describe('loop normalization', () => {
  it('defaults a bare loop to the last 4 bars, a 1-bar window, frozen in phase', () => {
    const { contract } = lower([{ layer: 'L03', section: 1, type: 'loop' }]);
    expect(snapshot(contract)).toEqual([
      { layer: 'L03', section: 1, bar: 13, type: 'loop', params: { bars: 4, window_bars: 1, src_bar: 5 } },
    ]);
  });

  it('clamps window, range and source bar into the tile and the scene loop', () => {
    const { contract } = lower([
      { layer: 'L03', section: 1, bar: 15, type: 'loop', params: { bars: 8, window_bars: 9, src_bar: 99 } },
      { layer: 'L02', section: 'groove', bar: 8, type: 'loop', params: { bars: 2, window_bars: 2 } },
    ]);
    expect(snapshot(contract)).toEqual([
      // hats: in-phase default (bar 8 → source 8) clamped so a 2-bar window fits
      { layer: 'L02', section: 1, bar: 8, type: 'loop', params: { bars: 2, window_bars: 2, src_bar: 7 } },
      { layer: 'L03', section: 1, bar: 15, type: 'loop', params: { bars: 2, window_bars: 2, src_bar: 7 } },
    ]);
  });

  it('drops loops on silent bars or fill layers and clamps to the run they start in', () => {
    const { contract, repairs } = lower(
      [
        { layer: 'L05', section: 1, bar: 3, type: 'loop' },
        { layer: 'L06', section: 1, bar: 9, type: 'loop' },
        { layer: 'L04', section: 1, bar: 11, type: 'loop', params: { bars: 4 } },
      ],
      { L04: ON(12) + OFF(4) + OFF(8) }
    );
    expect(snapshot(contract)).toEqual([
      { layer: 'L04', section: 1, bar: 11, type: 'loop', params: { bars: 2, window_bars: 1, src_bar: 3 } },
    ]);
    const joined = repairs.join('\n');
    expect(joined).toContain(`treatment loop: ${handle('L05')} is silent at section 1 bar 3 — dropped`);
    expect(joined).toContain(`treatment loop: ${handle('L06')} is a fill layer`);
    expect(joined).toContain(`treatment loop on ${handle('L04')}: bars 11–14 clamped to 11–12 where it plays`);
  });
});

describe('harmonic hold in the lowering', () => {
  it('mirrors a harmonic loop onto every harmonic lane on the block, but snapshots only the authored loop', () => {
    const { contract } = lower([BASS_HOLD]);
    expect(groove(contract).treatments).toEqual([
      { stem_ref: BASS, bar: 13, type: 'loop', params: { bars: 4, window_bars: 2, src_bar: 3 } },
      { stem_ref: PADS, bar: 13, type: 'loop', params: { bars: 4, window_bars: 2, src_bar: 3, follows: BASS } },
      { stem_ref: KEYS, bar: 13, type: 'loop', params: { bars: 4, window_bars: 2, src_bar: 3, follows: BASS } },
      { stem_ref: KICK, bar: 15, type: 'fill_roll8', params: {} },
      { stem_ref: KICK, bar: 16, type: 'fill_roll16', params: {} },
    ]);
    expect(snapshot(contract)).toEqual([BASS_HOLD]);
    expect(JSON.stringify(contract.plan)).not.toContain('follows');
  });

  it('drops a clashing harmonic loop and a carving treatment inside a loop from the snapshot, with repairs', () => {
    const { contract, repairs } = lower([
      BASS_HOLD,
      { layer: 'L04', section: 1, bar: 15, type: 'loop', params: { bars: 2, window_bars: 1, src_bar: 1 } },
      { layer: 'L03', section: 1, bar: 16, type: 'stutter' },
      { layer: 'L02', section: 1, bar: 16, type: 'stutter' },
    ]);
    expect(snapshot(contract).map((t) => `${t.layer}:${t.type}@${t.bar}`)).toEqual(['L03:loop@13', 'L02:stutter@16']);
    expect(repairs).toContain(
      `section 1: loop on ${handle('L04')} at bar 15: repeats a different source bar than the harmonic ` +
        `loop on ${handle('L03')} at bar 15 (harmony holds together) — dropped`
    );
    expect(repairs).toContain(`section 1: stutter on ${handle('L03')} at bar 16 sits inside a loop — dropped`);
  });

  it('keeps drum loops independent of the harmony', () => {
    const { contract } = lower([
      BASS_HOLD,
      { layer: 'L02', section: 1, bar: 13, type: 'loop', params: { bars: 4, window_bars: 1, src_bar: 8 } },
    ]);
    const maps = sourceMaps(groove(contract), 8);
    expect([...maps.get('s_sc_a_1')!.values()]).toEqual([8, 8, 8, 8]);
    expect([...maps.get(PADS)!.values()]).toEqual([3, 4, 3, 4]);
  });
});

describe('seam fills and loops', () => {
  it('stands the auto roll down on bars the fill layer loops, and keeps the blend roll', () => {
    const both = lower([{ layer: 'L01', section: 1, bar: 15, type: 'loop', params: { bars: 2 } }]).contract;
    expect(groove(both).treatments).toEqual([
      { stem_ref: KICK, bar: 15, type: 'loop', params: { bars: 2, window_bars: 1, src_bar: 7 } },
    ]);
    const blend = (both.blocks as any[]).find((b) => b.kind === 'blend');
    expect(blend.lanes.some((l: any) => l.fill === 'stutter_roll')).toBe(true);

    const last = lower([{ layer: 'L01', section: 1, bar: 16, type: 'loop', params: { bars: 1 } }]).contract;
    expect(groove(last).treatments.map((t: any) => `${t.type}@${t.bar}`)).toEqual(['loop@16', 'fill_roll8@15']);
  });

  it('is deterministic, and loop-free matrices carry no loop artifacts', () => {
    expect(JSON.stringify(lower([BASS_HOLD]).contract)).toBe(JSON.stringify(lower([BASS_HOLD]).contract));
    const plain = JSON.stringify(lower().contract);
    expect(plain).not.toContain('"loop"');
    expect(plain).not.toContain('follows');
  });
});

describe('prompts', () => {
  it('teaches loops in the matrix, edit and redesign prompts and reports existing loops', () => {
    expect(buildMatrixPrompt(manifest()).prompt).toContain('LOOPS (hold a moment instead of playing through');
    expect(buildMatrixPrompt(manifest()).prompt).toContain('"type":"loop"');
    expect(buildMatrixPrompt(manifest()).prompt).toContain('Harmony holds together automatically');
    const edit = buildEditPrompt(manifest(), baseMatrix([BASS_HOLD]), 'hold the bass');
    expect(edit).toContain('loop (HOLD instead of playing through');
    expect(edit).toContain('Existing treatments: L03 s1 b13 loop (4 bars, window 2, src bar 3)');
    expect(edit).toContain('A1→B1: scene change (auto blend + fill), loop on L03');
    const redesign = buildRedesignPrompt(manifest(), baseMatrix([BASS_HOLD]), {});
    expect(redesign).toContain('Current treatments: L03 s1 b13 loop (4 bars, window 2, src bar 3)');
  });
});

describe('verbal loop edits', () => {
  it('a new harmonic loop replaces an overlapping one on another harmonic layer and leads the hold', () => {
    const edited = applyMatrixOps(manifest(), baseMatrix([BASS_HOLD]), [
      { op: 'set_treatment', layer: 'pad1', section: 'groove', bar: 13, type: 'loop', params: { bars: 4, window_bars: 1, src_bar: 1 } },
    ].map((op) => ({ ...op, layer: handle('L04') })) as never);
    expect(edited.matrix.treatments).toEqual([
      { layer: 'L04', section: 1, bar: 13, type: 'loop', params: { bars: 4, window_bars: 1, src_bar: 1 } },
    ]);
    expect(edited.notes).toContain(
      "loop on L03 in section 1 replaced — harmonic layers hold together and L04's loop leads now"
    );
    const block = groove(lowerMatrix(manifest(), 'ab'.repeat(32), 5, edited.matrix).contract);
    expect(loopsOf(block)).toEqual([
      { stem_ref: PADS, bar: 13, type: 'loop', params: { bars: 4, window_bars: 1, src_bar: 1 } },
      { stem_ref: BASS, bar: 13, type: 'loop', params: { bars: 4, window_bars: 1, src_bar: 1, follows: PADS } },
      { stem_ref: KEYS, bar: 13, type: 'loop', params: { bars: 4, window_bars: 1, src_bar: 1, follows: PADS } },
    ]);
  });

  it('replaces an overlapping loop on the same layer; a drum loop leaves the harmony alone', () => {
    const moved = applyMatrixOps(manifest(), baseMatrix([BASS_HOLD]), [
      { op: 'set_treatment', layer: 'L03', section: 1, bar: 11, type: 'loop', params: { bars: 4 } },
    ]);
    expect(moved.matrix.treatments).toEqual([
      { layer: 'L03', section: 1, bar: 11, type: 'loop', params: { bars: 4 } },
    ]);
    const drums = applyMatrixOps(manifest(), baseMatrix([BASS_HOLD]), [
      { op: 'set_treatment', layer: 'L01', section: 1, bar: 13, type: 'loop', params: { bars: 4 } },
    ]);
    expect(drums.matrix.treatments?.map((t) => t.layer)).toEqual(['L03', 'L01']);
  });

  it('clear_treatment hits a loop from any bar inside its range', () => {
    const cleared = applyMatrixOps(manifest(), baseMatrix([BASS_HOLD]), [
      { op: 'clear_treatment', layer: 'L03', section: 1, bar: 14 },
    ]);
    expect(cleared.matrix.treatments).toBeUndefined();
    expect(() =>
      applyMatrixOps(manifest(), baseMatrix([BASS_HOLD]), [{ op: 'clear_treatment', layer: 'L03', section: 1, bar: 10 }])
    ).toThrow(/applied nothing/);
  });
});

describe('locks, BAD-section checks, duel patches and re-pushes', () => {
  it('restores a locked section loop and notices a changed loop in a BAD section', () => {
    const locked = enforceLocks(baseMatrix([BASS_HOLD]), baseMatrix(), [1]);
    expect(locked.matrix.treatments).toEqual([BASS_HOLD]);
    expect(locked.notes.join(' ')).toContain('treatments restored');
    const moved = baseMatrix([{ ...BASS_HOLD, params: { bars: 4, window_bars: 2, src_bar: 1 } }]);
    expect(unchangedSections(baseMatrix([BASS_HOLD]), moved, [1])).toEqual([]);
    expect(unchangedSections(baseMatrix([BASS_HOLD]), baseMatrix([BASS_HOLD]), [1])).toEqual([1]);
  });

  it('patches a winning block back into the matrix without its mirrors, and re-lowers to the same loops', () => {
    const m = manifest();
    const block = groove(lowerMatrix(m, 'ab'.repeat(32), 5, baseMatrix([BASS_HOLD])).contract);
    const patched = patchMatrixSection(baseMatrix(), 0, block, layerTable(m).layers)!;
    expect((patched.treatments ?? []).filter((t) => t.type === 'loop')).toEqual([BASS_HOLD]);
    const relowered = groove(lowerMatrix(m, 'ab'.repeat(32), 5, patched).contract);
    expect(loopsOf(relowered)).toEqual(loopsOf(block));
  });

  it('clamps a loop onto a re-pushed shorter scene loop', () => {
    const { contract } = lower(
      [{ layer: 'L03', section: 1, bar: 13, type: 'loop', params: { bars: 4, window_bars: 2, src_bar: 7 } }],
      undefined,
      manifest(4)
    );
    expect(snapshot(contract)[0].params).toEqual({ bars: 4, window_bars: 2, src_bar: 3 });
    for (const t of loopsOf(groove(contract))) {
      expect(loopGeometry(t, 16, 4)).toEqual({
        startBar: t.bar, endBar: t.bar + t.params.bars - 1, windowBars: t.params.window_bars, srcBar: t.params.src_bar,
      });
    }
  });
});

describe('matrix property sweep (seeded)', () => {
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
  const CARVING: TreatmentType[] = ['fill_roll8', 'fill_roll16', 'stutter', 'reverse_bar', 'gap', 'hp_sweep'];

  it('lowers random grids + LLM-shaped loops into exact, audible, harmonically held blocks', () => {
    const m = manifest();
    const { layers } = layerTable(m);
    for (let seed = 1; seed <= 150; seed++) {
      const rand = mulberry32(seed);
      const int = (lo: number, hi: number): number => lo + Math.floor(rand() * (hi - lo + 1));
      const sections = [
        { label: 'intro', scene: 'S1', bars: [4, 8][int(0, 1)] },
        { label: 'drop', scene: 'S2', bars: [8, 16][int(0, 1)] },
        { label: 'groove', scene: 'S1', bars: [8, 16][int(0, 1)] },
      ];
      const total = sections.reduce((n, s) => n + s.bars, 0);
      const grid: Record<string, string> = {};
      for (const layer of layers) {
        grid[layer.id] = Array.from({ length: total }, () => (rand() < 0.65 ? '1' : '0')).join('');
      }
      const treatments: MatrixTreatment[] = [];
      for (let k = int(2, 10); k > 0; k--) {
        const layer = layers[int(0, layers.length - 1)];
        const section = int(1, 3);
        if (rand() < 0.6) {
          treatments.push({
            layer: rand() < 0.5 ? layer.id : layer.handle, section, bar: rand() < 0.2 ? undefined : int(0, 18),
            type: 'loop', params: { bars: int(0, 9), window_bars: int(0, 5), src_bar: int(0, 10) },
          });
        } else {
          treatments.push({ layer: layer.id, section, bar: int(1, 16), type: CARVING[int(0, CARVING.length - 1)] });
        }
      }
      const matrix: ArrangementMatrix = { sections, grid, treatments };
      const a = lowerMatrix(m, 'ab'.repeat(32), seed, matrix).contract;
      expect(JSON.stringify(lowerMatrix(m, 'ab'.repeat(32), seed, matrix).contract), `seed ${seed}`).toBe(JSON.stringify(a));
      expect(JSON.stringify(a.plan), `seed ${seed}`).not.toContain('follows');

      for (const block of (a.blocks as any[]).filter((b) => b.kind === 'section')) {
        const runs = new Map<string, Array<[number, number]>>();
        for (const lane of block.lanes) {
          const end = lane.exit_bar !== undefined ? lane.exit_bar - 1 : block.length_bars;
          runs.set(lane.stem_ref, [...(runs.get(lane.stem_ref) ?? []), [lane.enter_bar, end]]);
        }
        const maps = sourceMaps(block, 8); // throws on overlapping pieces
        for (const t of loopsOf(block)) {
          expect(loopGeometry(t, block.length_bars, 8), `seed ${seed}`).toEqual({
            startBar: t.bar, endBar: t.bar + t.params.bars - 1, windowBars: t.params.window_bars, srcBar: t.params.src_bar,
          });
          const inRun = (runs.get(t.stem_ref) ?? []).some(
            ([s, e]) => s <= t.bar && t.bar + t.params.bars - 1 <= e
          );
          expect(inRun, `seed ${seed} ${t.stem_ref}@${t.bar}`).toBe(true);
        }
        // The harmony holds: every harmonic lane audible on a held bar replays it.
        const held = new Map<number, number>();
        for (const [ref, map] of maps) {
          if (!HARMONIC.has(ref)) continue;
          for (const [bar, src] of map) {
            expect(held.get(bar) ?? src, `seed ${seed} bar ${bar}`).toBe(src);
            held.set(bar, src);
          }
        }
        for (const [ref, list] of runs) {
          if (!HARMONIC.has(ref)) continue;
          for (const [s, e] of list) {
            for (let bar = s; bar <= e; bar++) {
              if (held.has(bar)) expect(maps.get(ref)?.get(bar), `seed ${seed} ${ref} bar ${bar}`).toBe(held.get(bar));
            }
          }
        }
        // No carving trick — authored or auto seam fill — sounds on a looped bar of its layer.
        for (const t of block.treatments ?? []) {
          if (t.type === 'loop' || !['fill_roll8', 'fill_roll16', 'fill_accel', 'stutter', 'reverse_bar', 'gap', 'hp_sweep', 'lp_sweep', 'tape_stop'].includes(t.type)) continue;
          const span = t.type === 'hp_sweep' || t.type === 'lp_sweep' ? Number(t.params?.bars ?? 1) : 1;
          for (let bar = t.bar; bar < t.bar + span; bar++) {
            expect(maps.get(t.stem_ref)?.has(bar) ?? false, `seed ${seed} ${t.type}@${bar}`).toBe(false);
          }
        }
      }
    }
  });
});

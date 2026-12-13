/**
 * LLM matrix interface — prompt determinism, validation/repair, lowering.
 * The matrix is the LLM's entire vocabulary (layers × bars, labeled); the
 * lowering here is what turns it into a renderable contract, so its
 * invariants (exclusive exit_bar, scene-zeroing, handoff seams, empty-tile
 * floors, determinism) are the safety net under every LLM response.
 */
import { describe, expect, it } from 'vitest';

import type { BundleManifest } from '../manifest';
import {
  applyMatrixOps,
  buildEditPrompt,
  buildMatrixPrompt,
  lowerMatrix,
  MATRIX_TEMPLATE_ID,
} from '../matrix';

function manifest(): BundleManifest {
  const stem = (name: string, role: string, lufs: number) => ({
    content_hash: `${'0'.repeat(54)}${name.padEnd(10, 'x').slice(0, 10)}`,
    track_id: `t_${name}`,
    name,
    role,
    family: null,
    volume: 0.8,
    pan: 0,
    lufs_i: lufs,
  });
  return {
    manifest_version: 'bundle/0',
    project: { title: 'JF', bpm: 112, canonical_sample_rate: 48000 },
    files: [],
    scenes: [
      {
        scene_id: 'sc_a',
        name: 'groove',
        position: 0,
        bars: 8,
        time_signature: '4/4',
        key: 'C minor',
        genre: 'jazz funk',
        stems: [
          stem('kick', 'kick', -12),
          stem('bass', 'bass', -13),
          stem('keys', 'keys', -18),
          stem('lead', 'lead', -16),
        ],
      },
      {
        scene_id: 'sc_b',
        name: 'brass',
        position: 1,
        bars: 8,
        time_signature: '4/4',
        key: 'Eb major',
        genre: 'jazz funk',
        stems: [stem('kick2', 'kick', -13), stem('brass', 'brass', -16)],
      },
    ],
    performance_stack: [
      { position: 0, scene_id: 'sc_a', repeat_count: 1 },
      { position: 1, scene_id: 'sc_b', repeat_count: 1 },
    ],
  };
}

describe('buildMatrixPrompt', () => {
  const built = buildMatrixPrompt(manifest());

  it('is deterministic and labels every layer with scene + family', () => {
    expect(buildMatrixPrompt(manifest()).prompt).toBe(built.prompt);
    expect(built.layers).toHaveLength(6);
    expect(built.layers[0]).toMatchObject({ id: 'L01', sceneKey: 'S1', stemRef: 's_sc_a_0' });
    expect(built.sceneKeys).toEqual({ S1: 'sc_a', S2: 'sc_b' });
    // Raw roles surface as friendly unique handles in the prompt rows.
    expect(built.prompt).toContain('L01 kick1 "kick"');
    expect(built.layers[0].handle).toBe('kick1');
    // Handles number across scenes: sc_b's kick is kick2.
    expect(built.layers.find((l) => l.stemRef === 's_sc_b_0')?.handle).toBe('kick2');
    expect(built.prompt).toContain("The artist's own scene order");
    expect(built.prompt).toContain('STRICT JSON');
  });
});

describe('lowerMatrix', () => {
  const m = manifest();

  it('lowers sections + grid runs into blocks with exclusive exit bars', () => {
    const { contract } = lowerMatrix(m, 'ab'.repeat(32), 5, {
      sections: [
        { label: 'intro', scene: 'S1', bars: 8 },
        { label: 'peak', scene: 'S2', bars: 8 },
      ],
      grid: {
        // kick: bars 5-8 of the intro only → enter 5, exit undefined (to end)
        L01: '0000111100000000',
        // bass: bars 3-6 → enter 3, exit_bar 7 (EXCLUSIVE), fade out
        L02: '0011110000000000',
        // keys: whole intro
        L03: '1111111100000000',
        // lead: silent
        L04: '0000000000000000',
        // scene B: kick2 + brass all 8 bars
        L05: '0000000011111111',
        L06: '0000000011111111',
      },
    });
    expect(contract.plan).toMatchObject({ template_id: MATRIX_TEMPLATE_ID });
    const blocks = contract.blocks as any[];
    expect(blocks.map((b) => b.kind)).toEqual(['section', 'blend', 'section']);
    const intro = blocks[0];
    expect(intro.form_role).toBe('intro');
    const kick = intro.lanes.find((l: any) => l.stem_ref === 's_sc_a_0');
    expect(kick).toMatchObject({ enter_bar: 5, fade_in_beats: 4 });
    expect(kick.exit_bar).toBeUndefined();
    const bass = intro.lanes.find((l: any) => l.stem_ref === 's_sc_a_1');
    expect(bass).toMatchObject({ enter_bar: 3, exit_bar: 7, fade_out_beats: 4 });
    const lead = intro.lanes.filter((l: any) => l.stem_ref === 's_sc_a_3');
    expect(lead).toHaveLength(0);
  });

  it('splits multiple runs of one layer into multiple lanes', () => {
    const { contract } = lowerMatrix(m, 'ab'.repeat(32), 5, {
      sections: [{ label: 'groove', scene: 'S1', bars: 8 }],
      grid: { L01: '11001100', L02: '11111111', L03: '00000000', L04: '00000000' },
    });
    const lanes = (contract.blocks as any[])[0].lanes.filter(
      (l: any) => l.stem_ref === 's_sc_a_0'
    );
    expect(lanes).toHaveLength(2);
    expect(lanes[0]).toMatchObject({ enter_bar: 1, exit_bar: 3 });
    expect(lanes[1]).toMatchObject({ enter_bar: 5, exit_bar: 7 });
  });

  it('inserts a handoff blend at scene changes: groove holds, color crossfades', () => {
    const { contract } = lowerMatrix(m, 'ab'.repeat(32), 5, {
      sections: [
        { label: 'a', scene: 'S1', bars: 8 },
        { label: 'b', scene: 'S2', bars: 8 },
      ],
      grid: {
        L01: '1111111100000000',
        L02: '1111111100000000',
        L03: '1111111100000000',
        L04: '0000000000000000',
        L05: '0000000011111111',
        L06: '0000000011111111',
      },
    });
    const blend = (contract.blocks as any[]).find((b) => b.kind === 'blend');
    expect(blend.key_relationship).toBe('relative');
    const byDir = (d: string) => blend.lanes.filter((l: any) => l.direction === d).map((l: any) => l.stem_ref);
    expect(byDir('hold').sort()).toEqual(['s_sc_a_0', 's_sc_a_1']); // kick + bass
    expect(byDir('out')).toEqual(['s_sc_a_2']); // keys
    expect(byDir('in')).toEqual(['s_sc_b_1']); // brass (incoming kick2 waits for the downbeat)
    // Seam announcement: the held KICK rolls its final bar; bass holds straight.
    const laneFor = (ref: string) => blend.lanes.find((l: any) => l.stem_ref === ref);
    expect(laneFor('s_sc_a_0').fill).toBe('stutter_roll');
    expect(laneFor('s_sc_a_1').fill).toBeUndefined();
  });

  it('repairs: zeroes out-of-scene cells, pads rows, floors empty sections', () => {
    const { contract, repairs } = lowerMatrix(m, 'ab'.repeat(32), 5, {
      sections: [
        { label: 'a', scene: 'S1', bars: 8 },
        { label: 'empty', scene: 'S2', bars: 8 },
      ],
      grid: {
        L01: '11111111' + '11111111', // ON outside its scene → zeroed
        L02: '1111', // short row → padded
        L99: '1111111111111111', // unknown row → ignored
      },
    });
    const blocks = contract.blocks as any[];
    const sectionB = blocks[blocks.length - 1];
    // Empty S2 section floored with its groove (kick2).
    expect(sectionB.lanes.map((l: any) => l.stem_ref)).toContain('s_sc_b_0');
    expect(repairs.join(' ')).toContain('zeroed outside its scene');
    expect(repairs.join(' ')).toContain('ignored unknown grid row');
    expect(repairs.join(' ')).toContain('was empty');
    // The validated matrix (with repairs) is snapshotted into the plan.
    expect((contract.plan as any).matrix.grid.L01.slice(8)).toBe('00000000');
    expect((contract.plan as any).repairs.length).toBeGreaterThan(0);
  });

  it('drops unknown scenes and throws when nothing usable remains', () => {
    expect(() =>
      lowerMatrix(m, 'ab'.repeat(32), 5, {
        sections: [{ label: 'x', scene: 'S9', bars: 8 }],
        grid: {},
      })
    ).toThrow(/no usable sections/);
  });

  it('is deterministic', () => {
    const matrix = {
      sections: [
        { label: 'a', scene: 'S1', bars: 8 },
        { label: 'b', scene: 'S2', bars: 8 },
      ],
      grid: { L01: '1111111100000000', L05: '0000000011111111' },
    };
    const a = lowerMatrix(m, 'ab'.repeat(32), 5, matrix);
    const b = lowerMatrix(m, 'ab'.repeat(32), 5, matrix);
    expect(JSON.stringify(a.contract)).toBe(JSON.stringify(b.contract));
  });
});

describe('verbal edits — applyMatrixOps + fade/gain lowering', () => {
  const m = manifest();
  const base = {
    sections: [
      { label: 'groove', scene: 'S1', bars: 8 },
      { label: 'peak', scene: 'S2', bars: 8 },
    ],
    grid: {
      L01: '1111111100000000',
      L02: '1111111100000000',
      L03: '1111111100000000',
      L04: '0000000000000000',
      L05: '0000000011111111',
      L06: '0000000011111111',
    },
  };

  it('set_layer off zeroes exactly the named sections, by index or label', () => {
    const { matrix, applied } = applyMatrixOps(m, base, [
      { op: 'set_layer', layer: 'L01', sections: ['groove'], state: 'off' },
    ]);
    expect(applied).toBe(1);
    expect(matrix.grid.L01).toBe('0000000000000000');
    // Everything else untouched — surgical.
    expect(matrix.grid.L02).toBe(base.grid.L02);
    expect(matrix.sections).toEqual(base.sections);
  });

  it('set_layer on refuses cross-scene targets with a note', () => {
    const { matrix, notes, applied } = applyMatrixOps(m, base, [
      { op: 'set_layer', layer: 'L05', sections: [1, 2], state: 'on' },
    ]);
    expect(applied).toBe(1); // section 2 applied
    expect(matrix.grid.L05).toBe('0000000011111111');
    expect(notes.join(' ')).toContain('another scene');
  });

  it('set_fade + set_gain land in the matrix and lower into the contract', () => {
    const { matrix } = applyMatrixOps(m, base, [
      { op: 'set_fade', layer: 'L03', section: 1, fade: 'in', beats: 8 },
      { op: 'set_gain', layer: 'L06', db: -3 },
    ]);
    expect(matrix.fades).toEqual([{ layer: 'L03', section: 1, fade: 'in', beats: 8 }]);
    expect(matrix.gains).toEqual({ L06: -3 });
    const { contract } = lowerMatrix(m, 'ab'.repeat(32), 5, matrix);
    const groove = (contract.blocks as any[])[0];
    const keys = groove.lanes.find((l: any) => l.stem_ref === 's_sc_a_2');
    expect(keys.fade_in_beats).toBe(8); // fade-in from bar 1, override
    // brass trim: auto-mix target (-16) - measured (-16) = 0, plus -3 edit.
    expect((contract.mix as any).stem_gain_db['s_sc_b_1']).toBe(-3);
    // The edited matrix round-trips in the snapshot.
    expect((contract.plan as any).matrix.fades).toEqual(matrix.fades);
    expect((contract.plan as any).matrix.gains).toEqual(matrix.gains);
  });

  it('gains accumulate across successive edits and clamp at ±12', () => {
    const once = applyMatrixOps(m, base, [{ op: 'set_gain', layer: 'L06', db: -8 }]);
    const twice = applyMatrixOps(m, once.matrix, [{ op: 'set_gain', layer: 'L06', db: -8 }]);
    expect(twice.matrix.gains).toEqual({ L06: -12 });
  });

  it('resolves ops by friendly handle as well as Lnn id', () => {
    const { matrix, applied } = applyMatrixOps(m, base, [
      { op: 'set_layer', layer: 'kick1', sections: ['groove'], state: 'off' },
    ]);
    expect(applied).toBe(1);
    expect(matrix.grid.L01).toBe('0000000000000000');
  });

  it('lowered stem_refs carry the handle as name and the original as source_name', () => {
    const { contract } = lowerMatrix(m, 'ab'.repeat(32), 5, base);
    const refs = contract.stem_refs as Record<string, { name: string; source_name: string }>;
    expect(refs['s_sc_a_0']).toMatchObject({ name: 'kick1', source_name: 'kick' });
    expect(refs['s_sc_b_0']).toMatchObject({ name: 'kick2', source_name: 'kick2' });
    expect(refs['s_sc_a_2']).toMatchObject({ name: 'keys1', source_name: 'keys' });
  });

  it('throws when nothing applies, with the reasons', () => {
    expect(() =>
      applyMatrixOps(m, base, [
        { op: 'set_layer', layer: 'L99', sections: [1], state: 'off' },
      ])
    ).toThrow(/unknown layer/);
  });

  it('buildEditPrompt is deterministic and carries states + instruction', () => {
    const p1 = buildEditPrompt(m, base, 'remove the kick from groove');
    const p2 = buildEditPrompt(m, base, 'remove the kick from groove');
    expect(p1).toBe(p2);
    expect(p1).toContain('L01 kick1 "kick" [S1]: 1 -');
    expect(p1).toContain('handles (kick1, bass2');
    expect(p1).toContain('USER INSTRUCTION: remove the kick from groove');
    expect(p1).toContain('"op":"set_layer"');
  });
});

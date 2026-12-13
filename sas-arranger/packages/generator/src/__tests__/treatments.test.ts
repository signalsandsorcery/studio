/**
 * Treatment validation + lowering (brain-0.6.0): the optimistic repair rules
 * (drop-with-note, clamp, dedup, cap), per-type defaults, block emission,
 * seam-fill suppression, and snapshot determinism.
 */
import { describe, expect, it } from 'vitest';

import type { BundleManifest } from '../manifest';
import { lowerMatrix, type ArrangementMatrix, type MatrixTreatment } from '../matrix';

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
    project: { title: 'T', bpm: 120, canonical_sample_rate: 48000 },
    files: [],
    scenes: [
      {
        scene_id: 'sc_a',
        name: 'a',
        position: 0,
        bars: 8,
        time_signature: '4/4',
        key: 'C minor',
        genre: 'techno',
        stems: [stem('kick', 'kick', -12), stem('bass', 'bass', -13), stem('pads', 'pads', -19)],
      },
      {
        scene_id: 'sc_b',
        name: 'b',
        position: 1,
        bars: 8,
        time_signature: '4/4',
        key: 'C minor',
        genre: 'techno',
        stems: [stem('kick2', 'kick', -12), stem('keys', 'keys', -18)],
      },
    ],
    performance_stack: [
      { position: 0, scene_id: 'sc_a', repeat_count: 1 },
      { position: 1, scene_id: 'sc_b', repeat_count: 1 },
    ],
  };
}

const baseMatrix = (treatments?: MatrixTreatment[]): ArrangementMatrix => ({
  sections: [
    { label: 'groove', scene: 'S1', bars: 8 },
    { label: 'peak', scene: 'S2', bars: 8 },
  ],
  grid: {
    L01: '1111111100000000',
    L02: '1111111100000000',
    L03: '0000111100000000', // pads only bars 5-8
    L04: '0000000011111111',
    L05: '0000000011111111',
  },
  ...(treatments ? { treatments } : {}),
});

function lower(treatments?: MatrixTreatment[]) {
  return lowerMatrix(manifest(), 'ab'.repeat(32), 5, baseMatrix(treatments));
}

describe('treatment validation (optimistic repair)', () => {
  it('drops unknown layer/section/type with notes, keeps the rest', () => {
    const { contract, repairs } = lower([
      { layer: 'L99', section: 1, type: 'fill_roll8' },
      { layer: 'kick1', section: 'nope', type: 'fill_roll8' },
      { layer: 'kick1', section: 1, type: 'lazer_zap' as never },
      { layer: 'kick1', section: 1, type: 'fill_roll8' },
    ]);
    const treats = (contract.plan as any).matrix.treatments;
    expect(treats).toHaveLength(1);
    expect(treats[0]).toMatchObject({ layer: 'L01', section: 1, bar: 8, type: 'fill_roll8' });
    const joined = repairs.join(' | ');
    expect(joined).toContain('unknown layer');
    expect(joined).toContain('unknown section');
    expect(joined).toContain('unknown type');
  });

  it('resolves by handle, defaults bars per type, clamps params', () => {
    const { contract } = lower([
      { layer: 'kick1', section: 'groove', type: 'stutter', params: { repeats: 99 } },
      { layer: 'bass1', section: 1, type: 'gap', params: { beats: 999 } },
      { layer: 'pad1', section: 1, type: 'lp_sweep', params: { bars: 99, start_hz: 5 } },
    ]);
    const treats = (contract.plan as any).matrix.treatments;
    const stutter = treats.find((t: any) => t.type === 'stutter');
    expect(stutter).toMatchObject({ layer: 'L01', bar: 8, params: { repeats: 16 } });
    const gap = treats.find((t: any) => t.type === 'gap');
    expect(gap.params.beats).toBe(4); // clamped to qpb
    const sweep = treats.find((t: any) => t.type === 'lp_sweep');
    // pads play bars 5-8; sweep range clamped into the tile and hz clamped up.
    expect(sweep.params.bars).toBeLessThanOrEqual(8);
    expect(sweep.params.start_hz).toBe(20);
  });

  it('rejects treatments where the layer is silent, scene-mismatched, and dedups', () => {
    const { contract, repairs } = lower([
      { layer: 'pad1', section: 1, bar: 2, type: 'reverse_bar' }, // pads silent bars 1-4
      { layer: 'kick2', section: 1, type: 'fill_roll8' }, // kick2 lives in scene B
      { layer: 'kick1', section: 1, bar: 8, type: 'fill_roll8' },
      { layer: 'kick1', section: 1, bar: 8, type: 'stutter' }, // same slot — later wins
    ]);
    const treats = (contract.plan as any).matrix.treatments;
    expect(treats).toHaveLength(1);
    expect(treats[0].type).toBe('stutter');
    expect(repairs.join(' ')).toContain('silent');
    expect(repairs.join(' ')).toContain('another scene');
    expect(repairs.join(' ')).toContain('replaced by a later entry');
  });
});

describe('treatment lowering into blocks', () => {
  it('emits block.treatments with resolved stem_ref + block-local bar', () => {
    const { contract } = lower([{ layer: 'kick1', section: 1, bar: 6, type: 'fill_roll16' }]);
    const groove = (contract.blocks as any[])[0];
    expect(groove.treatments).toEqual([
      { stem_ref: 's_sc_a_0', bar: 6, type: 'fill_roll16', params: {} },
      // Escalating seam build: roll8 on N-1, roll16 on N (kicks — the
      // fixture has no snares/drums lane).
      { stem_ref: 's_sc_a_0', bar: 7, type: 'fill_roll8', params: {} },
      { stem_ref: 's_sc_a_0', bar: 8, type: 'fill_roll16', params: {} },
    ]);
    // Arrival section: no cymbals → no crash, but the keys layer provides
    // the dub impact stab on the downbeat.
    const peak = (contract.blocks as any[]).find(
      (b) => b.kind === 'section' && b.form_role === 'peak'
    );
    expect(peak.treatments).toEqual([
      {
        stem_ref: 's_sc_b_1',
        bar: 1,
        type: 'impact_hit',
        params: { taps: 6, decay: 0.6, room_size: 0.9, wet: 0.7 },
      },
    ]);
  });

  it('suppresses the automatic seam fill when the final bar carries a treatment', () => {
    const withTreatment = lower([{ layer: 'kick1', section: 1, bar: 8, type: 'fill_accel' }]);
    const blend = (withTreatment.contract.blocks as any[]).find((b) => b.kind === 'blend');
    expect(blend.lanes.every((l: any) => l.fill === undefined)).toBe(true);

    const without = lower();
    const plainBlend = (without.contract.blocks as any[]).find((b) => b.kind === 'blend');
    expect(plainBlend.lanes.some((l: any) => l.fill === 'stutter_roll')).toBe(true);
  });

  it('mid-section treatments leave the seam fill alone', () => {
    const { contract } = lower([{ layer: 'kick1', section: 1, bar: 4, type: 'stutter' }]);
    const blend = (contract.blocks as any[]).find((b) => b.kind === 'blend');
    expect(blend.lanes.some((l: any) => l.fill === 'stutter_roll')).toBe(true);
  });

  it('is deterministic and sorted in the snapshot', () => {
    const treatments: MatrixTreatment[] = [
      { layer: 'bass1', section: 1, bar: 4, type: 'gap' },
      { layer: 'kick1', section: 1, bar: 2, type: 'stutter' },
    ];
    const a = lower(treatments);
    const b = lower(treatments);
    expect(JSON.stringify(a.contract)).toBe(JSON.stringify(b.contract));
    const snap = (a.contract.plan as any).matrix.treatments;
    expect(snap.map((t: any) => t.bar)).toEqual([2, 4]); // sorted by bar
  });

  it('treatment-free input still plans seam hits; seamHits:false restores clean blocks', () => {
    const { contract } = lower();
    // The USER treatment pool stays empty — seam hits live only on blocks.
    expect((contract.plan as any).matrix.treatments).toBeUndefined();
    const groove = (contract.blocks as any[])[0];
    expect(groove.treatments).toEqual([
      { stem_ref: 's_sc_a_0', bar: 7, type: 'fill_roll8', params: {} },
      { stem_ref: 's_sc_a_0', bar: 8, type: 'fill_roll16', params: {} },
    ]);
    const off = lowerMatrix(manifest(), 'ab'.repeat(32), 5, baseMatrix(), undefined, {
      seamHits: false,
    }).contract;
    for (const block of off.blocks as any[]) {
      expect(block.treatments).toBeUndefined();
    }
  });

  it('plans a crash_wash on the arrival downbeat when a cymbals layer exists', () => {
    const m = manifest();
    m.scenes[1].stems.push({
      content_hash: `${'0'.repeat(54)}crashxxxxx`,
      track_id: 't_crash',
      name: 'crash',
      role: 'cymbal-crash',
      family: null,
      volume: 0.8,
      pan: 0,
      lufs_i: -18,
    } as never);
    const { contract } = lowerMatrix(m, 'ab'.repeat(32), 5, baseMatrix());
    const peak = (contract.blocks as any[]).find(
      (b) => b.kind === 'section' && b.form_role === 'peak'
    );
    const crash = peak.treatments.find((tr: any) => tr.type === 'crash_wash');
    expect(crash).toMatchObject({ stem_ref: 's_sc_b_2', bar: 1 });
  });
});

describe('verbal treatment ops', () => {
  const opsLower = async () => (await import('../matrix')).applyMatrixOps;

  it('set_treatment upserts by (layer, section, bar) and lowers', async () => {
    const applyOps = await opsLower();
    const first = applyOps(manifest(), baseMatrix(), [
      { op: 'set_treatment', layer: 'kick1', section: 'groove', bar: 8, type: 'fill_roll8' },
    ]);
    expect(first.applied).toBe(1);
    expect(first.matrix.treatments).toHaveLength(1);
    // Upsert: same slot replaced, not duplicated.
    const second = applyOps(manifest(), first.matrix, [
      { op: 'set_treatment', layer: 'L01', section: 1, bar: 8, type: 'stutter', params: { repeats: 4 } },
    ]);
    expect(second.matrix.treatments).toHaveLength(1);
    expect(second.matrix.treatments![0]).toMatchObject({ type: 'stutter', bar: 8 });
    // And it lowers into the block.
    const { contract } = lowerMatrix(manifest(), 'ab'.repeat(32), 5, second.matrix);
    const groove = (contract.blocks as any[])[0];
    expect(groove.treatments[0]).toMatchObject({ stem_ref: 's_sc_a_0', type: 'stutter' });
  });

  it('clear_treatment supports layer/bar wildcards and notes zero matches', async () => {
    const applyOps = await opsLower();
    const seeded = applyOps(manifest(), baseMatrix(), [
      { op: 'set_treatment', layer: 'kick1', section: 1, bar: 4, type: 'stutter' },
      { op: 'set_treatment', layer: 'bass1', section: 1, bar: 8, type: 'gap' },
    ]);
    expect(seeded.matrix.treatments).toHaveLength(2);
    const cleared = applyOps(manifest(), seeded.matrix, [
      { op: 'clear_treatment', section: 1 },
    ]);
    expect(cleared.matrix.treatments).toBeUndefined();

    expect(() =>
      applyOps(manifest(), baseMatrix(), [{ op: 'clear_treatment', section: 1 }])
    ).toThrow(/applied nothing/);
  });

  it('set_treatment rejects unknown types with a note', async () => {
    const applyOps = await opsLower();
    expect(() =>
      applyOps(manifest(), baseMatrix(), [
        { op: 'set_treatment', layer: 'kick1', section: 1, type: 'lazer' as never },
      ])
    ).toThrow(/unknown type/);
  });

  it('buildEditPrompt lists treatments vocabulary and existing entries', async () => {
    const { buildEditPrompt } = await import('../matrix');
    const withTreatment = baseMatrix([
      { layer: 'L01', section: 1, bar: 8, type: 'fill_roll8' },
    ]);
    const prompt = buildEditPrompt(manifest(), withTreatment, 'add a fill');
    expect(prompt).toContain('set_treatment');
    expect(prompt).toContain('clear_treatment');
    expect(prompt).toContain('fill_accel');
    expect(prompt).toContain('Existing treatments: L01 s1 b8 fill_roll8');
    expect(prompt).toContain('seasoning, not the meal');
  });
});

describe('style directive', () => {
  it('renders a binding STYLE block and treatments vocabulary in the prompt', async () => {
    const { buildMatrixPrompt } = await import('../matrix');
    const styled = buildMatrixPrompt(manifest(), { style: 'hard beat heavy mix' });
    expect(styled.prompt).toContain('STYLE DIRECTIVE (binding');
    expect(styled.prompt).toContain('hard beat heavy mix');
    expect(styled.prompt).toContain('TREATMENTS (you are also the DRUMMER');
    expect(styled.prompt).toContain('"treatments":[{"layer"');
    const plain = buildMatrixPrompt(manifest());
    expect(plain.prompt).not.toContain('STYLE DIRECTIVE');
    // Deterministic either way.
    expect(buildMatrixPrompt(manifest(), { style: 'hard beat heavy mix' }).prompt).toBe(
      styled.prompt
    );
  });

  it('snapshots plan.style through lowerMatrix', async () => {
    const { lowerMatrix: lm } = await import('../matrix');
    const { contract } = lm(manifest(), 'ab'.repeat(32), 5, baseMatrix(), undefined, {
      style: 'sparse and moody',
    });
    expect((contract.plan as any).style).toBe('sparse and moody');
    const bare = lm(manifest(), 'ab'.repeat(32), 5, baseMatrix());
    expect((bare.contract.plan as any).style).toBeUndefined();
  });
});

describe('locks (mechanical enforcement)', () => {
  it('overwrites locked columns/fades/treatments from the baseline with notes', async () => {
    const { enforceLocks } = await import('../matrix');
    const baseline = baseMatrix([{ layer: 'L01', section: 1, bar: 8, type: 'fill_roll8' }]);
    baseline.fades = [{ layer: 'L03', section: 1, fade: 'in', beats: 8 }];
    const tampered = JSON.parse(JSON.stringify(baseline));
    tampered.grid.L01 = '0000000000000000'; // LLM silenced the locked kick
    tampered.treatments = []; // and dropped its fill
    tampered.fades = [];
    tampered.sections[0].label = 'renamed';
    const result = enforceLocks(baseline, tampered, [1]);
    expect(result.rejected).toBe(false);
    expect(result.matrix.grid.L01.slice(0, 8)).toBe('11111111');
    expect(result.matrix.grid.L01.slice(8)).toBe('00000000'); // unlocked half untouched
    expect(result.matrix.sections[0].label).toBe('groove');
    expect(result.matrix.treatments).toHaveLength(1);
    expect(result.matrix.fades).toHaveLength(1);
    expect(result.notes.join(' ')).toContain('column restored');
  });

  it('repairs a resized/re-scened locked section by splicing the baseline back', async () => {
    const { enforceLocks } = await import('../matrix');
    const baseline = baseMatrix();
    const resized = JSON.parse(JSON.stringify(baseline));
    // A coherent model response for [4, 8] bars — 12-char rows.
    resized.sections[0].bars = 4; // model shrank the locked groove…
    resized.grid.L01 = '1010' + '00000000'; // …and rewrote its cells
    resized.grid.L02 = '1111' + '00000000';
    resized.grid.L03 = '0011' + '00000000';
    resized.grid.L04 = '0000' + '11111111';
    resized.grid.L05 = '0000' + '11111111';
    const result = enforceLocks(baseline, resized, [1]);
    expect(result.rejected).toBe(false);
    expect(result.matrix.sections[0].bars).toBe(8);
    expect(result.matrix.grid.L01).toBe(baseMatrix().grid.L01.slice(0, 8) + resized.grid.L01.slice(4));
    expect(result.notes.join(' ')).toContain('shape repaired');
    // Section 2's cells stay exactly where the model put them.
    expect(result.matrix.grid.L05.slice(8)).toBe(resized.grid.L05.slice(4));
  });

  it('rejects only when a locked index does not exist in the response', async () => {
    const { enforceLocks } = await import('../matrix');
    const baseline = baseMatrix();
    const shrunk = JSON.parse(JSON.stringify(baseline));
    shrunk.sections = [shrunk.sections[0]]; // model dropped section 2 entirely
    const result = enforceLocks(baseline, shrunk, [2]);
    expect(result.rejected).toBe(true);
    expect(result.rejection).toContain('locked section 2 does not exist');
  });

  it('per-layer gains are exempt from locks', async () => {
    const { enforceLocks } = await import('../matrix');
    const baseline = baseMatrix();
    const next = JSON.parse(JSON.stringify(baseline));
    next.gains = { L01: -6 };
    const result = enforceLocks(baseline, next, [1]);
    expect(result.rejected).toBe(false);
    expect(result.matrix.gains).toEqual({ L01: -6 });
  });

  it('applyMatrixOps refuses ops targeting locked sections', async () => {
    const { applyMatrixOps: apply } = await import('../matrix');
    const result = apply(
      manifest(),
      baseMatrix(),
      [
        { op: 'set_layer', layer: 'kick1', sections: [1], state: 'off' },
        { op: 'set_layer', layer: 'kick2', sections: [2], state: 'off' },
      ],
      { lockedSections: [1] }
    );
    expect(result.applied).toBe(1); // only section 2 op landed
    expect(result.matrix.grid.L01).toBe(baseMatrix().grid.L01); // locked untouched
    expect(result.notes.join(' ')).toContain('section 1 is locked');
  });
});

describe('buildRedesignPrompt', () => {
  it('carries state, locks, reroll priority, feedback, and style', async () => {
    const { buildRedesignPrompt } = await import('../matrix');
    const prompt = buildRedesignPrompt(manifest(), baseMatrix(), {
      style: 'hard and heavy',
      feedback: ['user marked "peak" BAD', 'user previously asked: "more drums"'],
      lockedSections: [1],
      rerollSections: [2],
      instruction: 'make it hit harder',
    });
    expect(prompt).toContain('THIS IS A REDESIGN');
    expect(prompt).toContain('LOCKED SECTIONS: 1');
    expect(prompt).toContain('restored automatically');
    expect(prompt).toContain('REDESIGN PRIORITY: the user rejected section(s) 2');
    expect(prompt).toContain('user marked "peak" BAD');
    expect(prompt).toContain('STYLE DIRECTIVE');
    expect(prompt).toContain('USER INSTRUCTION for this redesign: make it hit harder');
    // Deterministic.
    expect(
      buildRedesignPrompt(manifest(), baseMatrix(), {
        style: 'hard and heavy',
        feedback: ['user marked "peak" BAD', 'user previously asked: "more drums"'],
        lockedSections: [1],
        rerollSections: [2],
        instruction: 'make it hit harder',
      })
    ).toBe(prompt);
  });
});

describe('scene-aware section identity', () => {
  it('stamps scene_name into snapshot sections and section blocks', async () => {
    const { lowerMatrix: lower } = await import('../matrix');
    const { contract } = lower(manifest(), 'h'.repeat(64), 1, baseMatrix());
    const plan = contract.plan as {
      matrix: { sections: Array<{ label: string; scene: string; scene_name?: string }> };
    };
    expect(plan.matrix.sections.map((s) => s.scene_name)).toEqual(['a', 'b']);
    const sectionBlocks = (contract.blocks as Array<{ kind: string; scene_name?: string }>).filter(
      (b) => b.kind === 'section'
    );
    expect(sectionBlocks.map((b) => b.scene_name)).toEqual(['a', 'b']);
  });

  it('resolves section refs by source scene name ("scene a" and bare "b")', async () => {
    const { applyMatrixOps: apply } = await import('../matrix');
    const result = apply(manifest(), baseMatrix(), [
      { op: 'set_layer', layer: 'kick1', sections: ['scene a'], state: 'off' },
      { op: 'set_layer', layer: 'keys1', sections: ['b'], state: 'off' },
    ]);
    expect(result.applied).toBe(2);
    expect(result.matrix.grid.L01.slice(0, 8)).toBe('00000000'); // section 1 via "scene a"
    expect(result.matrix.grid.L05.slice(8)).toBe('00000000'); // section 2 via scene name "b"
  });

  it('labels still win over scene names, and set_style is a noted no-op', async () => {
    const { applyMatrixOps: apply } = await import('../matrix');
    const result = apply(manifest(), baseMatrix(), [
      { op: 'set_layer', layer: 'kick1', sections: ['groove'], state: 'off' },
      { op: 'set_style', style: 'hard techno, start with scene b' },
    ]);
    expect(result.applied).toBe(1);
    expect(result.notes.join(' ')).toContain('set_style is handled as a redesign upstream');
  });

  it('edit prompt teaches scene addressing with real scene names', async () => {
    const { buildEditPrompt } = await import('../matrix');
    const prompt = buildEditPrompt(manifest(), baseMatrix(), 'anything');
    expect(prompt).toContain('scene "a"');
    expect(prompt).toContain('= every section from that scene');
    expect(prompt).toContain('"op":"set_style"');
  });
});

describe('section handles (A1, B2 — scene-based instances)', () => {
  it('assigns letter=scene (manifest order), number=instance (timeline order)', async () => {
    const { assignSectionHandles } = await import('../labels');
    const handles = assignSectionHandles(manifest(), ['sc_a', 'sc_b', 'sc_a', 'sc_a', 'sc_b']);
    expect(handles).toEqual(['A1', 'B1', 'A2', 'A3', 'B2']);
  });

  it('stamps handles into snapshot sections, section blocks, and blend seam labels', async () => {
    const { lowerMatrix: lower } = await import('../matrix');
    const m = baseMatrix();
    m.sections = [
      { label: 'groove', scene: 'S1', bars: 8 },
      { label: 'peak', scene: 'S2', bars: 8 },
      { label: 'reprise', scene: 'S1', bars: 8 },
    ];
    m.grid = {
      L01: '111111110000000011111111',
      L02: '111111110000000011111111',
      L03: '000011110000000000001111',
      L04: '000000001111111100000000',
      L05: '000000001111111100000000',
    };
    const { contract } = lower(manifest(), 'h'.repeat(64), 1, m);
    const plan = contract.plan as { matrix: { sections: Array<{ handle?: string }> } };
    expect(plan.matrix.sections.map((s) => s.handle)).toEqual(['A1', 'B1', 'A2']);
    const blocks = contract.blocks as Array<{
      kind: string;
      section_handle?: string;
      seam_label?: string;
    }>;
    expect(blocks.filter((b) => b.kind === 'section').map((b) => b.section_handle)).toEqual([
      'A1', 'B1', 'A2',
    ]);
    expect(blocks.filter((b) => b.kind === 'blend').map((b) => b.seam_label)).toEqual([
      'A1→B1', 'B1→A2',
    ]);
  });

  it('resolveSections matches handles first, and prompts teach them', async () => {
    const { applyMatrixOps: apply, buildEditPrompt } = await import('../matrix');
    const result = apply(manifest(), baseMatrix(), [
      // "b1" (case-insensitive handle) must hit section 2 — proven by the
      // scene-mismatch note naming section 2, since kick1 lives in scene A.
      { op: 'set_layer', layer: 'kick1', sections: ['b1'], state: 'on' },
      { op: 'set_fade', layer: 'keys1', section: 'B1', fade: 'in', beats: 8 },
    ]);
    expect(result.applied).toBe(1);
    expect(result.notes.join(' ')).toContain('another scene than section 2');
    expect(result.matrix.fades).toEqual([{ layer: 'L05', section: 2, fade: 'in', beats: 8 }]);
    const prompt = buildEditPrompt(manifest(), baseMatrix(), 'x');
    expect(prompt).toContain('A1 (section 1)');
    expect(prompt).toContain('B1 (section 2)');
    expect(prompt).toContain('sections by HANDLE first');
  });
});

describe('TRANSITIONS prompt block', () => {
  it('describes each boundary and appears in both edit and redesign prompts', async () => {
    const { buildEditPrompt, buildRedesignPrompt } = await import('../matrix');
    const m = baseMatrix([{ layer: 'kick1', section: 1, bar: 8, type: 'fill_roll16' }]);
    m.fades = [{ layer: 'L05', section: 2, fade: 'in', beats: 8 }];
    const edit = buildEditPrompt(manifest(), m, 'x');
    expect(edit).toContain('TRANSITIONS (users thumb these as');
    expect(edit).toContain('A1→B1: scene change (auto blend + fill), fill_roll16 on kick1, L05 fades in 8b');
    expect(edit).toContain('Do not rewrite whole sections for a seam complaint');
    const redesign = buildRedesignPrompt(manifest(), m, {});
    expect(redesign).toContain('A1→B1: scene change');
    // Deterministic.
    expect(buildRedesignPrompt(manifest(), m, {})).toBe(redesign);
  });
});

describe('hybrid AI seams (bed_request, Gate 0.75 scored recipe)', () => {
  it('emits bed_request + drums-and-fills-only blend lanes when aiSeams is on', async () => {
    const { lowerMatrix: lower } = await import('../matrix');
    const { contract } = lower(manifest(), 'h'.repeat(64), 7, baseMatrix(), undefined, {
      aiSeams: true,
    });
    const blend = (contract.blocks as Array<Record<string, unknown>>).find(
      (b) => b.kind === 'blend'
    ) as {
      bed_request?: { context_bars: number; prompt: string; seed: number; fade_ms: number };
      lanes: Array<{ stem_ref: string; direction: string }>;
    };
    expect(blend.bed_request).toBeDefined();
    expect(blend.bed_request?.context_bars).toBe(8);
    expect(blend.bed_request?.fade_ms).toBe(12);
    expect(blend.bed_request?.prompt).toContain('120 bpm');
    expect(blend.bed_request?.prompt).toContain('techno');
    // The bed is the only non-percussion voice: no 'in'/'out' lanes, and no
    // bass holds — only bucket-0 drums (kick1 holds; bass1/pad1 excluded).
    expect(blend.lanes.every((l) => l.direction === 'hold')).toBe(true);
    expect(blend.lanes.map((l) => l.stem_ref)).toEqual(['s_sc_a_0']);
  });

  it('is byte-identical to today when aiSeams is off (default)', async () => {
    const { lowerMatrix: lower } = await import('../matrix');
    const off = lower(manifest(), 'h'.repeat(64), 7, baseMatrix()).contract;
    const explicit = lower(manifest(), 'h'.repeat(64), 7, baseMatrix(), undefined, {
      aiSeams: false,
    }).contract;
    expect(JSON.stringify(off)).toBe(JSON.stringify(explicit));
    const blend = (off.blocks as Array<Record<string, unknown>>).find((b) => b.kind === 'blend');
    expect(blend && 'bed_request' in blend).toBe(false);
  });

  it('bed seed is deterministic from (contract seed, blend index)', async () => {
    const { lowerMatrix: lower } = await import('../matrix');
    const a = lower(manifest(), 'h'.repeat(64), 7, baseMatrix(), undefined, { aiSeams: true });
    const b = lower(manifest(), 'h'.repeat(64), 7, baseMatrix(), undefined, { aiSeams: true });
    const seedOf = (c: Record<string, unknown>): number =>
      ((c.blocks as Array<Record<string, unknown>>).find((x) => x.kind === 'blend') as {
        bed_request: { seed: number };
      }).bed_request.seed;
    expect(seedOf(a.contract)).toBe(seedOf(b.contract));
    const other = lower(manifest(), 'h'.repeat(64), 8, baseMatrix(), undefined, { aiSeams: true });
    expect(seedOf(other.contract)).not.toBe(seedOf(a.contract));
  });
});

describe('stem_pan (pan-neutral freeze, cloud re-pan)', () => {
  it('emits only nonzero pans, keyed by ref', async () => {
    const { lowerMatrix: lower } = await import('../matrix');
    const m = manifest();
    (m.scenes[0].stems[2] as { pan?: number }).pan = -0.62; // pads left
    (m.scenes[1].stems[1] as { pan?: number }).pan = 0.35; // keys right
    const { contract } = lower(m, 'h'.repeat(64), 1, baseMatrix());
    const mix = contract.mix as { stem_pan?: Record<string, number> };
    expect(mix.stem_pan).toEqual({ s_sc_a_2: -0.62, s_sc_b_1: 0.35 });
  });

  it('all-centre projects emit NO stem_pan field (contract unchanged)', async () => {
    const { lowerMatrix: lower } = await import('../matrix');
    const { contract } = lower(manifest(), 'h'.repeat(64), 1, baseMatrix());
    expect('stem_pan' in (contract.mix as Record<string, unknown>)).toBe(false);
  });
});

describe('escalating builds + dub impact hits (brain-0.10.0)', () => {
  it('plans roll8 on N-1 + roll16 on N + impact_hit stab on the arrival', () => {
    const m = manifest();
    (m.scenes[1].stems[1] as { role?: string }).role = 'keys'; // harmonic stab source
    const { contract } = lowerMatrix(m, 'ab'.repeat(32), 5, baseMatrix());
    const groove = (contract.blocks as any[])[0];
    const bars = groove.treatments.map((t: any) => `${t.type}@${t.bar}`);
    expect(bars).toContain('fill_roll8@7');
    expect(bars).toContain('fill_roll16@8');
    const peak = (contract.blocks as any[]).find(
      (b) => b.kind === 'section' && b.form_role === 'peak'
    );
    const stab = peak.treatments.find((t: any) => t.type === 'impact_hit');
    expect(stab).toMatchObject({
      stem_ref: 's_sc_b_1',
      bar: 1,
      params: { taps: 6, decay: 0.6, room_size: 0.9, wet: 0.7 },
    });
  });

  it('additive hits pass validation on non-playing layers (user vocabulary)', () => {
    const { contract, repairs } = lower([
      // pads are silent in bars 1-4 — an impact_hit there is still valid.
      { layer: 'pad1', section: 1, bar: 1, type: 'impact_hit' },
    ]);
    const treats = (contract.plan as any).matrix.treatments;
    expect(treats.some((t: any) => t.type === 'impact_hit')).toBe(true);
    expect(repairs.join(' ')).not.toContain('silent');
  });
});

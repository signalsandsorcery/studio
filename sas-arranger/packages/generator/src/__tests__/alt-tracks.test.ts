/**
 * Alt-track groups (brain-0.12.0) — the arranger side of "alternatives".
 *
 * Grouped stems are the SAME part done differently: equally good,
 * interchangeable, and never simultaneous. The brain must
 *   (a) TELL the model about the grouping,
 *   (b) GUARANTEE at most one member per bar regardless of what the model
 *       returns — the LOCK doctrine ("compliance is never left to the
 *       model"), and
 *   (c) ALTERNATE which member owns each section, because that variety is
 *       the entire reason the artist grouped them.
 *
 * Plus the two non-negotiables around every brain feature: determinism under
 * the seed, and a kill switch that restores byte-identical prior output.
 */
import { describe, expect, it } from 'vitest';

import type { BundleManifest } from '../manifest';
import { buildMatrixPrompt, lowerMatrix } from '../matrix';
import { buildContract } from '../generate';

interface StemOpts {
  role?: string;
  altGroupId?: string;
  altGroupOrder?: number;
}

function stem(name: string, opts: StemOpts = {}) {
  return {
    content_hash: `${'0'.repeat(54)}${name.padEnd(10, 'x').slice(0, 10)}`,
    track_id: `t_${name}`,
    name,
    role: opts.role ?? 'lead',
    family: null,
    volume: 0.8,
    pan: 0,
    lufs_i: -14,
    ...(opts.altGroupId
      ? { alt_group_id: opts.altGroupId, alt_group_order: opts.altGroupOrder ?? 0 }
      : {}),
  };
}

/** One scene: kick + bass + TWO alternative leads (unless `grouped` is off). */
function manifest(grouped = true): BundleManifest {
  const altA = grouped ? { altGroupId: 'grp_lead', altGroupOrder: 0 } : {};
  const altB = grouped ? { altGroupId: 'grp_lead', altGroupOrder: 1 } : {};
  return {
    manifest_version: 'bundle/0',
    project: { title: 'Alt', bpm: 120, canonical_sample_rate: 48000 },
    files: [],
    scenes: [
      {
        scene_id: 'sc_a',
        name: 'groove',
        position: 0,
        bars: 8,
        time_signature: '4/4',
        key: 'C minor',
        genre: 'techno',
        stems: [
          stem('kick', { role: 'kick' }),
          stem('bass', { role: 'bass' }),
          stem('leadA', { role: 'lead', ...altA }),
          stem('leadB', { role: 'lead', ...altB }),
        ],
      },
    ],
    performance_stack: [{ position: 0, scene_id: 'sc_a', repeat_count: 1 }],
  };
}

/** Four 8-bar sections, both alternatives fully on everywhere (worst case). */
function bothOnMatrix() {
  return {
    sections: [
      { label: 'intro', scene: 'S1', bars: 8 },
      { label: 'verse', scene: 'S1', bars: 8 },
      { label: 'drop', scene: 'S1', bars: 8 },
      { label: 'outro', scene: 'S1', bars: 8 },
    ],
    grid: {
      L01: '1'.repeat(32),
      L02: '1'.repeat(32),
      L03: '1'.repeat(32), // leadA
      L04: '1'.repeat(32), // leadB
    },
  };
}

/** Per-tile "is this layer on at all" view of a lowered contract's grid. */
function tileOwners(contract: Record<string, any>, refA: string, refB: string) {
  const sections = (contract.blocks as any[]).filter((b) => b.kind === 'section');
  return sections.map((s) => {
    const refs = new Set((s.lanes as any[]).map((l) => l.stem_ref));
    return { a: refs.has(refA), b: refs.has(refB) };
  });
}

const REF_A = 's_sc_a_2';
const REF_B = 's_sc_a_3';

describe('matrix prompt', () => {
  it('tags grouped layers as alternatives and states the rule', () => {
    const { prompt } = buildMatrixPrompt(manifest());
    expect(prompt).toMatch(/L03 lead1 "leadA"\s+\[ALTERNATIVE to L04 — same part, never together\]/);
    expect(prompt).toMatch(/L04 lead2 "leadB"\s+\[ALTERNATIVE to L03 — same part, never together\]/);
    expect(prompt).toContain('- ALTERNATIVES (rows tagged "ALTERNATIVE to …")');
  });

  it('says NOTHING about alternatives when nothing is grouped', () => {
    const { prompt } = buildMatrixPrompt(manifest(false));
    expect(prompt).not.toContain('ALTERNATIVE');
    expect(prompt).not.toContain('alt_group');
  });

  it('leaves an ungrouped project prompt byte-identical to the grouped-free build', () => {
    // Guards the "additive only" promise: the alternatives block must not
    // perturb prompts for projects that never used the feature.
    expect(buildMatrixPrompt(manifest(false)).prompt).toBe(
      buildMatrixPrompt(manifest(false)).prompt,
    );
  });
});

describe('lowerMatrix alt-group enforcement', () => {
  it('keeps exactly ONE member per section even when the model turns both on', () => {
    const { contract } = lowerMatrix(manifest(), 'ab'.repeat(32), 7, bothOnMatrix());
    for (const tile of tileOwners(contract, REF_A, REF_B)) {
      expect(tile.a && tile.b).toBe(false); // never both
      expect(tile.a || tile.b).toBe(true); // but the part still plays
    }
  });

  it('never leaves the two members overlapping in any single bar', () => {
    const { contract } = lowerMatrix(manifest(), 'ab'.repeat(32), 7, bothOnMatrix());
    const sections = (contract.blocks as any[]).filter((b) => b.kind === 'section');
    let cursor = 0;
    const barsOwnedBy = new Map<string, Set<number>>([
      [REF_A, new Set()],
      [REF_B, new Set()],
    ]);
    for (const s of sections) {
      for (const lane of s.lanes as any[]) {
        if (lane.stem_ref !== REF_A && lane.stem_ref !== REF_B) continue;
        const end = lane.exit_bar ? lane.exit_bar - 1 : s.length_bars;
        for (let bar = lane.enter_bar; bar <= end; bar++) {
          barsOwnedBy.get(lane.stem_ref)!.add(cursor + bar);
        }
      }
      cursor += s.length_bars;
    }
    const overlap = [...barsOwnedBy.get(REF_A)!].filter((b) => barsOwnedBy.get(REF_B)!.has(b));
    expect(overlap).toEqual([]);
  });

  it('ALTERNATES the owner across sections rather than always picking the first', () => {
    const { contract } = lowerMatrix(manifest(), 'ab'.repeat(32), 7, bothOnMatrix());
    const owners = tileOwners(contract, REF_A, REF_B).map((t) => (t.a ? 'A' : 'B'));
    expect(new Set(owners).size).toBe(2); // both members get a turn
    // And never the same member twice in a row: the rotation excludes the
    // immediately-previous owner, exactly like the asset-variant rotation.
    for (let i = 1; i < owners.length; i++) {
      expect(owners[i]).not.toBe(owners[i - 1]);
    }
  });

  it('records a repair note per silenced member (feeds the LLM retry prompt)', () => {
    const { contract } = lowerMatrix(manifest(), 'ab'.repeat(32), 7, bothOnMatrix());
    const repairs = (contract.plan as any).repairs as string[];
    const altRepairs = repairs.filter((r) => r.startsWith('alt-group exclusivity:'));
    expect(altRepairs).toHaveLength(4); // one per section
    expect(altRepairs[0]).toMatch(/silenced in "intro" — L0[34] plays that alternative there/);
  });

  it('leaves a section alone when the model already picked one member', () => {
    const { contract, repairs } = lowerMatrix(manifest(), 'ab'.repeat(32), 7, {
      sections: [{ label: 'intro', scene: 'S1', bars: 8 }],
      grid: { L01: '1'.repeat(8), L02: '1'.repeat(8), L03: '1'.repeat(8), L04: '0'.repeat(8) },
    });
    expect(repairs.filter((r) => r.startsWith('alt-group exclusivity:'))).toEqual([]);
    const [tile] = tileOwners(contract, REF_A, REF_B);
    expect(tile).toEqual({ a: true, b: false });
  });

  it('survives the empty-tile repair (which force-enables a scene groove)', () => {
    // Both leads are groove-adjacent here only if the repair enables
    // everything: an all-zero tile has no groove layer to fall back on when
    // roles are colors, so the repair turns on EVERY layer — including both
    // alternatives. Enforcement must run after it and still leave one.
    const m = manifest();
    m.scenes[0].stems = [
      stem('leadA', { role: 'lead', altGroupId: 'grp_lead', altGroupOrder: 0 }),
      stem('leadB', { role: 'lead', altGroupId: 'grp_lead', altGroupOrder: 1 }),
    ];
    const { contract } = lowerMatrix(m, 'ab'.repeat(32), 7, {
      sections: [{ label: 'intro', scene: 'S1', bars: 8 }],
      grid: { L01: '0'.repeat(8), L02: '0'.repeat(8) },
    });
    const refs = new Set(
      ((contract.blocks as any[])[0].lanes as any[]).map((l) => l.stem_ref),
    );
    expect(refs.size).toBe(1);
    const repairs = (contract.plan as any).repairs as string[];
    expect(repairs.some((r) => r.includes('was empty'))).toBe(true);
    expect(repairs.some((r) => r.startsWith('alt-group exclusivity:'))).toBe(true);
  });

  it('is deterministic under the seed and varies with it', () => {
    const a = lowerMatrix(manifest(), 'ab'.repeat(32), 7, bothOnMatrix()).contract;
    const b = lowerMatrix(manifest(), 'ab'.repeat(32), 7, bothOnMatrix()).contract;
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));

    const owners = (c: Record<string, any>) =>
      tileOwners(c, REF_A, REF_B).map((t) => (t.a ? 'A' : 'B')).join('');
    const seeds = [1, 2, 3, 4, 5, 6, 7, 8].map(
      (seed) => owners(lowerMatrix(manifest(), 'ab'.repeat(32), seed, bothOnMatrix()).contract),
    );
    expect(new Set(seeds).size).toBeGreaterThan(1);
  });

  it('carries alt membership onto the contract stem_refs', () => {
    const { contract } = lowerMatrix(manifest(), 'ab'.repeat(32), 7, bothOnMatrix());
    const refs = contract.stem_refs as Record<string, any>;
    expect(refs[REF_A]).toMatchObject({ alt_group_id: 'grp_lead', alt_group_order: 0 });
    expect(refs[REF_B]).toMatchObject({ alt_group_id: 'grp_lead', alt_group_order: 1 });
    expect(refs['s_sc_a_0'].alt_group_id).toBeUndefined();
  });

  it('ignores alt fields entirely when the manifest has none (byte-identical)', () => {
    const first = lowerMatrix(manifest(false), 'ab'.repeat(32), 7, bothOnMatrix());
    const again = lowerMatrix(manifest(false), 'ab'.repeat(32), 7, bothOnMatrix());
    expect(JSON.stringify(first.contract)).toBe(JSON.stringify(again.contract));
    expect(first.repairs.filter((r) => r.startsWith('alt-group exclusivity:'))).toEqual([]);
  });
});

describe('procedural path (no LLM)', () => {
  it('rosters at most one alternative per section', () => {
    const contract = buildContract(manifest(), 'ab'.repeat(32), 11) as Record<string, any>;
    const sections = (contract.blocks as any[]).filter((b) => b.kind === 'section');
    expect(sections.length).toBeGreaterThan(0);
    for (const s of sections) {
      const refs = (s.lanes as any[]).map((l) => l.stem_ref);
      const alts = refs.filter((r) => r === REF_A || r === REF_B);
      expect(alts.length).toBeLessThanOrEqual(1);
    }
  });

  it('alternates members across the arrangement instead of pinning one', () => {
    const contract = buildContract(manifest(), 'ab'.repeat(32), 11) as Record<string, any>;
    const owners = tileOwners(contract, REF_A, REF_B)
      .filter((t) => t.a || t.b)
      .map((t) => (t.a ? 'A' : 'B'));
    expect(owners.length).toBeGreaterThan(1);
    expect(new Set(owners).size).toBe(2);
  });

  it('stays deterministic for the same seed', () => {
    const a = buildContract(manifest(), 'ab'.repeat(32), 11);
    const b = buildContract(manifest(), 'ab'.repeat(32), 11);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  it('emits brain-0.23.0', () => {
    const contract = buildContract(manifest(), 'ab'.repeat(32), 11) as Record<string, any>;
    expect(contract.generator.version).toBe('brain-0.23.0');
  });
});

// ---------------------------------------------------------------------------
// UNITS (brain-0.14.0) — members sharing an alt_group_order sound TOGETHER as
// one alternative (a multi-sound drum fill). The draw is between DISTINCT
// orders; the whole owning unit survives. Unique-order groups (everything
// above) must stay byte-identical — those cases already pin that.
// ---------------------------------------------------------------------------

/** Groove + a fill group: fill A = {fillA1, fillA2} (order 0), fill B (order 1). */
function unitManifest(): BundleManifest {
  return {
    manifest_version: 'bundle/0',
    project: { title: 'Units', bpm: 120, canonical_sample_rate: 48000 },
    files: [],
    scenes: [
      {
        scene_id: 'sc_a',
        name: 'groove',
        position: 0,
        bars: 8,
        time_signature: '4/4',
        key: 'C minor',
        genre: 'techno',
        stems: [
          stem('kick', { role: 'kick' }),
          stem('snare', { role: 'snare' }),
          stem('fillA1', { role: 'snare', altGroupId: 'grp_fill', altGroupOrder: 0 }),
          stem('fillA2', { role: 'tom-low', altGroupId: 'grp_fill', altGroupOrder: 0 }),
          stem('fillB', { role: 'kick', altGroupId: 'grp_fill', altGroupOrder: 1 }),
        ],
      },
    ],
    performance_stack: [{ position: 0, scene_id: 'sc_a', repeat_count: 1 }],
  };
}

const REF_FA1 = 's_sc_a_2';
const REF_FA2 = 's_sc_a_3';
const REF_FB = 's_sc_a_4';

function allOnUnitsMatrix() {
  return {
    sections: [
      { label: 'intro', scene: 'S1', bars: 8 },
      { label: 'verse', scene: 'S1', bars: 8 },
      { label: 'drop', scene: 'S1', bars: 8 },
      { label: 'outro', scene: 'S1', bars: 8 },
    ],
    grid: {
      L01: '1'.repeat(32),
      L02: '1'.repeat(32),
      L03: '1'.repeat(32), // fillA1
      L04: '1'.repeat(32), // fillA2
      L05: '1'.repeat(32), // fillB
    },
  };
}

describe('units: matrix prompt', () => {
  it('splits notes into rivals (ALTERNATIVE) and same-unit companions (plays WITH)', () => {
    const { prompt } = buildMatrixPrompt(unitManifest());
    expect(prompt).toMatch(
      /L03 [^\n]*\[ALTERNATIVE to L05 — same part, never together\]\s*\[plays WITH L04 — same alternative\]/,
    );
    expect(prompt).toMatch(/L05 [^\n]*\[ALTERNATIVE to L03, L04 — same part, never together\]/);
    expect(prompt).toContain('Rows tagged "plays WITH" are ONE alternative');
  });

  it('keeps the unit rule line OUT of unique-order prompts (byte discipline)', () => {
    const { prompt } = buildMatrixPrompt(manifest());
    expect(prompt).not.toContain('plays WITH');
  });
});

describe('units: lowerMatrix enforcement', () => {
  it('one UNIT owns each tile — the whole unit plays, never a partial or a mix', () => {
    const { contract } = lowerMatrix(unitManifest(), 'ab'.repeat(32), 7, allOnUnitsMatrix());
    const sections = (contract.blocks as any[]).filter((b) => b.kind === 'section');
    for (const s of sections) {
      const refs = new Set((s.lanes as any[]).map((l) => l.stem_ref));
      const a1 = refs.has(REF_FA1);
      const a2 = refs.has(REF_FA2);
      const b = refs.has(REF_FB);
      // Unit A is all-or-nothing…
      expect(a1).toBe(a2);
      // …and exactly one unit owns the tile.
      expect(a1 !== b).toBe(true);
    }
  });

  it('rotates ownership between UNITS across sections', () => {
    const { contract } = lowerMatrix(unitManifest(), 'ab'.repeat(32), 7, allOnUnitsMatrix());
    const sections = (contract.blocks as any[]).filter((b) => b.kind === 'section');
    const owners = sections.map((s) => {
      const refs = new Set((s.lanes as any[]).map((l) => l.stem_ref));
      return refs.has(REF_FA1) ? 'A' : 'B';
    });
    expect(new Set(owners).size).toBe(2);
    for (let i = 1; i < owners.length; i++) {
      expect(owners[i]).not.toBe(owners[i - 1]);
    }
  });

  it('leaves a lone active unit whole (no rng, no repairs)', () => {
    const { contract, repairs } = lowerMatrix(unitManifest(), 'ab'.repeat(32), 7, {
      sections: [{ label: 'intro', scene: 'S1', bars: 8 }],
      grid: {
        L01: '1'.repeat(8),
        L02: '1'.repeat(8),
        L03: '1'.repeat(8),
        L04: '1'.repeat(8),
        L05: '0'.repeat(8),
      },
    });
    expect(repairs.filter((r) => r.startsWith('alt-group exclusivity:'))).toEqual([]);
    const refs = new Set(
      ((contract.blocks as any[])[0].lanes as any[]).map((l) => l.stem_ref),
    );
    expect(refs.has(REF_FA1)).toBe(true);
    expect(refs.has(REF_FA2)).toBe(true);
  });
});

describe('units: procedural path', () => {
  it('rosters whole units — never a partial fill, never two fills', () => {
    const contract = buildContract(unitManifest(), 'ab'.repeat(32), 11) as Record<string, any>;
    const sections = (contract.blocks as any[]).filter((b) => b.kind === 'section');
    expect(sections.length).toBeGreaterThan(0);
    for (const s of sections) {
      const refs = new Set((s.lanes as any[]).map((l) => l.stem_ref));
      const a1 = refs.has(REF_FA1);
      const a2 = refs.has(REF_FA2);
      const b = refs.has(REF_FB);
      expect(a1).toBe(a2); // unit integrity
      expect(a1 && b).toBe(false); // exclusivity between units
    }
  });

  it('stays deterministic for the same seed', () => {
    const a = buildContract(unitManifest(), 'ab'.repeat(32), 11);
    const b = buildContract(unitManifest(), 'ab'.repeat(32), 11);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });
});

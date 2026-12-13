/**
 * Theme brief (brain-0.18.0) — Steve 2026-09-04: "reorder the themes easily …
 * flag themes on importance … currently all themes have equal importance".
 *
 * Pins:
 *  - normalizeBrief: unknown scenes dropped, unlisted scenes appended as
 *    support, duplicate pins collapse, null when nothing usable;
 *  - the prompt gains a THEME BRIEF block only when a brief is given, and
 *    the stack-order prior yields to it; brief-less prompts are byte-identical;
 *  - briefViolations: lead share / returns / never-appears, accent share /
 *    count, open/close pins, first-appearance order — and silence when honored;
 *  - lowerMatrix: lead tiles get peak fill even without a peak label, accent
 *    tiles never do, locked tiles are left alone, plan.brief carries the
 *    snapshot + violations; brief-less lowering is byte-identical;
 *  - procedural buildContract: leads take the peak slots, accents never do,
 *    pins take the outer slots; brief-less output is byte-identical.
 */
import { describe, expect, it } from 'vitest';

import type { BundleManifest } from '../manifest';
import {
  ACCENT_MAX_SECTIONS,
  briefPromptLines,
  briefViolations,
  normalizeBrief,
} from '../brief';
import { buildContract } from '../generate';
import { buildMatrixPrompt, lowerMatrix, type ArrangementMatrix } from '../matrix';

const stem = (name: string, role: string, extra: Record<string, unknown> = {}) => ({
  content_hash: `${'0'.repeat(54)}${name.padEnd(10, 'x').slice(0, 10)}`,
  track_id: `t_${name}`,
  name,
  role,
  family: null,
  volume: 0.8,
  pan: 0,
  lufs_i: -14,
  ...extra,
});

/** Three 8-bar scenes: groove (A), hook (B), bridge (C). */
function manifest(): BundleManifest {
  return {
    manifest_version: 'bundle/0',
    project: { title: 'Brief', bpm: 124, canonical_sample_rate: 48000 },
    files: [],
    scenes: [
      {
        scene_id: 'sc_a', name: 'groove', position: 0, bars: 8, time_signature: '4/4',
        key: 'A minor', genre: 'techno',
        stems: [stem('kickA', 'kick'), stem('hatA', 'hat-closed'), stem('bassA', 'bass'), stem('padA', 'pads')],
      },
      {
        scene_id: 'sc_b', name: 'hook', position: 1, bars: 8, time_signature: '4/4',
        key: 'A minor', genre: 'techno',
        stems: [
          stem('kickB', 'kick'), stem('snareB', 'snare-standard'), stem('bassB', 'bass'),
          stem('leadB', 'lead'), stem('padB', 'pads'),
        ],
      },
      {
        scene_id: 'sc_c', name: 'bridge', position: 2, bars: 8, time_signature: '4/4',
        key: 'A minor', genre: 'techno',
        stems: [stem('padC', 'pads'), stem('keysC', 'keys')],
      },
    ],
    performance_stack: [
      { position: 0, scene_id: 'sc_a', repeat_count: 1 },
      { position: 1, scene_id: 'sc_b', repeat_count: 1 },
      { position: 2, scene_id: 'sc_c', repeat_count: 1 },
    ],
  };
}

const rawBrief = () => ({
  themes: [
    { scene_id: 'sc_a', priority: 'support', placement: 'open' },
    { scene_id: 'sc_b', priority: 'lead' },
    { scene_id: 'sc_c', priority: 'accent', note: 'only near the end' },
  ],
});

describe('normalizeBrief', () => {
  it('drops unknown scenes, appends unlisted scenes as support, keeps brief order', () => {
    const brief = normalizeBrief(manifest(), {
      themes: [
        { scene_id: 'sc_c', priority: 'accent' },
        { scene_id: 'sc_gone', priority: 'lead' },
        { scene_id: 'sc_b', priority: 'lead', placement: 'close' },
      ],
    })!;
    expect(brief.themes.map((t) => t.sceneKey)).toEqual(['S3', 'S2', 'S1']);
    expect(brief.themes.map((t) => t.priority)).toEqual(['accent', 'lead', 'support']);
    expect(brief.themes.map((t) => t.listed)).toEqual([true, true, false]);
    expect(brief.themes.map((t) => t.letter)).toEqual(['C', 'B', 'A']);
    expect(brief.leads.map((t) => t.sceneId)).toEqual(['sc_b']);
    expect(brief.closer?.sceneId).toBe('sc_b');
    expect(brief.opener).toBeNull();
  });

  it('collapses a second opener/closer and unknown tiers to defaults', () => {
    const brief = normalizeBrief(manifest(), {
      themes: [
        { scene_id: 'sc_a', placement: 'open', priority: 'loud' },
        { scene_id: 'sc_b', placement: 'open' },
        { scene_id: 'sc_c', note: '   ' },
      ],
    })!;
    expect(brief.opener?.sceneId).toBe('sc_a');
    expect(brief.byScene.get('sc_b')?.placement).toBeNull();
    expect(brief.byScene.get('sc_a')?.priority).toBe('support');
    expect(brief.byScene.get('sc_c')?.note).toBeNull();
  });

  it('returns null when nothing usable remains', () => {
    expect(normalizeBrief(manifest(), null)).toBeNull();
    expect(normalizeBrief(manifest(), { themes: [] })).toBeNull();
    expect(normalizeBrief(manifest(), { themes: [{ scene_id: 'nope' }] })).toBeNull();
    expect(normalizeBrief(manifest(), 'lead')).toBeNull();
  });
});

describe('prompt block', () => {
  it('adds a THEME BRIEF block and drops the stack-order prior; brief-less prompt is byte-identical', () => {
    const plain = buildMatrixPrompt(manifest()).prompt;
    const again = buildMatrixPrompt(manifest(), { brief: null }).prompt;
    expect(again).toBe(plain);
    expect(plain).toContain("The artist's own scene order (a strong prior): S1 → S2 → S3.");
    expect(plain).not.toContain('THEME BRIEF');

    const brief = normalizeBrief(manifest(), rawBrief())!;
    const briefed = buildMatrixPrompt(manifest(), { brief }).prompt;
    expect(briefed).toContain('THEME BRIEF');
    expect(briefed).toContain('S2 "hook" — LEAD theme');
    expect(briefed).toContain('S3 "bridge" — ACCENT theme');
    expect(briefed).toContain('S1 opens the piece (first section)');
    expect(briefed).toContain('First appearances in this order: S1 → S2 → S3');
    expect(briefed).toContain('Artist notes: S3 "only near the end"');
    expect(briefed).not.toContain("The artist's own scene order");
    // The block sits after the scenes and before the task.
    expect(briefed.indexOf('THEME BRIEF')).toBeGreaterThan(briefed.indexOf('S3 "bridge" — key'));
    expect(briefed.indexOf('THEME BRIEF')).toBeLessThan(briefed.indexOf('TASK:'));
  });

  it('lists only the artist’s order when a single scene is listed', () => {
    const brief = normalizeBrief(manifest(), { themes: [{ scene_id: 'sc_b', priority: 'lead' }] })!;
    const lines = briefPromptLines(brief);
    expect(lines.some((l) => l.includes('First appearances'))).toBe(false);
    expect(lines.filter((l) => l.includes('SUPPORT theme'))).toHaveLength(2);
  });
});

describe('briefViolations', () => {
  const brief = () => normalizeBrief(manifest(), rawBrief())!;
  const secs = (...pairs: Array<[string, number]>) =>
    pairs.map(([sceneId, bars]) => ({ sceneId, bars }));

  it('is silent when the brief is honored', () => {
    // groove 16 · hook 32 · groove 16 · bridge 8 · hook 32 · groove 8 = 112 bars
    const sections = secs(
      ['sc_a', 16], ['sc_b', 32], ['sc_a', 16], ['sc_c', 8], ['sc_b', 32], ['sc_a', 8]
    );
    expect(briefViolations(sections, brief())).toEqual([]);
  });

  it('reports a starved lead, a bloated accent, broken pins and order', () => {
    // bridge opens (pin broken, order broken), hook once and short, bridge 3× and fat.
    const sections = secs(
      ['sc_c', 16], ['sc_a', 16], ['sc_b', 8], ['sc_c', 16], ['sc_a', 16], ['sc_c', 16]
    );
    const out = briefViolations(sections, brief());
    expect(out).toContain('lead theme S2 "hook" has 8 of 88 bars (needs at least 22)');
    expect(out).toContain(
      'lead theme S2 "hook" appears once (needs at least 2 sections — bring it back)'
    );
    expect(out).toContain('accent theme S3 "bridge" has 48 of 88 bars (at most 13)');
    expect(out).toContain(`accent theme S3 "bridge" appears 3 times (at most ${ACCENT_MAX_SECTIONS} sections)`);
    expect(out).toContain('S1 "groove" must open the piece (the first section is S3)');
    expect(out).toContain('first appearances are S3 → S1 → S2; the brief wants S1 → S2 → S3');
  });

  it('reports a lead that never appears and a broken closer', () => {
    const b = normalizeBrief(manifest(), {
      themes: [
        { scene_id: 'sc_b', priority: 'lead' },
        { scene_id: 'sc_a', placement: 'close' },
      ],
    })!;
    const out = briefViolations(secs(['sc_a', 16], ['sc_c', 16]), b);
    expect(out).toContain('lead theme S2 "hook" never appears');
    expect(out).toContain('S1 "groove" must close the piece (the last section is S3)');
  });

  it('does not demand returns from a short piece and ignores unlisted scenes in the order', () => {
    const b = normalizeBrief(manifest(), {
      themes: [{ scene_id: 'sc_b', priority: 'lead' }, { scene_id: 'sc_a' }],
    })!;
    // 3 sections: no return requirement; S3 unlisted so its position is free.
    expect(briefViolations(secs(['sc_c', 8], ['sc_b', 32], ['sc_a', 16]), b)).toEqual([]);
  });

  it('keeps the per-lead floor feasible for many leads', () => {
    const b = normalizeBrief(manifest(), {
      themes: [
        { scene_id: 'sc_a', priority: 'lead' },
        { scene_id: 'sc_b', priority: 'lead' },
        { scene_id: 'sc_c', priority: 'lead' },
      ],
    })!;
    // 0.8 / 3 ≈ 26.7% each → 96 bars → floor 26 bars; 32/32/32 honors it.
    expect(
      briefViolations(
        secs(['sc_a', 16], ['sc_b', 16], ['sc_c', 16], ['sc_a', 16], ['sc_b', 16], ['sc_c', 16]),
        b
      )
    ).toEqual([]);
  });
});

/** A hand-written matrix: groove 8 · hook 16 · bridge 8 · hook 16 · groove 8 (56 bars). */
function matrix(): ArrangementMatrix {
  // Layers in manifest order: L01-L04 groove, L05-L09 hook, L10-L11 bridge.
  const g = (parts: string[]) => parts.join('');
  const on = (n: number) => '1'.repeat(n);
  const off = (n: number) => '0'.repeat(n);
  return {
    sections: [
      { label: 'intro', scene: 'S1', bars: 8 },
      { label: 'groove', scene: 'S2', bars: 16 },
      { label: 'break', scene: 'S3', bars: 8 },
      { label: 'groove', scene: 'S2', bars: 16 },
      { label: 'outro', scene: 'S1', bars: 8 },
    ],
    grid: {
      L01: g([on(8), off(16), off(8), off(16), on(8)]),
      L02: g([on(8), off(16), off(8), off(16), off(8)]),
      L03: g([off(8), off(16), off(8), off(16), on(8)]),
      L04: g([on(8), off(16), off(8), off(16), on(8)]),
      // hook: first appearance sparse (kick+bass), second denser (kick, snare, bass, lead) — pad off.
      L05: g([off(8), on(16), off(8), on(16), off(8)]),
      L06: g([off(8), off(16), off(8), on(16), off(8)]),
      L07: g([off(8), on(16), off(8), on(16), off(8)]),
      L08: g([off(8), off(16), off(8), on(16), off(8)]),
      L09: g([off(8), off(16), off(8), off(16), off(8)]),
      // bridge labelled "break" plays only the pad; keys off.
      L10: g([off(8), off(16), on(8), off(16), off(8)]),
      L11: g([off(8), off(16), off(8), off(16), off(8)]),
    },
  };
}

describe('lowerMatrix with a brief', () => {
  it('peak-fills the lead’s densest tile even without a peak label, never an accent tile, and stamps plan.brief', () => {
    const brief = normalizeBrief(manifest(), rawBrief())!;
    const lowered = lowerMatrix(manifest(), 'ab'.repeat(32), 3, matrix(), undefined, {
      peakFill: true,
      brief,
    });
    const plan = lowered.contract.plan as Record<string, any>;
    const grid = plan.matrix.grid as Record<string, string>;
    // Tile 4 (bars 33-48) is the hook's densest section: the pad (L09) is switched on there…
    expect(grid.L09.slice(32, 48)).toBe('1'.repeat(16));
    // …and NOT in the sparse first hook (tile 2, bars 9-24).
    expect(grid.L09.slice(8, 24)).toBe('0'.repeat(16));
    // The accent's silent keys stay silent (no peak fill on accents).
    expect(grid.L11.slice(24, 32)).toBe('0'.repeat(8));
    expect(lowered.repairs.some((r) => r.startsWith('brief: lead theme S2 "hook" has no peak-labelled section'))).toBe(true);
    expect(plan.brief.themes).toEqual([
      { scene: 'sc_a', priority: 'support', placement: 'open' },
      { scene: 'sc_b', priority: 'lead' },
      { scene: 'sc_c', priority: 'accent', note: 'only near the end' },
    ]);
    // 32 of 56 bars for the lead, 8 of 56 (14%) for the accent, order S1→S2→S3, S1 opens: honored.
    expect(plan.brief.violations).toBeUndefined();
    expect(lowered.briefViolations).toEqual([]);
  });

  it('reports violations on plan.brief and leaves an accent labelled "drop" un-filled', () => {
    const brief = normalizeBrief(manifest(), {
      themes: [
        { scene_id: 'sc_b', priority: 'lead', placement: 'open' },
        { scene_id: 'sc_c', priority: 'accent' },
      ],
    })!;
    const m = matrix();
    m.sections[2].label = 'drop'; // the model called the bridge a drop
    const lowered = lowerMatrix(manifest(), 'ab'.repeat(32), 3, m, undefined, { peakFill: true, brief });
    const plan = lowered.contract.plan as Record<string, any>;
    const grid = plan.matrix.grid as Record<string, string>;
    expect(grid.L11.slice(24, 32)).toBe('0'.repeat(8));
    expect(plan.brief.violations).toContain('S2 "hook" must open the piece (the first section is S1)');
    expect(lowered.briefViolations).toEqual(plan.brief.violations);
  });

  it('leaves locked tiles out of peak fill', () => {
    const brief = normalizeBrief(manifest(), rawBrief())!;
    const m = matrix();
    m.sections[3].label = 'drop';
    const lowered = lowerMatrix(manifest(), 'ab'.repeat(32), 3, m, undefined, {
      peakFill: true,
      brief,
      lockedTiles: [4],
    });
    const grid = (lowered.contract.plan as Record<string, any>).matrix.grid as Record<string, string>;
    // Locked drop: the pad stays exactly as authored (off).
    expect(grid.L09.slice(32, 48)).toBe('0'.repeat(16));
  });

  it('is byte-identical without a brief', () => {
    const a = lowerMatrix(manifest(), 'ab'.repeat(32), 3, matrix(), undefined, { peakFill: true });
    const b = lowerMatrix(manifest(), 'ab'.repeat(32), 3, matrix(), undefined, { peakFill: true, brief: null });
    expect(JSON.stringify(a.contract)).toBe(JSON.stringify(b.contract));
    expect((a.contract.plan as Record<string, unknown>).brief).toBeUndefined();
    expect(a.briefViolations).toEqual([]);
  });
});

describe('procedural buildContract with a brief', () => {
  const sectionScenes = (contract: Record<string, any>): string[] =>
    (contract.blocks as Array<Record<string, any>>)
      .filter((b) => b.kind === 'section')
      .map((b) => b.scene_id);

  it('gives the peaks to the lead, keeps the accent off the peaks, and honors the pins', () => {
    const brief = normalizeBrief(manifest(), {
      themes: [
        { scene_id: 'sc_c', priority: 'accent' },
        { scene_id: 'sc_b', priority: 'lead', placement: 'close' },
        { scene_id: 'sc_a', priority: 'support', placement: 'open' },
      ],
    })!;
    const contract = buildContract(manifest(), 'ab'.repeat(32), 11, { brief }) as Record<string, any>;
    const sections = (contract.blocks as Array<Record<string, any>>).filter((b) => b.kind === 'section');
    expect(sections[0].scene_id).toBe('sc_a');
    expect(sections[sections.length - 1].scene_id).toBe('sc_b');
    for (const s of sections) {
      if (['drop', 'chorus', 'swell'].includes(s.form_role)) expect(s.scene_id).toBe('sc_b');
      if (s.scene_id === 'sc_c') expect(['drop', 'chorus', 'swell']).not.toContain(s.form_role);
    }
    expect(contract.plan.brief.themes.map((t: { scene: string }) => t.scene)).toEqual([
      'sc_c', 'sc_b', 'sc_a',
    ]);
  });

  it('is byte-identical without a brief', () => {
    const a = buildContract(manifest(), 'ab'.repeat(32), 11);
    const b = buildContract(manifest(), 'ab'.repeat(32), 11, { brief: null });
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(sectionScenes(a as Record<string, any>).length).toBeGreaterThan(0);
  });
});

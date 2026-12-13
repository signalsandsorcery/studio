/**
 * Rhythm rules on the LLM-matrix path (brain-0.20.0, S-010 / D-009):
 *   - the FOUNDATION FLOOR: a beat (foundation loop or kick) plays every main
 *     section; intros/breakdowns/breaks/bridges/interludes/outros may rest; a
 *     1-2 bar dropout right before a drop survives; locks and verbal edits win;
 *   - ACCENTS: the first loop pass of a section, every pass at peaks;
 *   - prompt tags + rules, stem_refs (pushed role + stamp), seams, seam hits;
 *   - byte identity without measured features.
 */
import { describe, expect, it } from 'vitest';

import { buildMatrixPrompt, lowerMatrix, type ArrangementMatrix } from '../matrix';
import { foldRhythm, stripRhythm } from '../rhythm';
import {
  FOUNDATION,
  FOUNDATION_WEAK,
  LOWER_OPTS,
  plainManifest,
  rhythmManifest,
  row,
  sectionCells,
  SECTIONS,
  stem,
  vector,
  violatingMatrix,
} from './rhythm-helpers';

const HASH = '7c'.repeat(32);
const lower = (matrix: ArrangementMatrix, opts: Record<string, unknown> = {}, manifest = foldRhythm(rhythmManifest())) =>
  lowerMatrix(manifest, HASH, 5, matrix, undefined, { ...LOWER_OPTS, ...opts });
const gridOf = (contract: any): Record<string, string> => contract.plan.matrix.grid;

describe('matrix prompt', () => {
  it('tags generic percussion rows by job and states the rules', () => {
    const { prompt } = buildMatrixPrompt(foldRhythm(rhythmManifest()));
    expect(prompt).toContain('L01 beat1 "beat"  [BEAT — the rhythmic foundation; keep it in every main section]');
    expect(prompt).toContain('L02 fx1 "accent"  [ACCENT —');
    expect(prompt).toContain('L06 top1 "top"  [TOP — hats/ride groove over the beat]');
    expect(prompt).toContain('L07 perc1 "perc"  [PERC — percussion texture]');
    // Kit pieces keep their plain row.
    expect(prompt).toContain('  L05 kick1 "kick"\n');
    expect(prompt).toContain('- BEAT rows carry the groove');
    expect(prompt).toContain('- ACCENT rows are punctuation');
  });

  it('gates each rule on its class', () => {
    const m = rhythmManifest();
    m.scenes[0].stems.splice(1, 1); // no accent loop
    const { prompt } = buildMatrixPrompt(foldRhythm(m));
    expect(prompt).toContain('- BEAT rows carry the groove');
    expect(prompt).not.toContain('ACCENT');
  });

  it('is byte-identical without measured features (and under the kill switch)', () => {
    const plain = buildMatrixPrompt(plainManifest()).prompt;
    expect(buildMatrixPrompt(foldRhythm(plainManifest())).prompt).toBe(plain);
    expect(buildMatrixPrompt(foldRhythm(stripRhythm(rhythmManifest()))).prompt).toBe(plain);
    expect(plain).not.toMatch(/BEAT|ACCENT|\[TOP|\[PERC/);
  });
});

describe('foundation floor', () => {
  const { contract, repairs } = lower(violatingMatrix());
  const grid = gridOf(contract);

  it('switches the beat on for a main section that lost it', () => {
    expect(sectionCells(grid, 'L01', 2)).toBe('11111111');
    expect(repairs).toContain('foundation floor: L01 switched on for "verse" (A2) -- a beat carries every main section');
  });

  it('lets the beat rest in intros, breakdowns and outros', () => {
    expect(sectionCells(grid, 'L01', 1)).toBe('00000000');
    expect(sectionCells(grid, 'L01', 6)).toBe('00000000');
    expect(sectionCells(grid, 'L01', 7)).toBe('00000000');
  });

  it('keeps a 1-2 bar dropout right before a drop', () => {
    expect(sectionCells(grid, 'L01', 3)).toBe('11111100');
    expect(repairs.some((r) => r.includes('"build"'))).toBe(false);
  });

  it('a kick satisfies the floor for a scene without a beat loop', () => {
    expect(sectionCells(grid, 'L05', 5)).toBe('11111111');
    expect(repairs).toContain('foundation floor: L05 switched on for "groove" (B2) -- a beat carries every main section');
  });

  it('fills a dropout that does NOT precede a drop', () => {
    const m = violatingMatrix();
    m.grid.L01 = row('00000000', '11111100', '11111111', '00000000', '00000000', '00000000', '00000000');
    const g = gridOf(lower(m).contract);
    expect(sectionCells(g, 'L01', 2)).toBe('11111111'); // verse → build is not a drop
  });

  it('allows only 1 bar of dropout in a 4-bar section', () => {
    const m: ArrangementMatrix = {
      sections: [
        { label: 'verse', scene: 'S1', bars: 4 },
        { label: 'drop', scene: 'S2', bars: 4 },
      ],
      grid: { L01: '1100', L03: '1111', L05: '0000', L06: '0000', L07: '0000', L08: '0000' },
    };
    m.grid.L05 = '1111';
    const g = gridOf(lower(m).contract);
    expect(g.L01.slice(0, 4)).toBe('1111'); // 2 bars missing > the 1-bar slack
  });

  it('two beat sources stack as authored — either one satisfies the floor', () => {
    // Scene A gains a second beat loop (L05); scene B shifts to L06-L09.
    const withSecond = rhythmManifest([
      stem('beat2', { role: 'drums', family: 'neutral', rhythm: vector(FOUNDATION_WEAK) }),
    ]);
    const matrix: ArrangementMatrix = {
      sections: [
        { label: 'verse', scene: 'S1', bars: 8 },
        { label: 'groove', scene: 'S1', bars: 8 },
      ],
      grid: {
        L01: '00000000' + '11111111', // beat: groove only
        L05: '11111111' + '11111111', // beat2: both — stacked with beat in the groove
        L03: '1'.repeat(16),
      },
    };
    const { contract, repairs } = lower(matrix, {}, foldRhythm(withSecond));
    const g = gridOf(contract);
    expect(g.L01).toBe('00000000' + '11111111'); // untouched: beat2 carries the verse
    expect(g.L05).toBe('1'.repeat(16)); // never removed: stacking is the artist's call
    expect(repairs.some((r) => r.startsWith('foundation floor'))).toBe(false);
  });

  it('switches on the STRONGEST beat when none plays', () => {
    const withSecond = rhythmManifest([
      stem('beat2', { role: 'drums', family: 'neutral', rhythm: vector(FOUNDATION_WEAK) }),
    ]);
    const matrix: ArrangementMatrix = {
      sections: [
        { label: 'verse', scene: 'S1', bars: 8 },
        { label: 'groove', scene: 'S1', bars: 8 },
      ],
      grid: { L03: '1'.repeat(16), L04: '1'.repeat(16) },
    };
    const g = gridOf(lower(matrix, {}, foldRhythm(withSecond)).contract);
    // DSC_HWD (L01) outranks NH_DRP (L05).
    expect(g.L01).toBe('1'.repeat(16));
    expect(g.L05).toBe('0'.repeat(16));
  });

  it('never rewrites a locked section', () => {
    const { contract } = lower(violatingMatrix(), { lockedTiles: [2] });
    expect(sectionCells(gridOf(contract), 'L01', 2)).toBe('00000000');
  });

  it('a verbal edit (rhythmRules:false) keeps the beat out', () => {
    const { contract, repairs } = lower(violatingMatrix(), { rhythmRules: false });
    expect(sectionCells(gridOf(contract), 'L01', 2)).toBe('00000000');
    expect(repairs.some((r) => r.startsWith('foundation floor') || r.startsWith('accent:'))).toBe(false);
  });

  it('a fill is never a floor member', () => {
    const m = rhythmManifest();
    m.scenes[0].stems[0] = stem('beat', { role: 'kick', family: 'neutral', rhythm: vector(FOUNDATION), layerKind: 'fill' });
    const { repairs } = lower(violatingMatrix(), {}, foldRhythm(m));
    expect(repairs.some((r) => r.includes('"verse"') && r.startsWith('foundation floor'))).toBe(false);
  });
});

describe('accents', () => {
  const { contract, repairs } = lower(violatingMatrix());
  const grid = gridOf(contract);

  it('outside peaks an accent sounds on the first loop pass only', () => {
    expect(sectionCells(grid, 'L02', 2)).toBe('11110000');
    expect(sectionCells(grid, 'L02', 6)).toBe('11110000'); // moved from the last pass
    expect(repairs).toContain('accent: L02 moved to the first loop pass of "verse" (A2)');
  });

  it('free to come and go: a silent accent stays silent', () => {
    expect(sectionCells(grid, 'L02', 1)).toBe('00000000');
    expect(sectionCells(grid, 'L02', 3)).toBe('00000000');
  });

  it('at a peak it plays every loop pass', () => {
    const m = rhythmManifest();
    const matrix: ArrangementMatrix = {
      sections: [
        { label: 'verse', scene: 'S1', bars: 8 },
        { label: 'drop', scene: 'S1', bars: 8 },
      ],
      grid: { L01: '1'.repeat(16), L02: '00000000' + '11110000', L03: '1'.repeat(16) },
    };
    const g = gridOf(lower(matrix, { peakFill: false }, foldRhythm(m)).contract);
    expect(g.L02.slice(8)).toBe('11111111');
  });
});

describe('contract stem_refs', () => {
  const { contract } = lower(violatingMatrix());
  const refs = contract.stem_refs as Record<string, any>;

  it('keeps the PUSHED role and stamps the arranged one', () => {
    expect(refs.s_sc_a_0).toMatchObject({ role: 'drums', name: 'beat1' });
    expect(refs.s_sc_a_0.rhythm).toMatchObject({ class: 'foundation', role: 'drums', kick: true, v: 'rf-1' });
    expect(refs.s_sc_b_1.role).toBeNull();
    expect(refs.s_sc_b_1.rhythm).toMatchObject({ class: 'groove_top', role: 'hats' });
    expect(refs.s_sc_b_0.role).toBe('kick');
    expect(refs.s_sc_b_0.rhythm).not.toHaveProperty('role');
    expect(refs.s_sc_a_2).not.toHaveProperty('rhythm');
  });
});

describe('seams', () => {
  it('a beat loop HOLDS to the bar line and rolls; an accent crossfades out', () => {
    const matrix: ArrangementMatrix = {
      sections: [
        { label: 'verse', scene: 'S1', bars: 8 },
        { label: 'drop', scene: 'S2', bars: 8 },
      ],
      grid: {
        L01: '1'.repeat(8) + '0'.repeat(8),
        L02: '11111111' + '0'.repeat(8),
        L03: '1'.repeat(8) + '0'.repeat(8),
        L05: '0'.repeat(8) + '1'.repeat(8),
        L08: '0'.repeat(8) + '1'.repeat(8),
      },
    };
    const { contract } = lower(matrix, { peakFill: false });
    const blend = (contract.blocks as any[]).find((b) => b.kind === 'blend');
    const lane = (ref: string) => blend.lanes.find((l: any) => l.stem_ref === ref);
    expect(lane('s_sc_a_0')).toMatchObject({ direction: 'hold', fill: 'stutter_roll' });
    // The accent left after its first pass (bars 1-4 of 8): not alive at the seam.
    expect(lane('s_sc_a_1')).toBeUndefined();
    // Seam hit: the beat loop is the fill source.
    const verse = (contract.blocks as any[]).find((b) => b.kind === 'section');
    expect((verse.treatments ?? []).filter((t: any) => t.stem_ref === 's_sc_a_0').map((t: any) => t.type)).toContain(
      'fill_roll16'
    );
  });

  it('hybrid AI seams exclude every measured drum loop from the bed, never the accent', () => {
    const matrix: ArrangementMatrix = {
      sections: [
        { label: 'verse', scene: 'S1', bars: 8 },
        { label: 'drop', scene: 'S2', bars: 8 },
      ],
      grid: {
        L01: '1'.repeat(8) + '0'.repeat(8),
        L03: '1'.repeat(8) + '0'.repeat(8),
        L05: '0'.repeat(8) + '1'.repeat(8),
        L06: '0'.repeat(8) + '1'.repeat(8),
      },
    };
    const { contract } = lower(matrix, { aiSeams: true, peakFill: false });
    const blend = (contract.blocks as any[]).find((b) => b.kind === 'blend');
    expect(blend.bed_request.exclude_refs).toEqual(
      expect.arrayContaining(['s_sc_a_0', 's_sc_b_0', 's_sc_b_1', 's_sc_b_2'])
    );
    expect(blend.bed_request.exclude_refs).not.toContain('s_sc_a_1');
    // Pre-0.20 the null-role top loop fed the "no-drum" bed.
    const plain = lowerMatrix(plainManifest(), HASH, 5, matrix, undefined, { ...LOWER_OPTS, aiSeams: true, peakFill: false });
    const plainBlend = (plain.contract.blocks as any[]).find((b) => b.kind === 'blend');
    expect(plainBlend.bed_request.exclude_refs).not.toContain('s_sc_b_1');
  });

  it('the strongest beat of the outgoing section is the seam-fill source', () => {
    const withSecond = rhythmManifest([
      stem('beat2', { role: 'drums', family: 'neutral', rhythm: vector(FOUNDATION_WEAK) }),
    ]);
    // The WEAKER beat comes first in lane order, so lane order alone would
    // pick it; strength must win.
    withSecond.scenes[0].stems[0] = stem('beat', { role: 'drums', family: 'neutral', rhythm: vector(FOUNDATION_WEAK) });
    withSecond.scenes[0].stems[4] = stem('beat2', { role: 'drums', family: 'neutral', rhythm: vector(FOUNDATION) });
    const matrix: ArrangementMatrix = {
      sections: [
        { label: 'verse', scene: 'S1', bars: 8 },
        { label: 'drop', scene: 'S2', bars: 8 },
      ],
      grid: {
        L01: '1'.repeat(8) + '0'.repeat(8),
        L05: '1'.repeat(8) + '0'.repeat(8),
        L06: '0'.repeat(8) + '1'.repeat(8),
      },
    };
    const { contract } = lower(matrix, { peakFill: false }, foldRhythm(withSecond));
    const verse = (contract.blocks as any[]).find((b) => b.kind === 'section');
    const rolled = (verse.treatments ?? []).filter((t: any) => t.type === 'fill_roll16').map((t: any) => t.stem_ref);
    expect(rolled).toEqual(['s_sc_a_4']);
  });
});

describe('byte identity', () => {
  it('no measured features ⇒ the lowering is unchanged by the fold and the kill switch', () => {
    const matrix = violatingMatrix();
    const plain = lowerMatrix(plainManifest(), HASH, 5, matrix, undefined, LOWER_OPTS);
    const folded = lowerMatrix(foldRhythm(plainManifest()), HASH, 5, matrix, undefined, LOWER_OPTS);
    const killed = lowerMatrix(foldRhythm(stripRhythm(rhythmManifest())), HASH, 5, matrix, undefined, LOWER_OPTS);
    expect(JSON.stringify(folded.contract)).toBe(JSON.stringify(plain.contract));
    expect(JSON.stringify(killed.contract)).toBe(JSON.stringify(plain.contract));
    expect(JSON.stringify(plain.contract)).not.toContain('"rhythm"');
    expect(SECTIONS.length).toBe(7);
  });
});

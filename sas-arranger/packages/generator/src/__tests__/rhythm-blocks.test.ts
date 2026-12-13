/**
 * Rhythm roles on the procedural path, remix rerolls and duel challengers
 * (brain-0.20.0, S-010). The floor holds BY CONSTRUCTION there: a measured
 * beat loop is arranged as 'drums' (bucket 0) — it enters at bar 1, is never
 * the thin-drop victim, and rests only where drums rest (intro / breakdown /
 * outro). Downbeat accents lean on the arrival: the first loop pass, every
 * pass at drop / chorus / swell (D-009).
 */
import { describe, expect, it } from 'vitest';

import { buildSectionLanes, ENTRY_MODES } from '../blocks';
import { duelChallenger } from '../duel';
import { buildContract } from '../generate';
import { profileScene } from '../profile';
import { remixContract } from '../remix';
import { makeRng } from '../rng';
import { foldRhythm, stripRhythm } from '../rhythm';
import { plainManifest, rhythmManifest } from './rhythm-helpers';

const HASH = '3d'.repeat(32);
const PEAKS = new Set(['drop', 'chorus', 'swell']);
const REST = new Set(['intro', 'breakdown', 'outro']);
const BEAT = 's_sc_a_0';
const ACCENT = 's_sc_a_1';

type Block = Record<string, any>;
const sectionsOf = (contract: Block, sceneId: string): Block[] =>
  (contract.blocks as Block[]).filter((b) => b.kind === 'section' && b.scene_id === sceneId);
const laneOf = (section: Block, ref: string): Block | undefined =>
  (section.lanes as Block[]).find((l) => l.stem_ref === ref);

function checkRules(contract: Block): number {
  let checked = 0;
  for (const section of sectionsOf(contract, 'sc_a')) {
    const role = String(section.form_role);
    const beat = laneOf(section, BEAT);
    if (REST.has(role)) {
      expect(beat, `${section.block_id} ${role}`).toBeUndefined();
    } else {
      expect(beat, `${section.block_id} ${role}`).toMatchObject({ enter_bar: 1 });
      expect(beat!.exit_bar).toBeUndefined();
    }
    const accent = laneOf(section, ACCENT);
    if (accent) {
      expect(accent.enter_bar).toBe(1);
      expect(accent.fade_in_beats).toBe(0);
      const repeats = Math.floor(section.length_bars / 4);
      if (PEAKS.has(role) || repeats <= 1) expect(accent.exit_bar).toBeUndefined();
      else expect(accent.exit_bar).toBe(5); // first 4-bar pass only
    }
    checked += 1;
  }
  return checked;
}

describe('buildSectionLanes', () => {
  const folded = foldRhythm(rhythmManifest());
  const scene = folded.scenes[0];
  const profile = profileScene(scene);
  const refBySha = new Map(scene.stems.map((st, i) => [st.content_hash, `s_sc_a_${i}`]));
  const roleByRef = new Map(scene.stems.map((st, i) => [`s_sc_a_${i}`, st.role ?? null]));
  const plan = (formRole: string, bars: number, forceMode?: (typeof ENTRY_MODES)[number]) =>
    buildSectionLanes(
      profile, formRole as never, bars, refBySha, roleByRef, makeRng(7), 'blk_01', 0,
      null, undefined, forceMode ? { forceMode } : undefined
    );

  it('the beat enters at bar 1 under every entry mode of a main section', () => {
    for (const mode of ENTRY_MODES) {
      for (const role of ['verse', 'build', 'theme', 'drop']) {
        const lane = plan(role, 8, mode).lanes.find((l) => l.stem_ref === BEAT);
        expect(lane, `${role}/${mode}`).toMatchObject({ enter_bar: 1 });
      }
    }
  });

  it('the beat rests where drums rest', () => {
    for (const role of ['intro', 'breakdown', 'outro']) {
      expect(plan(role, 8).lanes.find((l) => l.stem_ref === BEAT), role).toBeUndefined();
    }
  });

  it('an accent sounds on the first pass, every pass at a peak', () => {
    expect(plan('verse', 8, 'all_in').lanes.find((l) => l.stem_ref === ACCENT)).toEqual({
      stem_ref: ACCENT, enter_bar: 1, fade_in_beats: 0, exit_bar: 5,
    });
    expect(plan('intro', 8, 'ladder').lanes.find((l) => l.stem_ref === ACCENT)).toMatchObject({ enter_bar: 1, exit_bar: 5 });
    expect(plan('drop', 8).lanes.find((l) => l.stem_ref === ACCENT)).toEqual({
      stem_ref: ACCENT, enter_bar: 1, fade_in_beats: 0,
    });
    // One pass only: nothing to trim.
    expect(plan('verse', 4, 'all_in').lanes.find((l) => l.stem_ref === ACCENT)).not.toHaveProperty('exit_bar');
  });
});

describe('procedural generate', () => {
  it('keeps the beat through every main section and leans accents on the arrival', () => {
    let sections = 0;
    for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
      sections += checkRules(buildContract(foldRhythm(rhythmManifest()), HASH, seed));
    }
    expect(sections).toBeGreaterThan(8);
  });

  it('stamps stem_refs with the pushed role kept', () => {
    const contract = buildContract(foldRhythm(rhythmManifest()), HASH, 3) as Block;
    expect(contract.stem_refs[BEAT]).toMatchObject({ role: 'drums', name: 'beat1' });
    expect(contract.stem_refs[BEAT].rhythm).toMatchObject({ class: 'foundation', role: 'drums' });
    expect(contract.stem_refs.s_sc_b_1).toMatchObject({ role: null, name: 'top1' });
    expect(contract.stem_refs.s_sc_b_1.rhythm).toMatchObject({ class: 'groove_top', role: 'hats' });
    expect(contract.generator.version).toBe('brain-0.23.0');
  });

  it('is byte-identical without measured features (fold + kill switch)', () => {
    for (const seed of [1, 9]) {
      const plain = JSON.stringify(buildContract(plainManifest(), HASH, seed));
      expect(JSON.stringify(buildContract(foldRhythm(plainManifest()), HASH, seed))).toBe(plain);
      expect(JSON.stringify(buildContract(foldRhythm(stripRhythm(rhythmManifest())), HASH, seed))).toBe(plain);
    }
  });
});

describe('remix rerolls', () => {
  it('a rerolled section keeps a beat a beat and an accent an accent', () => {
    for (const seed of [2, 5]) {
      const parent = buildContract(foldRhythm(rhythmManifest()), HASH, seed) as Block;
      const dispositions: Record<string, string> = {};
      for (const b of parent.blocks as Block[]) if (b.kind === 'section') dispositions[b.block_id] = 'reroll';
      const child = remixContract(parent, 'draft_parent', dispositions, { peakAllIn: true }) as Block;
      expect(checkRules(child)).toBeGreaterThan(0);
    }
  });
});

describe('duel challengers', () => {
  it('every vary knob keeps the beat at bar 1 in a main section', () => {
    const parent = buildContract(foldRhythm(rhythmManifest()), HASH, 4) as Block;
    const main = sectionsOf(parent, 'sc_a').find((s) => !REST.has(String(s.form_role)) && laneOf(s, BEAT));
    expect(main).toBeDefined();
    for (const vary of ['everything', 'entry', 'units', 'hold'] as const) {
      for (const side of ['a', 'b'] as const) {
        const recipe = duelChallenger(parent, { blockId: main!.block_id, round: 1, vary, side, incumbent: null, triedModes: [] });
        expect(laneOf(recipe.section, BEAT), `${vary}/${side}`).toMatchObject({ enter_bar: 1 });
      }
    }
  });
});

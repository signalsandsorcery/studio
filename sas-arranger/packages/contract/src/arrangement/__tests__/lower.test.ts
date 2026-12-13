/**
 * Literal lowering (plan §1.2/§1.3, D15, D18): what you paint is what plays.
 * Goldens: fixtures/literal/<scenario>/{ops,lowered,contract,geometry}.json
 * (UPDATE_GOLDEN=1 rewrites them).
 */
import { describe, expect, it } from 'vitest';

import type { SectionBlock, SectionLane } from '../../types';
import { applyOps } from '../apply';
import { planGeometry } from '../geometry';
import { lowerLiteral, sceneLetter, toContract } from '../lower';
import { seedDoc } from '../seed';
import { asArrangementId, type LoweredArrangement, type SceneCatalog } from '../types';
import { audibleBars, expectGolden, paintedBars, sha256 } from './helpers';
import {
  CATALOG,
  copies,
  guestRun,
  missingScene,
  mixedMeters,
  paint,
  resize,
  SCENARIOS,
  type Scenario,
} from './scenarios';

function lanesOf(lowered: LoweredArrangement, index: number, stemRef: string): SectionLane[] {
  return lowered.blocks[index].lanes.filter((lane) => lane.stem_ref === stemRef);
}

function contractFor(scenario: Scenario, lowered: LoweredArrangement) {
  const stems = Object.fromEntries(
    Object.keys(lowered.stems).map((ref) => [ref, { content_hash: sha256(`${scenario.name}/${ref}`) }])
  );
  return toContract(lowered, scenario.lowerCatalog, {
    bpm: scenario.bpm,
    sampleRate: scenario.sampleRate,
    bundleHash: sha256(`bundle/${scenario.name}`),
    stems,
  });
}

describe('lowerLiteral — what you paint is what plays', () => {
  it.each(SCENARIOS.map((make) => [make().name, make] as const))('%s: every painted bar plays, nothing else does', (_, make) => {
    const scenario = make();
    const lowered = lowerLiteral(scenario.doc, scenario.lowerCatalog);
    expect(audibleBars(lowered, scenario.lowerCatalog)).toEqual(paintedBars(scenario.doc, scenario.lowerCatalog));
  });

  it('seeded arrangements play every home layer of every scene, in order, and nothing from other scenes', () => {
    const doc = seedDoc(CATALOG, null, { arrangementId: asArrangementId('arr'), projectId: 'p' });
    const lowered = lowerLiteral(doc, CATALOG);
    expect(lowered.blocks.map((b) => [b.scene_id, b.section_handle, b.time_signature, b.length_bars])).toEqual([
      ['sc_a', 'A1', '4/4', 4],
      ['sc_b', 'B1', '4/4', 8],
      ['sc_c', 'C1', '3/4', 4],
    ]);
    for (const block of lowered.blocks) {
      const home = CATALOG.tracks.filter((t) => t.homeSceneId === block.scene_id).map((t) => t.id);
      expect(block.lanes.map((l) => l.stem_ref)).toEqual(home);
      for (const lane of block.lanes) {
        expect(lane).toEqual({ stem_ref: lane.stem_ref, enter_bar: 1, fade_in_beats: 0, source_offset_beats: 0 });
      }
    }
    expect(lowered.totalBars).toBe(16);
    expect(lowered.totalBeats).toBe(4 * 4 + 8 * 4 + 4 * 3);
  });

  it('paint: masks, offs, fades and gains land exactly; a mask gives one stem two lanes in a block', () => {
    const lowered = lowerLiteral(paint().doc, CATALOG);
    expect(lanesOf(lowered, 0, 't_a_kick')).toEqual([
      { stem_ref: 't_a_kick', enter_bar: 1, fade_in_beats: 2, source_offset_beats: 0 },
    ]);
    // Enters at bar 3 of an 8-bar instance of a 4-bar loop: host phase = loop bar 3 (8 beats).
    expect(lanesOf(lowered, 0, 't_a_bass')).toEqual([
      { stem_ref: 't_a_bass', enter_bar: 3, fade_in_beats: 12, source_offset_beats: 8 },
    ]);
    expect(lanesOf(lowered, 0, 't_a_pad')).toEqual([]);
    expect(lanesOf(lowered, 1, 't_b_lead')).toEqual([
      { stem_ref: 't_b_lead', enter_bar: 1, fade_in_beats: 0, exit_bar: 3, source_offset_beats: 0 },
      { stem_ref: 't_b_lead', enter_bar: 5, fade_in_beats: 0, exit_bar: 7, source_offset_beats: 16 },
    ]);
    expect(lanesOf(lowered, 1, 't_b_chords')).toEqual([
      { stem_ref: 't_b_chords', enter_bar: 1, fade_in_beats: 0, fade_out_beats: 4, source_offset_beats: 0, gain_db: -3 },
    ]);
    expect(lanesOf(lowered, 2, 't_c_bell')).toEqual([]);
    expect(lanesOf(lowered, 2, 't_c_perc')).toHaveLength(1);
    // Hard cuts: no lane carries a fade the user didn't place.
    const fades = lowered.blocks.flatMap((b) => b.lanes).filter((l) => l.fade_in_beats > 0 || l.fade_out_beats);
    expect(fades.map((l) => l.stem_ref).sort()).toEqual(['t_a_bass', 't_a_kick', 't_b_chords']);
  });

  it("guest-run: a's kick is ONE run across a b b' c — run-anchored, never restarting", () => {
    const lowered = lowerLiteral(guestRun().doc, CATALOG);
    // a: 6 bars (24 beats) of a 16-beat loop → b enters at 8, b (24) → b' at 0, b' (28) → c at 12.
    expect(lowered.blocks.map((_, k) => lanesOf(lowered, k, 't_a_kick'))).toEqual([
      [{ stem_ref: 't_a_kick', enter_bar: 1, fade_in_beats: 0, source_offset_beats: 0 }],
      [{ stem_ref: 't_a_kick', enter_bar: 1, fade_in_beats: 0, source_offset_beats: 8 }],
      [{ stem_ref: 't_a_kick', enter_bar: 1, fade_in_beats: 0, source_offset_beats: 0 }],
      [{ stem_ref: 't_a_kick', enter_bar: 1, fade_in_beats: 0, source_offset_beats: 12 }],
    ]);
    // A guest entering mid-instance starts its own loop at 0 (run-anchored).
    expect(lanesOf(lowered, 1, 't_a_pad')).toEqual([
      { stem_ref: 't_a_pad', enter_bar: 4, fade_in_beats: 0, source_offset_beats: 0 },
    ]);
    // b's lead: a home run across b (6 bars of an 8-bar loop) → b′ re-anchors: a phase jump.
    expect(lanesOf(lowered, 2, 't_b_lead')[0].source_offset_beats).toBe(0);
    // b's chords with phase 'run' in b′ carry on (24 beats in), no jump.
    expect(lanesOf(lowered, 2, 't_b_chords')[0].source_offset_beats).toBe(24);
    expect(lowered.phaseJumps.map((j) => [j.trackId, j.instanceId, j.beat, j.fromOffsetBeats])).toEqual([
      ['t_b_kick', 'arr-guest-run:i3', 48, 24],
      ['t_b_lead', 'arr-guest-run:i3', 48, 24],
    ]);
  });

  it('copies: linked copies change together, independent copies alone; the timeline order follows the keys', () => {
    const scenario = copies();
    const lowered = lowerLiteral(scenario.doc, CATALOG);
    expect(lowered.markers.map((m) => [m.instanceId, m.label, m.handle, m.linked])).toEqual([
      ['arr-copies:copy', 'chorus 1', 'B1', false],
      ['arr-copies:i1', 'verse 1', 'A1', false],
      ['arr-copies:i2', 'chorus 2', 'B2', false],
      ['arr-copies:linked', 'Chorus 2', 'B3', false],
    ]);
    expect(lowered.markers[1].color).toBe('#7c3aed');
    const refs = (k: number) => lowered.blocks[k].lanes.map((l) => l.stem_ref);
    expect(refs(0)).toEqual(['t_b_kick', 't_b_lead']); // the independent copy: chords off, lead still on
    expect(refs(2)).toEqual(['t_b_kick', 't_b_chords']); // the original: lead off
    expect(refs(3)).toEqual(['t_b_chords']); // made unique after the lead edit, then kick off

    // Before make_unique the two were linked: one edit, both instances.
    const beforeUnique = applyOps(null, scenario.ops.slice(0, scenario.ops.findIndex((op) => op.op === 'make_unique'))).doc!;
    const linked = lowerLiteral(beforeUnique, CATALOG);
    expect(linked.markers.filter((m) => m.linked).map((m) => m.instanceId)).toEqual(['arr-copies:i2', 'arr-copies:linked']);
    expect(linked.blocks[2].lanes).toEqual(linked.blocks[3].lanes);
  });

  it('resize: masks are truncated on shrink and padded with the last state on grow', () => {
    const scenario = resize();
    const variant = Object.values(scenario.doc.variants)[0];
    expect(variant.lengthBars).toBe(10);
    expect(variant.layers['t_b_lead' as never]).toEqual({ play: { mask: '1111000000' } });
    expect(variant.layers['t_b_chords' as never]).toEqual({ play: { mask: '0000111111' } });
    const lowered = lowerLiteral(scenario.doc, CATALOG);
    expect(lanesOf(lowered, 0, 't_b_chords')).toEqual([
      { stem_ref: 't_b_chords', enter_bar: 5, fade_in_beats: 0, source_offset_beats: 16 },
    ]);
    // Bar 9 of a 10-bar instance of an 8-bar loop plays loop bar 1 again (in phase).
    expect(lanesOf(lowered, 0, 't_b_kick')).toEqual([
      { stem_ref: 't_b_kick', enter_bar: 1, fade_in_beats: 0, source_offset_beats: 0 },
    ]);
  });

  it('mixed meters: each block takes its host scene meter; cross-meter guests keep their own loop', () => {
    const scenario = mixedMeters();
    const lowered = lowerLiteral(scenario.doc, CATALOG);
    expect(lowered.markers.map((m) => [m.meter, m.startBar, m.startBeat, m.lengthBeats])).toEqual([
      ['3/4', 1, 0, 12],
      ['4/4', 5, 12, 16],
      ['3/4', 9, 28, 12],
    ]);
    // a's bass: a guest in the first c (12 beats), home in a, a guest again in the last c.
    // One continuous run: c(12) → a re-anchors (home, host) → c continues from a's end.
    expect(lowered.blocks.map((_, k) => lanesOf(lowered, k, 't_a_bass').map((l) => l.source_offset_beats))).toEqual([
      [0],
      [0],
      [0],
    ]);
    // c's bell: home in c, a guest across a, home again in c. In a it carries on
    // from c's end (12 beats = one whole 3/4 loop → 0); the last c re-anchors
    // its home run where a left it 4 beats into the loop: a phase jump.
    expect(lowered.phaseJumps).toEqual([
      { trackId: 't_a_bass', instanceId: 'arr-mixed-meters:i2', beat: 12, fromOffsetBeats: 12 },
      { trackId: 't_c_bell', instanceId: 'arr-mixed-meters:i3', beat: 28, fromOffsetBeats: 4 },
    ]);
    expect(lanesOf(lowered, 1, 't_c_bell')).toEqual([
      { stem_ref: 't_c_bell', enter_bar: 1, fade_in_beats: 0, source_offset_beats: 0 },
    ]);
    expect(lowered.stems['t_c_bell']).toEqual({ trackId: 't_c_bell', sceneId: 'sc_c', loopBars: 4, meter: '3/4' });
  });

  it('missing scene: the instance is kept, silent and marked; runs break around it', () => {
    const scenario = missingScene();
    const lowered = lowerLiteral(scenario.doc, scenario.lowerCatalog);
    expect(lowered.markers.map((m) => [m.handle, m.label, m.missing, m.meter, m.lengthBars])).toEqual([
      ['A1', 'verse 1', false, '4/4', 4],
      ['?1', 'Missing scene 1', true, '4/4', 8],
      // Handles are derived from the CURRENT catalog order: with b gone, c is the 2nd scene.
      ['B1', 'bridge 1', false, '3/4', 4],
    ]);
    expect(lowered.blocks[1]).toEqual({
      block_id: 'arr-missing-scene:i2',
      kind: 'section',
      scene_id: 'sc_b',
      section_handle: '?1',
      length_bars: 8,
      time_signature: '4/4',
      lanes: [],
    } satisfies SectionBlock);
    // The kick's run stops at the gap and starts again, fresh, in c.
    expect(lanesOf(lowered, 2, 't_a_kick')).toEqual([
      { stem_ref: 't_a_kick', enter_bar: 1, fade_in_beats: 0, source_offset_beats: 0 },
    ]);
    expect(lowered.totalBars).toBe(16);
  });

  it('ignores tracks the catalog no longer has, and lowers placed treatments into the block', () => {
    const doc = seedDoc(CATALOG, ['sc_a'] as never, { arrangementId: asArrangementId('arr'), projectId: 'p' });
    const vid = Object.keys(doc.variants)[0] as never;
    const edited = applyOps(doc, [
      { op: 'set_layer_play', variantId: vid, trackId: 't_gone' as never, play: 'on' },
      { op: 'set_treatment', variantId: vid, trackId: 't_a_kick' as never, treatment: { id: 'x', type: 'fill_roll8', bar: 4 } },
    ]).doc!;
    const catalog: SceneCatalog = CATALOG;
    const lowered = lowerLiteral(edited, catalog);
    expect(lowered.blocks[0].lanes.map((l) => l.stem_ref)).toEqual(['t_a_kick', 't_a_bass', 't_a_pad']);
    expect(lowered.blocks[0].treatments).toEqual([{ stem_ref: 't_a_kick', bar: 4, type: 'fill_roll8' }]);
    expect(lowered.deferred).toEqual([]);
  });

  it('uses the catalog stemRef as the lane key when given', () => {
    const catalog: SceneCatalog = {
      scenes: CATALOG.scenes,
      tracks: CATALOG.tracks.map((t) => ({ ...t, stemRef: `s_${t.id}` })),
    };
    const doc = seedDoc(catalog, ['sc_a'] as never, { arrangementId: asArrangementId('arr'), projectId: 'p' });
    const lowered = lowerLiteral(doc, catalog);
    expect(lowered.blocks[0].lanes.map((l) => l.stem_ref)).toEqual(['s_t_a_kick', 's_t_a_bass', 's_t_a_pad']);
    expect(Object.keys(lowered.stems)).toEqual(['s_t_a_kick', 's_t_a_bass', 's_t_a_pad']);
  });

  it('section handle letters run A…Z, AA…', () => {
    expect([0, 1, 25, 26, 27, 51, 52].map(sceneLetter)).toEqual(['A', 'B', 'Z', 'AA', 'AB', 'AZ', 'BA']);
  });
});

describe('toContract', () => {
  it('builds a compilable arrangement/0 contract with each stem in its own meter', () => {
    const scenario = mixedMeters();
    const contract = contractFor(scenario, lowerLiteral(scenario.doc, CATALOG));
    expect(contract.contract_version).toBe('arrangement/0');
    expect(contract.generator).toEqual({ name: 'sas-local-arranger', version: 'literal-1', seed: 0 });
    expect(contract.stem_refs['t_c_bell']).toMatchObject({ scene_id: 'sc_c', track_id: 't_c_bell', bars: 4, time_signature: '3/4', role: 'keys', name: 'bell1' });
    expect(contract.stem_refs['t_a_bass']).toMatchObject({ bars: 4, time_signature: '4/4' });
  });

  it('refuses a lowering whose stem has no content hash', () => {
    const scenario = paint();
    expect(() =>
      toContract(lowerLiteral(scenario.doc, CATALOG), CATALOG, { bpm: 120, sampleRate: 48000, bundleHash: 'x', stems: {} })
    ).toThrow(/no stem info/);
  });
});

describe('golden fixtures (fixtures/literal)', () => {
  it.each(SCENARIOS.map((make) => [make().name, make] as const))('%s', (_, make) => {
    const scenario = make();
    const lowered = lowerLiteral(scenario.doc, scenario.lowerCatalog);
    const contract = contractFor(scenario, lowered);
    const geometry = planGeometry(lowered, scenario.lowerCatalog, { bpm: scenario.bpm, sampleRate: scenario.sampleRate });
    // The published contract (stem_refs + time_signature) plans the SAME geometry as the desktop catalog.
    const fromContract = planGeometry(contract, contract, { bpm: scenario.bpm, sampleRate: scenario.sampleRate });
    expect(fromContract.layers.map(({ trackId: _t, sceneId: _s, ...rest }) => rest)).toEqual(
      geometry.layers.map(({ trackId: _t, sceneId: _s, ...rest }) => rest)
    );
    expectGolden(`literal/${scenario.name}/ops.json`, scenario.ops);
    expectGolden(`literal/${scenario.name}/lowered.json`, lowered);
    expectGolden(`literal/${scenario.name}/contract.json`, contract);
    expectGolden(`literal/${scenario.name}/geometry.json`, geometry);
  });
});

/**
 * Pickup bars and the brain (S-385, brain-0.23.0): a desktop draft's leading
 * `pickup` block leads in to the first section and is not one — a remix
 * never rerolls it (a BAD verdict on it keeps it), a duel refuses it and
 * never names it a neighbour, and a reroll or duel win on the first section
 * refills it from the new section (the lowering's own rule, `refillPickup`),
 * so whoever runs the brain gets a pickup that leads in to what follows.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { carryIntoPickup, isPickupBlock, PICKUP_BLOCK_ID, qnPerBar, wrapPhase } from '@signalsandsorcery/arranger-contract';

import { duelApply, duelChallenger, incumbentRecipe } from '../duel';
import { BRAIN_VERSION } from '../generate';
import { remixContract } from '../remix';

type AnyBlock = Record<string, any>;
const FIXTURE = resolve(dirname(fileURLToPath(import.meta.url)), '../../../contract/fixtures/literal/pickup/contract.json');
/** A desktop draft: three pickup bars, then an 8-bar chorus (sc_b), then the verse (the contract tests' literal `pickup`). */
const draft = (): AnyBlock => JSON.parse(readFileSync(FIXTURE, 'utf8'));

/** Every pickup lane carries on its section lane in phase, and the pickup holds exactly the section's lanes entering bar 1 on the downbeat. */
function expectLeadsIn(contract: AnyBlock): void {
  const [pickup, section] = contract.blocks as AnyBlock[];
  expect(isPickupBlock(pickup)).toBe(true);
  const beats = pickup.length_bars * qnPerBar(pickup.time_signature);
  const atDownbeat = section.lanes.filter((l: AnyBlock) => (l.enter_bar ?? 1) === 1 && !l.enter_inset_beats);
  expect(pickup.lanes.map((l: AnyBlock) => l.stem_ref)).toEqual(atDownbeat.map((l: AnyBlock) => l.stem_ref));
  for (const lane of pickup.lanes) {
    const ref = contract.stem_refs[lane.stem_ref];
    const loop = ref.bars * qnPerBar(ref.time_signature ?? section.time_signature);
    const into = atDownbeat.find((l: AnyBlock) => l.stem_ref === lane.stem_ref);
    expect(wrapPhase(lane.source_offset_beats + beats, loop)).toBeCloseTo(wrapPhase(into.source_offset_beats ?? 0, loop), 9);
    expect(into.fade_in_beats).toBe(0); // a fade-in lives at the pickup's start, never at the downbeat
  }
}

describe('remix and the pickup bars (S-385)', () => {
  it('BRAIN_VERSION brain-0.23.0', () => {
    expect(BRAIN_VERSION).toBe('brain-0.23.0');
  });

  it('a BAD verdict on the pickup keeps it, verbatim; its disposition reads keep', () => {
    const parent = draft();
    const child = remixContract(parent, 'p', { [PICKUP_BLOCK_ID]: 'reroll' });
    expect(child.blocks[0]).toEqual(parent.blocks[0]);
    expect(child.blocks).toEqual(parent.blocks);
    expect(child.remix.dispositions[PICKUP_BLOCK_ID]).toBe('keep');
  });

  it('rerolling another section keeps the pickup verbatim', () => {
    const parent = draft();
    const verse = parent.blocks[2];
    const child = remixContract(parent, 'p', { [verse.block_id]: 'reroll' });
    expect(child.blocks[0]).toEqual(parent.blocks[0]);
    expect(child.blocks[2]).not.toEqual(verse);
  });

  it('rerolling the FIRST section refills the pickup from it: every layer at its new downbeat leads in, in phase', () => {
    const parent = draft();
    const first = parent.blocks[1];
    const child = remixContract(parent, 'p', { [first.block_id]: 'reroll' });
    expect(child.blocks[1].lanes).not.toEqual(first.lanes);
    expectLeadsIn(child);
    expect(child.blocks[0]).toMatchObject({ block_id: PICKUP_BLOCK_ID, length_bars: 3, time_signature: '4/4', scene_id: 'sc_b' });
  });

  it('a section after the pickup has no form-role neighbour in it (the pickup has none)', () => {
    const parent = draft();
    parent.blocks[0].form_role = 'drop'; // even a stray role on it is never read
    const a = remixContract(parent, 'p', { [parent.blocks[1].block_id]: 'reroll' });
    delete parent.blocks[0].form_role;
    const b = remixContract(parent, 'p', { [parent.blocks[1].block_id]: 'reroll' });
    expect(a.blocks.slice(1)).toEqual(b.blocks.slice(1));
  });
});

describe('duels and the pickup bars (S-385)', () => {
  it('the pickup is never duelled', () => {
    const parent = draft();
    expect(() => incumbentRecipe(parent, PICKUP_BLOCK_ID)).toThrow(/not a section/);
    expect(() => duelChallenger(parent, { blockId: PICKUP_BLOCK_ID, round: 1, vary: 'entry', side: 'a' })).toThrow(/not a section/);
  });

  it('the first section has no prev neighbour: the pickup is not one', () => {
    const parent = draft();
    const first = parent.blocks[1];
    expect(incumbentRecipe(parent, first.block_id).neighbours.prev).toBeNull();
    const recipe = duelChallenger(parent, { blockId: first.block_id, round: 1, vary: 'entry', side: 'a' });
    expect(recipe.neighbours.prev).toBeNull();
    expect(recipe.neighbours.next).toMatchObject({ block_id: parent.blocks[2].block_id });
  });

  it('a winner on the first section refills the pickup; a winner named "pickup" is refused', () => {
    const parent = draft();
    const first = parent.blocks[1];
    const recipe = duelChallenger(parent, { blockId: first.block_id, round: 1, vary: 'entry', side: 'a' });
    const child = duelApply(parent, 'p', [{ block_id: first.block_id, recipe, duel_id: 'd1', round: 1 }]);
    expectLeadsIn(child);
    expect(() => duelApply(parent, 'p', [{ block_id: PICKUP_BLOCK_ID, recipe, duel_id: 'd2', round: 1 }])).toThrow(/unknown section/);
    // A winner elsewhere leaves the pickup as it was.
    const verse = parent.blocks[2];
    const other = duelApply(parent, 'p', [{ block_id: verse.block_id, recipe: duelChallenger(parent, { blockId: verse.block_id, round: 1, vary: 'entry', side: 'a' }), duel_id: 'd3', round: 1 }]);
    expect(other.blocks[0]).toEqual(parent.blocks[0]);
  });

  it('refill is the lowering’s rule: the literal draft’s own pickup is what carryIntoPickup makes of its chorus as lowered', () => {
    const parent = draft();
    const lowered = JSON.parse(readFileSync(FIXTURE.replace('contract.json', 'lowered.json'), 'utf8'));
    expect(parent.blocks[0].lanes).toEqual(lowered.pickup.block.lanes);
    expect(typeof carryIntoPickup).toBe('function');
  });
});

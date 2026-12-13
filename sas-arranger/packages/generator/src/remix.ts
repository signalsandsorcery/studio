/**
 * Stage G-lite — remix: dispositions → child contract. LOCK/keep copies
 * verbatim; BAD rebuilds the block with a DIFFERENT entry mode — audible at
 * any block length (half_entry/thin work at repeats = 1, closing the flat
 * generator's degenerate-reroll gap). Handles parents from either generator
 * (brain or gateway flat): flat sections default to a no-exclusions roster.
 *
 * Pickup bars (S-385, brain-0.23.0): a desktop draft's leading `pickup` block
 * is no section — never rerolled (a BAD verdict on it keeps it), never a
 * form-role neighbour — and when the first section IS rerolled the pickup is
 * refilled from it (`refillPickup`), so it always leads in to what follows.
 */
import { isPickupBlock, refillPickup } from '@signalsandsorcery/arranger-contract';

import { buildSectionLanes, type EntryMode } from './blocks';
import type { SceneProfile } from './profile';
import { makeRng } from './rng';
import { BRAIN_VERSION } from './generate';
import { arrangedRole } from './rhythm';
import type { Priors } from './priors';
import type { FormRole } from './templates';

type AnyBlock = Record<string, any>;
type Contract = Record<string, any>;

export function pseudoProfileFor(sceneId: string, contract: Contract): SceneProfile {
  const stemRefs = contract.stem_refs as Record<string, AnyBlock>;
  const stems = Object.entries(stemRefs)
    // Mix-asset stems (asset_kind) are a placement palette, never lanes —
    // keep them out of reroll rosters exactly like generation keeps them
    // out of the grid.
    .filter(([, ref]) => ref.scene_id === sceneId && !ref.asset_kind)
    // Alt membership rides the contract's stem_refs, so a reroll still knows
    // which refs are alternatives of one another and keeps picking ONE.
    .map(([refId, ref]) => ({
      content_hash: refId,
      // Rhythm (brain-0.20.0): the ARRANGED role + stamp ride the contract, so
      // a reroll keeps a beat loop a beat and an accent an accent.
      role: arrangedRole(ref),
      ...(ref.rhythm ? { rhythm_stamp: ref.rhythm } : {}),
      ...(ref.alt_group_id
        ? { alt_group_id: ref.alt_group_id, alt_group_order: ref.alt_group_order ?? 0 }
        : {}),
      // Fill tagging rides the contract too — a reroll must keep treating a
      // tail-only fill as punctuation, not as a groove snare.
      ...(ref.layer_kind === 'fill' ? { layer_kind: 'fill' as const } : {}),
    }));
  const bars = Object.values(stemRefs).find((r) => r.scene_id === sceneId)?.bars ?? 4;
  return {
    sceneId,
    name: sceneId,
    bars,
    timeSignature: '4/4',
    key: null,
    energy: 0.5,
    hasKick: false,
    hasBass: false,
    stems: stems as SceneProfile['stems'],
    stemsByBucket: new Map(),
  };
}

export function remixContract(
  parent: Contract,
  parentDraftId: string,
  dispositions: Record<string, string>,
  opts?: { priors?: Priors | null; peakAllIn?: boolean }
): Contract {
  const priors = opts?.priors ?? null;
  // Peak policy (brain-0.17.0): a rerolled drop stays all_in and varies by
  // re-dealing its alternative units -- but only when the scene HAS
  // alternatives; otherwise the reroll must still change the entry mode or
  // it would be inaudible.
  const stemRefsAll = parent.stem_refs as Record<string, AnyBlock>;
  const sceneHasUnits = (sceneId: string): boolean =>
    Object.values(stemRefsAll).some((r) => r.scene_id === sceneId && r.alt_group_id);
  const parentBlocks = parent.blocks as AnyBlock[];
  const prevFormRoleOf = (index: number): string | null => {
    for (let i = index - 1; i >= 0; i--) {
      if (parentBlocks[i].kind === 'section' && !isPickupBlock(parentBlocks[i])) return parentBlocks[i].form_role ?? null;
    }
    return null;
  };
  const seed = Number(parent.generator?.seed ?? 0);
  const epoch = Number(parent.remix?.epoch ?? 0) + 1;
  const rng = makeRng(seed);
  const stemRefs = parent.stem_refs as Record<string, AnyBlock>;
  const roleByRef = new Map<string, string | null>(
    Object.entries(stemRefs).map(([ref, entry]) => [ref, arrangedRole(entry)])
  );

  const applied: Record<string, string> = {};
  const blocks = parentBlocks.map((block, index) => {
    const disposition = isPickupBlock(block) ? 'keep' : (dispositions[block.block_id] ?? 'keep');
    applied[block.block_id] = disposition;
    if (disposition !== 'reroll') {
      return structuredClone(block);
    }
    if (block.kind === 'section') {
      const profile = pseudoProfileFor(block.scene_id, parent);
      profile.timeSignature = block.time_signature ?? '4/4';
      // Flat-generator parents carry no form_role — treat as chorus (keep the
      // full roster, vary only the entries) so old drafts reroll audibly too.
      const formRole = (block.form_role ?? 'chorus') as FormRole;
      // refBySha in remix space is the identity map (stems keyed by ref id).
      const identity = new Map(profile.stems.map((s) => [s.content_hash, s.content_hash]));
      const currentMode = (block.variation ?? 'ladder') as EntryMode;
      const plan = buildSectionLanes(
        profile, formRole, block.length_bars, identity, roleByRef,
        rng, block.block_id, epoch, currentMode, undefined, undefined,
        priors ? { priors, prevFormRole: prevFormRoleOf(index) } : undefined,
        opts?.peakAllIn && sceneHasUnits(String(block.scene_id)) ? { peakAllIn: true } : undefined
      );
      return {
        ...structuredClone(block),
        form_role: formRole,
        variation: plan.entryMode,
        lanes: plan.lanes,
      };
    }
    // Blend reroll: wide ↔ tight, matching the gateway fallback semantics.
    const base = Number(block.base_length_bars ?? block.length_bars);
    const variation = (block.variation ?? 'wide') === 'wide' ? 'tight' : 'wide';
    return {
      ...structuredClone(block),
      variation,
      base_length_bars: base,
      length_bars: variation === 'wide' ? base : Math.max(1, Math.min(2, base)),
    };
  });

  // The pickup leads in to the first section: refilled when that section was rerolled.
  const refilled = isPickupBlock(blocks[0]) && blocks[1] && applied[blocks[1].block_id] === 'reroll' ? refillPickup(blocks as Array<AnyBlock & { kind: string; block_id: string }>, stemRefs) : blocks;

  return {
    ...structuredClone(parent),
    blocks: refilled,
    generator: {
      ...(parent.generator ?? {}),
      name: 'sas-arranger-brain',
      version: BRAIN_VERSION,
      ...(priors ? { priors_hash: priors.hash } : {}),
    },
    remix: { parent_draft_id: parentDraftId, epoch, dispositions: applied },
  };
}

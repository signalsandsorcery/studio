/**
 * Section duels (brain-0.16.0) — pairwise "next pair" search for the best
 * version of ONE section, neighbours held fixed.
 *
 *   duelChallenger: parent contract + block → ONE alternative version of that
 *   section (a "recipe": the section block + its adjacent blends rebuilt for
 *   the new lanes), varied one of three ways:
 *     everything — full reroll of the section (a fresh seeded deal on a
 *                  duel-salted epoch path);
 *     entry      — one knob: a DIFFERENT entry mode, same units;
 *     units      — one knob: a different alt-track unit, same entry mode;
 *     hold       — one knob (brain-0.19.0, explicit chip only): the same lanes
 *                  with the section's closing bars LOOPED — or, when the
 *                  incumbent already loops, the same section played through.
 *   The gateway drives coarse-to-fine (everything until the incumbent wins
 *   once, then one knob) and escalates entry → units → everything until the
 *   challenger's lanes actually differ from the incumbent's.
 *
 *   duelApply: splice standing winners into a CHILD contract (drafts are
 *   immutable), and — when the parent is an LLM-matrix draft and the manifest
 *   is supplied — write the winning lanes back into plan.matrix so a later
 *   edit/remix/refresh keeps the winner (see patchMatrixSection).
 *
 * Determinism: every draw is path-keyed (rng.ts) and the paths carry
 * (block, round, side), so the same (parent, request) always yields the same
 * challenger, and two fresh challengers after a both_bad differ by `side`.
 * Nothing here reads priors; exploration stays unbiased.
 */
import { isPickupBlock, refillPickup } from '@signalsandsorcery/arranger-contract';

import {
  buildHandoffBlendLanes,
  buildSectionLanes,
  ENTRY_MODES,
  type EntryMode,
  type GeneratedLane,
} from './blocks';
import { BRAIN_VERSION } from './generate';
import {
  enforceLoops,
  isHarmonicStem,
  LOOP_TREATMENT,
  runsFromLanes,
  type BlockTreatmentLike,
} from './loops';
import { layerTable, patchMatrixSection, type ArrangementMatrix } from './matrix';
import type { BundleManifest } from './manifest';
import { pseudoProfileFor } from './remix';
import { arrangedRole } from './rhythm';
import { makeRng } from './rng';
import type { FormRole } from './templates';

type AnyBlock = Record<string, any>;
type Contract = Record<string, any>;

export type DuelVary = 'everything' | 'entry' | 'units' | 'hold';

export interface NeighbourRef {
  block_id: string;
  section_handle: string | null;
  scene_id: string;
  form_role: string | null;
}

export interface DuelRecipe {
  v: 1;
  section: AnyBlock;
  prev_blend: AnyBlock | null;
  next_blend: AnyBlock | null;
  neighbours: { prev: NeighbourRef | null; next: NeighbourRef | null };
  epoch_key: string;
  provenance: {
    vary_requested: DuelVary;
    vary_applied: DuelVary;
    force_mode: EntryMode | null;
    unit_salt: string | null;
    escalations: number;
    side: 'a' | 'b';
  };
}

export interface DuelChallengerOpts {
  blockId: string;
  round: number;
  vary: DuelVary;
  side: 'a' | 'b';
  incumbent?: DuelRecipe | null;
  triedModes?: string[];
}

const ESCALATION: DuelVary[] = ['entry', 'units', 'everything'];
const MAX_EVERYTHING_TRIES = 6;

function neighbourRef(block: AnyBlock | undefined): NeighbourRef | null {
  if (!block || block.kind !== 'section' || isPickupBlock(block)) return null;
  return {
    block_id: String(block.block_id),
    section_handle: block.section_handle ?? null,
    scene_id: String(block.scene_id),
    form_role: block.form_role ?? null,
  };
}

/** Canonical lane fingerprint — order-free, so matrix-ordered lanes compare to roster-ordered ones. */
function laneKey(lanes: GeneratedLane[]): string {
  return JSON.stringify(
    [...lanes]
      .map((l) => [l.stem_ref, l.enter_bar, l.exit_bar ?? null])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0])) || Number(a[1]) - Number(b[1]))
  );
}

/** Refs a section's treatments may keep: its own lanes plus asset palette stems. */
function survivingTreatments(
  treatments: AnyBlock[] | undefined,
  allowed: Set<string>
): AnyBlock[] | undefined {
  if (!treatments || treatments.length === 0) return undefined;
  const kept = treatments.filter((t) => allowed.has(String(t.stem_ref)));
  return kept.length > 0 ? kept : undefined;
}

function finalBarTreated(section: AnyBlock): boolean {
  const last = Number(section.length_bars);
  // Loops are not seam announcements (lowerMatrix's isSeamAnnouncement agrees).
  return (section.treatments ?? []).some(
    (t: AnyBlock) => Number(t.bar) === last && t.type !== LOOP_TREATMENT
  );
}

interface Context {
  parent: Contract;
  index: number;
  section: AnyBlock;
  prevBlend: AnyBlock | null;
  nextBlend: AnyBlock | null;
  prevSection: AnyBlock | null;
  nextSection: AnyBlock | null;
  roleByRef: Map<string, string | null>;
  fillKindRefs: Set<string>;
  assetRefs: Set<string>;
  /** Bar loops (brain-0.19.0): harmonic layers hold together. */
  harmonicRefs: Set<string>;
}

/** A contract block's treatments as the loop rules' input shape. */
function asTreatments(list: AnyBlock[] | undefined): BlockTreatmentLike[] | undefined {
  return list?.map((t) => ({ ...t, stem_ref: String(t.stem_ref), bar: Number(t.bar), type: String(t.type) }));
}

const HOLD_SPANS = [2, 4] as const;
const HOLD_WINDOWS = [1, 2] as const;
const HOLD_TARGETS = ['everything', 'harmony', 'drums'] as const;
const HOLD_SOURCES = ['freeze', 'downbeat'] as const;

/**
 * The `hold` knob (brain-0.19.0): the SAME lanes with the section's closing
 * bars looped — every audible layer, the harmony only, or the drums only; a
 * 1- or 2-bar window from the in-phase bar ("freeze") or bar 1 — or, when the
 * incumbent already loops, the same section played straight through. Seeded
 * on (block, round, side) like every knob. Null when there is no room: the
 * section is too short or nothing plays at the hold's first bar.
 */
function holdChallengerTreatments(
  base: AnyBlock,
  ctx: Context,
  rng: ReturnType<typeof makeRng>,
  opts: DuelChallengerOpts,
  sceneBars: number
): BlockTreatmentLike[] | null {
  const lengthBars = Number(base.length_bars);
  const existing = asTreatments(base.treatments) ?? [];
  if (existing.some((t) => t.type === LOOP_TREATMENT)) {
    return existing.filter((t) => t.type !== LOOP_TREATMENT);
  }
  const runs = runsFromLanes(base.lanes as GeneratedLane[], lengthBars);
  const spans = HOLD_SPANS.filter((span) => span < lengthBars);
  if (spans.length === 0) return null;
  const span = rng.pick(spans, null, 'duel-hold-span', opts.blockId, opts.round, opts.side);
  const start = lengthBars - span + 1;
  const audibleAtStart = [...runs.entries()]
    .filter(
      ([ref, list]) =>
        !ctx.fillKindRefs.has(ref) &&
        !ctx.assetRefs.has(ref) &&
        list.some(([a, b]) => a <= start && start <= b)
    )
    .map(([ref]) => ref)
    .sort();
  const byTarget: Record<(typeof HOLD_TARGETS)[number], string[]> = {
    everything: audibleAtStart,
    harmony: audibleAtStart.filter((ref) => ctx.harmonicRefs.has(ref)),
    drums: audibleAtStart.filter((ref) => !ctx.harmonicRefs.has(ref)),
  };
  const targets = HOLD_TARGETS.filter((target) => byTarget[target].length > 0);
  if (targets.length === 0) return null;
  const target = rng.pick(targets, null, 'duel-hold-target', opts.blockId, opts.round, opts.side);
  const windowBars = rng.pick(
    HOLD_WINDOWS.filter((w) => w <= span && w <= sceneBars),
    null,
    'duel-hold-window', opts.blockId, opts.round, opts.side
  );
  const source = rng.pick(HOLD_SOURCES, null, 'duel-hold-src', opts.blockId, opts.round, opts.side);
  const inPhase = ((start - 1) % sceneBars) + 1;
  const srcBar = Math.max(1, Math.min(source === 'freeze' ? inPhase : 1, sceneBars - windowBars + 1));
  const loops = byTarget[target].map((ref) => ({
    stem_ref: ref,
    bar: start,
    type: LOOP_TREATMENT,
    params: { bars: span, window_bars: windowBars, src_bar: srcBar },
  }));
  const enforced = enforceLoops([...existing, ...loops], {
    lengthBars,
    stemBars: sceneBars,
    runs,
    harmonicRefs: ctx.harmonicRefs,
    fillRefs: ctx.fillKindRefs,
  });
  const out: BlockTreatmentLike[] = enforced.treatments;
  return out.some((t) => t.type === LOOP_TREATMENT) ? out : null;
}

function locate(parent: Contract, blockId: string): Context {
  const blocks = parent.blocks as AnyBlock[];
  const index = blocks.findIndex((b) => b.block_id === blockId);
  if (index < 0) throw new Error(`duel: unknown block ${blockId}`);
  const section = blocks[index];
  // Pickup bars (S-385) lead in to the first section; they are not one: never duelled, never a neighbour.
  if (section.kind !== 'section' || isPickupBlock(section)) throw new Error(`duel: ${blockId} is not a section`);
  const before = blocks[index - 1];
  const after = blocks[index + 1];
  const prevBlend = before?.kind === 'blend' ? before : null;
  const nextBlend = after?.kind === 'blend' ? after : null;
  const prevSection = prevBlend ? (blocks[index - 2] ?? null) : (before ?? null);
  const nextSection = nextBlend ? (blocks[index + 2] ?? null) : (after ?? null);
  const stemRefs = parent.stem_refs as Record<string, AnyBlock>;
  const roleByRef = new Map<string, string | null>(
    Object.entries(stemRefs).map(([ref, entry]) => [ref, arrangedRole(entry)])
  );
  const fillKindRefs = new Set(
    Object.entries(stemRefs).filter(([, e]) => e.layer_kind === 'fill').map(([ref]) => ref)
  );
  const assetRefs = new Set(
    Object.entries(stemRefs).filter(([, e]) => e.asset_kind).map(([ref]) => ref)
  );
  const harmonicRefs = new Set(
    Object.entries(stemRefs).filter(([, e]) => isHarmonicStem(e)).map(([ref]) => ref)
  );
  return {
    parent, index, section, prevBlend, nextBlend,
    prevSection: prevSection?.kind === 'section' && !isPickupBlock(prevSection) ? prevSection : null,
    nextSection: nextSection?.kind === 'section' && !isPickupBlock(nextSection) ? nextSection : null,
    roleByRef, fillKindRefs, assetRefs, harmonicRefs,
  };
}

/** Rebuild the two blends around a section whose lanes changed. */
function rebuildBlends(
  ctx: Context,
  newSection: AnyBlock,
  prevBlend: AnyBlock | null,
  nextBlend: AnyBlock | null
): { prev_blend: AnyBlock | null; next_blend: AnyBlock | null } {
  const newLanes = newSection.lanes as GeneratedLane[];
  const newRefs = new Set(newLanes.map((l) => l.stem_ref));
  const keepFor = (...laneSets: AnyBlock[][]): Set<string> => {
    const allowed = new Set<string>(ctx.assetRefs);
    for (const lanes of laneSets) for (const l of lanes) allowed.add(String(l.stem_ref));
    return allowed;
  };
  let prev: AnyBlock | null = null;
  if (prevBlend && ctx.prevSection) {
    const lanes = buildHandoffBlendLanes(
      ctx.prevSection.lanes as GeneratedLane[], newLanes, ctx.roleByRef,
      {
        suppressFill: finalBarTreated(ctx.prevSection),
        fillKindRefs: ctx.fillKindRefs,
        hybridBed: Boolean(prevBlend.bed_request),
      }
    );
    const treatments = survivingTreatments(
      prevBlend.treatments, keepFor(ctx.prevSection.lanes, newLanes)
    );
    prev = { ...structuredClone(prevBlend), lanes };
    if (treatments) prev.treatments = treatments;
    else delete prev.treatments;
  }
  let next: AnyBlock | null = null;
  if (nextBlend && ctx.nextSection) {
    const lanes = buildHandoffBlendLanes(
      newLanes, ctx.nextSection.lanes as GeneratedLane[], ctx.roleByRef,
      {
        suppressFill: finalBarTreated(newSection),
        fillKindRefs: ctx.fillKindRefs,
        hybridBed: Boolean(nextBlend.bed_request),
      }
    );
    const treatments = survivingTreatments(
      nextBlend.treatments, keepFor(newLanes, ctx.nextSection.lanes)
    );
    next = { ...structuredClone(nextBlend), lanes };
    if (treatments) next.treatments = treatments;
    else delete next.treatments;
  }
  void newRefs;
  return { prev_blend: prev, next_blend: next };
}

/** The recipe a parent's own block represents — the first incumbent. */
export function incumbentRecipe(parent: Contract, blockId: string): DuelRecipe {
  const ctx = locate(parent, blockId);
  return {
    v: 1,
    section: structuredClone(ctx.section),
    prev_blend: ctx.prevBlend ? structuredClone(ctx.prevBlend) : null,
    next_blend: ctx.nextBlend ? structuredClone(ctx.nextBlend) : null,
    neighbours: { prev: neighbourRef(ctx.prevSection ?? undefined), next: neighbourRef(ctx.nextSection ?? undefined) },
    epoch_key: String(parent.remix?.epoch ?? 0),
    provenance: {
      vary_requested: 'everything',
      vary_applied: 'everything',
      force_mode: null,
      unit_salt: null,
      escalations: 0,
      side: 'a',
    },
  };
}

export function duelChallenger(parent: Contract, opts: DuelChallengerOpts): DuelRecipe {
  const ctx = locate(parent, opts.blockId);
  const incumbent = opts.incumbent ?? incumbentRecipe(parent, opts.blockId);
  const base = incumbent.section as AnyBlock;
  const seed = Number(parent.generator?.seed ?? 0);
  const rng = makeRng(seed);
  const stemRefs = parent.stem_refs as Record<string, AnyBlock>;

  const profile = pseudoProfileFor(String(base.scene_id), parent);
  profile.timeSignature = base.time_signature ?? '4/4';
  const identity = new Map(profile.stems.map((s) => [s.content_hash, s.content_hash]));
  const formRole = (base.form_role ?? 'chorus') as FormRole;
  const lengthBars = Number(base.length_bars);
  const repeats = Math.max(1, Math.floor(lengthBars / profile.bars));

  // Roster = the incumbent's own layers plus every alt-group sibling of one
  // (so a 'units' challenger can swap the unit). Never the form-role roster:
  // a matrix-authored section keeps the layers the LLM chose.
  const incumbentRefs = new Set<string>((base.lanes as AnyBlock[]).map((l) => String(l.stem_ref)));
  const groups = new Set<string>();
  for (const ref of incumbentRefs) {
    const g = stemRefs[ref]?.alt_group_id;
    if (g) groups.add(String(g));
  }
  const roster = profile.stems
    .map((s) => s.content_hash)
    .filter((ref) => incumbentRefs.has(ref) || (stemRefs[ref]?.alt_group_id && groups.has(String(stemRefs[ref].alt_group_id))));
  const hasUnits = groups.size > 0;

  const variation = String(base.variation ?? '');
  const currentMode: EntryMode | null = (ENTRY_MODES as readonly string[]).includes(variation)
    ? (variation as EntryMode)
    : null;
  const tried = new Set<string>(opts.triedModes ?? []);
  const epochKey = incumbent.epoch_key ?? String(parent.remix?.epoch ?? 0);
  const incumbentKey = laneKey(base.lanes as GeneratedLane[]);
  const salt = `d${opts.round}${opts.side}`;

  // Attempt order: the requested knob first, then escalate. 'everything'
  // gets a few salted re-deals before giving up on a difference.
  const order: DuelVary[] = [opts.vary, ...ESCALATION.filter((v) => v !== opts.vary)];
  let escalations = 0;
  const sceneBars = Math.max(1, Number(profile.bars) || lengthBars);
  let result: { plan: ReturnType<typeof buildSectionLanes>; vary: DuelVary; forceMode: EntryMode | null; unitSalt: string | null; epoch: string; treatments?: BlockTreatmentLike[] } | null = null;
  outer: for (const vary of order) {
    if (vary === 'hold') {
      const held = holdChallengerTreatments(base, ctx, rng, opts, sceneBars);
      if (held !== null) {
        result = {
          plan: { lanes: structuredClone(base.lanes), entryMode: base.variation, roster: [...incumbentRefs] },
          vary, forceMode: null, unitSalt: null, epoch: epochKey, treatments: held,
        };
        break;
      }
      escalations++;
      continue;
    }
    if (vary === 'entry') {
      // 'thin' drops a layer — that is a roster change, not an entry change;
      // the one-knob entry challenger keeps the SAME layers by contract.
      const pool = ENTRY_MODES.filter(
        (m) => m !== 'thin' && m !== currentMode && !tried.has(m) && (repeats > 1 || m !== 'ladder')
      );
      if (pool.length === 0) { escalations++; continue; }
      const forceMode = rng.pick(pool, null, 'duel-entry', opts.blockId, opts.round, opts.side);
      const plan = buildSectionLanes(
        profile, formRole, lengthBars, identity, ctx.roleByRef, rng, opts.blockId, epochKey,
        null, undefined, { forceMode, roster }
      );
      if (laneKey(plan.lanes) !== incumbentKey) { result = { plan, vary, forceMode, unitSalt: null, epoch: epochKey }; break; }
      escalations++;
      continue;
    }
    if (vary === 'units') {
      if (!hasUnits) { escalations++; continue; }
      const forceMode = currentMode ?? 'all_in';
      const plan = buildSectionLanes(
        profile, formRole, lengthBars, identity, ctx.roleByRef, rng, opts.blockId, epochKey,
        null, undefined, { forceMode, unitSalt: salt, roster }
      );
      if (laneKey(plan.lanes) !== incumbentKey) { result = { plan, vary, forceMode, unitSalt: salt, epoch: epochKey }; break; }
      escalations++;
      continue;
    }
    for (let k = 0; k < MAX_EVERYTHING_TRIES; k++) {
      const epoch = `${epochKey}.${salt}${k > 0 ? `.${k}` : ''}`;
      const plan = buildSectionLanes(
        profile, formRole, lengthBars, identity, ctx.roleByRef, rng, opts.blockId, epoch,
        null, undefined, { roster }
      );
      if (laneKey(plan.lanes) !== incumbentKey) { result = { plan, vary, forceMode: null, unitSalt: null, epoch }; break outer; }
      escalations++;
    }
  }
  if (!result) {
    // Nothing the knobs can reach differs (a one-layer section at one
    // repeat) — return the last honest attempt so the gateway can still
    // render a pair; the identical hash tells it there is nothing to duel.
    const plan = buildSectionLanes(
      profile, formRole, lengthBars, identity, ctx.roleByRef, rng, opts.blockId, `${epochKey}.${salt}`,
      null, undefined, { roster }
    );
    result = { plan, vary: 'everything', forceMode: null, unitSalt: null, epoch: `${epochKey}.${salt}` };
  }

  const newRefs = new Set(result.plan.lanes.map((l) => l.stem_ref));
  const allowed = new Set<string>([...newRefs, ...ctx.assetRefs]);
  const section: AnyBlock = {
    ...structuredClone(base),
    form_role: formRole,
    variation: result.plan.entryMode,
    lanes: result.plan.lanes,
  };
  let treatments: BlockTreatmentLike[] | undefined =
    result.treatments ?? asTreatments(survivingTreatments(base.treatments, allowed));
  if (!result.treatments && treatments?.some((t) => t.type === LOOP_TREATMENT)) {
    // The lanes changed under the loops: re-apply the loop rules so a loop
    // never sounds over a silenced lane and the harmonic hold follows the
    // new roster (stale mirrors are regenerated).
    treatments = enforceLoops(treatments, {
      lengthBars,
      stemBars: sceneBars,
      runs: runsFromLanes(result.plan.lanes, lengthBars),
      harmonicRefs: ctx.harmonicRefs,
      fillRefs: ctx.fillKindRefs,
    }).treatments;
  }
  if (treatments && treatments.length > 0) section.treatments = treatments;
  else delete section.treatments;

  const blends = rebuildBlends(ctx, section, incumbent.prev_blend ?? ctx.prevBlend, incumbent.next_blend ?? ctx.nextBlend);
  return {
    v: 1,
    section,
    prev_blend: blends.prev_blend,
    next_blend: blends.next_blend,
    neighbours: { prev: neighbourRef(ctx.prevSection ?? undefined), next: neighbourRef(ctx.nextSection ?? undefined) },
    epoch_key: result.epoch,
    provenance: {
      vary_requested: opts.vary,
      vary_applied: result.vary,
      force_mode: result.forceMode,
      unit_salt: result.unitSalt,
      escalations,
      side: opts.side,
    },
  };
}

export interface DuelWinner {
  block_id: string;
  duel_id: string;
  round: number;
  recipe: DuelRecipe;
}

/**
 * Splice standing winners into a child contract. Blocks are replaced by id
 * (section + the adjacent blends the recipe carries, when the parent still
 * has blends at those positions); plan.matrix is patched when both the
 * matrix and the manifest are present; remix/plan.duel record provenance so
 * the SPA's 🎲 pill and seam_bed's salt semantics apply unchanged.
 */
export function duelApply(
  parent: Contract,
  parentDraftId: string,
  winners: DuelWinner[],
  manifest?: BundleManifest | null
): Contract {
  const blocks = structuredClone(parent.blocks as AnyBlock[]);
  const dispositions: Record<string, string> = {};
  for (const b of blocks) dispositions[String(b.block_id)] = 'keep';
  const applied: Array<{ block_id: string; section_handle: string | null; duel_id: string; round: number; matrix_patched: boolean }> = [];

  let matrix: ArrangementMatrix | null = (parent.plan?.matrix as ArrangementMatrix | undefined) ?? null;
  const layers = manifest && matrix ? layerTable(manifest).layers : null;

  for (const w of winners) {
    const i = blocks.findIndex((b) => b.block_id === w.block_id);
    if (i < 0 || blocks[i].kind !== 'section' || isPickupBlock(blocks[i])) throw new Error(`duel-apply: unknown section ${w.block_id}`);
    const section = structuredClone(w.recipe.section);
    section.block_id = w.block_id;
    blocks[i] = section;
    dispositions[w.block_id] = 'reroll';
    const prev = w.recipe.prev_blend;
    if (prev && blocks[i - 1]?.kind === 'blend') {
      blocks[i - 1] = { ...structuredClone(prev), block_id: blocks[i - 1].block_id };
    }
    const next = w.recipe.next_blend;
    if (next && blocks[i + 1]?.kind === 'blend') {
      blocks[i + 1] = { ...structuredClone(next), block_id: blocks[i + 1].block_id };
    }
    let matrixPatched = false;
    if (matrix && layers) {
      const tileIndex = blocks.slice(0, i).filter((b) => b.kind === 'section' && !isPickupBlock(b)).length;
      const patched = patchMatrixSection(matrix, tileIndex, section as any, layers);
      if (patched) { matrix = patched; matrixPatched = true; }
    }
    applied.push({
      block_id: w.block_id,
      section_handle: section.section_handle ?? null,
      duel_id: w.duel_id,
      round: w.round,
      matrix_patched: matrixPatched,
    });
  }

  // A winner on the first section (S-385): the pickup is refilled from it.
  const led = isPickupBlock(blocks[0]) && blocks[1] && dispositions[String(blocks[1].block_id)] === 'reroll';
  const laid = led ? refillPickup(blocks as Array<AnyBlock & { kind: string; block_id: string }>, parent.stem_refs ?? {}) : blocks;
  const epoch = Number(parent.remix?.epoch ?? 0) + 1;
  const plan: AnyBlock = { ...structuredClone(parent.plan ?? {}), duel: { applied } };
  if (matrix && parent.plan?.matrix) plan.matrix = matrix;
  delete plan.pending_edit;
  return {
    ...structuredClone(parent),
    blocks: laid,
    plan,
    generator: { ...(parent.generator ?? {}), name: 'sas-arranger-brain', version: BRAIN_VERSION },
    remix: { parent_draft_id: parentDraftId, epoch, dispositions },
  };
}

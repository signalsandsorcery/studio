/**
 * Generator CLI — stdin JSON → stdout JSON. The gateway invokes this as
 * `node generator.mjs` (bundled via esbuild into sas-gateway/vendor/).
 *
 * Input: {"mode":"generate","manifest":…,"bundle_hash":…,"seed":N}
 *      | {"mode":"remix","parent_contract":…,"parent_draft_id":…,"dispositions":…}
 *      | {"mode":"matrix-prompt","manifest":…}                → {prompt, layers, sceneKeys}
 *      | {"mode":"lower-matrix","manifest":…,"bundle_hash":…,
 *         "seed":N,"matrix":…,"llm_info":…}                   → contract
 *      | {"mode":"duel","parent_contract":…,"block_id":…,"round":N,
 *         "vary":"everything|entry|units|hold","side":"a|b","incumbent"?:…}  → recipe
 *      | {"mode":"duel-apply","parent_contract":…,"parent_draft_id":…,
 *         "manifest"?:…,"winners":[{block_id,duel_id,round,recipe}]}    → contract
 */
import { implicitAlternatives, implicitAlternativesOnContract } from './alternatives';
import { normalizeBrief, type NormalizedBrief } from './brief';
import { buildContract } from './generate';
import {
  applyMatrixOps,
  buildEditPrompt,
  buildMatrixPrompt,
  buildRedesignPrompt,
  enforceLocks,
  lowerMatrix,
  unchangedSections,
  type ArrangementMatrix,
  type MatrixOp,
} from './matrix';
import { duelApply, duelChallenger, type DuelRecipe, type DuelVary, type DuelWinner } from './duel';
import type { Priors } from './priors';
import { remixContract } from './remix';
import { foldRhythm, stripRhythm } from './rhythm';
import { refreshContract } from './refresh';
import type { BundleManifest } from './manifest';

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf-8');
}

/**
 * Kill switch (`alt_tracks: false`): strip alt-group membership from the
 * manifest BEFORE any mode dispatches. One strip point means every mode —
 * generate, lower-matrix, apply-ops, refresh — provably reverts to
 * byte-identical pre-brain-0.12.0 output, rather than each having to
 * re-implement the opt-out.
 */
function stripAltGroups(input: Record<string, unknown>): void {
  if (input.alt_tracks !== false) return;
  const manifest = input.manifest as BundleManifest | undefined;
  if (!manifest?.scenes) return;
  for (const scene of manifest.scenes) {
    for (const stem of scene.stems ?? []) {
      delete stem.alt_group_id;
      delete stem.alt_group_order;
    }
  }
}

/**
 * Implicit alternatives (brain-0.17.0): same-role stems of a slot-shaped
 * role become an alternative group by default (alternatives.ts) -- applied to
 * the manifest AND to a parent contract's stem_refs so remix/duel of older
 * drafts benefit too. `implicit_alts:false` (or `alt_tracks:false`) skips
 * it: byte-identical pre-0.17 output.
 */
function applyImplicitAlternatives(input: Record<string, unknown>): void {
  if (input.alt_tracks === false || input.implicit_alts === false) return;
  if (input.manifest && typeof input.manifest === 'object') {
    input.manifest = implicitAlternatives(input.manifest as BundleManifest);
  }
  if (input.parent_manifest && typeof input.parent_manifest === 'object') {
    input.parent_manifest = implicitAlternatives(input.parent_manifest as BundleManifest);
  }
  if (input.parent_contract && typeof input.parent_contract === 'object') {
    input.parent_contract = implicitAlternativesOnContract(
      input.parent_contract as Record<string, unknown>
    );
  }
}

/**
 * Rhythm roles (brain-0.20.0, S-010): classify every measured non-pitched
 * stem and arrange generic-role ones as their class (rhythm.ts) — applied to
 * the manifest AND the parent manifest before any mode dispatches, like the
 * alt-group strip. `rhythm:false` (gateway ARRANGER_RHYTHM=0) drops the
 * features instead: byte-identical pre-0.20 output. Parent CONTRACTS need
 * nothing — their stem_refs already carry the stamps.
 */
function applyRhythm(input: Record<string, unknown>): void {
  for (const key of ['manifest', 'parent_manifest']) {
    const manifest = input[key];
    if (!manifest || typeof manifest !== 'object') continue;
    input[key] =
      input.rhythm === false
        ? stripRhythm(manifest as BundleManifest)
        : foldRhythm(manifest as BundleManifest);
  }
}

async function main(): Promise<void> {
  const input = JSON.parse(await readStdin()) as Record<string, unknown>;
  stripAltGroups(input);
  applyRhythm(input);
  applyImplicitAlternatives(input);
  // Peak policy (brain-0.17.0) -- on unless the gateway says otherwise.
  const peakFill = input.peak_fill !== false;
  // Theme brief (brain-0.18.0): the project's per-scene tiers/pins/order,
  // normalized against THIS payload's manifest (scenes the brief names but
  // the manifest lacks are dropped). Absent ⇒ every mode keeps its bytes.
  const brief: NormalizedBrief | null =
    input.brief && typeof input.brief === 'object' && input.manifest && typeof input.manifest === 'object'
      ? normalizeBrief(input.manifest as BundleManifest, input.brief)
      : null;
  const mode = input.mode;
  // Duel priors (P3): an optional per-project blob; absent ⇒ today's bytes.
  const priors =
    input.priors && typeof input.priors === 'object' && typeof (input.priors as Priors).hash === 'string'
      ? (input.priors as Priors)
      : null;
  let output: Record<string, unknown>;
  if (mode === 'generate') {
    output = buildContract(
      input.manifest as BundleManifest,
      String(input.bundle_hash),
      Number(input.seed ?? 0),
      {
        aiSeams: input.ai_seams === true,
        seamHits: input.seam_hits !== false,
        assets: input.assets !== false,
        priors,
        brief,
      }
    );
  } else if (mode === 'remix') {
    output = remixContract(
      input.parent_contract as Record<string, unknown>,
      String(input.parent_draft_id),
      (input.dispositions ?? {}) as Record<string, string>,
      { priors, peakAllIn: peakFill }
    );
  } else if (mode === 'duel') {
    // One challenger (or a fresh incumbent) for ONE section, neighbours held.
    output = duelChallenger(input.parent_contract as Record<string, unknown>, {
      blockId: String(input.block_id),
      round: Math.max(1, Number(input.round ?? 1)),
      vary: (['everything', 'entry', 'units', 'hold'].includes(String(input.vary))
        ? String(input.vary)
        : 'everything') as DuelVary,
      side: input.side === 'b' ? 'b' : 'a',
      incumbent: (input.incumbent ?? null) as DuelRecipe | null,
      triedModes: Array.isArray(input.tried_modes) ? (input.tried_modes as string[]) : [],
    }) as unknown as Record<string, unknown>;
  } else if (mode === 'duel-apply') {
    // Splice standing winners into a child contract (+ patch plan.matrix).
    output = duelApply(
      input.parent_contract as Record<string, unknown>,
      String(input.parent_draft_id),
      (input.winners ?? []) as DuelWinner[],
      (input.manifest ?? null) as BundleManifest | null
    );
  } else if (mode === 'refresh') {
    // Carry the parent draft's arrangement onto a NEWER bundle: identity-
    // remapped matrix + same seed, re-lowered — never a random new mix.
    output = refreshContract(
      input.manifest as BundleManifest,
      String(input.bundle_hash),
      Number(input.seed ?? 0),
      input.parent_contract as Record<string, unknown>,
      (input.parent_manifest ?? undefined) as BundleManifest | undefined,
      {
        aiSeams: input.ai_seams === true,
        seamHits: input.seam_hits !== false,
        assets: input.assets !== false,
        parentDraftId:
          typeof input.parent_draft_id === 'string' ? input.parent_draft_id : undefined,
        priors,
        brief,
      }
    ).contract;
  } else if (mode === 'matrix-prompt') {
    output = buildMatrixPrompt(input.manifest as BundleManifest, {
      style: typeof input.style === 'string' ? input.style : undefined,
      brief,
    }) as unknown as Record<string, unknown>;
  } else if (mode === 'lower-matrix') {
    let matrix = input.matrix as ArrangementMatrix;
    const locks = input.locks as
      | { baseline?: ArrangementMatrix; sections?: number[] }
      | undefined;
    const lockedTiles =
      locks && Array.isArray(locks.sections) ? locks.sections.filter((n) => Number.isInteger(n)) : [];
    const baseline =
      locks?.baseline && Array.isArray(locks.baseline.sections) && locks.baseline.grid
        ? locks.baseline
        : null;
    // With a baseline, enforceLocks always runs: even with no locked
    // sections it carries the parent's mix trims and fades (state the
    // redesign model never sees) before restoring locked columns.
    if (baseline) {
      const enforced = enforceLocks(baseline, matrix, lockedTiles);
      if (enforced.rejected) {
        throw new Error(`lock violation: ${enforced.rejection}`);
      }
      matrix = enforced.matrix;
    }
    const lowered = lowerMatrix(
      input.manifest as BundleManifest,
      String(input.bundle_hash),
      Number(input.seed ?? 0),
      matrix,
      (input.llm_info ?? undefined) as Record<string, unknown> | undefined,
      {
        style: typeof input.style === 'string' ? input.style : undefined,
        aiSeams: input.ai_seams === true,
        seamHits: input.seam_hits !== false,
        assets: input.assets !== false,
        priors,
        peakFill,
        brief,
        // Locked tiles are byte-identical by promise; peak fill must not
        // rewrite them (a pre-0.17 parent's drop was authored without it).
        lockedTiles,
      }
    );
    // Soft violations — things the model was asked for and did not deliver,
    // which the gateway may retry once with the exact complaint and otherwise
    // records on the draft: the theme brief, and BAD sections that came back
    // identical to the parent (a "remix" that changed nothing it was told to).
    const softViolations: string[] = [...lowered.briefViolations];
    const rerollSections = Array.isArray(input.reroll_sections)
      ? (input.reroll_sections as unknown[]).filter((n): n is number => Number.isInteger(n))
      : [];
    if (baseline && rerollSections.length > 0) {
      const sectionsOut = (lowered.contract.plan as { matrix?: ArrangementMatrix }).matrix?.sections ?? [];
      for (const n of unchangedSections(baseline, matrix, rerollSections)) {
        const handle = sectionsOut[n - 1]?.handle;
        softViolations.push(
          `section ${handle ? `${handle} (${n})` : n} was marked BAD but came back unchanged — ` +
            'change its layers, entrances or treatments substantially'
        );
      }
    }
    if (softViolations.length > 0) {
      (lowered.contract.plan as Record<string, unknown>).soft_violations = softViolations;
    }
    output = lowered.contract;
  } else if (mode === 'edit-prompt') {
    output = {
      prompt: buildEditPrompt(
        input.manifest as BundleManifest,
        input.matrix as ArrangementMatrix,
        String(input.instruction ?? '')
      ),
    };
  } else if (mode === 'redesign-prompt') {
    output = {
      prompt: buildRedesignPrompt(
        input.manifest as BundleManifest,
        input.matrix as ArrangementMatrix,
        {
          style: typeof input.style === 'string' ? input.style : undefined,
          brief,
          feedback: Array.isArray(input.feedback) ? (input.feedback as string[]) : undefined,
          lockedSections: Array.isArray(input.locked_sections)
            ? (input.locked_sections as number[])
            : undefined,
          rerollSections: Array.isArray(input.reroll_sections)
            ? (input.reroll_sections as number[])
            : undefined,
          instruction: typeof input.instruction === 'string' ? input.instruction : undefined,
        }
      ),
    };
  } else if (mode === 'apply-ops') {
    const lockedSections = Array.isArray(input.locked_sections)
      ? (input.locked_sections as number[])
      : [];
    const { matrix: edited, notes } = applyMatrixOps(
      input.manifest as BundleManifest,
      input.matrix as ArrangementMatrix,
      (input.ops ?? []) as MatrixOp[],
      { lockedSections }
    );
    const contract = lowerMatrix(
      input.manifest as BundleManifest,
      String(input.bundle_hash),
      Number(input.seed ?? 0),
      edited,
      (input.llm_info ?? undefined) as Record<string, unknown> | undefined,
      {
        style: typeof input.style === 'string' ? input.style : undefined,
        aiSeams: input.ai_seams === true,
        seamHits: input.seam_hits !== false,
        assets: input.assets !== false,
        priors,
        // A verbal edit is surgical: re-running peak fill here would undo
        // exactly the "take the vocal out of the drop" the user just asked
        // for (the stored grid is already post-fill; the only empty slot in
        // a peak tile is one the user emptied). Fresh LLM output (lower-matrix)
        // still gets the rule.
        peakFill: false,
        brief,
        lockedTiles: lockedSections,
        // Same reasoning: "take the beat out of the verse" must stick.
        rhythmRules: false,
      }
    ).contract;
    (contract.plan as Record<string, unknown>).edit = {
      instruction: String(input.instruction ?? ''),
      ops: input.ops ?? [],
      notes,
      ...(input.parent_draft_id ? { parent_draft_id: String(input.parent_draft_id) } : {}),
    };
    output = contract;
  } else {
    throw new Error(`unknown mode: ${String(mode)}`);
  }
  process.stdout.write(JSON.stringify(output));
}

main().catch((err) => {
  process.stderr.write(`generator error: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  process.exit(1);
});

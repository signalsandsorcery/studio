/**
 * Canonical helper → `PrereqId[]` projection.
 *
 * Single source of truth shared between the runtime tracer
 * (`prerequisites.ts`) and the AST codegen (`scripts/generate-prereq-graph.ts`).
 *
 * Pre-fix this map was duplicated: the runtime side declared `HelperName`
 * as a typed union and the codegen had its own hardcoded
 * `HELPER_TO_PREREQS`. Adding a new helper required touching both, and a
 * missed update silently dropped the helper out of the generated graph
 * (C-13 in `docs/chat-cli-architecture.md`). With this file as the
 * source of truth, the AST walker and the runtime trace stay in lockstep
 * by construction.
 *
 * Add a new helper:
 *   1. Implement the function in `prerequisites.ts` calling
 *      `recordObservedPrereq(action, '<your-helper-name>')` at the top.
 *   2. Add `'<your-helper-name>': ['<prereq_id>', ...]` to `HELPER_PREREQS`.
 *   3. Run `npm run generate:prereq-graph`. The drift gate will pick it
 *      up automatically — no edit to the codegen script needed.
 *
 * Pure data file with no runtime imports — the codegen runs as a
 * standalone ts-node script and can't pull in Electron / better-sqlite3.
 */

import type { PrereqId } from '../../../shared/types/tool-result';

export const HELPER_PREREQS = {
  requireProject: ['project_bound'],
  requireProjectAsync: ['project_bound'],
  requireActiveScene: ['project_bound', 'scene_active'],
  requireActiveSceneAsync: ['project_bound', 'scene_active'],
  requireSceneHasTracks: ['project_bound', 'scene_active', 'track_exists'],
  findSceneBySelector: ['project_bound', 'scene_exists'],
  findTrackBySelector: ['project_bound', 'track_exists'],
  // The LOCAL arrangement's own catalog / doc (S-082) — pure over pre-loaded candidates.
  findCatalogSceneBySelector: ['project_bound', 'scene_exists'],
  findCatalogLayerBySelector: ['project_bound', 'track_exists'],
  findInstanceBySelector: ['project_bound'],
  // Universal Domain Handle — composed helpers. `findFxBySelector`
  // calls `findTrackBySelector` internally; surface the same chain here
  // so tools that compose only the FX wrapper still advertise the full
  // pre-condition stack to the agent.
  findFxBySelector: ['project_bound', 'track_exists'],
  // Sample library is project-independent; only indexedness matters.
  findSampleBySelector: ['sample_lib_indexed'],
  requireTransitionNotRendering: ['transition_not_rendering'],
  requireTrackHasPlugin: ['project_bound', 'track_exists', 'track_has_plugin'],
  requireTrackHasMidi: ['project_bound', 'track_exists', 'track_has_midi'],
  requireDeckHasClip: ['project_bound', 'deck_has_clip'],
  requirePluginEnabled: ['project_bound', 'plugin_enabled'],
  requireSampleLibIndexed: ['sample_lib_indexed'],
} as const satisfies Record<string, readonly PrereqId[]>;

/**
 * The union of every helper name. Use as the canonical type for
 * `recordObservedPrereq` arguments and for AST-walker pattern checks.
 */
export type HelperName = keyof typeof HELPER_PREREQS;

/** Names as an array (`Object.keys`-typed). Useful for tests + codegen. */
export const HELPER_NAMES = Object.keys(HELPER_PREREQS) as HelperName[];

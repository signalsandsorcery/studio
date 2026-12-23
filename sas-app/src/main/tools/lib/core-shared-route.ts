/**
 * S-636 (D-499 headless parity): the agent tools whose ONE handler body serves both project kinds.
 *
 * Their handlers read and write only through a backend the handler opens first (the arrangement edit tools: the
 * arrangement store of arrangement-edit-tools.ts `target()`, the music DB's workspace on a legacy project, the core's
 * arrangement client on a core project; the cloud draft tools: the gateway only). On a core project the registry runs
 * them as their CORE handler (core/core-arrangement-edit-handlers.ts), inside `runCoreRouted`; there, and only there,
 * `requireProject` binds the project from the core document (resolver-source.ts `coreBoundProjectFor`) and `target()`
 * opens the core store. Anywhere else on a core project (an IPC or panel caller, a legacy route) they are still
 * refused, as every legacy handler is.
 *
 * A leaf module (the ledger and the routed-call mark only), so the resolver gate can read it.
 */

import { currentCoreRoutedTool } from '../../services/core-routed-call';
import { isCoreProjectOpen } from '../../services/core-project-state';
import { CORE_ROUTED_TOOLS, classifyToolForCore } from '../tool-core-classification';

/** The tools whose handler is shared (each is core-routed in tool-core-classification.ts; the guard test pins it). */
export const CORE_SHARED_HANDLER_TOOLS: ReadonlySet<string> = new Set([
  // the arrangement edit tools (arrangement-edit-tools.ts): reads and contract op batches through the store
  'arrangement_get',
  'arrangement_set_pickup',
  'arrangement_insert_instance',
  'arrangement_move_instance',
  'arrangement_duplicate_instance',
  'arrangement_delete_instance',
  'arrangement_resize_instance',
  'arrangement_set_instance',
  'arrangement_move_row',
  'arrangement_set_layer',
  'arrangement_fade_section',
  'arrangement_place_treatment',
  'arrangement_remove_treatment',
  'arrangement_copy',
  'arrangement_paste',
  'arrangement_delete_region',
  'arrangement_duplicate',
  'arrangement_split',
  'arrangement_join',
  'arrangement_trim_clip',
  'arrangement_set_clip',
  'arrangement_set_track_mute',
  'arrangement_set_track_solo',
  'arrangement_restore_track',
  'arrangement_assign_takes',
  // the cloud arranger's draft tools (arranger-tools.ts): a draft id and the gateway, no project truth
  'arranger_feedback',
  'arranger_remix',
  // S-642 (D-499): the deck tools whose body sends only what the core serves in C++'s shapes (deck-operations.ts:
  // deck.mute / deck.unmute, deck.getState, performanceDeck.getState)
  'deck_set_mute',
  'deck_get_state',
  'sas_deck_snapshot',
  // S-639 B5 (D-499): the MIDI transforms (fill-tools.ts applyRatchet: the core's notes and note write, core-midi-transform.ts)
  'dsl_midi_stutter',
  'dsl_midi_reverse',
  // S-652: the goal and memory tools, against the fold of the core's goal ledger (core/core-goal-handlers.ts);
  // goal_rebuild has its own core handler (it re-reads the ledger)
  'goal_create',
  'goal_update',
  'goal_list',
  'goal_show',
  'goal_activate',
  'goal_park',
  'goal_abandon',
  'goal_decide',
  'goal_briefing',
  'goal_current',
  'memory_write',
  'memory_query',
  'memory_retire',
]);

/**
 * S-639 B5: the legacy `action` strings some shared handlers pass to their gates, which are not their tool names
 * (fill-tools.ts: `requireProjectAsync('midi_stutter')` in dsl_midi_stutter). Kept as they are (the legacy replies'
 * `action`), mapped here.
 */
const SHARED_ACTION_TOOL: Readonly<Record<string, string>> = {
  midi_stutter: 'dsl_midi_stutter',
  midi_reverse: 'dsl_midi_reverse',
};

/** Whether `action`'s shared handler is running as its core handler now (the registry's core route, a core project). */
export function isCoreSharedRoute(gateAction: string): boolean {
  const action = SHARED_ACTION_TOOL[gateAction] ?? gateAction;
  return (
    CORE_SHARED_HANDLER_TOOLS.has(action) &&
    currentCoreRoutedTool() === action &&
    CORE_ROUTED_TOOLS.includes(action) &&
    isCoreProjectOpen()
  );
}

/**
 * S-651: whether `action` is an `engine-session` tool (tool-core-classification.ts) on an open core project. Its legacy
 * handler runs as-is there: its body sends only the engine's own session state, which the core serves in C++'s shapes
 * (the clip launcher's flags, sas-engine-core ADR 0006 amendment S-651 CL1-CL3; S-653 the master monitor chain, ADR
 * 0005 amendment), and reads no project truth, so
 * `requireProject` binds the project from the core document for it.
 */
export function isCoreEngineSessionTool(action: string): boolean {
  const c = classifyToolForCore(action);
  return c.core === 'native' && c.route === 'as-is' && c.why === 'engine-session' && isCoreProjectOpen();
}

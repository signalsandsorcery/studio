/**
 * S-761 (sas-engine-core S-716, `l2-package` 980bda46, arr_play.rs `cancel_held`): an `arrangement.play` the core
 * HELD (its stems or its bus FX chains still loading) and then cancelled. The core answers the held request with the
 * JSON-RPC error `-32603`, `data: {errorCode: 'PLAY_CANCELLED', details: {retryable: true}}` and the message
 * `"The arrangement's play was cancelled: <why>; retry"`, where `<why>` is one of: `the document was replaced`,
 * `the arrangement was deleted`, `another arrangement was cued`, `arrangement.stop`, `a render lock was acquired`, or
 * the reason the composition took the output (`begin_composition`'s `reason`).
 *
 * It is NOT an engine failure: nothing broke. The core calls it retryable, and the app's transport result says so BY
 * CODE (the core nests `retryable` under `details`, where the bridge's `engineErrorResult` does not read it). But the
 * cause may be the user's own Stop or a deck Play taking the output (red team F3), so the agent's remediation is
 * never an automatic retry: `retryable: false` there, and the fix says to play again only if the user still wants it.
 *
 * The why is only in the message text (no structured field), so the app says one sentence for every cause and keeps
 * the core's message beside it (`coreMessage`) for an agent that wants the detail. The mapping sites:
 *   - core-arrangement-transport `RETRYABLE` (every core transport call's `retryable`);
 *   - core-transport-handlers `remediationFor` / `coreRefusal` (the `arrangement_play` tool on core, so the HTTP API's
 *     `/api/v1/execute`, MCP and the chat agent);
 *   - core-arrangement-ipc `failReply` (the arranger pane's Play and the Space key: a calm notice, never an error);
 *   - next-steps-engine `engineFailureRemediation` (any other caller mapping the code).
 * The legacy engine never sends the code (D-418: its projects behave as before).
 */

import type { Remediation } from '../../shared/types/tool-result';

/** The core's code for a held arrangement play that was cancelled. */
export const PLAY_CANCELLED = 'PLAY_CANCELLED';

/** What the user (and the agent) is told: true for every cause (a change, a Stop, another play, a render lock). */
export const PLAY_CANCELLED_MESSAGE = "The arrangement's play was cancelled before it started; play again if you still want it.";

/** The agent's next step: conditional on the user, never automatic (a Stop or another play may have cancelled it). */
export const PLAY_CANCELLED_FIX =
  "Only if the user still wants the arrangement to play, call arrangement_play again. Don't retry on your own: the user's Stop, another play or an export may have cancelled it.";

/** Whether a failed answer is the core's cancelled play (by code only, never by the message). */
export function isPlayCancelled(f: { errorCode?: unknown } | null | undefined): boolean {
  return f?.errorCode === PLAY_CANCELLED;
}

/**
 * The remediation for a cancelled play: something raced the play, never `engine_unreachable`. No `cli`/`mcp` next step
 * and `retryable: false`: an agent asks itself (or the user) whether playback is still wanted, it never just replays.
 */
export function playCancelledRemediation(reason: string = PLAY_CANCELLED_MESSAGE): Remediation {
  // Built here, not through next-steps-engine's mkRemediation (which imports this module): every field is set.
  return { category: 'concurrent_mutation_rejected', reason, fix: PLAY_CANCELLED_FIX, retryable: false };
}

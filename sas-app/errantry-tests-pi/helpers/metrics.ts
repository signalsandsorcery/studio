/**
 * Pure-function friction metrics for the PI surface.
 *
 * Adapts the CLI-suite metrics (turns, helpInvocations, errors, friction) to
 * the chat-plugin's AgentLoopEvent stream. Two renames vs the CLI metrics:
 *
 *   CLI metric            PI metric                 Why
 *   --------------------  -----------------------   ----------------------------
 *   turns                 iterations                AgentLoop iteration count
 *   helpInvocations       clarificationsRequested   PI has no `--help`; its only
 *                                                   "I'm stuck" affordance is the
 *                                                   `ask_user` tool, served by
 *                                                   the chat-plugin's
 *                                                   `awaitClarification` IPC.
 *
 * All other fields keep their names so the diff-baselines script can stay
 * structurally identical to the CLI version.
 *
 * NOTE: AgentLoopEvent is structurally typed (not imported) because the bridge
 *       transmits events as `unknown[]` to keep package boundaries clean. The
 *       discriminator is `type`, the relevant fields are `toolName` and
 *       `result.success` — see sas-chat-plugin/src/agent-loop.ts:60-95 for
 *       the source-of-truth shape.
 */

export interface PiMetrics {
  iterations: number;
  toolCalls: number;
  clarificationsRequested: number;
  errorsEncountered: number;
  errorsRecovered: number;
  completedSubgoals: number;
  frictionScore: number;
}

interface ToolCallStartLike {
  type: 'tool_call_start';
  toolName?: unknown;
}

interface ToolCallDoneLike {
  type: 'tool_call_done';
  toolName?: unknown;
  result?: { success?: unknown } | null;
}

type EventLike = ToolCallStartLike | ToolCallDoneLike | { type?: string };

/**
 * Compute PI friction metrics from the chat-plugin's event stream + the
 * AgentLoop's reported iteration count. Pure function — no I/O.
 *
 * @param events  Opaque events array as returned by /errantry/chat. Each
 *                element should have a `type` discriminator; unknown types
 *                are ignored so the function is forward-compatible with
 *                new event types added by AgentLoop later.
 * @param iterations  iteration count reported by AgentLoopResult.
 */
export function computePiMetrics(events: unknown[], iterations: number): PiMetrics {
  const safeEvents: EventLike[] = events.filter(
    (e): e is EventLike => typeof e === 'object' && e !== null && 'type' in (e as object),
  );

  const starts = safeEvents.filter(
    (e): e is ToolCallStartLike => e.type === 'tool_call_start',
  );
  const dones = safeEvents.filter(
    (e): e is ToolCallDoneLike => e.type === 'tool_call_done',
  );

  const toolCalls = starts.length;

  const clarificationsRequested = starts.filter(
    (e) => typeof e.toolName === 'string' && e.toolName === 'ask_user',
  ).length;

  const errorsEncountered = dones.filter(
    (e) => e.result?.success === false,
  ).length;

  const successfulCount = dones.filter((e) => e.result?.success === true).length;

  // Errors are "recovered" iff the agent encountered errors AND eventually
  // produced a successful tool call. This is the same heuristic the CLI
  // suite uses — "we don't know which error was which, but the loop did
  // ultimately make progress." Refining to a per-error notion would
  // require call-graph causality that AgentLoop doesn't currently emit.
  const errorsRecovered =
    errorsEncountered > 0 && successfulCount > 0 ? errorsEncountered : 0;

  const completedSubgoals = Math.max(1, successfulCount);
  const unrecoveredErrors = Math.max(0, errorsEncountered - errorsRecovered);
  const frictionScore = unrecoveredErrors / completedSubgoals;

  return {
    iterations,
    toolCalls,
    clarificationsRequested,
    errorsEncountered,
    errorsRecovered,
    completedSubgoals,
    frictionScore,
  };
}

/**
 * Aggregate two PI metric snapshots (e.g., when a test calls `pi.run()`
 * multiple times — once for seed, once for the assertion phase). frictionScore
 * is weighted by completedSubgoals so the average reflects per-subgoal
 * difficulty rather than per-call.
 */
export function mergePiMetrics(a: PiMetrics, b: PiMetrics): PiMetrics {
  const completedSubgoals = a.completedSubgoals + b.completedSubgoals;
  return {
    iterations: a.iterations + b.iterations,
    toolCalls: a.toolCalls + b.toolCalls,
    clarificationsRequested: a.clarificationsRequested + b.clarificationsRequested,
    errorsEncountered: a.errorsEncountered + b.errorsEncountered,
    errorsRecovered: a.errorsRecovered + b.errorsRecovered,
    completedSubgoals,
    frictionScore:
      completedSubgoals === 0
        ? 0
        : (a.frictionScore * a.completedSubgoals + b.frictionScore * b.completedSubgoals) /
          completedSubgoals,
  };
}

/**
 * S-393: the replay driver — LLM-LESS, deterministic, the CI mode.
 *
 * It replays a goal trace's calls in order through the agent's door: placeholders are filled from the runner's
 * bindings (`goalId`, `runId`) and from earlier calls' `bind`s; a failed call the trace did not mark `allowFailure`
 * stops the replay as `diverged` (the app no longer behaves as when the trace was written). Same trace + same door
 * answers → the same calls in the same order, every time.
 */
import { substitute, readPath, type GoalTrace } from '../trace';
import type { Driver, DriverContext, DriverResult } from './types';

export class ReplayDriver implements Driver {
  readonly name = 'replay';
  readonly realTokens = false;
  readonly userAgent = 'sas-goal-runner-replay/1';

  constructor(private readonly trace: GoalTrace) {}

  assertCanStart(): void {
    /* LLM-less: always allowed */
  }

  async run(ctx: DriverContext): Promise<DriverResult> {
    const base = { turns: this.trace.turns, costUsd: 0, claim: this.trace.claim };
    if (this.trace.goal !== ctx.goal.spec.id) {
      return { ...base, status: 'error', detail: `the trace is for goal "${this.trace.goal}", not "${ctx.goal.spec.id}"` };
    }
    const bindings = new Map<string, unknown>([
      ['goalId', ctx.goalId],
      ['runId', ctx.runId],
    ]);
    for (const call of this.trace.calls) {
      if (ctx.signal.aborted) return { ...base, status: 'timeout', detail: `wall clock ran out before step ${call.step}` };
      let params: Record<string, unknown>;
      try {
        params = substitute(call.params, bindings) as Record<string, unknown>;
      } catch (err: unknown) {
        return { ...base, status: 'diverged', detail: `step ${call.step} (${call.tool}): ${err instanceof Error ? err.message : String(err)}` };
      }
      const outcome = await ctx.agent.execute(call.tool, params, call.turn);
      const ok = outcome.result !== null && outcome.result.success;
      if (!ok && call.allowFailure !== true) {
        const why = outcome.result?.error ?? outcome.result?.message ?? outcome.error ?? 'no result';
        return { ...base, status: 'diverged', detail: `step ${call.step} (${call.tool}) failed: ${why}` };
      }
      for (const [name, p] of Object.entries(call.bind ?? {})) {
        const value = readPath(outcome.result, p);
        if (value === undefined) {
          return { ...base, status: 'diverged', detail: `step ${call.step} (${call.tool}): bind ${name} found nothing at ${p}` };
        }
        bindings.set(name, value);
      }
      ctx.log(`[replay] ${call.step}/${this.trace.calls.length} ${call.tool} → ${ok ? 'ok' : 'failed (allowed)'}`);
    }
    return { ...base, status: 'completed' };
  }
}

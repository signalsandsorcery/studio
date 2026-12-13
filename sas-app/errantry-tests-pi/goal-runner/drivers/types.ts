/**
 * S-393: the driver seam — WHO acts on a goal. The runner owns setup, recording, re-verification and scoring; a
 * driver only ACTS, through the door, as the run's agent.
 *
 * Drivers: `replay` (LLM-less; the CI mode), `claude-code` (`claude -p` with the sas CLI) and `agent-sdk` (a stub).
 * The two real-token drivers refuse to start unless `SAS_GOAL_RUNNER_REAL_TOKENS=1` (guard.ts).
 */
import type { CallOptions, Door, ExecuteResult } from '../door';
import type { LoadedGoal } from '../goal-spec';
import type { GoalTrace, TraceClaim } from '../trace';
import { TraceRecorder } from '../trace';

/** One call the agent made, literal (as sent) with what the door answered. */
export interface AgentCall {
  tool: string;
  params: Record<string, unknown>;
  outcome: ExecuteResult;
  turn?: number;
}

/**
 * The agent's door: every call is bound to the run (`X-SAS-Run-Id`), presents the driver's User-Agent, and is kept
 * (in order) for the self-verify audit and the recorded trace. Calls a driver makes outside this object (a child
 * process through the recording proxy) arrive through `observe`.
 */
export class AgentDoor {
  private readonly log: AgentCall[] = [];
  private readonly recorder: TraceRecorder;

  constructor(
    private readonly door: Door,
    readonly runId: string,
    readonly goalId: string,
    goal: string,
    private readonly userAgent: string
  ) {
    this.recorder = new TraceRecorder(goal, { goalId, runId });
  }

  async execute(tool: string, params: Record<string, unknown>, turn?: number): Promise<ExecuteResult> {
    const opts: CallOptions = { runId: this.runId, userAgent: this.userAgent };
    const outcome = await this.door.execute(tool, params, opts);
    this.observe({ tool, params, outcome, ...(turn !== undefined ? { turn } : {}) });
    return outcome;
  }

  /** Record a call made elsewhere (the recording proxy). */
  observe(call: AgentCall): void {
    this.log.push(call);
    this.recorder.record({
      tool: call.tool,
      params: call.params,
      result: call.outcome.result,
      ...(call.turn !== undefined ? { turn: call.turn } : {}),
    });
  }

  calls(): AgentCall[] {
    return [...this.log];
  }

  /** The calls as a replayable trace. */
  trace(meta: { driver: string; turns: number; claim: TraceClaim | null; recordedAt?: string }): GoalTrace {
    return this.recorder.finish(meta);
  }
}

export interface DriverContext {
  goal: LoadedGoal;
  goalId: string;
  runId: string;
  /** The harness's own door (drivers that start a child process forward to its URL). */
  door: Door;
  agent: AgentDoor;
  /** Aborted when the goal's wall-clock budget runs out. */
  signal: AbortSignal;
  wallClockMs: number;
  env: NodeJS.ProcessEnv;
  log: (line: string) => void;
}

/**
 * - `completed`: the driver finished.
 * - `diverged`: a replay could not go on (a call failed that the trace did not expect, or a bind found nothing).
 * - `timeout`: the wall-clock budget ran out.
 * - `refused`: the driver would not start (a real-token driver without its env flag).
 * - `error`: the driver itself failed (spawn error, unparsable output).
 */
export type DriverStatus = 'completed' | 'diverged' | 'timeout' | 'refused' | 'error';

export interface DriverResult {
  status: DriverStatus;
  detail?: string;
  /** LLM round trips (replay: the trace's `turns`). */
  turns: number;
  /** USD the driver spent, when it knows (replay: 0; claude-code: total_cost_usd). */
  costUsd: number | null;
  /** The verdict the agent declared to the user at the end, when it did. */
  claim: TraceClaim | null;
}

export interface Driver {
  readonly name: string;
  /** True when the driver spends real LLM tokens (it must refuse without the env flag). */
  readonly realTokens: boolean;
  /** The User-Agent its door calls present. */
  readonly userAgent: string;
  /** Throws `DriverRefusedError` when the driver may not start (checked before any app state is touched). */
  assertCanStart(env: NodeJS.ProcessEnv): void;
  run(ctx: DriverContext): Promise<DriverResult>;
}

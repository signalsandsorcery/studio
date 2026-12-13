/**
 * S-393: the agent-sdk driver — a STUB for M0.
 *
 * The design's brain is the Claude Agent SDK in a supervised sidecar (M1, `sas-app/src/brain-host/`), reaching S&S
 * only through the same door. This driver fixes the seam the M1 loop will plug into: the agent's ONE tool is a door
 * call (`DOOR_TOOL`: {action, params} → the door's answer, bound to the run), so the in-app brain and the harness
 * act through identical surfaces. REAL TOKENS: it refuses without `SAS_GOAL_RUNNER_REAL_TOKENS=1`; with the flag it
 * still runs no model in M0 — it reports `error` ("stub") unless a loop is injected.
 */
import { assertRealTokensAllowed } from './guard';
import type { AgentDoor, Driver, DriverContext, DriverResult } from './types';
import type { TraceClaim } from '../trace';

/** The single tool an SDK agent gets: one door call. */
export const DOOR_TOOL = {
  name: 'sas_door',
  description: 'Call one Signals & Sorcery tool through the door: {action, params}. Returns the tool result envelope.',
  input_schema: {
    type: 'object',
    properties: {
      action: { type: 'string', description: 'A registered tool name (see /api/v1/actions).' },
      params: { type: 'object', description: 'The tool parameters.' },
    },
    required: ['action'],
  },
} as const;

/** Run one door-tool use from the model: validate the input, execute through the agent door. */
export async function runDoorTool(agent: AgentDoor, input: unknown, turn?: number): Promise<Record<string, unknown>> {
  if (typeof input !== 'object' || input === null || typeof (input as { action?: unknown }).action !== 'string') {
    return { success: false, error: 'sas_door needs {action: string, params?: object}' };
  }
  const { action, params } = input as { action: string; params?: unknown };
  const p = typeof params === 'object' && params !== null && !Array.isArray(params) ? (params as Record<string, unknown>) : {};
  const outcome = await agent.execute(action, p, turn);
  return outcome.result !== null ? { ...outcome.result } : { success: false, error: outcome.error ?? 'no result' };
}

/** The loop M1 provides: works the goal with the door tool and reports turns, cost and the agent's claim. */
export type AgentLoop = (ctx: DriverContext, tool: typeof DOOR_TOOL) => Promise<{ turns: number; costUsd: number | null; claim: TraceClaim | null }>;

export class AgentSdkDriver implements Driver {
  readonly name = 'agent-sdk';
  readonly realTokens = true;
  readonly userAgent = 'sas-goal-runner-agent-sdk/1';

  constructor(private readonly loop: AgentLoop | null = null) {}

  assertCanStart(env: NodeJS.ProcessEnv): void {
    assertRealTokensAllowed(this.name, env);
  }

  async run(ctx: DriverContext): Promise<DriverResult> {
    this.assertCanStart(ctx.env);
    if (!this.loop) {
      return {
        status: 'error',
        detail: 'the agent-sdk driver is a stub in M0 (S-393 v0): the Agent SDK loop arrives with the brain sidecar in M1',
        turns: 0,
        costUsd: null,
        claim: null,
      };
    }
    const out = await this.loop(ctx, DOOR_TOOL);
    return { status: ctx.signal.aborted ? 'timeout' : 'completed', ...out };
  }
}

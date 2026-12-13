/**
 * WorkflowEngine spec — TDD style.
 *
 * The WorkflowEngine powers composite tools (compose_scene, play_scene,
 * add_instrument, create_transition; render_to_performance was retired by D-674). It provides:
 *   - Ordered step execution (simple sequential for v1; DAG later)
 *   - Per-step prerequisite gates (optional, with auto-resolve)
 *   - Compensation (rollback) on failure
 *   - Progress reporting via JobManager integration
 *   - Per-step timeout
 *
 * Design reference: Section 9 in docs-ai-planning/ai-orchestration-design.md.
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import {
  WorkflowEngine,
  type WorkflowDefinition,
  type WorkflowContext,
  type StepResult,
  type GateResult,
} from '../workflow-engine';

function successStep(
  id: string,
  fn?: (ctx: WorkflowContext) => Promise<StepResult> | StepResult
): WorkflowDefinition['steps'][0] {
  return {
    id,
    execute: fn
      ? async (ctx) => fn(ctx)
      : async () => ({ success: true, data: { ran: id } }),
  };
}

describe('WorkflowEngine', () => {
  let engine: WorkflowEngine;

  beforeEach(() => {
    engine = new WorkflowEngine();
  });

  // ---------------------------------------------------------------------------
  // Step execution
  // ---------------------------------------------------------------------------

  describe('step execution', () => {
    it('runs steps in declared order', async () => {
      const log: string[] = [];
      const wf: WorkflowDefinition = {
        id: 'test',
        name: 'Test',
        onError: 'abort',
        steps: [
          successStep('a', async () => { log.push('a'); return { success: true }; }),
          successStep('b', async () => { log.push('b'); return { success: true }; }),
          successStep('c', async () => { log.push('c'); return { success: true }; }),
        ],
      };

      const result = await engine.execute(wf, {});

      expect(result.success).toBe(true);
      expect(log).toEqual(['a', 'b', 'c']);
    });

    it('exposes prior step outputs to later steps via ctx.stepOutputs', async () => {
      const wf: WorkflowDefinition = {
        id: 'chain',
        name: 'Chain',
        onError: 'abort',
        steps: [
          successStep('first', async () => ({ success: true, data: { value: 42 } })),
          {
            id: 'second',
            execute: async (ctx) => {
              const first = ctx.stepOutputs.get('first');
              return { success: true, data: { doubled: (first?.data?.value as number) * 2 } };
            },
          },
        ],
      };

      const result = await engine.execute(wf, {});
      expect(result.success).toBe(true);
      const outputs = result.changes?.steps as Record<string, StepResult>;
      // 'first' step's output is threaded to 'second' via ctx.stepOutputs
      expect(outputs.first.data).toEqual({ value: 42 });
      expect(outputs.second.data).toEqual({ doubled: 84 });
    });

    it('aggregates inputs into ctx.inputs (passed to every step)', async () => {
      let capturedInputs: Record<string, unknown> = {};
      const wf: WorkflowDefinition = {
        id: 'inputs',
        name: 'Inputs',
        onError: 'abort',
        steps: [
          {
            id: 'x',
            execute: async (ctx) => {
              capturedInputs = ctx.inputs;
              return { success: true };
            },
          },
        ],
      };

      await engine.execute(wf, { description: 'lo-fi', bars: 4 });
      expect(capturedInputs).toEqual({ description: 'lo-fi', bars: 4 });
    });
  });

  // ---------------------------------------------------------------------------
  // Failure handling
  // ---------------------------------------------------------------------------

  describe('failure handling', () => {
    it('onError=abort stops immediately, returns failure', async () => {
      const log: string[] = [];
      const wf: WorkflowDefinition = {
        id: 'abort',
        name: 'Abort',
        onError: 'abort',
        steps: [
          successStep('a', async () => { log.push('a'); return { success: true }; }),
          successStep('b', async () => { log.push('b'); return { success: false, error: 'step b failed' }; }),
          successStep('c', async () => { log.push('c'); return { success: true }; }),
        ],
      };

      const result = await engine.execute(wf, {});

      expect(result.success).toBe(false);
      expect(log).toEqual(['a', 'b']); // 'c' must not run
      expect(result.error).toContain('step b failed');
      expect(result.changes?.failedStep).toBe('b');
    });

    it('onError=rollback compensates every step (failing + completed) in reverse order', async () => {
      const compensationLog: string[] = [];
      const wf: WorkflowDefinition = {
        id: 'rollback',
        name: 'Rollback',
        onError: 'rollback',
        steps: [
          {
            id: 'create_scene',
            execute: async () => ({ success: true, data: { sceneId: 's1' } }),
            compensate: async () => { compensationLog.push('delete_scene'); },
          },
          {
            id: 'create_track',
            execute: async () => ({ success: true, data: { trackId: 't1' } }),
            compensate: async () => { compensationLog.push('delete_track'); },
          },
          {
            id: 'generate_midi',
            execute: async () => ({ success: false, error: 'LLM timed out' }),
            // The failing step ALSO gets compensated because it may have
            // partial side effects (e.g. a create_tracks step that created
            // N-1 of N tracks before erroring).
            compensate: async () => { compensationLog.push('cleanup_partial_midi'); },
          },
        ],
      };

      const result = await engine.execute(wf, {});

      expect(result.success).toBe(false);
      // Compensation runs REVERSE: failing step first, then completed
      expect(compensationLog).toEqual(['cleanup_partial_midi', 'delete_track', 'delete_scene']);
    });

    it('compensation errors are collected but do not stop the cleanup', async () => {
      const log: string[] = [];
      const wf: WorkflowDefinition = {
        id: 'cleanup-errors',
        name: 'CleanupErrors',
        onError: 'rollback',
        steps: [
          {
            id: 'a',
            execute: async () => ({ success: true }),
            compensate: async () => { log.push('a-compensated'); },
          },
          {
            id: 'b',
            execute: async () => ({ success: true }),
            compensate: async () => { log.push('b-compensate-threw'); throw new Error('cleanup failed'); },
          },
          {
            id: 'c',
            execute: async () => ({ success: false, error: 'main failure' }),
          },
        ],
      };

      const result = await engine.execute(wf, {});

      expect(result.success).toBe(false);
      // b's compensate threw, but a's compensate still ran
      expect(log).toEqual(['b-compensate-threw', 'a-compensated']);
      expect(result.error).toContain('main failure');
    });

    it('an executor that throws is treated as a failed step (triggers compensate on rollback mode)', async () => {
      const compensated: string[] = [];
      const wf: WorkflowDefinition = {
        id: 'throw',
        name: 'Throw',
        onError: 'rollback',
        steps: [
          {
            id: 'a',
            execute: async () => ({ success: true }),
            compensate: async () => { compensated.push('a'); },
          },
          {
            id: 'b',
            execute: async () => { throw new Error('boom'); },
          },
        ],
      };

      const result = await engine.execute(wf, {});
      expect(result.success).toBe(false);
      expect(result.error).toContain('boom');
      expect(compensated).toEqual(['a']);
    });
  });

  // ---------------------------------------------------------------------------
  // Partial success mode
  // ---------------------------------------------------------------------------

  describe('onError=partial', () => {
    it('continues past failures, returns partial success with succeeded/failed lists', async () => {
      const wf: WorkflowDefinition = {
        id: 'partial',
        name: 'Partial',
        onError: 'partial',
        steps: [
          successStep('a'),
          successStep('b', async () => ({ success: false, error: 'b failed' })),
          successStep('c'),
          successStep('d', async () => ({ success: false, error: 'd failed' })),
        ],
      };

      const result = await engine.execute(wf, {});

      // Partial success: not a full failure, not a full success
      expect(result.success).toBe(false); // OperationResult-level: not fully successful
      expect(result.message).toMatch(/2.*succeeded|2.*failed|partial/i);
      const changes = result.changes as { succeeded: string[]; failed: Array<{ id: string; error: string }> };
      expect(changes.succeeded).toEqual(['a', 'c']);
      expect(changes.failed.map((f) => f.id)).toEqual(['b', 'd']);
    });
  });

  // ---------------------------------------------------------------------------
  // Gates (prerequisite checks)
  // ---------------------------------------------------------------------------

  describe('gates', () => {
    it('executes a step when its gate says ready', async () => {
      const exec = jest.fn<() => Promise<StepResult>>().mockResolvedValue({ success: true });
      const wf: WorkflowDefinition = {
        id: 'gate-ready',
        name: 'GateReady',
        onError: 'abort',
        steps: [
          {
            id: 'step',
            gate: async (): Promise<GateResult> => ({ ready: true }),
            execute: exec,
          },
        ],
      };

      const result = await engine.execute(wf, {});
      expect(result.success).toBe(true);
      expect(exec).toHaveBeenCalled();
    });

    it('fails the step when gate is NOT ready and no auto-resolve is provided', async () => {
      const exec = jest.fn<() => Promise<StepResult>>().mockResolvedValue({ success: true });
      const wf: WorkflowDefinition = {
        id: 'gate-blocked',
        name: 'GateBlocked',
        onError: 'abort',
        steps: [
          {
            id: 'step',
            gate: async (): Promise<GateResult> => ({
              ready: false,
              reason: 'No active scene',
            }),
            execute: exec,
          },
        ],
      };

      const result = await engine.execute(wf, {});
      expect(result.success).toBe(false);
      expect(result.error).toContain('No active scene');
      expect(exec).not.toHaveBeenCalled();
    });

    it('calls autoResolve then re-checks the gate, proceeding on success', async () => {
      const resolveFn = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
      let readyAfterResolve = false;

      const wf: WorkflowDefinition = {
        id: 'gate-resolve',
        name: 'GateResolve',
        onError: 'abort',
        steps: [
          {
            id: 'step',
            gate: async (): Promise<GateResult> => {
              if (readyAfterResolve) return { ready: true };
              return {
                ready: false,
                reason: 'Not yet',
                autoResolve: async () => {
                  await resolveFn();
                  readyAfterResolve = true;
                },
              };
            },
            execute: async () => ({ success: true }),
          },
        ],
      };

      const result = await engine.execute(wf, {});
      expect(result.success).toBe(true);
      expect(resolveFn).toHaveBeenCalledTimes(1);
    });

    it('fails the step if autoResolve runs but the gate is still not ready', async () => {
      const wf: WorkflowDefinition = {
        id: 'gate-stuck',
        name: 'GateStuck',
        onError: 'abort',
        steps: [
          {
            id: 'step',
            gate: async (): Promise<GateResult> => ({
              ready: false,
              reason: 'stuck',
              autoResolve: async () => {
                // no-op — gate remains not ready
              },
            }),
            execute: async () => ({ success: true }),
          },
        ],
      };

      const result = await engine.execute(wf, {});
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/stuck/i);
    });

    it('attaches remediation.retryable=true to the workflow output when a gate flags itself transient', async () => {
      // Gates like tracksLoaded / engineReady / graphReady wrap inherently
      // transient operations. When their autoResolve+recheck cycle still
      // fails, the workflow output must carry a structural retryable signal
      // so the calling agent can retry once without pattern-matching the
      // error string.
      const wf: WorkflowDefinition = {
        id: 'transient-gate',
        name: 'TransientGate',
        onError: 'abort',
        steps: [
          {
            id: 'busy_step',
            gate: async (): Promise<GateResult> => ({
              ready: false,
              reason: '4 track load(s) in flight',
              retryable: true,
            }),
            execute: async () => ({ success: true }),
          },
        ],
      };

      const result = await engine.execute(wf, {});
      expect(result.success).toBe(false);
      expect(result.remediation).toBeDefined();
      expect(result.remediation?.retryable).toBe(true);
      expect(result.remediation?.fix).toMatch(/retry/i);
    });

    it('does NOT attach retryable when the gate omits the flag (non-transient gates)', async () => {
      // Clarification gates etc. need user input, not retry — make sure
      // the retryable signal is opt-in.
      const wf: WorkflowDefinition = {
        id: 'non-transient-gate',
        name: 'NonTransientGate',
        onError: 'abort',
        steps: [
          {
            id: 'needs_user',
            gate: async (): Promise<GateResult> => ({
              ready: false,
              reason: 'No active scene',
              // no retryable flag
            }),
            execute: async () => ({ success: true }),
          },
        ],
      };

      const result = await engine.execute(wf, {});
      expect(result.success).toBe(false);
      expect(result.remediation?.retryable).toBeUndefined();
    });
  });

  // ---------------------------------------------------------------------------
  // Progress reporting
  // ---------------------------------------------------------------------------

  describe('progress reporting', () => {
    it('calls onProgress for each step transition', async () => {
      const progressLog: Array<{ stepId: string; percentage: number }> = [];
      const wf: WorkflowDefinition = {
        id: 'progress',
        name: 'Progress',
        onError: 'abort',
        steps: [successStep('a'), successStep('b'), successStep('c'), successStep('d')],
      };

      await engine.execute(wf, {}, {
        onProgress: (info) => progressLog.push({ stepId: info.stepId, percentage: info.percentage }),
      });

      // One progress call per step, percentages monotonically increase
      expect(progressLog.length).toBe(4);
      expect(progressLog[0].stepId).toBe('a');
      expect(progressLog[3].stepId).toBe('d');
      expect(progressLog[0].percentage).toBeLessThan(progressLog[3].percentage);
      expect(progressLog[3].percentage).toBe(100);
    });
  });

  // ---------------------------------------------------------------------------
  // Per-step timeout
  // ---------------------------------------------------------------------------

  describe('per-step timeout', () => {
    it('fails a step that exceeds its timeout', async () => {
      const wf: WorkflowDefinition = {
        id: 'timeout',
        name: 'Timeout',
        onError: 'abort',
        steps: [
          {
            id: 'slow',
            timeoutMs: 50,
            execute: async () =>
              new Promise<StepResult>((resolve) =>
                setTimeout(() => resolve({ success: true }), 500)
              ),
          },
        ],
      };

      const result = await engine.execute(wf, {});
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/timeout|timed out/i);
    });
  });

  // ---------------------------------------------------------------------------
  // Events from step results
  // ---------------------------------------------------------------------------

  describe('domain events', () => {
    it('aggregates events from every successful step into the final result', async () => {
      const wf: WorkflowDefinition = {
        id: 'events',
        name: 'Events',
        onError: 'abort',
        steps: [
          {
            id: 'a',
            execute: async () => ({
              success: true,
              events: [
                { type: 'scene:created', timestamp: 1, payload: { sceneId: 's1', name: 'V' } } as never,
              ],
            }),
          },
          {
            id: 'b',
            execute: async () => ({
              success: true,
              events: [
                { type: 'track:created', timestamp: 2, payload: { sceneId: 's1', trackId: 't1', displayName: 'Bass', kind: 'synth' } } as never,
              ],
            }),
          },
        ],
      };

      const result = await engine.execute(wf, {});
      expect(result.events?.length).toBe(2);
      expect(result.events?.[0].type).toBe('scene:created');
      expect(result.events?.[1].type).toBe('track:created');
    });
  });
});

/**
 * expect-async-job — unit-test contract for tools that return a jobId.
 *
 * Every state-mutating tool now follows this shape:
 *  1. Sync gate (project bound, validation) — fails fast.
 *  2. Otherwise returns `{ success: true, changes: { jobId, status: 'running' | 'queued', operation } }`
 *     with `nextSteps` advertising `wait_for_job`.
 *  3. Background workflow drives the job to terminal state via JobManager.
 *  4. On completion, the terminal payload (returned by `wait_for_job` /
 *     `get_job_status`) includes `terminalNextSteps` describing the next
 *     command the agent should consider.
 *
 * This helper asserts the contract end-to-end:
 *
 *   await expectAsyncJob({
 *     handler: scene_create.handler,
 *     args: { name: 'Verse' },
 *     expectTerminalTools: ['scene_activate', 'add_instrument'],
 *     expectChanges: (changes) => {
 *       expect(changes.sceneId).toBeDefined();
 *       expect(changes.name).toBe('Verse');
 *     },
 *   });
 *
 * Mocks for engine/DB/services should be set up in the test's `beforeEach`
 * like any normal tool test — the helper doesn't know about collaborators,
 * only the async contract.
 */

import type { OperationResult } from '../../../../shared/types/tool-registry.types';
import type { NextStep } from '../../../../shared/types/tool-result';
import type { JobStatus } from '../../job-manager';
import { wait_for_job } from '../../../tools/job-tools';

export interface ExpectAsyncJobOpts {
  /** The tool's handler function (e.g. `scene_create.handler`). */
  handler: (params: Record<string, unknown>) => Promise<OperationResult>;
  /** Args to pass to the handler. */
  args: Record<string, unknown>;
  /**
   * Expected MCP tool names in the terminal `terminalNextSteps`. The helper
   * asserts the actual tools form a superset of these. Pass `[]` (or omit)
   * to skip the assertion.
   */
  expectTerminalTools?: string[];
  /**
   * Matcher run against the terminal `result.changes` (the workflow's output).
   * Use this to assert tool-specific output fields (e.g. `sceneId`, `trackId`).
   */
  expectChanges?: (changes: Record<string, unknown>) => void;
  /**
   * Expected terminal status. Default `'completed'`. Pass `'failed'` to test
   * the failure-envelope path (and use `expectError` to assert the error).
   */
  expectStatus?: Extract<JobStatus, 'completed' | 'failed' | 'cancelled'>;
  /** Matcher against the terminal `error` field (only meaningful when expectStatus='failed'). */
  expectError?: (error: string | undefined) => void;
  /**
   * Max ms to poll wait_for_job before failing the test. Default 5000 — enough
   * for any reasonable test mock. Bump if a workflow does real work in tests.
   */
  timeoutMs?: number;
}

/**
 * Drive a tool through its async-job contract and assert the shape end-to-end.
 *
 * Returns the terminal `OperationResult` from `wait_for_job` so the caller can
 * make additional assertions if needed.
 */
export async function expectAsyncJob(
  opts: ExpectAsyncJobOpts,
): Promise<OperationResult> {
  const expectedStatus = opts.expectStatus ?? 'completed';

  // 1. Invoke the handler. Sync gates should have already passed (or the
  //    test should have set them up to pass). The immediate return is the
  //    "operation queued" envelope.
  const queued = await opts.handler(opts.args);

  // 1a. The handler MIGHT return an error envelope if it short-circuits on
  //     bad input. We let the caller assert that separately. For the async
  //     contract, success must be true.
  if (!queued.success) {
    throw new Error(
      `expectAsyncJob: handler returned non-success envelope: ` +
        `${queued.message ?? queued.error ?? '(no message)'}`,
    );
  }
  if (!queued.changes || typeof queued.changes !== 'object') {
    throw new Error('expectAsyncJob: handler return missing .changes');
  }
  const jobId = queued.changes.jobId;
  if (typeof jobId !== 'string' || jobId.length === 0) {
    throw new Error(
      `expectAsyncJob: handler return missing .changes.jobId — got: ${JSON.stringify(queued.changes)}`,
    );
  }
  expect(queued.changes.operation).toBeDefined();
  expect(['running', 'queued']).toContain(queued.changes.status);
  expect(Array.isArray(queued.nextSteps)).toBe(true);
  const stepTools = (queued.nextSteps ?? []).map((s) => s.mcp?.tool);
  expect(stepTools).toEqual(expect.arrayContaining(['wait_for_job', 'get_job_status']));

  // 2. Poll wait_for_job until terminal. The helper inside wait_for_job
  //    already handles the inner retry loop and returns `stillWaiting: true`
  //    when the inner deadline expires; we wrap that with our own deadline.
  // Generous default: the poll exits the moment the job goes terminal, so a
  // high ceiling costs nothing on healthy runs — but 5s starved under a
  // full-suite parallel run on a loaded machine (observed flake 2026-07-13).
  const deadline = Date.now() + (opts.timeoutMs ?? 20000);
  let terminal: OperationResult | undefined;
  while (Date.now() < deadline) {
    // Use a short inner timeout so this loop can yield to the workflow's
    // setTimeout-driven microtasks. Even a single iteration with 1s is enough
    // when the workflow finishes synchronously.
    const r = await wait_for_job.handler({ jobId, timeoutSeconds: 1 });
    if (!r.success) {
      throw new Error(
        `expectAsyncJob: wait_for_job itself failed (jobId=${jobId}): ${r.message ?? r.error}`,
      );
    }
    const stillWaiting = (r.changes as Record<string, unknown> | undefined)?.stillWaiting;
    if (!stillWaiting) {
      terminal = r;
      break;
    }
  }
  if (!terminal) {
    throw new Error(
      `expectAsyncJob: jobId=${jobId} did not reach terminal state within ${opts.timeoutMs ?? 20000}ms`,
    );
  }

  // 3. Terminal assertions.
  const changes = terminal.changes as Record<string, unknown>;
  expect(changes.status).toBe(expectedStatus);

  if (expectedStatus === 'completed') {
    // Surface the workflow's natural output for caller assertions. Tools
    // typically return `{ ok: true, data: <OperationResult-shaped> }`, so
    // we drill through `.result.changes` if present.
    const rawResult = changes.result;
    const innerChanges =
      rawResult && typeof rawResult === 'object'
        ? ((rawResult as { changes?: Record<string, unknown> }).changes ??
          (rawResult as Record<string, unknown>))
        : {};
    if (opts.expectChanges) opts.expectChanges(innerChanges);

    if (opts.expectTerminalTools && opts.expectTerminalTools.length > 0) {
      const terminalSteps =
        (changes.terminalNextSteps as NextStep[] | undefined) ?? [];
      const actualTools = terminalSteps.map((s) => s.mcp?.tool).filter(Boolean);
      expect(actualTools).toEqual(expect.arrayContaining(opts.expectTerminalTools));
      // terminalNextSteps should also be lifted to top-level nextSteps for discovery.
      const topLevelSteps = (terminal.nextSteps ?? []).map((s) => s.mcp?.tool).filter(Boolean);
      expect(topLevelSteps).toEqual(expect.arrayContaining(opts.expectTerminalTools));
    }
  } else if (expectedStatus === 'failed') {
    if (opts.expectError) opts.expectError(changes.error as string | undefined);
  }

  return terminal;
}

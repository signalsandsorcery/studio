/**
 * @jest-environment node
 *
 * S-509 F3 (found by the S8 proof harness, the first run of the app on a real sas-core): `create_project` on the core
 * starts a project transition and answers a jobId; the agent's `wait_for_job` for that job arrived DURING the
 * transition, so the S-242 write gate held it back like a project write, and once the job's own open landed a core
 * project the registry refused it `PROJECT_CHANGED_WHILE_WAITING` (red team B1). A job wait (and the other pure
 * job/status reads) is not a project write: r3 (N4) flags them `readOnly`, so the gate never holds them and they log
 * no intent; it runs at once and answers the job.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: jest.fn(() => null), listScenesInCurrentProject: jest.fn(() => []) },
}));

import { ToolRegistry } from '../tool-registry';
import { IntentLog } from '../intent-log';
import { jobTools } from '../../tools/job-tools';
import { startAsyncJob } from '../async-job-helper';
import { installFakeCore, uninstallFakeCore } from './fixtures/core-s4-fake-core';
import { devtoolsTools } from '../../tools/devtools-tools';
import {
  __resetProjectTransitionGuardForTesting,
  runExclusiveProjectTransition,
  shouldGateToolDuringTransition,
} from '../project-transition-guard';
import type { OperationResult, ToolDefinition } from '../../../shared/types/tool-registry.types';

let registry: ToolRegistry;
let finishOpen: () => void = () => undefined;

/** A create_project-shaped tool: an async job whose workflow runs an exclusive 'new' transition that lands a core project. */
const createProject: ToolDefinition = {
  name: 'create_project',
  description: 'test double of create_project on the core',
  inputSchema: { type: 'object', properties: {}, required: [] },
  async handler(): Promise<OperationResult> {
    return startAsyncJob({ toolName: 'create_project', metadata: {}, etaSeconds: { min: 1, max: 5 }, blockingDownstream: [], resultLabel: 'project' }, async () => {
      await runExclusiveProjectTransition('new', 'S8 Proof', async () => {
        await new Promise<void>((r) => (finishOpen = r));
        installFakeCore(); // the open lands a core project
      });
      return { ok: true, data: { success: true, action: 'create_project', message: 'created', changes: { projectId: 'core:/s/S8 Proof.sasproject' } } };
    });
  },
};

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  IntentLog.resetForTests();
  registry = ToolRegistry.getInstance();
  registry.clear();
  registry.registerAll([...jobTools, createProject]);
});

afterEach(() => {
  finishOpen();
  __resetProjectTransitionGuardForTesting();
  uninstallFakeCore();
  registry.clear();
  jest.restoreAllMocks();
});

describe('job/status reads during a project transition (S-509 F3)', () => {
  it('create_project then wait_for_job (sent while the open runs) answers the completed job on the new core project', async () => {
    const queued = await registry.execute('create_project', {}, { provenance: 'agent' });
    const jobId = String((queued.changes as Record<string, unknown> | undefined)?.jobId ?? '');
    expect(jobId).not.toBe('');
    await new Promise((r) => setTimeout(r, 10)); // the job's workflow is inside its transition now
    const waiting = registry.execute('wait_for_job', { jobId, timeoutSeconds: 5 }, { provenance: 'agent' });
    setTimeout(() => finishOpen(), 20);
    const r = await waiting;
    expect(r.error).not.toBe('PROJECT_CHANGED_WHILE_WAITING');
    expect(r.success).toBe(true);
    expect(r.changes).toEqual(expect.objectContaining({ status: 'completed' }));
    expect(JSON.stringify(r.changes)).toContain('core:/s/S8 Proof.sasproject');
  });

  it('the job and log reads are readOnly (so the transition gate never holds them); writes still wait', () => {
    const defs = [...jobTools, ...devtoolsTools];
    for (const name of ['wait_for_job', 'get_job_status', 'list_jobs', 'logs_query']) {
      const def = defs.find((d) => d.name === name);
      expect({ name, readOnly: def?.readOnly }).toEqual({ name, readOnly: true });
      expect(shouldGateToolDuringTransition(name, def?.readOnly === true)).toBe(false);
    }
    expect(shouldGateToolDuringTransition('dsl_track_mute', false)).toBe(true);
    expect(shouldGateToolDuringTransition('create_project', false)).toBe(true);
  });
});

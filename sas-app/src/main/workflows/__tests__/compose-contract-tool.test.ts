/**
 * compose_contract tool — TDD coverage for the deliberate-pace alternative
 * to compose_scene. Creates a scene + LLM contract, NO tracks. The agent
 * uses this when the user wants to lock the contract before generating
 * instruments.
 *
 * Strategy mirrors compose-scene.test.ts: mock the service boundaries
 * (scene-service, project-binding, contract-prompt-service, prerequisites
 * helper) so we exercise the handler's branching + remediation shape
 * without booting the engine.
 */

const mockCreateScene = jest.fn<any>();
const mockSetSceneBars = jest.fn<any>();
const mockGenerateContractFromPrompt = jest.fn<any>();
const mockGetCurrentProject = jest.fn<any>();
const mockSaveContractPrompt = jest.fn<any>();
const mockSaveGenre = jest.fn<any>();
const mockSaveChordProgression = jest.fn<any>();
const mockGetProjectScenes = jest.fn<any>();
const mockGetSceneMusicalContext = jest.fn<any>();
const mockRequireProjectAsync = jest.fn<any>();

jest.mock('../../services/scene-service', () => ({
  createSceneWithEngine: (...args: unknown[]) => mockCreateScene(...args),
  setSceneBars: (...args: unknown[]) => mockSetSceneBars(...args),
  ALLOWED_SCENE_BARS: [2, 4, 8, 16] as const,
}));

jest.mock('../../../music-engine/services/contract-prompt-service', () => ({
  generateContractFromPrompt: (...args: unknown[]) => mockGenerateContractFromPrompt(...args),
}));

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: () => mockGetCurrentProject(),
  },
}));

jest.mock('../../tools/lib/prerequisites', () => ({
  requireProjectAsync: (...args: unknown[]) => mockRequireProjectAsync(...args),
}));

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { composeContractTool } from '../compose-contract-tool';
import { JobManager } from '../../services/job-manager';
import { wait_for_job } from '../../tools/job-tools';

const SUCCESS_GATE = { ok: true, project: { id: 'p1', name: 'Test', activeSceneId: null } };

/**
 * Drive a handler through its async-job and return the WORKFLOW's natural
 * OperationResult (the inner result with the real changes/events/etc).
 * Validation/gate failures still come back synchronously with no jobId —
 * caller should check `queued.changes?.jobId` if they care.
 */
async function driveContract(args: Record<string, unknown>): Promise<{
  queued: Awaited<ReturnType<typeof composeContractTool.handler>>;
  workflowResult: Record<string, unknown> | null;
  jobError: string | undefined;
  jobStatus: string | undefined;
}> {
  const queued = await composeContractTool.handler(args);
  const jobId = (queued.changes as Record<string, unknown> | undefined)?.jobId as string | undefined;
  if (!jobId) {
    return { queued, workflowResult: null, jobError: undefined, jobStatus: undefined };
  }
  let stillWaiting = true;
  let waited;
  const deadline = Date.now() + 5000;
  while (stillWaiting && Date.now() < deadline) {
    waited = await wait_for_job.handler({ jobId, timeoutSeconds: 1 });
    stillWaiting = (waited.changes as Record<string, unknown> | undefined)?.stillWaiting === true;
  }
  if (!waited) throw new Error(`driveContract: jobId=${jobId} timed out`);
  const changes = waited.changes as Record<string, unknown>;
  const inner = changes.result as Record<string, unknown> | undefined;
  return {
    queued,
    workflowResult: inner ?? null,
    jobError: changes.error as string | undefined,
    jobStatus: changes.status as string | undefined,
  };
}

/** Reset JobManager between tests so jobIds don't leak. */
function resetJobMgr(): void {
  const mgr = JobManager.getInstance();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (mgr as any).jobs.clear();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (mgr as any).pendingWorkflows.clear();
}

beforeEach(() => {
  jest.clearAllMocks();
  resetJobMgr();
  mockRequireProjectAsync.mockResolvedValue(SUCCESS_GATE);
  mockGetCurrentProject.mockReturnValue({ id: 'p1', name: 'Test', activeSceneId: null });
  mockCreateScene.mockResolvedValue({
    dbScene: { id: 'db-scene-1', name: 'Disco' },
    engineSceneId: 'engine-scene-1',
  });
  mockSetSceneBars.mockReturnValue({ success: true, bars: 4 });
  mockGetProjectScenes.mockResolvedValue([]);
  mockGetSceneMusicalContext.mockResolvedValue({ key: null, mode: null, genre: null });
  mockSaveContractPrompt.mockResolvedValue(true);
  mockSaveGenre.mockResolvedValue(true);
  mockSaveChordProgression.mockResolvedValue(undefined);
  // Default: contract LLM succeeds and returns a typical extraction. Echo the
  // caller's `bars` hint (2nd arg) as effectiveBars — that is what a
  // bar-count-SILENT prompt ("disco beat") actually returns, so the post-LLM
  // reconcile is a no-op unless a test deliberately makes them diverge.
  mockGenerateContractFromPrompt.mockImplementation((_prompt: string, bars = 4) =>
    Promise.resolve({
      success: true,
      parameters: {
        bpm: 120,
        key: { tonic: 'C', mode: 'minor' },
        style: 'disco',
        genre: 'disco',
        progression: ['i', 'iv', 'V', 'i'],
      },
      chords: ['C:min', 'F:min', 'G:7', 'C:min'],
      genre: 'disco',
      effectiveBars: bars,
    }),
  );
});

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

describe('compose_contract — validation', () => {
  it('rejects missing name with `validation_failed` remediation', async () => {
    const result = await composeContractTool.handler({ description: 'disco' });
    expect(result.success).toBe(false);
    expect(result.remediation?.category).toBe('validation_failed');
    expect(result.remediation?.fix).toMatch(/name/i);
    expect(mockCreateScene).not.toHaveBeenCalled();
  });

  it('rejects empty-string name', async () => {
    const result = await composeContractTool.handler({ name: '   ', description: 'disco' });
    expect(result.success).toBe(false);
    expect(result.remediation?.category).toBe('validation_failed');
  });

  it('rejects missing description with `validation_failed` and points at scene_create as alternative', async () => {
    const result = await composeContractTool.handler({ name: 'Verse' });
    expect(result.success).toBe(false);
    expect(result.remediation?.category).toBe('validation_failed');
    expect(result.remediation?.fix).toMatch(/scene_create/);
  });

  it('rejects invalid barLength with `unsupported_value` and the supported enum painted into the fix', async () => {
    const result = await composeContractTool.handler({
      name: 'Disco',
      description: 'disco beat',
      barLength: 7,
    });
    expect(result.success).toBe(false);
    expect(result.remediation?.category).toBe('unsupported_value');
    expect(result.remediation?.fix).toMatch(/2.*4.*8.*16/);
    expect(mockCreateScene).not.toHaveBeenCalled();
  });

  it('accepts the four valid barLengths', async () => {
    for (const valid of [2, 4, 8, 16]) {
      jest.clearAllMocks();
      resetJobMgr();
      mockRequireProjectAsync.mockResolvedValue(SUCCESS_GATE);
      mockCreateScene.mockResolvedValue({
        dbScene: { id: `db-${valid}`, name: 'X' },
        engineSceneId: `engine-${valid}`,
      });
      mockSetSceneBars.mockReturnValue({ success: true, bars: valid });
      mockGenerateContractFromPrompt.mockResolvedValue({
        success: true,
        parameters: { bpm: 120, key: { tonic: 'C', mode: 'minor' }, style: 'disco', genre: 'disco', progression: ['i'] },
        chords: ['C:min'],
        genre: 'disco',
        effectiveBars: valid,
      });
      mockGetProjectScenes.mockResolvedValue([]);
      mockSaveContractPrompt.mockResolvedValue(true);

      const { workflowResult } = await driveContract({
        name: 'X',
        description: 'x',
        barLength: valid,
      });
      expect(workflowResult?.success).toBe(true);
      const inner = workflowResult?.changes as Record<string, unknown> | undefined;
      expect(inner?.barLength).toBe(valid);
    }
  });
});

// ---------------------------------------------------------------------------
// Project gate (AST-derived prerequisite chain)
// ---------------------------------------------------------------------------

describe('compose_contract — project gate', () => {
  it('returns the gate failure (with prerequisite chain) when no project is bound', async () => {
    const gateFailure = {
      ok: false,
      errorResult: {
        success: false,
        action: 'compose_contract',
        message: 'Cannot compose contract: no project is currently bound',
        error: 'No project bound',
        remediation: {
          category: 'no_project_bound' as const,
          reason: 'No project is currently bound.',
          fix: 'Call create_project to create a new project, or switch_project to open an existing one.',
          prerequisiteChain: [
            { id: 'project_bound' as const, status: 'missing' as const, description: 'A bound project', cli: 'sas run create_project -p name="My Set"', mcp: { tool: 'create_project', args: { name: 'My Set' } } },
          ],
        },
      },
    };
    mockRequireProjectAsync.mockResolvedValue(gateFailure);

    const result = await composeContractTool.handler({ name: 'Verse', description: 'disco' });

    expect(result.success).toBe(false);
    expect(result.remediation?.category).toBe('no_project_bound');
    expect(result.remediation?.prerequisiteChain).toBeDefined();
    expect(result.remediation?.prerequisiteChain?.[0].id).toBe('project_bound');
    expect(mockCreateScene).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Bar length plumbing
// ---------------------------------------------------------------------------

describe('compose_contract — barLength plumbing', () => {
  it('omitted barLength does NOT call setSceneBars (default 4 already in DB)', async () => {
    await driveContract({ name: 'Verse', description: 'chill' });
    expect(mockSetSceneBars).not.toHaveBeenCalled();
  });

  it('barLength=2 calls setSceneBars(dbSceneId, 2) BEFORE the contract LLM', async () => {
    await driveContract({ name: 'Disco', description: 'disco beat', barLength: 2 });
    expect(mockSetSceneBars).toHaveBeenCalledWith('db-scene-1', 2);
  });

  it('barLength=2 forwards 2 (NOT 4) to generateContractFromPrompt as the bars hint', async () => {
    await driveContract({ name: 'Disco', description: 'disco beat', barLength: 2 });
    expect(mockGenerateContractFromPrompt).toHaveBeenCalledWith(
      'disco beat',
      2,
      undefined,
      { timeSignature: '4/4' }, // scene meter threaded (Migration 078 / P6)
    );
  });

  it('non-fatal: setSceneBars failure does NOT abort the workflow', async () => {
    mockSetSceneBars.mockReturnValueOnce({ success: false, error: 'db locked' });
    const { workflowResult } = await driveContract({
      name: 'Disco',
      description: 'disco beat',
      barLength: 8,
    });
    expect(workflowResult?.success).toBe(true);
    const inner = workflowResult?.changes as Record<string, unknown> | undefined;
    expect(inner?.barLength).toBe(8);
  });

  it('does NOT reconcile when the description bar count matches barLength', async () => {
    // effectiveBars === barLength (8) → only the pre-LLM setSceneBars(8) runs,
    // no redundant reconcile call.
    await driveContract({ name: 'Disco', description: 'disco beat, 8 bars', barLength: 8 });
    expect(mockSetSceneBars).toHaveBeenCalledTimes(1);
    expect(mockSetSceneBars).toHaveBeenCalledWith('db-scene-1', 8);
  });
});

// ---------------------------------------------------------------------------
// Happy path
// ---------------------------------------------------------------------------

describe('compose_contract — happy path', () => {
  it('returns sceneId, dbSceneId, contract details, partial=false on full success', async () => {
    const { workflowResult } = await driveContract({
      name: 'Disco',
      description: 'disco beat with funky bass',
      barLength: 2,
    });

    expect(workflowResult?.success).toBe(true);
    const inner = workflowResult?.changes as Record<string, unknown>;
    expect(inner.sceneId).toBe('engine-scene-1');
    expect(inner.dbSceneId).toBe('db-scene-1');
    expect(inner.sceneName).toBe('Disco');
    expect(inner.barLength).toBe(2);
    expect(inner.key).toBe('C');
    expect(inner.mode).toBe('minor');
    expect(inner.genre).toBe('disco');
    expect(inner.bpm).toBe(120);
    expect(inner.chords).toEqual(['C:min', 'F:min', 'G:7', 'C:min']);
    expect(inner.partial).toBe(false);
  });

  it('returns nextSteps pointing at add_instrument with the new sceneId substituted', async () => {
    const { workflowResult } = await driveContract({ name: 'Disco', description: 'disco' });
    const next = (workflowResult?.nextSteps ?? []) as Array<{ mcp?: { tool?: string; args?: Record<string, unknown> }; cli?: string }>;
    expect(next.length).toBeGreaterThan(0);
    expect(next[0].mcp?.tool).toBe('add_instrument');
    expect(next[0].mcp?.args?.sceneId).toBe('engine-scene-1');
    expect(next[0].cli).toContain('engine-scene-1');
  });

  it('emits a scene:created domain event', async () => {
    const { workflowResult } = await driveContract({ name: 'Disco', description: 'disco' });
    const events = (workflowResult?.events ?? []) as Array<{ type: string }>;
    expect(events.some((e) => e.type === 'scene:created')).toBe(true);
  });

});

// ---------------------------------------------------------------------------
// Partial path — contract LLM unavailable
// ---------------------------------------------------------------------------

describe('compose_contract — partial path (LLM unavailable)', () => {

  it('returns success=true, partial=true when the LLM throws', async () => {
    mockGenerateContractFromPrompt.mockRejectedValue(new Error('network'));

    const { workflowResult } = await driveContract({ name: 'Disco', description: 'disco' });

    expect(workflowResult?.success).toBe(true);
    const inner = workflowResult?.changes as Record<string, unknown>;
    expect(inner.partial).toBe(true);
  });

  it('says why the AI service refused', async () => {
    mockGenerateContractFromPrompt.mockResolvedValue({ success: false, error: 'Enough for now.', refused: 'DAILY_LIMIT' });
    const { workflowResult } = await driveContract({ name: 'Disco', description: 'disco' });
    expect(workflowResult).toMatchObject({ success: true, message: expect.stringContaining('(Enough for now.)'), changes: { partial: true } });
  });
});

// ---------------------------------------------------------------------------
// Scene creation failure
// ---------------------------------------------------------------------------

describe('compose_contract — scene creation failure', () => {
  it('async job FAILS when createSceneWithEngine throws (with the engine error in the reason)', async () => {
    mockCreateScene.mockRejectedValue(new Error('engine offline'));

    const { jobStatus, jobError } = await driveContract({
      name: 'Disco',
      description: 'disco',
    });

    expect(jobStatus).toBe('failed');
    expect(jobError).toMatch(/engine offline/);
    // Contract LLM should NOT have been called — we bailed before then.
    expect(mockGenerateContractFromPrompt).not.toHaveBeenCalled();
  });
});

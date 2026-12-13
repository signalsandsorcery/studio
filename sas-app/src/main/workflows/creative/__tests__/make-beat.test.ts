/**
 * make_beat tests — Phase 5C plan-emitter.
 *
 * Mocks plan-validator + plan-executor so we test the make_beat
 * orchestration logic in isolation: plan-only mode, validation gate,
 * apply outcome propagation. The plan-builder is left real because it's
 * pure and the tests want to assert plan shape.
 */

import {
  makeBeatWorkflow,
  make_beat,
} from '../make-beat';
import { JobManager } from '../../../services/job-manager';
import { expectAsyncJob } from '../../../services/__tests__/helpers/expect-async-job';

const mockValidatePlan = jest.fn();
const mockRunComposeScene = jest.fn();

/** Reset the JobManager singleton between async-job tests. */
function resetJobMgr(): void {
  const mgr = JobManager.getInstance();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (mgr as any).jobs.clear();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (mgr as any).pendingWorkflows.clear();
}

jest.mock('../../../services/plan-validator', () => ({
  validatePlan: (...args: unknown[]) => mockValidatePlan(...args),
}));

// As of the unification work (~/.claude/plans/mossy-humming-micali.md),
// make_beat's apply path delegates to runComposeScene instead of the
// previous executePlan + granular-step path. The mock lets us assert on
// the runComposeScene call shape (inputs, success/failure mapping)
// without booting a real engine.
jest.mock('../../compose-scene', () => {
  const actual = jest.requireActual('../../compose-scene') as Record<string, unknown>;
  return {
    ...actual,
    runComposeScene: (...args: unknown[]) => mockRunComposeScene(...args),
  };
});

const mockRequireProjectAsync = jest.fn();
jest.mock('../../../tools/lib/prerequisites', () => ({
  requireProjectAsync: () => mockRequireProjectAsync(),
}));

beforeEach(() => {
  mockValidatePlan.mockReset();
  mockRunComposeScene.mockReset();
  mockRequireProjectAsync.mockReset();
});

describe('makeBeatWorkflow — planOnly mode', () => {
  it('returns the plan without validating or executing', async () => {
    const result = await makeBeatWorkflow({ vibe: 'lo-fi', planOnly: true, source: 'cli' });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.mode).toBe('plan_only');
    if (result.mode !== 'plan_only') return;
    expect(result.plan.type).toBe('scene_create');
    expect(result.plan.intent).toBe('make a lo-fi beat');
    expect(result.plan.metadata.created_by).toBe('cli');
    expect(result.plan.metadata.tool_origin).toBe('make_beat');
    expect(result.plan.metadata.plan_schema_version).toBe(1);
    // Default 3-role × 2-step (track_create + generate_midi) + 1 scene_create = 7 steps.
    expect(result.plan.steps).toHaveLength(7);
    expect(mockValidatePlan).not.toHaveBeenCalled();
    expect(mockRunComposeScene).not.toHaveBeenCalled();
  });

  it('honors role + prompt overrides', async () => {
    const result = await makeBeatWorkflow({
      vibe: 'dark',
      bars: 8,
      key: 'D minor',
      roles: ['drums', 'bass'],
      prompts: { bass: 'sub bass with slides' },
      planOnly: true,
    });

    expect(result.ok).toBe(true);
    if (!result.ok || result.mode !== 'plan_only') return;
    // 1 scene_create + 2 roles × 2 = 5 steps.
    expect(result.plan.steps).toHaveLength(5);
    const bassGen = result.plan.steps.find(
      (s) => s.type === 'dsl_generate_midi' && s.label === 'Generate bass MIDI',
    );
    expect(bassGen?.inputs.description).toBe('sub bass with slides');
    expect(result.plan.preconditions.bars).toBe(8);
    expect(result.plan.preconditions.key).toBe('D minor');
  });
});

describe('makeBeatWorkflow — apply path', () => {
  it('rejects plans the validator marks invalid', async () => {
    mockValidatePlan.mockResolvedValue({
      valid: false,
      errors: [
        {
          path: '$.preconditions.project_bound',
          code: 'missing_precondition',
          message: 'No project bound',
        },
      ],
      warnings: [],
      preview: { riskLevel: 'low', requiresConfirmation: false },
    });

    const result = await makeBeatWorkflow({ vibe: 'techno' });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('plan_invalid');
    expect(result.validationErrors).toHaveLength(1);
    expect(result.message).toContain('No project bound');
    expect(mockRunComposeScene).not.toHaveBeenCalled();
  });

  it('delegates to runComposeScene when validation passes', async () => {
    mockValidatePlan.mockResolvedValue({
      valid: true,
      errors: [],
      warnings: [],
      preview: { riskLevel: 'medium', requiresConfirmation: false },
    });
    mockRunComposeScene.mockResolvedValue({
      success: true,
      action: 'compose_scene',
      message: 'Scene composed',
      changes: { sceneId: 's1', dbSceneId: 'db-s1', sceneName: 'Lo-Fi' },
    });

    const result = await makeBeatWorkflow({ vibe: 'lo-fi' });

    expect(result.ok).toBe(true);
    if (!result.ok || result.mode !== 'applied') return;
    // appliedSteps/totalSteps derive from the plan; the underlying compose
    // workflow either succeeds (all done) or fails (rolled back).
    expect(result.totalSteps).toBe(7);
    expect(result.appliedSteps).toBe(7);
    // checkpoint dropped — runComposeScene has its own LIFO rollback;
    // the auto-checkpoint feature was plan-executor-specific.
    expect(result.checkpoint).toBeUndefined();
    expect(mockRunComposeScene).toHaveBeenCalledWith(
      expect.objectContaining({
        description: 'lo-fi',
        sceneName: expect.any(String),
        tracks: expect.arrayContaining([
          expect.objectContaining({ role: 'kicks' }),
          expect.objectContaining({ role: 'bass' }),
          expect.objectContaining({ role: 'keys' }),
        ]),
      }),
    );
  });

  it('passes input.intent as description when vibe is omitted', async () => {
    mockValidatePlan.mockResolvedValue({
      valid: true, errors: [], warnings: [],
      preview: { riskLevel: 'low', requiresConfirmation: false },
    });
    mockRunComposeScene.mockResolvedValue({
      success: true,
      action: 'compose_scene',
      message: 'ok',
      changes: {},
    });

    await makeBeatWorkflow({ intent: 'dark techno banger', source: 'mcp' });

    expect(mockRunComposeScene).toHaveBeenCalledWith(
      expect.objectContaining({ description: 'dark techno banger' }),
    );
  });

  it('forwards key override per-track when provided', async () => {
    mockValidatePlan.mockResolvedValue({
      valid: true, errors: [], warnings: [],
      preview: { riskLevel: 'low', requiresConfirmation: false },
    });
    mockRunComposeScene.mockResolvedValue({
      success: true, action: 'compose_scene', message: 'ok', changes: {},
    });

    await makeBeatWorkflow({ vibe: 'minor mood', key: 'A minor', roles: ['bass'] });

    const call = mockRunComposeScene.mock.calls[0][0] as { tracks: Array<{ key?: string }> };
    expect(call.tracks[0].key).toBe('A minor');
  });

  it('returns apply_failed when runComposeScene reports failure', async () => {
    mockValidatePlan.mockResolvedValue({
      valid: true, errors: [], warnings: [],
      preview: { riskLevel: 'low', requiresConfirmation: false },
    });
    mockRunComposeScene.mockResolvedValue({
      success: false,
      action: 'compose_scene',
      message: 'engine offline',
      error: 'engine_unreachable',
    });

    const result = await makeBeatWorkflow({ vibe: 'house' });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('apply_failed');
    expect(result.message).toContain('engine offline');
  });

  it('forwards typed events from runComposeScene to MakeBeatAppliedResult', async () => {
    mockValidatePlan.mockResolvedValue({
      valid: true, errors: [], warnings: [],
      preview: { riskLevel: 'low', requiresConfirmation: false },
    });
    const events = [
      { type: 'scene:created', timestamp: 0, payload: { sceneId: 's1', name: 'Verse' } },
      { type: 'track:created', timestamp: 1, payload: { sceneId: 's1', trackId: 't1', kind: 'synth', displayName: 'Kicks' } },
    ];
    mockRunComposeScene.mockResolvedValue({
      success: true, action: 'compose_scene', message: 'ok', changes: {}, events,
    });

    const result = await makeBeatWorkflow({ vibe: 'lo-fi' });

    expect(result.ok).toBe(true);
    if (!result.ok || result.mode !== 'applied') return;
    expect(result.events).toEqual(events);
  });
});

describe('makeBeatWorkflow — agent-trace recorder integration (Phase 5D)', () => {
  // Use real fs so the recorder writes to a tmp dir we can read back.
  // (No jest.mock for the recorder — we want round-trip behavior.)

  let tmpDir: string;
  let setTraceDirOverride: (dir: string | null) => void;
  let readTraceEvents: (runId: string) => Array<{ type: string; payload: Record<string, unknown> }>;

  beforeAll(async () => {
    const realFs = await import('fs');
    const realOs = await import('os');
    const realPath = await import('path');
    tmpDir = realFs.mkdtempSync(realPath.join(realOs.tmpdir(), 'sas-trace-beat-'));
    const recorder = jest.requireActual('../../../services/agent-trace-recorder') as {
      setTraceDirOverride: (dir: string | null) => void;
      readTraceEvents: (runId: string) => Array<{ type: string; payload: Record<string, unknown> }>;
    };
    setTraceDirOverride = recorder.setTraceDirOverride;
    readTraceEvents = recorder.readTraceEvents;
    setTraceDirOverride(tmpDir);
    process.env.SAS_AGENT_TRACE = '1';
  });

  afterAll(async () => {
    delete process.env.SAS_AGENT_TRACE;
    setTraceDirOverride(null);
    const realFs = await import('fs');
    realFs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function todayTraceFile(): string {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fs = require('fs') as typeof import('fs');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const p = require('path') as typeof import('path');
    return p.join(tmpDir, `trace-${new Date().toISOString().slice(0, 10)}.jsonl`);
  }

  function readAllLines(): Array<{ type: string; runId: string; payload: Record<string, unknown> }> {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fs = require('fs') as typeof import('fs');
    if (!fs.existsSync(todayTraceFile())) return [];
    return fs
      .readFileSync(todayTraceFile(), 'utf-8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { type: string; runId: string; payload: Record<string, unknown> });
  }

  it('plan-only run emits run_started + plan_built + run_ended', async () => {
    mockValidatePlan.mockReset();
    mockRunComposeScene.mockReset();

    const result = await makeBeatWorkflow({ vibe: 'lo-fi', planOnly: true, source: 'cli' });
    expect(result.ok).toBe(true);
    if (!result.ok || result.mode !== 'plan_only') return;

    const lines = readAllLines();
    const startEv = [...lines].reverse().find(
      (l) =>
        l.type === 'run_started' &&
        (l.payload as { tool?: string; intent?: string }).tool === 'make_beat' &&
        ((l.payload as { intent?: string }).intent ?? '').includes('lo-fi'),
    );
    expect(startEv).toBeDefined();
    if (!startEv) return;
    const events = readTraceEvents(startEv.runId);
    expect(events.map((e) => e.type)).toEqual(['run_started', 'plan_built', 'run_ended']);
    expect(events[2].payload).toMatchObject({ ok: true, reason: 'plan_only' });
  });

  it('plan-invalid run emits validation event + run_ended with reason=plan_invalid', async () => {
    mockValidatePlan.mockResolvedValue({
      valid: false,
      errors: [{ path: '$', code: 'missing_precondition', message: 'No project bound' }],
      warnings: [],
      preview: { riskLevel: 'low', requiresConfirmation: false },
    });

    const result = await makeBeatWorkflow({ vibe: 'jazz' });
    expect(result.ok).toBe(false);

    const lines = readAllLines();
    const startEv = [...lines].reverse().find(
      (l) =>
        l.type === 'run_started' &&
        ((l.payload as { intent?: string }).intent ?? '').includes('jazz'),
    );
    expect(startEv).toBeDefined();
    if (!startEv) return;
    const events = readTraceEvents(startEv.runId);
    const types = events.map((e) => e.type);
    expect(types).toEqual(['run_started', 'plan_built', 'validation', 'run_ended']);
    expect(events[3].payload).toMatchObject({ ok: false, reason: 'plan_invalid' });
  });
});

describe('make_beat ToolDefinition', () => {
  it('emits an envelope mode=plan_only with the plan in changes', async () => {
    mockRequireProjectAsync.mockResolvedValue({
      ok: true,
      project: { id: 'p1', name: 'P', activeSceneId: null },
    });

    const result = await make_beat.handler({ vibe: 'jazz', planOnly: true });

    expect(result.success).toBe(true);
    expect(result.action).toBe('make_beat');
    const c = result.changes as { mode: string; plan: { type: string } };
    expect(c.mode).toBe('plan_only');
    expect(c.plan.type).toBe('scene_create');
    expect(result.message).toMatch(/planOnly=true/);
    // No validation/execution should have happened.
    expect(mockValidatePlan).not.toHaveBeenCalled();
    expect(mockRunComposeScene).not.toHaveBeenCalled();
  });

  it('apply mode returns jobId envelope, then mode=applied via wait_for_job', async () => {
    resetJobMgr();
    mockRequireProjectAsync.mockResolvedValue({
      ok: true,
      project: { id: 'p1', name: 'P', activeSceneId: null },
    });
    mockValidatePlan.mockResolvedValue({
      valid: true, errors: [], warnings: [],
      preview: { riskLevel: 'low', requiresConfirmation: false },
    });
    mockRunComposeScene.mockResolvedValue({
      success: true,
      action: 'compose_scene',
      message: 'Scene composed',
      changes: { sceneId: 's1', dbSceneId: 'db-s1', sceneName: 'House' },
    });

    await expectAsyncJob({
      handler: make_beat.handler,
      args: { vibe: 'house' },
      expectChanges: (changes) => {
        expect(changes.mode).toBe('applied');
        expect(changes.appliedSteps).toBe(7);
        expect(changes.totalSteps).toBe(7);
        // checkpoint dropped on the unification path — see make-beat.ts.
        expect(changes.checkpoint).toBeUndefined();
        expect(changes.message).toContain('Applied 7/7');
      },
    });
  });

  it('apply mode forwards typed events into the terminal job payload', async () => {
    resetJobMgr();
    mockRequireProjectAsync.mockResolvedValue({
      ok: true,
      project: { id: 'p1', name: 'P', activeSceneId: null },
    });
    mockValidatePlan.mockResolvedValue({
      valid: true, errors: [], warnings: [],
      preview: { riskLevel: 'low', requiresConfirmation: false },
    });
    const events = [
      { type: 'scene:created', timestamp: 0, payload: { sceneId: 's1', name: 'House' } },
      { type: 'track:created', timestamp: 1, payload: { sceneId: 's1', trackId: 't1', kind: 'synth', displayName: 'Kicks' } },
    ];
    mockRunComposeScene.mockResolvedValue({
      success: true,
      action: 'compose_scene',
      message: 'ok',
      changes: {},
      events,
    });

    await expectAsyncJob({
      handler: make_beat.handler,
      args: { vibe: 'house' },
      expectChanges: (changes) => {
        // Events are surfaced under data.events in the wrapped workflow result.
        expect(changes.events).toEqual(events);
      },
    });
  });

  it('returns the requireProjectAsync error envelope when no project is bound', async () => {
    resetJobMgr();
    mockRequireProjectAsync.mockResolvedValue({
      ok: false,
      errorResult: {
        success: false,
        action: 'make_beat',
        message: 'No project bound',
        error: 'no_project_bound',
      },
    });

    const result = await make_beat.handler({ vibe: 'jazz' });

    // Sync prereq gate — no jobId queued.
    expect(result.success).toBe(false);
    expect(result.error).toBe('no_project_bound');
    expect(result.changes?.jobId).toBeUndefined();
    expect(mockValidatePlan).not.toHaveBeenCalled();
  });

  it('apply mode: plan validation failure surfaces as terminal failed job', async () => {
    resetJobMgr();
    mockRequireProjectAsync.mockResolvedValue({
      ok: true,
      project: { id: 'p1', name: 'P', activeSceneId: null },
    });
    mockValidatePlan.mockResolvedValue({
      valid: false,
      errors: [
        { path: '$.steps[0].inputs.bars', code: 'invalid_bars', message: 'bars must be > 0' },
      ],
      warnings: [],
      preview: { riskLevel: 'low', requiresConfirmation: false },
    });

    // Validation runs INSIDE the async workflow (it's part of makeBeatWorkflow).
    // The job terminates as failed and surfaces 'plan_invalid' as the reason.
    await expectAsyncJob({
      handler: make_beat.handler,
      args: { vibe: 'x' },
      expectStatus: 'failed',
      expectError: (err) => {
        expect(err).toContain('plan_invalid');
      },
    });
  });

  it('planOnly mode: plan validation failure stays SYNC (no jobId)', async () => {
    resetJobMgr();
    mockRequireProjectAsync.mockResolvedValue({
      ok: true,
      project: { id: 'p1', name: 'P', activeSceneId: null },
    });
    // planOnly does NOT validate (validation only happens on apply path).
    // But we keep this test focused on the sync envelope shape for planOnly
    // — handler should return the plan synchronously, no jobId.
    const result = await make_beat.handler({ vibe: 'x', planOnly: true });
    expect(result.success).toBe(true);
    expect(result.changes?.jobId).toBeUndefined();
    expect((result.changes as { mode?: string }).mode).toBe('plan_only');
  });
});

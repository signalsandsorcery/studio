/**
 * revise_track tests — Phase 5C plan-emitter.
 *
 * Same mocking pattern as make-beat.test.ts: real plan-builder, mocked
 * validator + executor.
 */

import { reviseTrackWorkflow, revise_track } from '../revise-track';

const mockValidatePlan = jest.fn();
const mockExecutePlan = jest.fn();

jest.mock('../../../services/plan-validator', () => ({
  validatePlan: (...args: unknown[]) => mockValidatePlan(...args),
}));
jest.mock('../../../services/plan-executor', () => ({
  executePlan: (...args: unknown[]) => mockExecutePlan(...args),
}));

const mockRequireProjectAsync = jest.fn();
jest.mock('../../../tools/lib/prerequisites', () => ({
  requireProjectAsync: () => mockRequireProjectAsync(),
}));

beforeEach(() => {
  mockValidatePlan.mockReset();
  mockExecutePlan.mockReset();
  mockRequireProjectAsync.mockReset();
});

describe('reviseTrackWorkflow — input gating', () => {
  it('rejects calls with no trackId', async () => {
    const result = await reviseTrackWorkflow({
      trackId: '',
      direction: 'darker',
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('missing_input');
    expect(result.message).toMatch(/trackId/);
  });

  it('rejects calls with empty direction', async () => {
    const result = await reviseTrackWorkflow({
      trackId: 't1',
      direction: '   ',
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('missing_input');
    expect(result.message).toMatch(/direction/);
  });
});

describe('reviseTrackWorkflow — planOnly', () => {
  it('returns the typed Plan without validating or executing', async () => {
    const result = await reviseTrackWorkflow({
      trackId: 't-bass',
      direction: 'darker, more sub',
      lock: ['rhythm'],
      bars: 8,
      priorMidiSummary: 'C2 quarter notes, 4 bars',
      planOnly: true,
      source: 'cli',
    });

    expect(result.ok).toBe(true);
    if (!result.ok || result.mode !== 'plan_only') return;
    expect(result.plan.type).toBe('track_revise');
    expect(result.plan.metadata.created_by).toBe('cli');
    expect(result.plan.metadata.tool_origin).toBe('revise_track');
    expect(result.plan.steps).toHaveLength(1);
    const step = result.plan.steps[0];
    expect(step.type).toBe('dsl_generate_midi');
    expect(step.inputs.trackGuid).toBe('t-bass');
    // The composed prompt should contain the prior summary, direction, and lock.
    expect(step.inputs.description).toContain('Prior MIDI: C2 quarter notes');
    expect(step.inputs.description).toContain('darker, more sub');
    expect(step.inputs.description).toContain('rhythm');
    expect(step.inputs.bars).toBe(8);
    expect(mockValidatePlan).not.toHaveBeenCalled();
    expect(mockExecutePlan).not.toHaveBeenCalled();
  });

  it("defaults intent to 'revise track: <direction>' when none supplied", async () => {
    const result = await reviseTrackWorkflow({
      trackId: 't1',
      direction: 'jazzier',
      planOnly: true,
    });
    if (!result.ok || result.mode !== 'plan_only') throw new Error('expected planOnly');
    expect(result.plan.intent).toBe('revise track: jazzier');
  });
});

describe('reviseTrackWorkflow — apply path', () => {
  it('rejects plans the validator marks invalid', async () => {
    mockValidatePlan.mockResolvedValue({
      valid: false,
      errors: [
        { path: '$.preconditions.scene_active', code: 'missing_precondition', message: 'No scene active' },
      ],
      warnings: [],
      preview: { riskLevel: 'low', requiresConfirmation: false },
    });
    const result = await reviseTrackWorkflow({ trackId: 't1', direction: 'x' });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('plan_invalid');
    expect(mockExecutePlan).not.toHaveBeenCalled();
  });

  it('runs the executor on a valid plan and surfaces success', async () => {
    mockValidatePlan.mockResolvedValue({
      valid: true, errors: [], warnings: [],
      preview: { riskLevel: 'low', requiresConfirmation: false },
    });
    mockExecutePlan.mockResolvedValue({
      ok: true,
      plan: { id: 'p1' },
      apply: { plan_id: 'p1', type: 'track_revise', checkpoint: 'pre-apply-p1', applied_steps: 1, total_steps: 1 },
      changes: { 'p1.0.dsl_generate_midi': { trackGuid: 't1' } },
    });

    const result = await reviseTrackWorkflow({ trackId: 't1', direction: 'darker' });

    expect(result.ok).toBe(true);
    if (!result.ok || result.mode !== 'applied') return;
    expect(result.appliedSteps).toBe(1);
    expect(result.totalSteps).toBe(1);
    expect(result.checkpoint).toBe('pre-apply-p1');
  });

  it('forwards skipCheckpoint + checkpointName to executor', async () => {
    mockValidatePlan.mockResolvedValue({
      valid: true, errors: [], warnings: [],
      preview: { riskLevel: 'low', requiresConfirmation: false },
    });
    mockExecutePlan.mockResolvedValue({
      ok: true, plan: { id: 'p' }, apply: { plan_id: 'p', type: 'track_revise', applied_steps: 0, total_steps: 0 }, changes: {},
    });

    await reviseTrackWorkflow({
      trackId: 't1', direction: 'x',
      checkpointName: 'pre-revise',
      skipCheckpoint: true,
      source: 'mcp',
    });

    expect(mockExecutePlan).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        checkpointName: 'pre-revise',
        skipCheckpoint: true,
        source: 'mcp',
      }),
    );
  });

  it('returns apply_failed with rollback details when execute fails', async () => {
    mockValidatePlan.mockResolvedValue({
      valid: true, errors: [], warnings: [],
      preview: { riskLevel: 'low', requiresConfirmation: false },
    });
    mockExecutePlan.mockResolvedValue({
      ok: false,
      plan: { id: 'p1' },
      error: 'midi gen failed',
      failed_step_id: 'p1.0.dsl_generate_midi',
      rolled_back_to: 'pre-apply-p1',
      compensated_steps: [],
      apply: { plan_id: 'p1', type: 'track_revise', applied_steps: 0, total_steps: 1 },
    });

    const result = await reviseTrackWorkflow({ trackId: 't1', direction: 'x' });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('apply_failed');
    expect(result.failedStepId).toBe('p1.0.dsl_generate_midi');
    expect(result.rolledBackTo).toBe('pre-apply-p1');
  });
});

describe('reviseTrackWorkflow — agent-trace recorder integration (Phase 5D)', () => {
  let tmpDir: string;
  let setTraceDirOverride: (dir: string | null) => void;
  let readTraceEvents: (runId: string) => Array<{ type: string; payload: Record<string, unknown> }>;

  beforeAll(async () => {
    const realFs = await import('fs');
    const realOs = await import('os');
    const realPath = await import('path');
    tmpDir = realFs.mkdtempSync(realPath.join(realOs.tmpdir(), 'sas-trace-revtrack-'));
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

  function readAllLines(): Array<{ type: string; runId: string; payload: Record<string, unknown> }> {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fs = require('fs') as typeof import('fs');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const p = require('path') as typeof import('path');
    const file = p.join(tmpDir, `trace-${new Date().toISOString().slice(0, 10)}.jsonl`);
    if (!fs.existsSync(file)) return [];
    return fs
      .readFileSync(file, 'utf-8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { type: string; runId: string; payload: Record<string, unknown> });
  }

  it('plan-only emits run_started + plan_built + run_ended', async () => {
    const result = await reviseTrackWorkflow({
      trackId: 't-trace-bass',
      direction: 'darker',
      planOnly: true,
    });
    expect(result.ok).toBe(true);

    const lines = readAllLines();
    const startEv = [...lines].reverse().find(
      (l) =>
        l.type === 'run_started' &&
        (l.payload as { tool?: string }).tool === 'revise_track' &&
        (l.payload as { context?: { trackId?: string } }).context?.trackId === 't-trace-bass',
    );
    expect(startEv).toBeDefined();
    if (!startEv) return;
    const events = readTraceEvents(startEv.runId);
    expect(events.map((e) => e.type)).toEqual(['run_started', 'plan_built', 'run_ended']);
  });

  it('input-validation failures (missing trackId) do NOT trace', async () => {
    const before = readAllLines().length;
    const result = await reviseTrackWorkflow({ trackId: '', direction: 'x' });
    expect(result.ok).toBe(false);
    const after = readAllLines().length;
    // No new events.
    expect(after).toBe(before);
  });
});

describe('revise_track ToolDefinition', () => {
  it('emits planOnly envelope with the plan in changes', async () => {
    mockRequireProjectAsync.mockResolvedValue({
      ok: true,
      project: { id: 'p1', name: 'P', activeSceneId: 's1' },
    });

    const result = await revise_track.handler({
      trackId: 't1',
      direction: 'darker',
      planOnly: true,
    });

    expect(result.success).toBe(true);
    const c = result.changes as { mode: string; plan: { type: string } };
    expect(c.mode).toBe('plan_only');
    expect(c.plan.type).toBe('track_revise');
  });

  it('returns missing_input error when trackId is omitted', async () => {
    mockRequireProjectAsync.mockResolvedValue({
      ok: true, project: { id: 'p1', name: 'P', activeSceneId: 's1' },
    });

    const result = await revise_track.handler({ direction: 'darker' });

    expect(result.success).toBe(false);
    expect(result.error).toBe('missing_input');
  });

  it('coerces lock=["rhythm","register","bogus"] to ["rhythm","register"]', async () => {
    mockRequireProjectAsync.mockResolvedValue({
      ok: true, project: { id: 'p1', name: 'P', activeSceneId: 's1' },
    });

    const result = await revise_track.handler({
      trackId: 't1',
      direction: 'x',
      lock: ['rhythm', 'register', 'bogus', 42],
      planOnly: true,
    });

    expect(result.success).toBe(true);
    const c = result.changes as { plan: { steps: Array<{ inputs: { description: string } }> } };
    const desc = c.plan.steps[0].inputs.description;
    expect(desc).toContain('rhythm');
    expect(desc).toContain('register');
    expect(desc).not.toContain('bogus');
  });

  it('passes through requireProjectAsync errors', async () => {
    mockRequireProjectAsync.mockResolvedValue({
      ok: false,
      errorResult: {
        success: false, action: 'revise_track',
        message: 'No project bound', error: 'no_project_bound',
      },
    });

    const result = await revise_track.handler({ trackId: 't1', direction: 'x' });

    expect(result.success).toBe(false);
    expect(result.error).toBe('no_project_bound');
  });
});

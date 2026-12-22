/**
 * Unit tests for plan-validator.
 *
 * Mocks gatherCurrentState + ToolRegistry. Covers:
 *   - schema-level errors (missing fields, wrong version)
 *   - step-level errors (duplicate ids, unknown types, forward refs)
 *   - precondition checks (project_bound, scene_active, scene_id, track_ids)
 *   - risk preview (low/medium/high) + requiresConfirmation
 *   - capacity warnings (>12 tracks)
 */

const mockGatherCurrentState = jest.fn<any>();
const mockHas = jest.fn<any>();
// `get(name)` returns the ToolDefinition or undefined. Tests that need an
// outputSchema-aware check stub a real return value; default returns undefined
// (validator falls back to lenient runtime-only behavior).
const mockGet = jest.fn<any>();

jest.mock('../prerequisite-graph', () => ({
  gatherCurrentState: (...args: unknown[]) => mockGatherCurrentState(...args),
}));

jest.mock('../tool-registry', () => ({
  ToolRegistry: {
    getInstance: () => ({
      has: (name: string) => mockHas(name),
      get: (name: string) => mockGet(name),
    }),
  },
}));

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { validatePlan } from '../plan-validator';
import { buildSceneCreatePlan, buildTrackRevisePlan } from '../plan-builder';
import type { Plan } from '../../../shared/types/agent-plan';

const KNOWN_TOOLS = new Set([
  'scene_create',
  'dsl_track_create',
  'dsl_generate_midi',
  'dsl_track_delete',
  'scene_delete',
  'create_transition_scene',
  'set_scene_fx',
]);

beforeEach(() => {
  jest.clearAllMocks();
  mockHas.mockImplementation((name: string) => KNOWN_TOOLS.has(name));
  mockGatherCurrentState.mockResolvedValue({
    boundProject: { id: 'p1', name: 'Test', activeSceneId: 's1' },
    scenes: [{ id: 's1', name: 'Verse' }],
    tracks: [{ id: 't1', name: 'Bass' }],
    engineReachable: true,
  });
});

describe('validatePlan — schema checks', () => {
  it('reports missing intent', async () => {
    const plan = makePlan({ intent: '' });
    const r = await validatePlan(plan);
    expect(r.valid).toBe(false);
    expect(r.errors.find((e) => e.code === 'missing_field')).toBeDefined();
  });

  it('reports unsupported plan_schema_version', async () => {
    const plan = makePlan({ schemaVersion: 99 as 1 });
    const r = await validatePlan(plan);
    expect(r.valid).toBe(false);
    expect(r.errors.some((e) => e.code === 'unsupported_schema_version')).toBe(true);
  });

  it('reports empty steps array', async () => {
    const plan = makePlan({ steps: [] });
    const r = await validatePlan(plan);
    expect(r.valid).toBe(false);
    expect(r.errors.some((e) => e.code === 'empty_steps')).toBe(true);
  });

  it('passes a valid plan from the builder', async () => {
    const plan = buildSceneCreatePlan(
      { intent: 'beat', roles: ['bass'] },
      { createdBy: 'cli' }
    );
    const r = await validatePlan(plan);
    expect(r.valid).toBe(true);
    expect(r.errors).toHaveLength(0);
  });
});

describe('validatePlan — step-level checks', () => {
  it('detects duplicate step ids', async () => {
    const plan = buildSceneCreatePlan(
      { intent: 'beat', roles: ['bass'] },
      { createdBy: 'cli' }
    );
    plan.steps[1].id = plan.steps[0].id;
    const r = await validatePlan(plan);
    expect(r.errors.some((e) => e.code === 'duplicate_step_id')).toBe(true);
  });

  it('flags unknown step types as errors with a tool_search suggestedFix', async () => {
    const plan = buildSceneCreatePlan(
      { intent: 'beat', roles: ['bass'] },
      { createdBy: 'cli' }
    );
    plan.steps[0].type = 'totally_made_up';
    const r = await validatePlan(plan);
    const err = r.errors.find((e) => e.code === 'unknown_step_type');
    expect(err).toBeDefined();
    expect(err!.suggestedFix?.tool).toBe('tool_search');
  });

  it('accepts synthetic step types (scene_revise, mix_balance, audio_preview)', async () => {
    const plan = makePlan({
      steps: [
        {
          id: 'p1.0.scene_revise',
          type: 'scene_revise',
          inputs: { sceneId: 's1', direction: 'darker', scope: 'all' },
          status: 'pending',
        },
      ],
      preconditions: { project_bound: true, scene_active: true },
    });
    const r = await validatePlan(plan);
    expect(r.valid).toBe(true);
  });

  it('detects unresolved output references', async () => {
    const plan = makePlan({
      steps: [
        {
          id: 'p1.0.dsl_track_create',
          type: 'dsl_track_create',
          inputs: {
            sceneId: '${steps.does_not_exist.outputs.sceneId}',
            name: 'X',
            role: 'bass',
          },
          status: 'pending',
        },
      ],
      preconditions: { project_bound: true },
    });
    const r = await validatePlan(plan);
    expect(r.errors.some((e) => e.code === 'unresolved_reference')).toBe(true);
  });

  it('detects forward references (step refs a later step)', async () => {
    const plan = makePlan({
      steps: [
        {
          id: 'p1.0.dsl_track_create',
          type: 'dsl_track_create',
          inputs: { sceneId: '${steps.p1.1.scene_create.outputs.sceneId}', name: 'X', role: 'bass' },
          status: 'pending',
        },
        {
          id: 'p1.1.scene_create',
          type: 'scene_create',
          inputs: { name: 'V' },
          status: 'pending',
        },
      ],
      preconditions: { project_bound: true },
    });
    const r = await validatePlan(plan);
    expect(r.errors.some((e) => e.code === 'forward_reference')).toBe(true);
  });

  it('flags unknown_output_key when the referenced tool declares an outputSchema and the key is not in it', async () => {
    // Stub scene_create's outputSchema with the real shape — sceneId is
    // declared, sceneID (capital D) is not. The forward-reference is fine;
    // only the output key is wrong.
    mockGet.mockImplementation((name: string) =>
      name === 'scene_create'
        ? {
            outputSchema: {
              type: 'object',
              properties: {
                sceneId: { type: 'string' },
                dbSceneId: { type: 'string' },
                name: { type: 'string' },
                barLength: { type: 'number' },
                created: { type: 'boolean' },
              },
              required: ['sceneId', 'dbSceneId', 'name', 'barLength', 'created'],
            },
          }
        : undefined
    );
    const plan = makePlan({
      steps: [
        {
          id: 'p1.0.scene_create',
          type: 'scene_create',
          inputs: { name: 'V' },
          status: 'pending',
        },
        {
          id: 'p1.1.dsl_track_create',
          type: 'dsl_track_create',
          // typo: 'sceneID' is not in scene_create's outputSchema.
          inputs: { sceneId: '${steps.p1.0.scene_create.outputs.sceneID}', name: 'X', role: 'bass' },
          status: 'pending',
        },
      ],
      preconditions: { project_bound: true },
    });
    const r = await validatePlan(plan);
    const err = r.errors.find((e) => e.code === 'unknown_output_key');
    expect(err).toBeDefined();
    expect(err!.message).toContain('sceneID');
    expect(err!.message).toContain('sceneId');
    expect(err!.suggestedFix).toEqual({ tool: 'tool_search', args: { query: 'scene_create' } });
  });

  it('does NOT flag unknown_output_key when the referenced tool has no outputSchema', async () => {
    mockGet.mockImplementation(() => undefined); // no schema → lenient
    const plan = makePlan({
      steps: [
        {
          id: 'p1.0.scene_create',
          type: 'scene_create',
          inputs: { name: 'V' },
          status: 'pending',
        },
        {
          id: 'p1.1.dsl_track_create',
          type: 'dsl_track_create',
          inputs: { sceneId: '${steps.p1.0.scene_create.outputs.anything}', name: 'X', role: 'bass' },
          status: 'pending',
        },
      ],
      preconditions: { project_bound: true },
    });
    const r = await validatePlan(plan);
    expect(r.errors.some((e) => e.code === 'unknown_output_key')).toBe(false);
  });
});

describe('validatePlan — preconditions', () => {
  it('errors when project_bound required but no project', async () => {
    mockGatherCurrentState.mockResolvedValue({
      boundProject: null,
      scenes: null,
      tracks: null,
      engineReachable: true,
    });
    const plan = buildSceneCreatePlan(
      { intent: 'beat', roles: ['bass'] },
      { createdBy: 'cli' }
    );
    const r = await validatePlan(plan);
    expect(r.valid).toBe(false);
    const err = r.errors.find((e) => e.code === 'missing_precondition');
    expect(err).toBeDefined();
    expect(err!.suggestedFix?.tool).toBe('create_project');
  });

  it('errors when scene_active required but inactive', async () => {
    mockGatherCurrentState.mockResolvedValue({
      boundProject: { id: 'p1', name: 'T', activeSceneId: null },
      scenes: [],
      tracks: [],
      engineReachable: true,
    });
    const plan = buildTrackRevisePlan(
      { intent: 'darker', trackId: 't1', direction: 'darker' },
      { createdBy: 'cli' }
    );
    const r = await validatePlan(plan);
    expect(r.errors.some((e) => e.code === 'missing_precondition')).toBe(true);
  });

  it('errors when track_ids precondition references a missing track', async () => {
    mockGatherCurrentState.mockResolvedValue({
      boundProject: { id: 'p1', name: 'T', activeSceneId: 's1' },
      scenes: [{ id: 's1', name: 'V' }],
      tracks: [],
      engineReachable: true,
    });
    const plan = buildTrackRevisePlan(
      { intent: 'darker', trackId: 'ghost', direction: 'darker' },
      { createdBy: 'cli' }
    );
    const r = await validatePlan(plan);
    expect(r.errors.some((e) => e.code === 'track_not_found')).toBe(true);
  });

  it('passes when state matches preconditions', async () => {
    const plan = buildTrackRevisePlan(
      { intent: 'darker', trackId: 't1', direction: 'darker' },
      { createdBy: 'cli' }
    );
    const r = await validatePlan(plan);
    expect(r.valid).toBe(true);
  });
});

describe('validatePlan — preview + risk', () => {
  it('reports low risk for read-only preview plans', async () => {
    const plan = makePlan({
      steps: [
        {
          id: 'p1.0.audio_preview',
          type: 'audio_preview',
          inputs: { sceneId: 's1' },
          status: 'pending',
        },
      ],
      preconditions: { project_bound: true },
    });
    const r = await validatePlan(plan);
    expect(r.preview.riskLevel).toBe('low');
    expect(r.preview.requiresConfirmation).toBe(false);
  });

  it('reports medium risk for create-many', async () => {
    const plan = buildSceneCreatePlan(
      { intent: 'big', roles: ['kicks', 'snares', 'hats', 'bass', 'keys', 'pads', 'lead'] },
      { createdBy: 'cli' }
    );
    const r = await validatePlan(plan);
    expect(['medium', 'high']).toContain(r.preview.riskLevel);
    expect(r.preview.wouldCreate?.tracks).toBeGreaterThanOrEqual(7);
  });

  it('reports high risk when plan deletes anything', async () => {
    const plan = makePlan({
      steps: [
        {
          id: 'p1.0.scene_delete',
          type: 'scene_delete',
          inputs: { sceneId: 's1' },
          status: 'pending',
        },
      ],
      preconditions: { project_bound: true },
    });
    const r = await validatePlan(plan);
    expect(r.preview.riskLevel).toBe('high');
    expect(r.preview.requiresConfirmation).toBe(true);
    expect(r.preview.wouldDelete?.scenes).toContain('s1');
  });

  it('warns about >12 track creates', async () => {
    const roles = Array.from({ length: 13 }, (_, i) => `role-${i}`);
    const plan = buildSceneCreatePlan({ intent: 'huge', roles }, { createdBy: 'cli' });
    const r = await validatePlan(plan);
    expect(r.warnings.some((w) => w.code === 'high_track_count')).toBe(true);
  });
});

// Helpers ---------------------------------------------------------------

function makePlan(over: {
  intent?: string;
  schemaVersion?: 1;
  steps?: Plan['steps'];
  preconditions?: Plan['preconditions'];
}): Plan {
  return {
    id: 'p1',
    intent: over.intent ?? 'do something',
    type: 'scene_create',
    preconditions: over.preconditions ?? { project_bound: true },
    steps:
      over.steps ?? [
        {
          id: 'p1.0.scene_create',
          type: 'scene_create',
          inputs: { name: 'V' },
          status: 'pending',
        },
      ],
    rollback: { strategy: 'checkpoint_undo' },
    metadata: {
      created_at: new Date().toISOString(),
      created_by: 'cli',
      plan_schema_version: over.schemaVersion ?? 1,
    },
  };
}

// Legacy malformed steps must still fail before any state gather.
it('does not gather project state before rejecting a malformed legacy step', async () => {
  const plan = buildSceneCreatePlan({ intent: 'scene' }, { createdBy: 'cli' });
  plan.steps = [null as never];
  await expect(validatePlan(plan)).rejects.toThrow();
  expect(mockGatherCurrentState).not.toHaveBeenCalled();
});

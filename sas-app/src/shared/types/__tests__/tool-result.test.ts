/**
 * Type-level + structural tests for the tool-result envelope types.
 *
 * The intent is dual: (a) catch accidental field-renames at compile time,
 * (b) document the contract that `OperationResult.remediation` /
 * `nextSteps` are intended to be stable identifiers across the
 * boundary between the app and the `sas` command.
 */

import type {
  NextStep,
  Remediation,
  RemediationCategory,
} from '../tool-result';
import type { OperationResult } from '../tool-registry.types';

describe('NextStep', () => {
  it('accepts a structured mcp form with primary priority', () => {
    const step: NextStep = {
      description: 'Compose tracks',
      cli: 'sas run compose_scene -p sceneId=abc',
      mcp: { tool: 'compose_scene', args: { sceneId: 'abc' } },
      priority: 'primary',
    };
    expect(step.mcp?.tool).toBe('compose_scene');
  });

  it('omits mcp and priority when not relevant', () => {
    const step: NextStep = {
      description: 'Stop',
      cli: 'sas run dsl_stop',
    };
    expect(step.cli).toBe('sas run dsl_stop');
  });
});

describe('Remediation', () => {
  it('always carries a category', () => {
    const r: Remediation = {
      reason: 'No project bound',
      fix: 'Create one',
      category: 'no_project_bound',
    };
    expect(r.category).toBe('no_project_bound');
  });

  it('tolerates the full RemediationCategory enumeration', () => {
    // Compile-time exhaustiveness: any new category needs a real value here.
    const categories: RemediationCategory[] = [
      'no_project_bound',
      'no_active_scene',
      'scene_not_found',
      'track_not_found',
      'engine_unreachable',
      'validation_failed',
      'transition_render_in_progress',
      'sample_not_found',
      'fs_path_invalid',
      'unsupported_value',
      'unknown',
    ];
    expect(categories).toHaveLength(11);
  });
});

describe('OperationResult envelope', () => {
  it('admits remediation on a failure', () => {
    const op: OperationResult = {
      success: false,
      action: 'scene_create',
      message: 'Failed',
      error: 'No project',
      remediation: {
        reason: 'No project bound',
        fix: 'Create one',
        category: 'no_project_bound',
      },
    };
    expect(op.remediation?.category).toBe('no_project_bound');
  });

  it('admits nextSteps on a success', () => {
    const op: OperationResult = {
      success: true,
      action: 'scene_create',
      message: 'OK',
      changes: { sceneId: 'abc' },
      nextSteps: [
        {
          description: 'Compose',
          cli: 'sas run compose_scene -p sceneId=abc',
        },
      ],
    };
    expect(op.nextSteps).toHaveLength(1);
  });

  it('still permits the deprecated suggestion field', () => {
    const op: OperationResult = {
      success: false,
      action: 'x',
      message: 'fail',
      suggestion: 'old-style hint',
    };
    expect(op.suggestion).toBe('old-style hint');
  });
});

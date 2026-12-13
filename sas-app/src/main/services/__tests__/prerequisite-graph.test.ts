/**
 * Unit tests for prerequisite-graph.
 *
 * Two layers:
 *   - `materializeStep(id, state)` for each `PrereqId` in both states
 *     (satisfied / missing) and that the rendered fields are stable.
 *   - `getPrerequisiteChain(toolName, state)` against the generated map
 *     for one well-known tool (`dsl_play`).
 */

import {
  getPrerequisiteChain,
  materializeStep,
  PREREQ_ORDER,
  statusBadge,
  type CurrentState,
} from '../prerequisite-graph';
import { TOOL_PREREQUISITES } from '../prerequisite-graph.generated';

function makeState(over: Partial<CurrentState> = {}): CurrentState {
  return {
    boundProject: null,
    scenes: null,
    tracks: null,
    engineReachable: true,
    ...over,
  };
}

describe('materializeStep — project_bound', () => {
  it('satisfied when a project is bound', () => {
    const step = materializeStep(
      'project_bound',
      makeState({
        boundProject: { id: 'p1', name: 'My Set', activeSceneId: 's1' },
      })
    );
    expect(step.status).toBe('satisfied');
    expect(step.observed).toBe('My Set');
    expect(step.mcp.tool).toBe('project_get_status');
  });

  it('missing when no project is bound', () => {
    const step = materializeStep('project_bound', makeState());
    expect(step.status).toBe('missing');
    expect(step.cli).toContain('create_project');
    expect(step.mcp.tool).toBe('create_project');
  });
});

describe('materializeStep — scene_active', () => {
  it('missing when no project is bound', () => {
    const step = materializeStep('scene_active', makeState());
    expect(step.status).toBe('missing');
    expect(step.cli).toContain('scene create');
  });

  it('missing when project has no active scene', () => {
    const step = materializeStep(
      'scene_active',
      makeState({
        boundProject: { id: 'p1', name: 'P', activeSceneId: null },
      })
    );
    expect(step.status).toBe('missing');
  });

  it('satisfied when active scene is set', () => {
    const step = materializeStep(
      'scene_active',
      makeState({
        boundProject: { id: 'p1', name: 'P', activeSceneId: 'scene-1' },
        scenes: [{ id: 'scene-1', name: 'Verse' }],
      })
    );
    expect(step.status).toBe('satisfied');
    expect(step.observed).toBe('Verse');
  });
});

describe('materializeStep — scene_exists', () => {
  it('missing when no scenes (no selector)', () => {
    const step = materializeStep('scene_exists', makeState({ scenes: [] }));
    expect(step.status).toBe('missing');
    expect(step.cli).toContain('scene create');
  });

  it('satisfied when at least one scene exists (no selector)', () => {
    const step = materializeStep(
      'scene_exists',
      makeState({ scenes: [{ id: 's1', name: 'Verse' }] })
    );
    expect(step.status).toBe('satisfied');
  });

  it('satisfied when selector resolves to an existing scene', () => {
    const step = materializeStep(
      'scene_exists',
      makeState({
        scenes: [{ id: 's1', name: 'Verse' }],
        selectedSceneId: 'Verse',
      })
    );
    expect(step.status).toBe('satisfied');
  });

  it("missing when selector doesn't match", () => {
    const step = materializeStep(
      'scene_exists',
      makeState({
        scenes: [{ id: 's1', name: 'Verse' }],
        selectedSceneId: 'Chorus',
      })
    );
    expect(step.status).toBe('missing');
    expect(step.observed).toContain("'Chorus'");
  });
});

describe('materializeStep — track_exists', () => {
  it('missing when no tracks', () => {
    const step = materializeStep('track_exists', makeState({ tracks: [] }));
    expect(step.status).toBe('missing');
    expect(step.cli).toContain('dsl_track_create');
  });

  it('satisfied when tracks exist (no selector)', () => {
    const step = materializeStep(
      'track_exists',
      makeState({ tracks: [{ id: 't1', name: 'Bass' }] })
    );
    expect(step.status).toBe('satisfied');
  });

  it('missing when selector does not resolve', () => {
    const step = materializeStep(
      'track_exists',
      makeState({
        tracks: [{ id: 't1', name: 'Bass' }],
        selectedTrackId: 'Drums',
      })
    );
    expect(step.status).toBe('missing');
  });
});

describe('materializeStep — track_role', () => {
  it('satisfied when a track has the requested role', () => {
    const step = materializeStep(
      'track_role',
      makeState({
        tracks: [{ id: 't1', name: 'Bass', role: 'bass' }],
        requiredRole: 'bass',
      })
    );
    expect(step.status).toBe('satisfied');
  });

  it('missing when no track has the requested role', () => {
    const step = materializeStep(
      'track_role',
      makeState({
        tracks: [{ id: 't1', name: 'Drums', role: 'kicks' }],
        requiredRole: 'bass',
      })
    );
    expect(step.status).toBe('missing');
    expect(step.cli).toContain('role=bass');
  });
});

describe('materializeStep — engine_running', () => {
  it('satisfied when reachable', () => {
    const step = materializeStep('engine_running', makeState({ engineReachable: true }));
    expect(step.status).toBe('satisfied');
  });

  it('missing when not reachable', () => {
    const step = materializeStep('engine_running', makeState({ engineReachable: false }));
    expect(step.status).toBe('missing');
  });
});

describe('getPrerequisiteChain', () => {
  it('returns undefined for tools with no declared prereqs', () => {
    expect(getPrerequisiteChain('does_not_exist', makeState())).toBeUndefined();
  });

  it('returns the dsl_play chain in canonical order', () => {
    const chain = getPrerequisiteChain('dsl_play', makeState());
    expect(chain).toBeDefined();
    if (!chain) return;
    const ids = chain.map((s) => s.id);
    // transition_not_rendering joined the chain when dsl_play gained the
    // stop-the-world gate (2026-08-13 sweep P0 fix).
    expect(ids).toEqual([
      'project_bound',
      'scene_active',
      'transition_not_rendering',
      'track_exists',
    ]);
  });

  it('paints satisfied steps too — entire chain returned', () => {
    const chain = getPrerequisiteChain(
      'dsl_play',
      makeState({
        boundProject: { id: 'p1', name: 'P', activeSceneId: 's1' },
        scenes: [{ id: 's1', name: 'Verse' }],
        tracks: [{ id: 't1', name: 'Bass' }],
        engineReachable: true,
        transitionRenderInProgress: false,
      })
    );
    expect(chain).toBeDefined();
    if (!chain) return;
    expect(chain.every((s) => s.status === 'satisfied')).toBe(true);
  });
});

describe('PREREQ_ORDER + statusBadge', () => {
  it('starts with engine_running and ends with sample_in_lib', () => {
    expect(PREREQ_ORDER[0]).toBe('engine_running');
    expect(PREREQ_ORDER[PREREQ_ORDER.length - 1]).toBe('sample_in_lib');
  });

  it('provides a stable badge for every status', () => {
    expect(statusBadge('satisfied')).toBe('✓');
    expect(statusBadge('missing')).toBe('✗');
    expect(statusBadge('optional')).toBe('○');
  });
});

describe('TOOL_PREREQUISITES generated map', () => {
  it('declares known tools', () => {
    expect(TOOL_PREREQUISITES['dsl_play']).toBeDefined();
    expect(TOOL_PREREQUISITES['scene_create']).toBeDefined();
    expect(TOOL_PREREQUISITES['dsl_generate_midi']).toBeDefined();
  });

  it('emits prereqs in canonical order', () => {
    for (const [tool, prereqs] of Object.entries(TOOL_PREREQUISITES)) {
      const indices = prereqs.map((p) => PREREQ_ORDER.indexOf(p));
      const sorted = [...indices].sort((a, b) => a - b);
      expect(indices).toEqual(sorted);
      expect(indices.every((i) => i >= 0)).toBe(true);
      // Sanity: tool names should not be empty.
      expect(tool).not.toBe('');
    }
  });
});

/**
 * Tests for next-steps + remediation engine.
 *
 * Verifies that for each registered tool the canonical NextStep[] uses real
 * IDs from the result `changes` (not placeholders), and that `mkRemediation`
 * produces the expected canonical taxonomy text.
 */

import {
  suggestNextStepsFor,
  mkRemediation,
  remediationToSuggestion,
} from '../next-steps-engine';
import type { RemediationCategory } from '../../../shared/types/tool-result';

describe('suggestNextStepsFor', () => {
  describe('project_get_status', () => {
    it('suggests create_project when not bound', () => {
      const ns = suggestNextStepsFor('project_get_status', { bound: false }, {});
      expect(ns).toBeDefined();
      expect(ns![0].mcp?.tool).toBe('create_project');
      expect(ns![0].priority).toBe('primary');
    });

    it('suggests scene_create when bound but no scenes', () => {
      const ns = suggestNextStepsFor(
        'project_get_status',
        { bound: true, projectId: 'p1', scenes: [] },
        {}
      );
      expect(ns![0].mcp?.tool).toBe('scene_create');
      expect(ns![0].cli).toContain('sas scene create');
    });

    it('suggests scene_activate with first scene id when none active', () => {
      const ns = suggestNextStepsFor(
        'project_get_status',
        {
          bound: true,
          projectId: 'p1',
          activeSceneId: null,
          scenes: [
            { id: 'scene-abc', name: 'Verse' },
            { id: 'scene-def', name: 'Chorus' },
          ],
        },
        {}
      );
      expect(ns![0].mcp?.tool).toBe('scene_activate');
      expect(ns![0].mcp?.args.sceneId).toBe('scene-abc');
      expect(ns![0].cli).toContain('scene-abc');
      expect(ns![0].description).toContain('Verse');
    });

    it('suggests scene_get_tracks for the active scene when one is active', () => {
      const ns = suggestNextStepsFor(
        'project_get_status',
        {
          bound: true,
          activeSceneId: 'scene-active',
          scenes: [{ id: 'scene-active', name: 'Verse' }],
        },
        {}
      );
      expect(ns![0].mcp?.tool).toBe('scene_get_tracks');
      expect(ns![0].mcp?.args.sceneId).toBe('scene-active');
    });
  });

  describe('scene_create', () => {
    it('offers scene_activate + add_instrument + compose_scene with the new sceneId', () => {
      const ns = suggestNextStepsFor(
        'scene_create',
        { sceneId: 'engine-scene-1', name: 'Verse', barLength: 4, created: true },
        { name: 'Verse' }
      );
      // scene_create gained `add_instrument` and made `scene_activate` the
      // primary action after async-job wrapping (Universal Async Endpoint).
      expect(ns).toHaveLength(3);

      const toolsByPriority = ns!.map((s) => ({ tool: s.mcp?.tool, priority: s.priority }));
      expect(toolsByPriority).toEqual(
        expect.arrayContaining([
          { tool: 'scene_activate', priority: 'primary' },
          { tool: 'add_instrument', priority: 'primary' },
          { tool: 'compose_scene', priority: 'secondary' },
        ]),
      );
      // Every step references the new sceneId.
      for (const step of ns!) {
        expect(step.mcp?.args.sceneId).toBe('engine-scene-1');
      }
    });

    it('falls back to dbSceneId when engine sceneId is absent', () => {
      const ns = suggestNextStepsFor('scene_create', { dbSceneId: 'db-uuid-x' }, {});
      // Every entry references the dbSceneId fallback.
      for (const step of ns!) {
        expect(step.mcp?.args.sceneId).toBe('db-uuid-x');
      }
    });

    it('returns undefined when no id is in facts', () => {
      const ns = suggestNextStepsFor('scene_create', {}, {});
      expect(ns).toBeUndefined();
    });
  });

  describe('scene_activate', () => {
    it('always primary-suggests dsl_play', () => {
      const ns = suggestNextStepsFor(
        'scene_activate',
        { activatedScene: 'Verse', activatedId: 'scene-1', mutedCount: 2 },
        {}
      );
      expect(ns![0].mcp?.tool).toBe('dsl_play');
      expect(ns![0].priority).toBe('primary');
    });
  });

  describe('scene_get_all', () => {
    it('suggests scene_create when no scenes exist', () => {
      const ns = suggestNextStepsFor('scene_get_all', { scenes: [] }, {});
      expect(ns![0].mcp?.tool).toBe('scene_create');
    });

    it('suggests activating the first scene when scenes exist', () => {
      const ns = suggestNextStepsFor(
        'scene_get_all',
        { scenes: [{ id: 'sa', name: 'Verse' }, { id: 'sb', name: 'Chorus' }] },
        {}
      );
      expect(ns![0].mcp?.tool).toBe('scene_activate');
      expect(ns![0].mcp?.args.sceneId).toBe('sa');
    });
  });

  describe('compose_scene', () => {
    it('substitutes the sceneId into scene_get_tracks (D-674: no render_to_performance step)', () => {
      const ns = suggestNextStepsFor(
        'compose_scene',
        { sceneId: 's-xyz', tracksCreated: 4 },
        {}
      );
      const tools = ns!.map((s) => s.mcp?.tool);
      expect(tools).toContain('dsl_play');
      expect(tools).not.toContain('render_to_performance');
      expect(tools).toContain('scene_get_tracks');
      const tracksStep = ns!.find((s) => s.mcp?.tool === 'scene_get_tracks');
      expect(tracksStep!.mcp?.args.sceneId).toBe('s-xyz');
    });
  });

  describe('dsl_track_create', () => {
    it('suggests dsl_generate_midi with the new trackId', () => {
      const ns = suggestNextStepsFor(
        'dsl_track_create',
        { trackId: 'track-42', sceneId: 's1' },
        {}
      );
      expect(ns![0].mcp?.tool).toBe('dsl_generate_midi');
      expect(ns![0].mcp?.args.trackId).toBe('track-42');
    });

    it('returns undefined when there is no trackId in facts', () => {
      const ns = suggestNextStepsFor('dsl_track_create', {}, {});
      expect(ns).toBeUndefined();
    });
  });

  describe('unregistered tools', () => {
    it('returns undefined', () => {
      const ns = suggestNextStepsFor('totally_made_up_tool', {}, {});
      expect(ns).toBeUndefined();
    });
  });
});

describe('mkRemediation', () => {
  it.each<RemediationCategory>([
    'ui_unavailable',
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
  ])('produces a non-empty reason and fix for category=%s', (category) => {
    const r = mkRemediation(category);
    expect(r.category).toBe(category);
    expect(r.reason.length).toBeGreaterThan(0);
    expect(r.fix.length).toBeGreaterThan(0);
  });

  it('includes a recoverable CLI command for no_project_bound', () => {
    const r = mkRemediation('no_project_bound');
    expect(r.cli).toMatch(/^sas /);
    expect(r.mcp?.tool).toBe('create_project');
  });

  it('includes a recoverable CLI command for no_active_scene', () => {
    const r = mkRemediation('no_active_scene');
    expect(r.cli).toMatch(/sas scene create/);
    expect(r.mcp?.tool).toBe('scene_create');
  });

  it('overrides allow injecting tool-specific context', () => {
    const r = mkRemediation('scene_not_found', {
      reason: "Scene 'Verse' was not found.",
      fix: 'Available: Chorus, Bridge.',
    });
    expect(r.reason).toBe("Scene 'Verse' was not found.");
    expect(r.fix).toBe('Available: Chorus, Bridge.');
    // base cli/mcp from canonical taxonomy preserved unless overridden
    expect(r.cli).toBe('sas scene list');
    expect(r.mcp?.tool).toBe('scene_get_all');
  });

  it('overrides can replace cli and mcp', () => {
    const r = mkRemediation('scene_not_found', {
      cli: 'sas custom command',
      mcp: { tool: 'custom_tool', args: { x: 1 } },
    });
    expect(r.cli).toBe('sas custom command');
    expect(r.mcp?.tool).toBe('custom_tool');
  });
});

describe('remediationToSuggestion', () => {
  it('appends Try line when cli is set', () => {
    const r = mkRemediation('no_project_bound');
    const s = remediationToSuggestion(r);
    expect(s).toContain(r.fix);
    expect(s).toContain('Try:');
    expect(s).toContain(r.cli!);
  });

  it('returns just the fix when cli is absent', () => {
    const r = mkRemediation('validation_failed');
    const s = remediationToSuggestion(r);
    expect(s).toBe(r.fix);
  });
});

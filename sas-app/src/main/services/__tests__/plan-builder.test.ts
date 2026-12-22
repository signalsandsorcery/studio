/**
 * Unit tests for plan-builder.
 *
 * Builders are pure — no mocks needed. Verifies:
 *   - PlanType-specific builders produce well-formed plans
 *   - step ids are deterministic (same plan id → same step ids)
 *   - output references chain forward via ${steps.<id>.outputs.<key>}
 *   - intent router maps free-text → correct PlanType
 */

import { describe, it, expect } from '@jest/globals';
import {
  buildSceneCreatePlan,
  buildTrackRevisePlan,
  buildSceneRevisePlan,
  buildTransitionCreatePlan,
  buildMixBalancePlan,
  buildRenderPreviewPlan,
  buildPlanFromIntent,
  type BuildPlanContext,
} from '../plan-builder';

const ctx: BuildPlanContext = { createdBy: 'cli', toolOrigin: 'test' };

describe('buildSceneCreatePlan', () => {
  it('produces a scene_create plan with default 3 roles', () => {
    const plan = buildSceneCreatePlan(
      { intent: 'make me a beat', vibe: 'lo-fi' },
      ctx
    );
    expect(plan.type).toBe('scene_create');
    expect(plan.intent).toBe('make me a beat');
    // 1 scene + (track + midi) × 3 roles
    expect(plan.steps).toHaveLength(7);
    expect(plan.steps[0].type).toBe('scene_create');
    expect(plan.steps[1].type).toBe('dsl_track_create');
    expect(plan.steps[2].type).toBe('dsl_generate_midi');
  });

  it('honors custom roles', () => {
    const plan = buildSceneCreatePlan(
      { intent: 'just a bassline', roles: ['bass'] },
      ctx
    );
    // 1 scene + 1 track + 1 midi
    expect(plan.steps).toHaveLength(3);
  });

  it('chains step outputs via placeholders', () => {
    const plan = buildSceneCreatePlan(
      { intent: 'beat', roles: ['bass'] },
      ctx
    );
    const trackStep = plan.steps[1];
    const midiStep = plan.steps[2];
    expect(JSON.stringify(trackStep.inputs)).toContain('scene_create.outputs.sceneId');
    expect(JSON.stringify(midiStep.inputs)).toContain(
      `${trackStep.id}.outputs.trackId`
    );
  });

  it('emits compensate hooks for create steps', () => {
    const plan = buildSceneCreatePlan(
      { intent: 'beat', roles: ['bass'] },
      ctx
    );
    expect(plan.steps[0].compensate?.tool).toBe('scene_delete');
    expect(plan.steps[1].compensate?.tool).toBe('dsl_track_delete');
  });

  it('uses checkpoint_undo as default rollback strategy', () => {
    const plan = buildSceneCreatePlan({ intent: 'x' }, ctx);
    expect(plan.rollback.strategy).toBe('checkpoint_undo');
  });

  it('records correct metadata', () => {
    const plan = buildSceneCreatePlan({ intent: 'x' }, ctx);
    expect(plan.metadata.created_by).toBe('cli');
    expect(plan.metadata.tool_origin).toBe('test');
    expect(plan.metadata.plan_schema_version).toBe(1);
    expect(plan.metadata.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('all step ids are unique', () => {
    const plan = buildSceneCreatePlan({ intent: 'x' }, ctx);
    const ids = plan.steps.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe('buildTrackRevisePlan', () => {
  it('emits a single dsl_generate_midi step with composed prompt', () => {
    const plan = buildTrackRevisePlan(
      {
        intent: 'darker bass',
        trackId: 't-1',
        direction: 'darker',
        priorMidiSummary: 'walking bass, A minor',
      },
      ctx
    );
    expect(plan.type).toBe('track_revise');
    expect(plan.steps).toHaveLength(1);
    const step = plan.steps[0];
    expect(step.type).toBe('dsl_generate_midi');
    expect(step.inputs.trackGuid).toBe('t-1');
    expect(String(step.inputs.description)).toContain('darker');
    expect(String(step.inputs.description)).toContain('walking bass');
  });

  it('embeds locks into the composed prompt', () => {
    const plan = buildTrackRevisePlan(
      {
        intent: 'less busy',
        trackId: 't-1',
        direction: 'less busy',
        lock: ['rhythm', 'key'],
      },
      ctx
    );
    expect(String(plan.steps[0].inputs.description)).toContain('rhythm, key');
  });

  it('declares track_ids precondition', () => {
    const plan = buildTrackRevisePlan(
      { intent: 'x', trackId: 'abc', direction: 'darker' },
      ctx
    );
    expect(plan.preconditions.track_ids).toEqual(['abc']);
  });
});

describe('buildSceneRevisePlan', () => {
  it('emits a synthetic scene_revise step with scope passed through', () => {
    const plan = buildSceneRevisePlan(
      { intent: 'darker', direction: 'darker', scope: 'harmony' },
      ctx
    );
    expect(plan.steps).toHaveLength(1);
    expect(plan.steps[0].type).toBe('scene_revise');
    expect(plan.steps[0].inputs.scope).toBe('harmony');
  });
});

describe('buildTransitionCreatePlan', () => {
  it('emits create_transition_scene with the inputs that tool takes, 4 bars by default', () => {
    const plan = buildTransitionCreatePlan(
      { intent: 'transition', fromSceneId: 'a', toSceneId: 'b' },
      ctx
    );
    expect(plan.steps[0].type).toBe('create_transition_scene');
    expect(plan.steps[0].inputs).toEqual({ fromScene: 'a', toScene: 'b', barLength: 4 });
  });
});

describe('buildMixBalancePlan', () => {
  it('emits mix_balance with style passed through', () => {
    const plan = buildMixBalancePlan(
      { intent: 'club mix', style: 'club' },
      ctx
    );
    expect(plan.steps[0].type).toBe('mix_balance');
    expect(plan.steps[0].inputs.style).toBe('club');
  });
});

describe('buildRenderPreviewPlan', () => {
  it('emits audio_preview', () => {
    const plan = buildRenderPreviewPlan(
      { intent: 'preview', sceneId: 'scene-1', refresh: true },
      ctx
    );
    expect(plan.steps[0].type).toBe('audio_preview');
    expect(plan.steps[0].inputs.sceneId).toBe('scene-1');
    expect(plan.steps[0].inputs.refresh).toBe(true);
  });
});

describe('buildPlanFromIntent', () => {
  it('routes "generate a bassline" to scene_create with role hint', () => {
    const r = buildPlanFromIntent('generate a bassline', ctx);
    expect(r.routing.type).toBe('scene_create');
    expect(r.routing.role_hint).toBe('bass');
    expect(r.plan.type).toBe('scene_create');
  });

  it('routes "make me a beat" to scene_create', () => {
    const r = buildPlanFromIntent('make me a chill lo-fi beat', ctx);
    expect(r.routing.type).toBe('scene_create');
  });

  it('routes "transition" intent to transition_create', () => {
    const r = buildPlanFromIntent('add a transition to drop', ctx);
    expect(r.routing.type).toBe('transition_create');
  });

  it('falls back to render_preview when nothing matches', () => {
    const r = buildPlanFromIntent('quack', ctx);
    expect(r.routing.type).toBe('render_preview');
  });

  it('preserves the matched keyword', () => {
    const r = buildPlanFromIntent('add some drums', ctx);
    expect(r.routing.matched_keyword).toMatch(/drum/i);
  });
});

describe('plan id determinism', () => {
  it('produces unique ids on successive builds', () => {
    const a = buildSceneCreatePlan({ intent: 'x' }, ctx);
    const b = buildSceneCreatePlan({ intent: 'x' }, ctx);
    expect(a.id).not.toBe(b.id);
  });

  it('step ids are stable within a single plan', () => {
    const plan = buildSceneCreatePlan({ intent: 'x' }, ctx);
    const allStartWithPlanId = plan.steps.every((s) =>
      s.id.startsWith(plan.id)
    );
    expect(allStartWithPlanId).toBe(true);
  });
});

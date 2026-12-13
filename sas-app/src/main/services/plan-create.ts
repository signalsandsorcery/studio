/** Pure plan artifact construction; no project, executor or runtime service access. */
import type { OperationResult } from '../../shared/types/tool-registry.types';
import type { Plan, PlanType } from '../../shared/types/agent-plan';
import {
  buildPlanFromIntent,
  buildSceneCreatePlan,
  buildSceneRevisePlan,
  buildTrackRevisePlan,
  buildTransitionCreatePlan,
  buildMixBalancePlan,
  buildRenderPreviewPlan,
} from './plan-builder';

export function createPlanArtifact(params: Record<string, unknown>): OperationResult {
    const ctx = { createdBy: 'cli' as const };

    // Free-text intent path
    if (typeof params.intent === 'string' && !params.type) {
      const r = buildPlanFromIntent(params.intent, ctx);
      return {
        success: true,
        action: 'sas_create_plan',
        message: `Planned "${params.intent}" as ${r.routing.type}`,
        changes: { plan: r.plan, routing: r.routing },
      };
    }

    const intent = (params.intent as string | undefined) ?? `Build ${params.type} plan`;
    const type = params.type as PlanType;

    let plan: Plan;
    switch (type) {
      case 'scene_create':
        plan = buildSceneCreatePlan(
          {
            intent,
            vibe: params.vibe as string | undefined,
            sceneName: params.sceneName as string | undefined,
            bars: params.bars as number | undefined,
            bpm: params.bpm as number | undefined,
            key: params.key as string | undefined,
            roles: params.roles as string[] | undefined,
          },
          ctx
        );
        break;
      case 'track_revise':
        if (!params.trackId || !params.direction) {
          return missingFields('sas_create_plan', ['trackId', 'direction']);
        }
        plan = buildTrackRevisePlan(
          {
            intent,
            trackId: params.trackId as string,
            direction: params.direction as string,
            lock: params.lock as ReadonlyArray<'key' | 'rhythm' | 'register'> | undefined,
          },
          ctx
        );
        break;
      case 'scene_revise':
        if (!params.direction) {
          return missingFields('sas_create_plan', ['direction']);
        }
        plan = buildSceneRevisePlan(
          {
            intent,
            sceneId: params.sceneId as string | undefined,
            direction: params.direction as string,
            scope: params.scope as 'all' | 'harmony' | 'rhythm' | undefined,
          },
          ctx
        );
        break;
      case 'transition_create':
        if (!params.fromSceneId || !params.toSceneId) {
          return missingFields('sas_create_plan', ['fromSceneId', 'toSceneId']);
        }
        plan = buildTransitionCreatePlan(
          {
            intent,
            fromSceneId: params.fromSceneId as string,
            toSceneId: params.toSceneId as string,
            bars: params.bars as number | undefined,
          },
          ctx
        );
        break;
      case 'mix_balance':
        plan = buildMixBalancePlan(
          {
            intent,
            sceneId: params.sceneId as string | undefined,
            style: params.style as string | undefined,
          },
          ctx
        );
        break;
      case 'render_preview':
        plan = buildRenderPreviewPlan(
          {
            intent,
            sceneId: params.sceneId as string | undefined,
            trackId: params.trackId as string | undefined,
            refresh: params.refresh as boolean | undefined,
          },
          ctx
        );
        break;
      default:
        return {
          success: false,
          action: 'sas_create_plan',
          message: `Unknown plan type: ${type}`,
          error: `Unknown plan type: ${type}`,
          suggestion: 'Pass one of: scene_create, scene_revise, track_revise, transition_create, mix_balance, render_preview. Or pass intent as free text.',
        };
    }

    return {
      success: true,
      action: 'sas_create_plan',
      message: `Created ${type} plan with ${plan.steps.length} step(s)`,
      changes: { plan },
    };
}

function missingFields(action: string, fields: string[]): OperationResult {
  return {
    success: false,
    action,
    message: `${action} requires ${fields.join(', ')}`,
    error: 'missing_required_fields',
    suggestion: `Pass: ${fields.map((f) => `${f}=...`).join(', ')}`,
  };
}

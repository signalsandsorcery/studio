/**
 * Anchor Mix tool — gain-stage the whole active scene against one reference
 * track.
 *
 * The agent surface over `anchor-mix-service`. Synchronous like
 * `sas_audition` (its sibling render-and-measure tool) rather than an async
 * job: one single-track bounce, seconds not minutes, and the whole point of
 * `dryRun` is to hand the plan straight back for confirmation.
 *
 * Deliberately NOT in `SOUND_EDIT_TOOL_ACTIONS`: volume is excluded from the
 * freeze hash by design (§4.2 slider invariant), so anchoring a frozen scene
 * must move faders WITHOUT unfreezing anything.
 */

import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import { makeDomainEvent } from '../../shared/types/domain-events';
import { findTrackBySelector, requireActiveSceneAsync } from './lib/prerequisites';
import {
  AnchorMixError,
  runAnchorMix,
  type AnchorMixPlan,
  type RunAnchorMixResult,
} from '../services/anchor-mix-service';

/** Sanity bounds on the target. Above 0 dBFS is clipping; below -24 is silly-quiet. */
export const TARGET_MIN_DB = -24;
export const TARGET_MAX_DB = 0;

function fmtDb(db: number): string {
  return `${db > 0 ? '+' : ''}${db.toFixed(1)} dB`;
}

/** The shared `changes` payload for both the dry run and the applied run. */
export function anchorMixPlanChanges(plan: AnchorMixPlan): Record<string, unknown> {
  return {
    scene: plan.sceneId,
    anchor: {
      track: plan.anchor.name,
      trackId: plan.anchor.engineTrackId,
      role: plan.anchor.role,
      measuredPeakDb: Number(plan.anchor.effectivePeakDb.toFixed(2)),
      faderDb: Number(plan.anchor.faderDb.toFixed(2)),
      busDb: Number(plan.anchor.busDb.toFixed(2)),
    },
    targetPeakDb: plan.targetPeakDb,
    deltaDb: Number(plan.deltaDb.toFixed(2)),
    requestedDeltaDb: Number(plan.requestedDeltaDb.toFixed(2)),
    clamped: plan.clamped
      ? {
          reason: plan.clamped.reason,
          achievedAnchorPeakDb: Number(plan.clamped.achievedAnchorPeakDb.toFixed(2)),
        }
      : null,
    tracks: plan.tracks.map((t) => ({
      track: t.name,
      trackId: t.engineTrackId,
      fromDb: Number(t.fromDb.toFixed(2)),
      toDb: Number(t.toDb.toFixed(2)),
    })),
    skipped: plan.skipped.map((s) => ({ track: s.name, reason: s.reason })),
    warnings: plan.warnings,
  };
}

/** Map a typed service failure onto an agent-legible envelope. */
export function anchorMixErrorResult(action: string, error: unknown): OperationResult {
  if (error instanceof AnchorMixError) {
    const suggestion: Record<string, string> = {
      no_project: 'Open or create a project first.',
      no_scene: 'Select a scene, then anchor it.',
      transition_unsupported:
        'Run anchor_mix on the source or target scene instead — transition levels are automation, not faders.',
      no_tracks: 'Add tracks to the scene before anchoring its mix.',
      anchor_not_found:
        'Pass track= with a track that exists in the active scene (dsl_list_tracks shows them).',
      anchor_ambiguous: 'Name the anchor track explicitly with track=.',
      anchor_silent:
        'Pick an anchor that actually makes sound — dsl_list_tracks then anchor_mix track="<name>".',
      render_failed:
        'The measurement bounce failed. Make sure playback is stopped and no other render is running, then retry.',
    };
    return {
      success: false,
      action,
      message: error.message,
      error: error.message,
      suggestion: suggestion[error.code],
      changes: error.details,
    };
  }
  const msg = error instanceof Error ? error.message : String(error);
  return { success: false, action, message: 'Anchor Mix failed', error: msg };
}

export function anchorMixSummary(result: RunAnchorMixResult, dryRun: boolean): string {
  const { plan, applied } = result;
  const head = `'${plan.anchor.name}' peaks at ${fmtDb(plan.anchor.effectivePeakDb)}; target ${fmtDb(plan.targetPeakDb)} ⇒ ${fmtDb(plan.deltaDb)} across the scene`;
  if (dryRun) return `${head} (dry run — nothing changed). ${plan.tracks.length} track${plan.tracks.length === 1 ? '' : 's'} would move.`;
  const ok = applied?.succeeded.length ?? 0;
  const bad = applied?.failed.length ?? 0;
  return bad === 0
    ? `${head}. Moved ${ok} track${ok === 1 ? '' : 's'}.`
    : `${head}. Moved ${ok} of ${ok + bad} tracks (${bad} failed).`;
}

export const anchor_mix: ToolDefinition = {
  name: 'anchor_mix',
  scope: 'scene',
  emits: ['track:volume-changed'],
  cli: {
    command: 'anchor mix',
    examples: [
      'sas run anchor_mix -p targetPeakDb=-8',
      'sas run anchor_mix -p targetPeakDb=-6 -p track=Kick',
      'sas run anchor_mix -p targetPeakDb=-8 -p dryRun=true',
    ],
  },
  description: `Gain-stage the whole active scene against one reference track. Measures the anchor track's true peak (a fader-neutral bounce, so the number is honest), works out the dB distance to your target, and applies that SAME delta to every track's volume fader — the anchor included. Relative balance between tracks is preserved exactly; only the mix's overall level moves. Bus faders are read (and folded into the measurement) but never moved.

WHEN TO USE: "anchor the mix to -8", "put the kick at -6 and bring everything with it", "the whole mix is too hot", gain-staging before an export or a mastering pass.
WHEN NOT TO USE: To change ONE track's level relative to the others, use dsl_track_volume. To move a whole panel's submix, use dsl_bus_volume. To gain the RENDERED file rather than the live faders, use scene_set_render_config.
INPUTS: targetPeakDb=-8 (required, ${TARGET_MIN_DB}..${TARGET_MAX_DB} dBFS), track="Kick" (optional selector — omit to auto-pick the kick, or the loudest kick when there are several), dryRun=true (optional — measure and return the plan without changing anything).
NOTE: measuring bounces one track offline, which stops playback for a few seconds. Faders parked at zero are left alone, and so are tracks whose fader is driven by an Animate fade. Transition scenes are refused (their levels are automation, not faders).
OUTPUTS: success → { changes: { anchor: { track, measuredPeakDb, faderDb, busDb }, targetPeakDb, deltaDb, clamped, tracks: [{ track, fromDb, toDb }], skipped, warnings } }. If the move would push the loudest track past the +6 dB fader ceiling the WHOLE delta is clamped (never per-track — that would break the balance) and \`clamped.achievedAnchorPeakDb\` reports where the anchor actually landed.`,
  inputSchema: {
    type: 'object',
    properties: {
      targetPeakDb: {
        type: 'number',
        description: `Target peak for the anchor track in dBFS, ${TARGET_MIN_DB}..${TARGET_MAX_DB}. Common gain-staging targets: -6, -8, -10.`,
      },
      track: {
        type: 'string',
        description:
          'Anchor track selector — name, role, or engine id. Omit to auto-pick the kick (the loudest one when the scene has several).',
      },
      dryRun: {
        type: 'boolean',
        description:
          'Measure and return the plan without moving any fader (default false). Use to confirm the delta with the user first.',
      },
    },
    required: ['targetPeakDb'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      targetPeakDb: { type: 'number' },
      deltaDb: { type: 'number' },
      anchor: { type: 'object' },
      tracks: { type: 'array' },
      skipped: { type: 'array' },
      warnings: { type: 'array' },
    },
    required: ['targetPeakDb', 'deltaDb', 'anchor', 'tracks'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'anchor_mix';

    const targetPeakDb = Number(params.targetPeakDb);
    if (!Number.isFinite(targetPeakDb) || targetPeakDb < TARGET_MIN_DB || targetPeakDb > TARGET_MAX_DB) {
      return {
        success: false,
        action,
        message: 'Invalid target peak',
        error: `targetPeakDb must be a number in [${TARGET_MIN_DB}, ${TARGET_MAX_DB}] dBFS — got ${String(params.targetPeakDb)}`,
        suggestion: 'Use a normal gain-staging target, e.g. targetPeakDb=-8.',
      };
    }

    const sceneGate = await requireActiveSceneAsync(action);
    if (!sceneGate.ok) return sceneGate.errorResult;

    // Resolve the optional anchor selector through the EntityResolver so
    // ambiguous phrasing ("the kick") yields a clarification envelope rather
    // than a first-match-wins guess.
    let anchorTrackId: string | undefined;
    if (typeof params.track === 'string' && params.track.trim() !== '') {
      const trackGate = await findTrackBySelector(params.track, action);
      if (!trackGate.ok) return trackGate.errorResult;
      anchorTrackId = trackGate.trackId;
    }

    const dryRun = params.dryRun === true;

    try {
      const result = await runAnchorMix({
        targetPeakDb,
        ...(anchorTrackId ? { anchorTrackId } : {}),
        dryRun,
      });
      const { plan, applied } = result;

      const events = dryRun
        ? []
        : (applied?.succeeded ?? []).map((s) =>
            makeDomainEvent('track:volume-changed', {
              trackId: s.engineTrackId,
              volume: s.volume,
            })
          );

      // Every track failing is a real failure; some failing is partial success.
      if (!dryRun && applied && applied.succeeded.length === 0 && applied.failed.length > 0) {
        return {
          success: false,
          action,
          message: 'Anchor Mix could not move any track',
          error: applied.failed.map((f) => `${f.name}: ${f.error}`).join('; '),
          changes: { ...anchorMixPlanChanges(plan), failed: applied.failed },
          suggestion:
            'Check the audio engine is reachable, then retry — or move tracks individually with dsl_track_volume.',
        };
      }

      return {
        success: true,
        action,
        message: anchorMixSummary(result, dryRun),
        changes: {
          ...anchorMixPlanChanges(plan),
          dryRun,
          ...(applied
            ? {
                moved: applied.succeeded.map((s) => s.name),
                failed: applied.failed.map((f) => ({ track: f.name, error: f.error })),
              }
            : {}),
        },
        events,
        ...(dryRun
          ? {
              nextSteps: [
                {
                  description: `Apply the ${fmtDb(plan.deltaDb)} move to the scene`,
                  cli: `sas run anchor_mix -p targetPeakDb=${plan.targetPeakDb} -p track=${JSON.stringify(plan.anchor.name)}`,
                  mcp: {
                    tool: 'anchor_mix',
                    args: { targetPeakDb: plan.targetPeakDb, track: plan.anchor.name },
                  },
                  priority: 'primary' as const,
                },
              ],
            }
          : {}),
      };
    } catch (error: unknown) {
      return anchorMixErrorResult(action, error);
    }
  },
};

export const anchorMixTools: ToolDefinition[] = [anchor_mix];

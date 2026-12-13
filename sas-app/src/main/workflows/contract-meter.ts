/**
 * Prompt-meter application for contract flows (Migration 078, P6).
 *
 * When generateContractFromPrompt returns an `effectiveTimeSignature` that
 * DIFFERS from the scene's current meter (the prompt text named a meter,
 * the meterAuthority gate allowed it, and the LLM extracted an allowlisted
 * value), the caller must apply it via setSceneTimeSignature BEFORE
 * persisting the chord progression — setSceneTimeSignature clears the
 * progression row when the meter changes, so persisting first would lose
 * the chords (the same ordering rule the bars reconcile follows).
 *
 * The compose flows (compose_contract / compose_scene) run this on a
 * freshly created, track-free scene, so the apply always succeeds there;
 * the `has_tracks` refusal branch is the defense for any caller that runs
 * a contract prompt against a LOCKED scene — the envelope names both
 * meters and the two escape hatches (delete tracks / create a new scene
 * with the meter).
 */

import type { Remediation } from '../../shared/types/tool-result';
import { mkRemediation } from '../services/next-steps-engine';
import { setSceneTimeSignature } from '../services/scene-service';

export interface ContractMeterOutcome {
  /** True when setSceneTimeSignature actually changed the scene's meter. */
  applied: boolean;
  /** The scene's meter after the attempt (requested on success, current otherwise). */
  timeSignature: string;
  /**
   * Present ONLY for the locked-scene conflict: a validation_failed
   * remediation naming both meters. The caller should refuse with it.
   */
  refusal?: Remediation;
  /** Non-refusal failure detail (warn-and-continue). */
  warning?: string;
}

/**
 * Apply a prompt-won meter to a scene, mirroring the bars-reconcile shape.
 * No-op success when the meter is absent or already matches.
 */
export function applyContractMeter(
  dbSceneId: string,
  requestedTimeSignature: string | undefined,
  currentTimeSignature: string,
): ContractMeterOutcome {
  if (!requestedTimeSignature || requestedTimeSignature === currentTimeSignature) {
    return { applied: false, timeSignature: currentTimeSignature };
  }

  const result = setSceneTimeSignature(dbSceneId, requestedTimeSignature);
  if (result.success) {
    return { applied: true, timeSignature: result.timeSignature ?? requestedTimeSignature };
  }

  if (result.reason === 'has_tracks') {
    return {
      applied: false,
      timeSignature: currentTimeSignature,
      refusal: mkRemediation('validation_failed', {
        reason:
          `The description asks for ${requestedTimeSignature}, but the scene is locked to ` +
          `${currentTimeSignature} — its time signature cannot change once it has tracks.`,
        fix:
          `Delete the scene's tracks first, or create a new scene in the requested meter ` +
          `(scene_create timeSignature="${requestedTimeSignature}").`,
      }),
    };
  }

  return {
    applied: false,
    timeSignature: currentTimeSignature,
    warning: `setSceneTimeSignature(${dbSceneId}, ${requestedTimeSignature}) failed: ${result.error ?? 'unknown'}`,
  };
}

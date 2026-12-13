/**
 * midi-readiness-check — shared step body for workflows that read MIDI.
 *
 * If any track in the scene lacks rows in `generation_versions`, the
 * downstream render / playback would produce silence (or fail). Surface
 * the in-flight JobManager job(s) so the agent can wait_for_job rather
 * than retrying blindly.
 *
 * Used by:
 *   - play_scene
 *
 * Returns the same shape a WorkflowEngine step's execute() does, so
 * callers can use it as `execute: (ctx) => checkMidiReadiness(ctx, 'resolve_scene', toolName)`.
 */

import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';
import { projectBindingService } from '../../music-engine/services/project-binding-service';
import { mkRemediation } from '../services/next-steps-engine';

export interface MidiReadinessStepInput {
  sceneId: string;
  /** Tool name surfaced in error messages — e.g. 'play_scene'. */
  toolName: string;
}

export interface MidiReadinessResult {
  success: boolean;
  data?: Record<string, unknown>;
  error?: string;
  remediation?: ReturnType<typeof mkRemediation>;
}

export async function checkSceneMidiReadiness(
  input: MidiReadinessStepInput,
): Promise<MidiReadinessResult> {
  const project = projectBindingService.getCurrentProject();
  if (!project || !input.sceneId) {
    // Earlier gates handle these; defensive pass-through.
    return { success: true };
  }

  // The scene's tracks and their MIDI were the retired music DB's (D-672).
  throw new LegacyDatabaseRetiredError(`midi readiness: ${input.sceneId} in ${project.id}`);
}

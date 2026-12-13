/**
 * Transition Scene Service (transition-as-scene, Migration 073)
 *
 * Creates a transition/bridge as a special KIND of scene (a loop_sections row
 * marked scene_type='transition'). The transition is generated via the normal
 * contract pipeline but with a RELAXED, target-anchored chord progression: it
 * takes the TARGET scene's key and modulates from the source key, landing on the
 * target tonic.
 *
 * This coexists with the existing `transitions` table + six-stage chop/mix
 * pipeline — it does not touch them. Reuses the scene primitives
 * (createSceneWithEngine, setSceneBars), the new markSceneAsTransition helper,
 * and the contract-persistence helpers (saveChordProgression / saveSceneGenre /
 * saveSceneContractPrompt).
 *
 * This phase is CONTRACT generation only — no tracks are created.
 */

import { projectBindingService } from '../../music-engine/services/project-binding-service';
import { ALLOWED_SCENE_BARS } from './scene-service';
import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';

export interface CreateTransitionSceneResult {
  success: boolean;
  error?: string;
  /**
   * True when the scene was created + marked as a transition but the contract
   * LLM was unavailable (auth/timeout). The scene exists in the target key with
   * a deterministic fallback progression; the agent/UI should mention this.
   */
  partial?: boolean;
  scene?: {
    id: string; // DB UUID (loop_sections.id)
    engineSceneId: string;
    name: string;
    displayName: string | null;
    sceneType: 'transition';
    transitionFromSceneId: string;
    transitionToSceneId: string;
    barLength: number;
    /** The TARGET scene's meter, e.g. "3/4" (transitions inherit it). */
    timeSignature: string;
    /** Target key string, e.g. "C minor". */
    key: string;
  };
}

/**
 * Create a transition scene that bridges `fromSceneId` → `toSceneId`.
 *
 * The transition is in the TARGET scene's key. Self-transitions
 * (fromSceneId === toSceneId) are allowed. `barLength` must be in
 * ALLOWED_SCENE_BARS ({2,4,8,16}).
 */
export async function createTransitionScene(
  fromSceneId: string,
  toSceneId: string,
  barLength: number
): Promise<CreateTransitionSceneResult> {
  const project = projectBindingService.getCurrentProject();
  const projectId = project?.id;
  if (!projectId) {
    return { success: false, error: 'No active project' };
  }

  if (!ALLOWED_SCENE_BARS.includes(barLength)) {
    return {
      success: false,
      error: `barLength must be one of ${ALLOWED_SCENE_BARS.join(', ')} — got ${barLength}`,
    };
  }

  // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
  throw new LegacyDatabaseRetiredError('transition-scene-service: the music DB rows');
}

/**
 * The BPM lock's shape and its user-facing sentence.
 *
 * Rule: BPM can be changed freely while a project holds at most one scene and no transition; it is locked once 2+
 * scenes or any transition exist. A core project counts its document (core-scene-ipc). The legacy counter read the
 * retired music DB (D-672) and is gone with it.
 */

/**
 * BPM lock status information
 */
export interface BpmLockStatus {
  /** Whether BPM is currently locked (cannot be changed) */
  isLocked: boolean;
  /** Current project BPM (null if no project) */
  currentBpm: number | null;
  /** Number of scenes in the project (across all decks) */
  sceneCount: number;
  /** Number of transitions in the project */
  transitionCount: number;
}

/**
 * The words of a locked BPM ("BPM is locked with 2 scenes"). Shared with the engine core's lock (Trial 1 r4:
 * core-scene-ipc.ts counts a core project's scenes and transitions with this same rule).
 */
export function bpmLockMessage(status: BpmLockStatus): string {
  const contentDescription =
    status.sceneCount > 0 && status.transitionCount > 0
      ? `${status.sceneCount} scene${status.sceneCount > 1 ? 's' : ''} and ${status.transitionCount} transition${status.transitionCount > 1 ? 's' : ''}`
      : status.sceneCount > 0
        ? `${status.sceneCount} scene${status.sceneCount > 1 ? 's' : ''}`
        : `${status.transitionCount} transition${status.transitionCount > 1 ? 's' : ''}`;
  return `BPM is locked with ${contentDescription}`;
}

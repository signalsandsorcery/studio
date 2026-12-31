import { bpmLockMessage } from '../../music-engine/services/bpm-locking-service';

/** Why a song's scenes keep its tempo as it is, in words for the musician; null while one scene leaves it free. */
export function tempoHeldByScenes(scenes: readonly unknown[] | undefined): string | null {
  const sceneCount = scenes?.length ?? 0;
  if (sceneCount <= 1) return null;
  const status = { isLocked: true, currentBpm: null, sceneCount, transitionCount: 0 };
  return `${bpmLockMessage(status)}, because all scenes share one tempo. Delete the others to change it.`;
}

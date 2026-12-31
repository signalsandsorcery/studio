import { bpmLockMessage, type BpmLockStatus } from '../../music-engine/services/bpm-locking-service';
import type { loadProjectState } from './browserProjectPersistence';

/**
 * The tempo lock of a song on the Web, by Desktop's rule (`coreBpmLockStatus`): one scene leaves the tempo free, and from the
 * second scene or the first transition on it stays, because all scenes share it. Deleting the others frees it again.
 */
export function browserBpmLockStatus(state: Pick<ReturnType<typeof loadProjectState>, 'scenes'>, currentBpm: number): BpmLockStatus {
  const scenes = Object.values(state.scenes);
  const transitionCount = scenes.filter((scene) => Boolean(scene.transitionFromSceneId)).length;
  return { isLocked: scenes.length > 1 || transitionCount > 0, currentBpm, sceneCount: scenes.length, transitionCount };
}

/** What a refused tempo answers, as Desktop does; null while the tempo is free. */
export function refusedTempo(lock: BpmLockStatus): { success: false; error: string; bpmLocked: true; lockStatus: BpmLockStatus } | null {
  return lock.isLocked ? { success: false, error: bpmLockMessage(lock), bpmLocked: true, lockStatus: lock } : null;
}

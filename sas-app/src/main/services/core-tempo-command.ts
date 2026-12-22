import { currentBindingRevision, getCurrentCoreProject, isCoreProjectClosing, isCoreProjectOpening } from './core-project-state';
import {
  composeCoreOperationGuards, CoreOperationCancelledError, currentCoreOperationGuard, runInCoreOperationGuard,
} from './core-operation-guard';

// Both tempo channels must retain the initiating binding through lazy loads and
// asynchronous engine preparation. Never dispatch an old edit to a replacement.
export async function dispatchCoreTempo(bpm: number, projectId?: string, revision?: string) {
  const opening = revision ?? currentBindingRevision();
  const id = projectId ?? getCurrentCoreProject()?.id;
  const check = composeCoreOperationGuards(currentCoreOperationGuard(), () => {
    if (!id || opening !== currentBindingRevision() || getCurrentCoreProject()?.id !== id ||
        isCoreProjectOpening() || isCoreProjectClosing()) {
      throw new CoreOperationCancelledError('Project changed before tempo could be applied.');
    }
  });
  try {
    check();
    const { coreSaveTempo } = await import('./core-scene-ipc');
    check();
    return await runInCoreOperationGuard(check, () => coreSaveTempo(Number(bpm)));
  } catch (error) {
    if (!(error instanceof CoreOperationCancelledError)) throw error;
    return { success: false, errorCode: 'stale_project', error: error.message };
  }
}

import { isCoreProjectOpen } from './core-project-state';
import {
  captureCoreOperationGuard, coreOperationBindingKey, composeCoreOperationGuards, CoreOperationCancelledError,
  currentCoreOperationGuard, runInCoreOperationGuard,
} from './core-operation-guard';
import { inheritCoreMutationObserver } from './core-mutation-evidence';

// Capture before the first dynamic import. The same check follows the edit
// through asynchronous tool resolution to the intent client's last send check.
export function sceneEditOwner() {
  const revision = coreOperationBindingKey();
  const parent = currentCoreOperationGuard();
  const message = 'Project changed before the scene edit could be applied.';
  const check = composeCoreOperationGuards(parent, captureCoreOperationGuard(message), () => {
    if (coreOperationBindingKey() !== revision) throw new CoreOperationCancelledError(message);
  });
  inheritCoreMutationObserver(parent, check);
  return {
    run<T>(apply: () => T): T {
      check();
      return runInCoreOperationGuard(check, apply);
    },
    // Preserve an accepted reply, but do not announce it to the next opening.
    canPublish: () => coreOperationBindingKey() === revision && isCoreProjectOpen(),
  };
}

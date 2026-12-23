/** Optional original-session constraints for asynchronous core work. Unscoped/legacy engine calls stay unchanged. */
import { AsyncLocalStorage } from 'async_hooks';
import { currentBindingRevision, getCurrentCoreProject, isCoreProjectClosing, isCoreProjectOpening, type CoreProjectState } from './core-project-state';

export type CoreOperationGuard = () => void;
const storage = new AsyncLocalStorage<CoreOperationGuard | undefined>();
export function currentCoreOperationGuard(): CoreOperationGuard | undefined { return storage.getStore(); }
export function assertCoreOperationCurrent(): void { storage.getStore()?.(); }
/** Exact restoration, including undefined: buffered work must not inherit the timer/drain caller's constraint. */
export function runInCoreOperationGuard<T>(guard: CoreOperationGuard | undefined, work: () => T): T { return storage.run(guard, work); }
/** Admission composes constraints explicitly; restoring an already captured scope never composes implicitly. */
export function composeCoreOperationGuards(...guards: Array<CoreOperationGuard | undefined>): CoreOperationGuard {
  const checks = [...new Set(guards.filter((g): g is CoreOperationGuard => g !== undefined))];
  return (): void => { for (const check of checks) check(); };
}
export class CoreOperationCancelledError extends Error {}
export function coreOperationSessionKey(project: Pick<CoreProjectState, 'id' | 'openedAt' | 'openEpoch'> | null): string | null {
  return project ? JSON.stringify([project.id, project.openedAt, project.openEpoch === undefined ? ['absent'] : [project.openEpoch]]) : null;
}
// A fresh binding can reuse an epoch. A refreshed engine can instead
// change its epoch without changing the displayed project.
export function coreOperationBindingKey(): string {
  return JSON.stringify([currentBindingRevision(), coreOperationSessionKey(getCurrentCoreProject())]);
}
export function captureCoreOperationGuard(message: string | (() => string)): CoreOperationGuard {
  const project = getCurrentCoreProject();
  if (!project) throw new Error('No core project is open.');
  const key = coreOperationSessionKey(project);
  return (): void => {
    if (coreOperationSessionKey(getCurrentCoreProject()) !== key || isCoreProjectClosing() || isCoreProjectOpening()) {
      throw new CoreOperationCancelledError(typeof message === 'string' ? message : message());
    }
  };
}

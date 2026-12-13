/** B5 compatibility API. The shared optional operation scope retains the original generation policy/messages. */
import { captureCoreOperationGuard, type CoreOperationGuard } from './core-operation-guard';
export {
  currentCoreOperationGuard as currentCoreGenerationGuard,
  assertCoreOperationCurrent as assertCoreGenerationCurrent,
  runInCoreOperationGuard as runInCoreGenerationGuard,
} from './core-operation-guard';
export type CoreGenerationGuard = CoreOperationGuard;
export function captureCoreGenerationGuard(): CoreGenerationGuard {
  return captureCoreOperationGuard('The project changed while generation was waiting; nothing more was written. Retry only if still intended.');
}

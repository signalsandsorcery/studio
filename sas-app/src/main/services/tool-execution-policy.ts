import type { OperationResult } from '../../shared/types/tool-registry.types';
export interface ToolExecutionPolicy {
  readonly readOnly: boolean;
  readonly reloadsUi: boolean;
  /** Per-call original-session guard; no-op for legacy/default calls. */
  readonly assertCurrent: () => void;
}
/** A caller's awaited continuation rechecks its own receipt, never a cache payload's policy. */
export function guardToolExecutionResult(result: OperationResult, policy?: ToolExecutionPolicy): OperationResult {
  try { policy?.assertCurrent(); return result; }
  catch (err) { return { success: false, action: result.action, error: 'CORE_READ_CANCELLED', message: err instanceof Error ? err.message : String(err) }; }
}

/**
 * S-591C (part C, the legacy arrangement runtime slice): the answer a tool's LEGACY body gives where it used to reach
 * the legacy arrangement runtime or controller. That runtime could never be built once the music DB was retired
 * (D-672: `getArrangementRuntime()` read `getDatabase()`, which throws after startup), and no legacy project is ever
 * bound, so every such body already stopped at its `requireProject` gate with this refusal. The words and code are the
 * gate's own (prerequisites.ts `requireProjectAsync`). On a core project the tools run their core handlers instead.
 */
import type { OperationResult } from '../../../shared/types/tool-registry.types';
import { mkRemediation, remediationToSuggestion } from '../../services/next-steps-engine';

export function legacyArrangementRefusal(action: string): OperationResult {
  const remediation = mkRemediation('no_project_bound');
  return {
    success: false,
    action,
    message: `Cannot ${action.replace(/_/g, ' ')}: no project is currently bound`,
    error: 'No project bound',
    remediation,
    suggestion: remediationToSuggestion(remediation),
  };
}

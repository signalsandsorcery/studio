/**
 * useOrchestrationPolicy — read user preferences for UI auto-orchestration.
 *
 * Backed by localStorage so the choice survives reloads. Defaults are
 * all-on (see `DEFAULT_ORCHESTRATION_POLICY`). Settings UI mutates these
 * keys via `setPolicy()`.
 */

import { useCallback, useEffect, useState } from 'react';
import {
  DEFAULT_ORCHESTRATION_POLICY,
  type OrchestrationPolicy,
} from './types';

const STORAGE_KEY = 'sas-orchestration-policy';

function loadPolicy(): OrchestrationPolicy {
  if (typeof window === 'undefined') return { ...DEFAULT_ORCHESTRATION_POLICY };
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_ORCHESTRATION_POLICY };
    const parsed = JSON.parse(raw) as Partial<OrchestrationPolicy>;
    return { ...DEFAULT_ORCHESTRATION_POLICY, ...parsed };
  } catch {
    return { ...DEFAULT_ORCHESTRATION_POLICY };
  }
}

function savePolicy(policy: OrchestrationPolicy): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(policy));
  } catch {
    // Quota or permission errors — non-fatal; policy stays in-memory only.
  }
}

export interface UseOrchestrationPolicyReturn {
  policy: OrchestrationPolicy;
  setPolicy(next: Partial<OrchestrationPolicy>): void;
}

export function useOrchestrationPolicy(): UseOrchestrationPolicyReturn {
  const [policy, setPolicyState] = useState<OrchestrationPolicy>(loadPolicy);

  useEffect(() => {
    savePolicy(policy);
  }, [policy]);

  const setPolicy = useCallback((next: Partial<OrchestrationPolicy>) => {
    setPolicyState((prev) => ({ ...prev, ...next }));
  }, []);

  return { policy, setPolicy };
}

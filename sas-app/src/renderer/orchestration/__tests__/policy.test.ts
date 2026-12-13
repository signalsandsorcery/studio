import { renderHook, act } from '@testing-library/react';
import { useOrchestrationPolicy } from '../policy';
import { DEFAULT_ORCHESTRATION_POLICY } from '../types';

describe('useOrchestrationPolicy', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('returns defaults when nothing is stored', () => {
    const { result } = renderHook(() => useOrchestrationPolicy());
    expect(result.current.policy).toEqual(DEFAULT_ORCHESTRATION_POLICY);
  });

  it('persists changes to localStorage', () => {
    const { result, rerender } = renderHook(() => useOrchestrationPolicy());
    act(() => {
      result.current.setPolicy({ autoNavigateToNewScene: false });
    });
    expect(result.current.policy.autoNavigateToNewScene).toBe(false);

    // Re-mount: state should hydrate from storage.
    rerender();
    const { result: r2 } = renderHook(() => useOrchestrationPolicy());
    expect(r2.current.policy.autoNavigateToNewScene).toBe(false);
    // Untouched keys remain at default.
    expect(r2.current.policy.showAgentToasts).toBe(true);
  });

  it('falls back to defaults when localStorage contents are invalid', () => {
    window.localStorage.setItem('sas-orchestration-policy', '{not-json');
    const { result } = renderHook(() => useOrchestrationPolicy());
    expect(result.current.policy).toEqual(DEFAULT_ORCHESTRATION_POLICY);
  });
});

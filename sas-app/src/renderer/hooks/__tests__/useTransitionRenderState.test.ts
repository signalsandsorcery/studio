/**
 * useTransitionRenderState — Phase 6 unit tests.
 *
 * Exercises the hook against a fake electronAPI. Uses React Testing Library's
 * renderHook so we can assert reactive updates without a DOM component.
 */

import { renderHook, act } from '@testing-library/react';

import { useTransitionRenderState } from '../useTransitionRenderState';

type RenderLockEvent = {
  type: 'transition:render-started' | 'transition:render-progress' | 'transition:render-finished';
  transitionId?: string;
  stage?: string;
  detail?: string;
  success?: boolean;
  error?: string;
};

function installFakeElectronAPI(): {
  emit: (ev: RenderLockEvent) => void;
  unsubscribed: { value: boolean };
} {
  let handler: ((ev: RenderLockEvent) => void) | null = null;
  const unsubscribed = { value: false };
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    transition: {
      onRenderLockEvent: (cb: (ev: RenderLockEvent) => void) => {
        handler = cb;
        return () => { unsubscribed.value = true; handler = null; };
      },
    },
  };
  return {
    emit: (ev) => {
      if (handler) handler(ev);
    },
    unsubscribed,
  };
}

afterEach(() => {
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

describe('useTransitionRenderState', () => {
  it('starts in the idle state when no electronAPI is available', () => {
    const { result } = renderHook(() => useTransitionRenderState());
    expect(result.current.isRendering).toBe(false);
    expect(result.current.transitionId).toBeNull();
    expect(result.current.lastFinish).toBeNull();
  });

  it('transitions to rendering on render-started', () => {
    const api = installFakeElectronAPI();
    const { result } = renderHook(() => useTransitionRenderState());

    act(() => {
      api.emit({ type: 'transition:render-started', transitionId: 'tx-1' });
    });
    expect(result.current.isRendering).toBe(true);
    expect(result.current.transitionId).toBe('tx-1');
    expect(result.current.progressStage).toBeNull();
  });

  it('exposes the latest progress stage + detail while rendering', () => {
    const api = installFakeElectronAPI();
    const { result } = renderHook(() => useTransitionRenderState());

    act(() => {
      api.emit({ type: 'transition:render-started', transitionId: 'tx-9' });
      api.emit({ type: 'transition:render-progress', transitionId: 'tx-9', stage: 'rendering-stems', detail: '2/8' });
    });
    expect(result.current.progressStage).toBe('rendering-stems');
    expect(result.current.progressDetail).toBe('2/8');

    act(() => {
      api.emit({ type: 'transition:render-progress', transitionId: 'tx-9', stage: 'mixing' });
    });
    expect(result.current.progressStage).toBe('mixing');
    expect(result.current.progressDetail).toBeNull();
  });

  it('returns to idle on render-finished and captures the finish status', () => {
    const api = installFakeElectronAPI();
    const { result } = renderHook(() => useTransitionRenderState());

    act(() => {
      api.emit({ type: 'transition:render-started', transitionId: 'tx-2' });
      api.emit({ type: 'transition:render-finished', transitionId: 'tx-2', success: true });
    });
    expect(result.current.isRendering).toBe(false);
    expect(result.current.transitionId).toBeNull();
    expect(result.current.lastFinish).toEqual({ success: true, error: null, transitionId: 'tx-2' });
  });

  it('captures the failure error on render-finished with success=false', () => {
    const api = installFakeElectronAPI();
    const { result } = renderHook(() => useTransitionRenderState());

    act(() => {
      api.emit({ type: 'transition:render-started', transitionId: 'tx-3' });
      api.emit({ type: 'transition:render-finished', transitionId: 'tx-3', success: false, error: 'LLM timeout' });
    });
    expect(result.current.lastFinish).toEqual({ success: false, error: 'LLM timeout', transitionId: 'tx-3' });
  });

  it('clears the prior lastFinish when a new render starts', () => {
    const api = installFakeElectronAPI();
    const { result } = renderHook(() => useTransitionRenderState());

    act(() => {
      api.emit({ type: 'transition:render-started', transitionId: 'tx-a' });
      api.emit({ type: 'transition:render-finished', transitionId: 'tx-a', success: true });
      api.emit({ type: 'transition:render-started', transitionId: 'tx-b' });
    });
    expect(result.current.isRendering).toBe(true);
    expect(result.current.transitionId).toBe('tx-b');
    expect(result.current.lastFinish).toBeNull();
  });

  it('treats a late-arriving progress event as implicit "rendering" state', () => {
    const api = installFakeElectronAPI();
    const { result } = renderHook(() => useTransitionRenderState());
    // Skip the started event — progress fires first (UI mounted mid-render).
    act(() => {
      api.emit({ type: 'transition:render-progress', transitionId: 'tx-c', stage: 'mixing' });
    });
    expect(result.current.isRendering).toBe(true);
    expect(result.current.transitionId).toBe('tx-c');
    expect(result.current.progressStage).toBe('mixing');
  });

  it('unsubscribes from the broadcast on unmount', () => {
    const api = installFakeElectronAPI();
    const { unmount } = renderHook(() => useTransitionRenderState());
    expect(api.unsubscribed.value).toBe(false);
    unmount();
    expect(api.unsubscribed.value).toBe(true);
  });
});

describe('useTransitionRenderState — blocksPlayback (S-115)', () => {
  it('a render the user started blocks the Play buttons; background prep never does', () => {
    const api = installFakeElectronAPI();
    const { result } = renderHook(() => useTransitionRenderState());
    act(() => {
      api.emit({ type: 'transition:render-started', kind: 'arrangement-prep' } as RenderLockEvent);
    });
    expect(result.current).toMatchObject({ isRendering: true, blocksPlayback: false, kind: 'arrangement-prep' });
    act(() => {
      api.emit({ type: 'transition:render-finished', success: true });
      api.emit({ type: 'transition:render-started', kind: 'track-freeze' } as RenderLockEvent);
    });
    expect(result.current).toMatchObject({ isRendering: true, blocksPlayback: true });
    act(() => {
      api.emit({ type: 'transition:render-finished', success: true });
    });
    expect(result.current.blocksPlayback).toBe(false);
  });
});

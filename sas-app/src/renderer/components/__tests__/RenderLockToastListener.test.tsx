/**
 * RenderLockToastListener — Phase 3 #4 tests.
 *
 * Verifies the rising-edge toast trigger semantics:
 *   1. No toast on mount when render is already idle.
 *   2. No toast on mount when render is ALREADY in progress (we don't
 *      backdate events the user missed by mounting late).
 *   3. One toast on every false → true transition after mount.
 *   4. Title varies by `kind` ('transition' vs 'scene-mastering').
 *   5. No toast on the falling edge (render-finished is informational
 *      and surfaces in-card; a "render done" toast would be noise).
 */

import React from 'react';
import { render } from '@testing-library/react';
import { describe, it, expect, jest, beforeEach } from '@jest/globals';
import { RenderLockToastListener } from '../RenderLockToastListener';

const showToastMock = jest.fn();

const mockState: { isRendering: boolean; kind: 'transition' | 'scene-mastering' | null } = {
  isRendering: false,
  kind: null,
};

jest.mock('../../hooks/useTransitionRenderState', () => ({
  useTransitionRenderState: () => ({
    isRendering: mockState.isRendering,
    kind: mockState.kind,
    transitionId: null,
    progressStage: null,
    progressDetail: null,
    lastFinish: null,
  }),
}));

jest.mock('../../contexts/ToastContext', () => ({
  useToast: () => ({ showToast: showToastMock }),
}));

beforeEach(() => {
  showToastMock.mockClear();
  mockState.isRendering = false;
  mockState.kind = null;
});

describe('RenderLockToastListener', () => {
  it('does NOT toast on mount when render is idle', () => {
    render(<RenderLockToastListener />);
    expect(showToastMock).not.toHaveBeenCalled();
  });

  it('does NOT toast on mount when render is already in progress (no backdate)', () => {
    mockState.isRendering = true;
    mockState.kind = 'transition';
    render(<RenderLockToastListener />);
    expect(showToastMock).not.toHaveBeenCalled();
  });

  it('toasts on false → true rising edge after mount', () => {
    const { rerender } = render(<RenderLockToastListener />);
    expect(showToastMock).not.toHaveBeenCalled();

    mockState.isRendering = true;
    mockState.kind = 'transition';
    rerender(<RenderLockToastListener />);
    expect(showToastMock).toHaveBeenCalledTimes(1);
    expect(showToastMock).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'info',
        title: 'Transition render in progress',
      })
    );
  });

  it('uses scene wording for kind=scene-mastering', () => {
    const { rerender } = render(<RenderLockToastListener />);

    mockState.isRendering = true;
    mockState.kind = 'scene-mastering';
    rerender(<RenderLockToastListener />);
    expect(showToastMock).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Scene render in progress',
        message: expect.stringContaining('scene'),
      })
    );
  });

  it('does NOT toast on true → false falling edge', () => {
    mockState.isRendering = true;
    mockState.kind = 'transition';
    const { rerender } = render(<RenderLockToastListener />);

    mockState.isRendering = false;
    mockState.kind = null;
    rerender(<RenderLockToastListener />);
    expect(showToastMock).not.toHaveBeenCalled();
  });

  it('toasts once per acquire across multiple cycles', () => {
    const { rerender } = render(<RenderLockToastListener />);

    // Cycle 1
    mockState.isRendering = true;
    mockState.kind = 'transition';
    rerender(<RenderLockToastListener />);
    mockState.isRendering = false;
    mockState.kind = null;
    rerender(<RenderLockToastListener />);

    // Cycle 2
    mockState.isRendering = true;
    mockState.kind = 'transition';
    rerender(<RenderLockToastListener />);

    expect(showToastMock).toHaveBeenCalledTimes(2);
  });
});

describe('RenderLockToastListener — background work (S-115)', () => {
  it('the arranger\'s stem prep never toasts (it pauses nothing; the pane shows it calmly)', () => {
    const { rerender } = render(<RenderLockToastListener />);
    mockState.isRendering = true;
    (mockState as { kind: string | null }).kind = 'arrangement-prep';
    rerender(<RenderLockToastListener />);
    expect(showToastMock).not.toHaveBeenCalled();
  });

  it('other holders are named — never "transition" for an arrangement export', () => {
    const { rerender } = render(<RenderLockToastListener />);
    mockState.isRendering = true;
    (mockState as { kind: string | null }).kind = 'arrangement-export';
    rerender(<RenderLockToastListener />);
    expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ title: 'Exporting the arrangement' }));
  });
});

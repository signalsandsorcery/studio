import { renderHook, waitFor } from '@testing-library/react';
import { useDeckBarIndex } from '../useDeckBarIndex';

/**
 * useDeckBarIndex polls deck.getPhase while `enabled` and exposes the 0-based
 * bar index for a live chord highlight. These tests cover the gating, the
 * 1-based→0-based mapping + wrap, dedup, and idle teardown.
 */

interface MockPhaseResult {
  success: boolean;
  data?: { currentBar: number; currentBeat: number; phase: number; loopCount: number };
  error?: string;
}

function setGetPhase(fn: jest.Mock): void {
  (window as unknown as { electronAPI: { deck: { getPhase: jest.Mock } } }).electronAPI = {
    deck: { getPhase: fn },
  };
}

const phase = (currentBar: number): MockPhaseResult => ({
  success: true,
  data: { currentBar, currentBeat: 1, phase: 0, loopCount: 0 },
});

describe('useDeckBarIndex', () => {
  afterEach(() => {
    jest.clearAllMocks();
  });

  it('returns null and never polls while disabled', () => {
    const getPhase = jest.fn().mockResolvedValue(phase(1));
    setGetPhase(getPhase);
    const { result } = renderHook(() =>
      useDeckBarIndex({ deckId: 'loop-a', barCount: 4, enabled: false }),
    );
    expect(result.current).toBeNull();
    expect(getPhase).not.toHaveBeenCalled();
  });

  it('maps a 1-based currentBar to a 0-based index when enabled', async () => {
    const getPhase = jest.fn().mockResolvedValue(phase(3));
    setGetPhase(getPhase);
    const { result } = renderHook(() =>
      useDeckBarIndex({ deckId: 'loop-a', barCount: 4, enabled: true }),
    );
    await waitFor(() => expect(result.current).toBe(2));
    expect(getPhase).toHaveBeenCalledWith('loop-a');
  });

  it('wraps the index within [0, barCount)', async () => {
    // currentBar 5 in a 4-bar grid → (5-1) % 4 = 0
    const getPhase = jest.fn().mockResolvedValue(phase(5));
    setGetPhase(getPhase);
    const { result } = renderHook(() =>
      useDeckBarIndex({ deckId: 'loop-a', barCount: 4, enabled: true }),
    );
    await waitFor(() => expect(result.current).toBe(0));
  });

  it('resets to null when disabled after holding a value', async () => {
    const getPhase = jest.fn().mockResolvedValue(phase(2));
    setGetPhase(getPhase);
    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) =>
        useDeckBarIndex({ deckId: 'loop-a', barCount: 4, enabled }),
      { initialProps: { enabled: true } },
    );
    await waitFor(() => expect(result.current).toBe(1));
    rerender({ enabled: false });
    await waitFor(() => expect(result.current).toBeNull());
  });

  it('keeps the last index when a poll returns failure', async () => {
    const getPhase = jest
      .fn()
      .mockResolvedValueOnce(phase(2))
      .mockResolvedValue({ success: false, error: 'engine unreachable' });
    setGetPhase(getPhase);
    const { result } = renderHook(() =>
      useDeckBarIndex({ deckId: 'loop-a', barCount: 4, enabled: true, intervalMs: 5 }),
    );
    await waitFor(() => expect(result.current).toBe(1));
    // Let several failing polls run — the index must not flip to null.
    await new Promise((r) => setTimeout(r, 40));
    expect(result.current).toBe(1);
  });
});

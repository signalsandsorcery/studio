/**
 * Unit tests for SorceryProgressBar component
 *
 * Tests the progress bar with:
 * - Basic rendering when loading
 * - Progress percentage display
 * - Initial progress persistence (for scene switching)
 * - Completion state
 */

import React from 'react';
import { render, screen, act } from '@testing-library/react';
import { SorceryProgressBar, calculateTimeBasedTarget } from '../SorceryProgressBar';

// Mock timers for testing progress simulation
jest.useFakeTimers();

describe('SorceryProgressBar', () => {
  afterEach(() => {
    // Clean up any pending timers
    act(() => {
      jest.runOnlyPendingTimers();
    });
    jest.clearAllTimers();
  });

  describe('Basic Rendering', () => {
    it('should render when isLoading is true', () => {
      const { container } = render(<SorceryProgressBar isLoading={true} />);
      expect(container.firstChild).not.toBeNull();
    });

    it('should not render when isLoading is false and progress is 0', () => {
      const { container } = render(<SorceryProgressBar isLoading={false} />);
      expect(container.firstChild).toBeNull();
    });

    it('should display default status text', () => {
      render(<SorceryProgressBar isLoading={true} />);
      expect(screen.getByText(/CONJURING\.\.\./)).toBeTruthy();
    });

    it('should display custom status text', () => {
      render(<SorceryProgressBar isLoading={true} statusText="CONJURING MIDI..." />);
      expect(screen.getByText(/CONJURING MIDI\.\.\./)).toBeTruthy();
    });

    it('should display percentage', () => {
      render(<SorceryProgressBar isLoading={true} />);
      // Initial progress starts at 0%
      expect(screen.getByText(/0%/)).toBeTruthy();
    });
  });

  describe('Progress Persistence (Scene Switching)', () => {
    it('should start from initialProgress when provided', () => {
      render(<SorceryProgressBar isLoading={true} initialProgress={45} />);
      // Should display 45% from initialProgress
      expect(screen.getByText(/45%/)).toBeTruthy();
    });

    it('should resume from initialProgress after remount (simulates scene switch)', () => {
      // Scenario: User is generating a track at 40% progress
      // User switches scene, component unmounts
      // User switches back, component remounts with initialProgress=40

      const { unmount } = render(
        <SorceryProgressBar isLoading={true} initialProgress={40} />
      );

      // Verify initial state shows 40%
      expect(screen.getByText(/40%/)).toBeTruthy();

      // Unmount (simulates scene switch away) - wrap in act
      act(() => {
        unmount();
      });

      // Remount with same initialProgress (simulates scene switch back)
      render(<SorceryProgressBar isLoading={true} initialProgress={40} />);

      // Should still show 40%, not reset to 0%
      expect(screen.getByText(/40%/)).toBeTruthy();
    });

    it('should call onProgressChange when progress updates', () => {
      const onProgressChange = jest.fn();

      render(
        <SorceryProgressBar
          isLoading={true}
          initialProgress={0}
          onProgressChange={onProgressChange}
        />
      );

      // Advance timers to trigger progress updates (wrapped in act)
      act(() => {
        jest.advanceTimersByTime(1000);
      });

      // onProgressChange should have been called with updated progress
      expect(onProgressChange).toHaveBeenCalled();

      // Progress should be greater than 0
      const lastCall = onProgressChange.mock.calls[onProgressChange.mock.calls.length - 1];
      expect(lastCall[0]).toBeGreaterThan(0);
    });

    it('should maintain initialProgress on rerender', () => {
      // Start with 50% progress (resuming after scene switch)
      const { rerender } = render(
        <SorceryProgressBar
          isLoading={true}
          initialProgress={50}
        />
      );

      // Verify starts at 50%
      expect(screen.getByText(/50%/)).toBeTruthy();

      // Rerender with same props (simulates React re-render, wrapped in act)
      act(() => {
        rerender(
          <SorceryProgressBar
            isLoading={true}
            initialProgress={50}
          />
        );
      });

      // Progress should still show at least 50% (not reset to 0)
      const text = screen.getByText(/%/).textContent || '';
      const match = text.match(/(\d+)%/);
      const percentage = match ? parseInt(match[1], 10) : 0;
      expect(percentage).toBeGreaterThanOrEqual(50);
    });
  });

  describe('Completion', () => {
    it('should display 100% when loading completes', () => {
      const { rerender } = render(<SorceryProgressBar isLoading={true} />);

      // Advance time to get some progress
      act(() => {
        jest.advanceTimersByTime(500);
      });

      // Stop loading (wrapped in act)
      act(() => {
        rerender(<SorceryProgressBar isLoading={false} />);
      });

      // Should show COMPLETE text (100% state)
      expect(screen.getByText(/COMPLETE/)).toBeTruthy();
    });

    it('should call onComplete when loading finishes', () => {
      const onComplete = jest.fn();

      const { rerender } = render(
        <SorceryProgressBar isLoading={true} onComplete={onComplete} />
      );

      expect(onComplete).not.toHaveBeenCalled();

      // Advance time to start progress
      act(() => {
        jest.advanceTimersByTime(500);
      });

      // Stop loading (wrapped in act)
      act(() => {
        rerender(<SorceryProgressBar isLoading={false} onComplete={onComplete} />);
      });

      expect(onComplete).toHaveBeenCalledTimes(1);
    });

    it('should call onProgressChange with 100 when loading completes', () => {
      const onProgressChange = jest.fn();

      const { rerender } = render(
        <SorceryProgressBar
          isLoading={true}
          initialProgress={80}
          onProgressChange={onProgressChange}
        />
      );

      // Clear any progress change calls from initial render
      onProgressChange.mockClear();

      // Stop loading (wrapped in act)
      act(() => {
        rerender(
          <SorceryProgressBar
            isLoading={false}
            initialProgress={80}
            onProgressChange={onProgressChange}
          />
        );
      });

      // Should have been called with 100
      expect(onProgressChange).toHaveBeenCalledWith(100);
    });

    it('should display custom complete text', () => {
      const { rerender } = render(
        <SorceryProgressBar isLoading={true} completeText="MIDI CONJURED!" />
      );

      // Advance time
      act(() => {
        jest.advanceTimersByTime(500);
      });

      // Stop loading (wrapped in act)
      act(() => {
        rerender(<SorceryProgressBar isLoading={false} completeText="MIDI CONJURED!" />);
      });

      expect(screen.getByText(/MIDI CONJURED!/)).toBeTruthy();
    });
  });

  describe('Progress Algorithm', () => {
    it('should never exceed 95% while loading', () => {
      const onProgressChange = jest.fn();

      render(
        <SorceryProgressBar
          isLoading={true}
          initialProgress={0}
          onProgressChange={onProgressChange}
        />
      );

      // Advance timers significantly to simulate long load (wrapped in act)
      act(() => {
        jest.advanceTimersByTime(60000); // 1 minute
      });

      // All progress values should be <= 95
      for (const call of onProgressChange.mock.calls) {
        expect(call[0]).toBeLessThanOrEqual(95);
      }
    });
  });

  describe('Height customization', () => {
    it('should use default height class', () => {
      const { container } = render(<SorceryProgressBar isLoading={true} />);
      expect((container.firstChild as HTMLElement)?.className).toContain('h-10');
    });

    it('should use custom height class', () => {
      const { container } = render(
        <SorceryProgressBar isLoading={true} heightClass="h-full" />
      );
      expect((container.firstChild as HTMLElement)?.className).toContain('h-full');
    });
  });

  describe('Animation Lifecycle (Bug Fixes)', () => {
    it('should start animation when component mounts with isLoading=true', () => {
      // This tests the fix for: animation stuck at 0% because isLoadingRef
      // was initialized with isLoading value, causing wasLoading check to fail
      const onProgressChange = jest.fn();

      render(
        <SorceryProgressBar
          isLoading={true}
          onProgressChange={onProgressChange}
        />
      );

      // Advance timers to allow first tick to fire
      act(() => {
        jest.advanceTimersByTime(500);
      });

      // Animation should have started and progressed beyond 0%
      expect(onProgressChange).toHaveBeenCalled();
      const firstProgress = onProgressChange.mock.calls[0][0];
      expect(firstProgress).toBeGreaterThan(0);
    });

    it('should continue animating when initialProgress prop changes mid-animation', () => {
      // This tests the fix for: animation stopping when parent updates
      // initialProgress prop (e.g., from onProgressChange callback)
      const onProgressChange = jest.fn();

      const { rerender } = render(
        <SorceryProgressBar
          isLoading={true}
          initialProgress={0}
          onProgressChange={onProgressChange}
        />
      );

      // Let animation progress a bit
      act(() => {
        jest.advanceTimersByTime(500);
      });

      const callsBeforeRerender = onProgressChange.mock.calls.length;
      expect(callsBeforeRerender).toBeGreaterThan(0);

      // Simulate parent updating initialProgress (as if persisting progress)
      // This should NOT stop the animation
      act(() => {
        rerender(
          <SorceryProgressBar
            isLoading={true}
            initialProgress={30}
            onProgressChange={onProgressChange}
          />
        );
      });

      // Continue advancing time - animation should still be running
      act(() => {
        jest.advanceTimersByTime(500);
      });

      const callsAfterRerender = onProgressChange.mock.calls.length;
      // Should have more calls, meaning animation continued
      expect(callsAfterRerender).toBeGreaterThan(callsBeforeRerender);
    });

    it('should continue animating when onProgressChange callback reference changes', () => {
      // This tests the fix for: animation stopping when callback prop changes
      // (callbacks are stored in refs to avoid dependency issues)
      const onProgressChange = jest.fn();

      const { rerender } = render(
        <SorceryProgressBar
          isLoading={true}
          onProgressChange={onProgressChange}
        />
      );

      // Let animation progress
      act(() => {
        jest.advanceTimersByTime(500);
      });

      expect(onProgressChange).toHaveBeenCalled();

      // Create a new callback function (simulates parent re-render)
      const newOnProgressChange = jest.fn();
      act(() => {
        rerender(
          <SorceryProgressBar
            isLoading={true}
            onProgressChange={newOnProgressChange}
          />
        );
      });

      // Continue advancing time
      act(() => {
        jest.advanceTimersByTime(500);
      });

      // New callback should receive subsequent progress updates
      expect(newOnProgressChange).toHaveBeenCalled();
    });

    it('should not restart animation when isLoading stays true across rerenders', () => {
      // Animation should continue smoothly, not reset to initialProgress
      const onProgressChange = jest.fn();

      const { rerender } = render(
        <SorceryProgressBar
          isLoading={true}
          initialProgress={0}
          onProgressChange={onProgressChange}
        />
      );

      // Let animation progress (some progress should happen)
      act(() => {
        jest.advanceTimersByTime(2000);
      });

      // Get the last progress value - should be > 0 after 2 seconds
      const progressBefore = onProgressChange.mock.calls[onProgressChange.mock.calls.length - 1][0];
      expect(progressBefore).toBeGreaterThan(0);

      // Rerender with same isLoading but different initialProgress
      // (simulates what happens when parent updates)
      act(() => {
        rerender(
          <SorceryProgressBar
            isLoading={true}
            initialProgress={0} // Parent might reset this, but animation shouldn't restart
            onProgressChange={onProgressChange}
          />
        );
      });

      // Continue animation
      act(() => {
        jest.advanceTimersByTime(1000);
      });

      // Progress should have continued from where it was, not reset to 0
      const progressAfter = onProgressChange.mock.calls[onProgressChange.mock.calls.length - 1][0];
      expect(progressAfter).toBeGreaterThanOrEqual(progressBefore);
    });

    it('should properly clean up timer on unmount', () => {
      const { unmount } = render(
        <SorceryProgressBar isLoading={true} />
      );

      // Start animation
      act(() => {
        jest.advanceTimersByTime(200);
      });

      // Unmount should not throw and should clean up timers
      act(() => {
        unmount();
      });

      // Advancing timers after unmount should not cause issues
      act(() => {
        jest.advanceTimersByTime(1000);
      });

      // If we get here without errors, cleanup worked
      expect(true).toBe(true);
    });

    it('should handle rapid isLoading toggle without errors', () => {
      const onComplete = jest.fn();

      const { rerender } = render(
        <SorceryProgressBar isLoading={true} onComplete={onComplete} />
      );

      // Start animation
      act(() => {
        jest.advanceTimersByTime(200);
      });

      // Rapidly toggle loading state
      act(() => {
        rerender(<SorceryProgressBar isLoading={false} onComplete={onComplete} />);
      });

      expect(onComplete).toHaveBeenCalledTimes(1);

      // Start loading again
      act(() => {
        rerender(<SorceryProgressBar isLoading={true} onComplete={onComplete} />);
      });

      // Let it progress
      act(() => {
        jest.advanceTimersByTime(500);
      });

      // Stop again
      act(() => {
        rerender(<SorceryProgressBar isLoading={false} onComplete={onComplete} />);
      });

      expect(onComplete).toHaveBeenCalledTimes(2);
    });
  });

  describe('calculateTimeBasedTarget (pure function)', () => {
    const DURATION = 18000; // 18 seconds

    it('should return 0 at elapsed=0', () => {
      expect(calculateTimeBasedTarget(0, DURATION)).toBe(0);
    });

    it('should return 0 for negative elapsed', () => {
      expect(calculateTimeBasedTarget(-100, DURATION)).toBe(0);
    });

    it('should return 90 at elapsed=estimatedDuration', () => {
      expect(calculateTimeBasedTarget(DURATION, DURATION)).toBeCloseTo(90, 1);
    });

    it('should produce monotonically increasing values', () => {
      let prev = 0;
      for (let t = 0; t <= DURATION * 2; t += 500) {
        const val = calculateTimeBasedTarget(t, DURATION);
        expect(val).toBeGreaterThanOrEqual(prev);
        prev = val;
      }
    });

    it('should be below 95 even at 2x estimated duration', () => {
      const val = calculateTimeBasedTarget(DURATION * 2, DURATION);
      expect(val).toBeLessThan(95);
      expect(val).toBeGreaterThan(90);
    });

    it('should approach but not exceed 95', () => {
      // Even at 10x estimated time, should stay under 95
      const val = calculateTimeBasedTarget(DURATION * 10, DURATION);
      expect(val).toBeLessThanOrEqual(95);
      expect(val).toBeGreaterThan(94);
    });

    it('should reach meaningful progress at halfway point', () => {
      // At 50% of estimated time, progress should be roughly 70-80%
      const val = calculateTimeBasedTarget(DURATION * 0.5, DURATION);
      expect(val).toBeGreaterThan(60);
      expect(val).toBeLessThan(85);
    });

    it('should show early progress at 10% of estimated time', () => {
      // At 10%, should already show visible progress (>15%)
      const val = calculateTimeBasedTarget(DURATION * 0.1, DURATION);
      expect(val).toBeGreaterThan(15);
      expect(val).toBeLessThan(35);
    });
  });

  describe('Time-based Mode (with estimatedDurationMs)', () => {
    it('should use time-based pacing when estimatedDurationMs is provided', () => {
      const onProgressChange = jest.fn();

      render(
        <SorceryProgressBar
          isLoading={true}
          estimatedDurationMs={18000}
          onProgressChange={onProgressChange}
        />
      );

      // Advance 1 second
      act(() => {
        jest.advanceTimersByTime(1000);
      });

      expect(onProgressChange).toHaveBeenCalled();
      const firstProgress = onProgressChange.mock.calls[0][0];
      expect(firstProgress).toBeGreaterThan(0);
    });

    it('should never exceed 95% in time-based mode', () => {
      const onProgressChange = jest.fn();

      render(
        <SorceryProgressBar
          isLoading={true}
          estimatedDurationMs={5000}
          onProgressChange={onProgressChange}
        />
      );

      // Run well past estimated duration
      act(() => {
        jest.advanceTimersByTime(60000);
      });

      for (const call of onProgressChange.mock.calls) {
        expect(call[0]).toBeLessThanOrEqual(95);
      }
    });

    it('should produce monotonically increasing progress in time-based mode', () => {
      const onProgressChange = jest.fn();

      render(
        <SorceryProgressBar
          isLoading={true}
          estimatedDurationMs={10000}
          onProgressChange={onProgressChange}
        />
      );

      // Run for 15 seconds
      act(() => {
        jest.advanceTimersByTime(15000);
      });

      // Verify monotonicity
      for (let i = 1; i < onProgressChange.mock.calls.length; i++) {
        expect(onProgressChange.mock.calls[i][0]).toBeGreaterThanOrEqual(
          onProgressChange.mock.calls[i - 1][0]
        );
      }
    });

    it('should complete properly when isLoading becomes false in time-based mode', () => {
      const onComplete = jest.fn();
      const onProgressChange = jest.fn();

      const { rerender } = render(
        <SorceryProgressBar
          isLoading={true}
          estimatedDurationMs={18000}
          onComplete={onComplete}
          onProgressChange={onProgressChange}
        />
      );

      act(() => {
        jest.advanceTimersByTime(5000);
      });

      act(() => {
        rerender(
          <SorceryProgressBar
            isLoading={false}
            estimatedDurationMs={18000}
            onComplete={onComplete}
            onProgressChange={onProgressChange}
          />
        );
      });

      expect(onComplete).toHaveBeenCalledTimes(1);
      expect(onProgressChange).toHaveBeenCalledWith(100);
    });

    it('should fall back to phase-based mode without estimatedDurationMs', () => {
      const onProgressChange = jest.fn();

      render(
        <SorceryProgressBar
          isLoading={true}
          onProgressChange={onProgressChange}
        />
      );

      // Phase-based mode uses variable tick intervals
      act(() => {
        jest.advanceTimersByTime(2000);
      });

      expect(onProgressChange).toHaveBeenCalled();
      // Phase-based mode should make progress after 2s
      const lastProgress = onProgressChange.mock.calls[onProgressChange.mock.calls.length - 1][0];
      expect(lastProgress).toBeGreaterThan(10);
    });
  });
});

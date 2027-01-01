/**
 * Unit tests for EngineDiagnosticsPanel component
 *
 * Tests the collapsible engine diagnostics panel:
 * - Renders collapsed by default
 * - Expands/collapses on click
 * - Shows "No metrics available" when engine not connected
 * - Displays full metrics correctly
 * - Only polls when open
 * - Displays stress level colors
 */

import React from 'react';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { EngineDiagnosticsPanel } from '../EngineDiagnosticsPanel';

// Mock window.electronAPI.engine.getHealthMetrics
const mockGetHealthMetrics = jest.fn();

beforeAll(() => {
  (window as any).electronAPI = {
    engine: {
      getHealthMetrics: mockGetHealthMetrics,
    },
  };
});

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  mockGetHealthMetrics.mockResolvedValue(null);
});

afterEach(() => {
  jest.useRealTimers();
});

// Helper to create a full HealthMetricsResponse
function createMockHealthMetrics(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    success: true,
    metrics: {
      audioCpuPercent: 12.5,
      xrunCount: 3,
      xrunsSinceLastQuery: 0,
      bufferSizeSamples: 512,
      sampleRate: 44100,
      activeOutputChannels: 4,
      trackCount: 8,
      sceneCount: 3,
      commandQueueUtilization: 0.15,
      decksPlaying: 1,
      uptimeSeconds: 3661,
    },
    stressLevel: 'low',
    xrunRate: 0.5,
    cpuTrend: 'stable',
    timestamp: Date.now(),
    rpcLatency: {
      p50: 2,
      p95: 5,
      p99: 12,
      count: 150,
      avgMs: 3,
    },
    ...overrides,
  };
}

describe('EngineDiagnosticsPanel', () => {
  describe('Collapsed state (default)', () => {
    it('should render "Engine Diagnostics" button', () => {
      render(<EngineDiagnosticsPanel />);
      expect(screen.getByText(/Engine Diagnostics/)).toBeTruthy();
    });

    it('should not show metrics grid when collapsed', () => {
      render(<EngineDiagnosticsPanel />);
      expect(screen.queryByText('No metrics available')).toBeNull();
      expect(screen.queryByText(/CPU:/)).toBeNull();
    });

    it('should show ">" chevron when collapsed', () => {
      render(<EngineDiagnosticsPanel />);
      const button = screen.getByText(/Engine Diagnostics/);
      expect(button.textContent).toContain('>');
    });
  });

  describe('Expand and collapse', () => {
    it('should show metrics area after clicking the button', async () => {
      mockGetHealthMetrics.mockResolvedValue(null);

      render(<EngineDiagnosticsPanel />);
      const button = screen.getByText(/Engine Diagnostics/);

      await act(async () => {
        fireEvent.click(button);
      });

      expect(screen.getByText(/No metrics available/)).toBeTruthy();
    });

    it('should show "v" chevron when expanded', async () => {
      render(<EngineDiagnosticsPanel />);
      const button = screen.getByText(/Engine Diagnostics/);

      await act(async () => {
        fireEvent.click(button);
      });

      expect(button.textContent).toContain('v');
    });

    it('should collapse on second click and hide metrics', async () => {
      mockGetHealthMetrics.mockResolvedValue(createMockHealthMetrics());

      render(<EngineDiagnosticsPanel />);
      const button = screen.getByText(/Engine Diagnostics/);

      // Expand
      await act(async () => {
        fireEvent.click(button);
      });

      expect(screen.getByText(/Stress:/)).toBeTruthy();

      // Collapse
      await act(async () => {
        fireEvent.click(button);
      });

      expect(screen.queryByText(/Stress:/)).toBeNull();
    });
  });

  describe('No metrics available', () => {
    it('should show "No metrics available" when getHealthMetrics returns null', async () => {
      mockGetHealthMetrics.mockResolvedValue(null);

      render(<EngineDiagnosticsPanel />);

      await act(async () => {
        fireEvent.click(screen.getByText(/Engine Diagnostics/));
      });

      expect(screen.getByText(/No metrics available/)).toBeTruthy();
    });

    it('should show "No metrics available" when response has success but null metrics', async () => {
      mockGetHealthMetrics.mockResolvedValue({
        success: true,
        metrics: null,
        stressLevel: 'low',
        xrunRate: 0,
        cpuTrend: 'stable',
        timestamp: Date.now(),
        rpcLatency: { p50: 0, p95: 0, p99: 0, count: 0, avgMs: 0 },
      });

      render(<EngineDiagnosticsPanel />);

      await act(async () => {
        fireEvent.click(screen.getByText(/Engine Diagnostics/));
      });

      expect(screen.getByText(/No metrics available/)).toBeTruthy();
    });
  });

  describe('Displays metrics correctly', () => {
    it('should display CPU percentage', async () => {
      mockGetHealthMetrics.mockResolvedValue(createMockHealthMetrics());

      render(<EngineDiagnosticsPanel />);

      await act(async () => {
        fireEvent.click(screen.getByText(/Engine Diagnostics/));
      });

      // CPU appears in both the button summary and the expanded grid
      const cpuTexts = screen.getAllByText(/12\.5%/);
      expect(cpuTexts.length).toBeGreaterThanOrEqual(1);
    });

    it('should display stress level', async () => {
      mockGetHealthMetrics.mockResolvedValue(createMockHealthMetrics());

      render(<EngineDiagnosticsPanel />);

      await act(async () => {
        fireEvent.click(screen.getByText(/Engine Diagnostics/));
      });

      expect(screen.getByText('low')).toBeTruthy();
    });

    it('should display xrun count', async () => {
      mockGetHealthMetrics.mockResolvedValue(createMockHealthMetrics());

      render(<EngineDiagnosticsPanel />);

      await act(async () => {
        fireEvent.click(screen.getByText(/Engine Diagnostics/));
      });

      expect(screen.getByText(/Xruns: 3/)).toBeTruthy();
    });

    it('should display buffer size', async () => {
      mockGetHealthMetrics.mockResolvedValue(createMockHealthMetrics());

      render(<EngineDiagnosticsPanel />);

      await act(async () => {
        fireEvent.click(screen.getByText(/Engine Diagnostics/));
      });

      expect(screen.getByText(/512 samples/)).toBeTruthy();
    });

    it('should display sample rate in kHz', async () => {
      mockGetHealthMetrics.mockResolvedValue(createMockHealthMetrics());

      render(<EngineDiagnosticsPanel />);

      await act(async () => {
        fireEvent.click(screen.getByText(/Engine Diagnostics/));
      });

      expect(screen.getByText(/44\.1 kHz/)).toBeTruthy();
    });

    it('should display track count', async () => {
      mockGetHealthMetrics.mockResolvedValue(createMockHealthMetrics());

      render(<EngineDiagnosticsPanel />);

      await act(async () => {
        fireEvent.click(screen.getByText(/Engine Diagnostics/));
      });

      expect(screen.getByText(/Tracks: 8/)).toBeTruthy();
    });

    it('should display scene count', async () => {
      mockGetHealthMetrics.mockResolvedValue(createMockHealthMetrics());

      render(<EngineDiagnosticsPanel />);

      await act(async () => {
        fireEvent.click(screen.getByText(/Engine Diagnostics/));
      });

      expect(screen.getByText(/Scenes: 3/)).toBeTruthy();
    });

    it('should display uptime formatted as hours and minutes', async () => {
      mockGetHealthMetrics.mockResolvedValue(createMockHealthMetrics());

      render(<EngineDiagnosticsPanel />);

      await act(async () => {
        fireEvent.click(screen.getByText(/Engine Diagnostics/));
      });

      // 3661 seconds = 1h 1m
      expect(screen.getByText(/1h 1m/)).toBeTruthy();
    });

    it('should display RPC latency stats when count > 0', async () => {
      mockGetHealthMetrics.mockResolvedValue(createMockHealthMetrics());

      render(<EngineDiagnosticsPanel />);

      await act(async () => {
        fireEvent.click(screen.getByText(/Engine Diagnostics/));
      });

      expect(screen.getByText(/RPC latency/)).toBeTruthy();
      expect(screen.getByText(/150 calls/)).toBeTruthy();
    });

    it('should show xruns since last query when > 0', async () => {
      const metrics = createMockHealthMetrics();
      (metrics.metrics as Record<string, unknown>).xrunsSinceLastQuery = 2;
      mockGetHealthMetrics.mockResolvedValue(metrics);

      render(<EngineDiagnosticsPanel />);

      await act(async () => {
        fireEvent.click(screen.getByText(/Engine Diagnostics/));
      });

      expect(screen.getByText(/\(\+2\)/)).toBeTruthy();
    });

    it('should display CPU trend arrow', async () => {
      mockGetHealthMetrics.mockResolvedValue(
        createMockHealthMetrics({ cpuTrend: 'rising' })
      );

      render(<EngineDiagnosticsPanel />);

      await act(async () => {
        fireEvent.click(screen.getByText(/Engine Diagnostics/));
      });

      // The component renders '^' for rising trend in the grid CPU div
      const cpuDivs = screen.getAllByText(/CPU:/);
      // The grid div (not the button summary) contains the trend arrow
      const gridCpuDiv = cpuDivs.find((el) => el.closest('div[style*="grid"]'));
      expect(gridCpuDiv?.closest('div')?.textContent).toContain('^');
    });
  });

  describe('Polling behavior', () => {
    it('should not call getHealthMetrics when collapsed', () => {
      render(<EngineDiagnosticsPanel />);

      // Advance time well past the poll interval
      act(() => {
        jest.advanceTimersByTime(10000);
      });

      expect(mockGetHealthMetrics).not.toHaveBeenCalled();
    });

    it('should call getHealthMetrics immediately when opened', async () => {
      mockGetHealthMetrics.mockResolvedValue(createMockHealthMetrics());

      render(<EngineDiagnosticsPanel />);

      await act(async () => {
        fireEvent.click(screen.getByText(/Engine Diagnostics/));
      });

      expect(mockGetHealthMetrics).toHaveBeenCalledTimes(1);
    });

    it('should poll on interval when open', async () => {
      mockGetHealthMetrics.mockResolvedValue(createMockHealthMetrics());

      render(<EngineDiagnosticsPanel />);

      // Open the panel
      await act(async () => {
        fireEvent.click(screen.getByText(/Engine Diagnostics/));
      });

      expect(mockGetHealthMetrics).toHaveBeenCalledTimes(1);

      // Advance past one poll interval (3000ms)
      await act(async () => {
        jest.advanceTimersByTime(3000);
      });

      expect(mockGetHealthMetrics).toHaveBeenCalledTimes(2);

      // Advance another interval
      await act(async () => {
        jest.advanceTimersByTime(3000);
      });

      expect(mockGetHealthMetrics).toHaveBeenCalledTimes(3);
    });

    it('should stop polling when collapsed', async () => {
      mockGetHealthMetrics.mockResolvedValue(createMockHealthMetrics());

      render(<EngineDiagnosticsPanel />);

      // Open
      await act(async () => {
        fireEvent.click(screen.getByText(/Engine Diagnostics/));
      });

      expect(mockGetHealthMetrics).toHaveBeenCalledTimes(1);

      // Close
      await act(async () => {
        fireEvent.click(screen.getByText(/Engine Diagnostics/));
      });

      const callCountAfterClose = mockGetHealthMetrics.mock.calls.length;

      // Advance time - should not poll further
      await act(async () => {
        jest.advanceTimersByTime(10000);
      });

      expect(mockGetHealthMetrics).toHaveBeenCalledTimes(callCountAfterClose);
    });
  });

  describe('Stress level colors', () => {
    it('should use green color for "low" stress level', async () => {
      mockGetHealthMetrics.mockResolvedValue(
        createMockHealthMetrics({ stressLevel: 'low' })
      );

      render(<EngineDiagnosticsPanel />);

      await act(async () => {
        fireEvent.click(screen.getByText(/Engine Diagnostics/));
      });

      const stressSpan = screen.getByText('low');
      // jsdom normalizes hex to rgb
      expect(stressSpan.style.color).toBe('rgb(106, 242, 197)');
    });

    it('should use yellow color for "medium" stress level', async () => {
      mockGetHealthMetrics.mockResolvedValue(
        createMockHealthMetrics({ stressLevel: 'medium' })
      );

      render(<EngineDiagnosticsPanel />);

      await act(async () => {
        fireEvent.click(screen.getByText(/Engine Diagnostics/));
      });

      const stressSpan = screen.getByText('medium');
      expect(stressSpan.style.color).toBe('rgb(242, 192, 116)');
    });

    it('should use orange color for "high" stress level', async () => {
      mockGetHealthMetrics.mockResolvedValue(
        createMockHealthMetrics({ stressLevel: 'high' })
      );

      render(<EngineDiagnosticsPanel />);

      await act(async () => {
        fireEvent.click(screen.getByText(/Engine Diagnostics/));
      });

      const stressSpan = screen.getByText('high');
      expect(stressSpan.style.color).toBe('rgb(224, 169, 88)');
    });

    it('should use red color for "critical" stress level', async () => {
      mockGetHealthMetrics.mockResolvedValue(
        createMockHealthMetrics({ stressLevel: 'critical' })
      );

      render(<EngineDiagnosticsPanel />);

      await act(async () => {
        fireEvent.click(screen.getByText(/Engine Diagnostics/));
      });

      const stressSpan = screen.getByText('critical');
      expect(stressSpan.style.color).toBe('rgb(255, 92, 122)');
    });

    it('should apply stress color to CPU percentage in button summary', async () => {
      mockGetHealthMetrics.mockResolvedValue(
        createMockHealthMetrics({ stressLevel: 'high' })
      );

      render(<EngineDiagnosticsPanel />);

      await act(async () => {
        fireEvent.click(screen.getByText(/Engine Diagnostics/));
      });

      // The button contains a span with [HIGH] and CPU%
      const button = screen.getByText(/Engine Diagnostics/).closest('button');
      const summarySpan = button?.querySelector('span');
      expect(summarySpan?.style.color).toBe('rgb(224, 169, 88)');
    });
  });
});

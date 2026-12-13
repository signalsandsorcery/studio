/**
 * Unit tests for BindingContext
 *
 * Tests the binding state management context:
 * - useBinding hook behavior
 * - State initialization and refresh
 * - launchBoundProject (S-591C: the legacy bind / unbind actions are removed)
 * - Error handling
 * - Polling behavior based on connection status
 */

import React from 'react';
import { render, screen, waitFor, act } from '@testing-library/react';
import { BindingProvider, useBinding } from '../BindingContext';

// Mock the ConnectionContext
const mockUseConnection = jest.fn();
jest.mock('../ConnectionContext', () => ({
  useConnection: () => mockUseConnection()
}));

// Mock window.electronAPI
const mockGetState = jest.fn();
const mockLaunchProject = jest.fn();

beforeAll(() => {
  (global.window as unknown as Record<string, unknown>).electronAPI = {
    binding: {
      getState: mockGetState,
      launchProject: mockLaunchProject
    }
  };
});

// Test component to access hook values
function TestConsumer(): React.ReactElement {
  const context = useBinding();

  return (
    <div>
      <span data-testid="state">{context.state}</span>
      <span data-testid="canOperate">{context.canOperate.toString()}</span>
      <span data-testid="isLoading">{context.isLoading.toString()}</span>
      <span data-testid="error">{context.error || 'null'}</span>
      <span data-testid="engineConnected">{context.engineConnected.toString()}</span>
      <span data-testid="requiredAction">{context.requiredAction}</span>
      <span data-testid="boundProject">{context.boundProject?.projectName || 'null'}</span>
      <button onClick={() => context.launchBoundProject()}>Launch</button>
      <button onClick={() => context.refreshState()}>Refresh</button>
    </div>
  );
}

describe('BindingContext', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();

    // Default mock for useConnection
    mockUseConnection.mockReturnValue({
      isAllSystemsConnected: true
    });

    // Default mock for getState
    mockGetState.mockResolvedValue({
      success: true,
      state: 'UNBOUND',
      boundProject: null,
      engineConnected: false,
      canOperate: false,
      requiredAction: 'connect-engine'
    });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  describe('useBinding hook', () => {
    it('should throw error when used outside BindingProvider', () => {
      // Suppress console.error for this test
      const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

      expect(() => {
        render(<TestConsumer />);
      }).toThrow('useBinding must be used within a BindingProvider');

      consoleSpy.mockRestore();
    });

    it('should provide context when used inside BindingProvider', async () => {
      render(
        <BindingProvider>
          <TestConsumer />
        </BindingProvider>
      );

      await waitFor(() => {
        expect(screen.getByTestId('state').textContent).toBe('UNBOUND');
      });
    });
  });

  describe('Initial state', () => {
    it('should call getState on mount', async () => {
      render(
        <BindingProvider>
          <TestConsumer />
        </BindingProvider>
      );

      await waitFor(() => {
        expect(mockGetState).toHaveBeenCalledTimes(1);
      });
    });

    it('should set state from getState response', async () => {
      mockGetState.mockResolvedValue({
        success: true,
        state: 'BOUND_CONNECTED',
        boundProject: {
          projectId: 'proj-1',
          projectName: 'My Project',
          path: '/path/to/project.sasproject'
        },
        engineConnected: true,
        canOperate: true,
        requiredAction: 'none'
      });

      render(
        <BindingProvider>
          <TestConsumer />
        </BindingProvider>
      );

      await waitFor(() => {
        expect(screen.getByTestId('state').textContent).toBe('BOUND_CONNECTED');
        expect(screen.getByTestId('canOperate').textContent).toBe('true');
        expect(screen.getByTestId('engineConnected').textContent).toBe('true');
        expect(screen.getByTestId('requiredAction').textContent).toBe('none');
        expect(screen.getByTestId('boundProject').textContent).toBe('My Project');
      });
    });

    it('should handle getState error', async () => {
      mockGetState.mockResolvedValue({
        success: false,
        error: 'Database error'
      });

      render(
        <BindingProvider>
          <TestConsumer />
        </BindingProvider>
      );

      await waitFor(() => {
        expect(screen.getByTestId('error').textContent).toBe('Database error');
      });
    });

    it('should handle getState exception', async () => {
      mockGetState.mockRejectedValue(new Error('Network error'));

      // Suppress expected console.error
      const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

      render(
        <BindingProvider>
          <TestConsumer />
        </BindingProvider>
      );

      await waitFor(() => {
        expect(screen.getByTestId('error').textContent).toBe('Network error');
      });

      consoleSpy.mockRestore();
    });
  });

  describe('launchBoundProject', () => {
    it('should call launchProject on launch', async () => {
      mockLaunchProject.mockResolvedValue({ success: true });

      render(
        <BindingProvider>
          <TestConsumer />
        </BindingProvider>
      );

      await waitFor(() => {
        expect(screen.getByTestId('isLoading').textContent).toBe('false');
      });

      await act(async () => {
        screen.getByText('Launch').click();
      });

      expect(mockLaunchProject).toHaveBeenCalled();
    });

    it('should set error on failed launch', async () => {
      mockLaunchProject.mockResolvedValue({
        success: false,
        error: 'Launch failed'
      });

      render(
        <BindingProvider>
          <TestConsumer />
        </BindingProvider>
      );

      await waitFor(() => {
        expect(screen.getByTestId('isLoading').textContent).toBe('false');
      });

      await act(async () => {
        screen.getByText('Launch').click();
      });

      await waitFor(() => {
        expect(screen.getByTestId('error').textContent).toBe('Launch failed');
      });
    });
  });

  describe('Polling behavior', () => {
    it('should poll for state changes every 30 seconds when connected', async () => {
      mockUseConnection.mockReturnValue({
        isAllSystemsConnected: true
      });

      render(
        <BindingProvider>
          <TestConsumer />
        </BindingProvider>
      );

      await waitFor(() => {
        expect(mockGetState).toHaveBeenCalledTimes(1);
      });

      // Advance timer by 30 seconds (polling interval)
      await act(async () => {
        jest.advanceTimersByTime(30000);
      });

      await waitFor(() => {
        expect(mockGetState).toHaveBeenCalledTimes(2);
      });

      // Advance another 30 seconds
      await act(async () => {
        jest.advanceTimersByTime(30000);
      });

      await waitFor(() => {
        expect(mockGetState).toHaveBeenCalledTimes(3);
      });
    });

    it('should not poll when systems are not connected', async () => {
      mockUseConnection.mockReturnValue({
        isAllSystemsConnected: false
      });

      render(
        <BindingProvider>
          <TestConsumer />
        </BindingProvider>
      );

      // Initial call on mount
      await waitFor(() => {
        expect(mockGetState).toHaveBeenCalledTimes(1);
      });

      // Advance timer by 10 seconds
      await act(async () => {
        jest.advanceTimersByTime(10000);
      });

      // Should still be 1 because polling is disabled
      expect(mockGetState).toHaveBeenCalledTimes(1);
    });
  });

  describe('State transitions', () => {
    it('should handle BOUND_DISCONNECTED state', async () => {
      mockGetState.mockResolvedValue({
        success: true,
        state: 'BOUND_DISCONNECTED',
        boundProject: {
          projectId: 'proj-1',
          projectName: 'My Project',
          path: '/path/to/project.sasproject'
        },
        engineConnected: false,
        canOperate: false,
        requiredAction: 'connect-engine'
      });

      render(
        <BindingProvider>
          <TestConsumer />
        </BindingProvider>
      );

      await waitFor(() => {
        expect(screen.getByTestId('state').textContent).toBe('BOUND_DISCONNECTED');
        expect(screen.getByTestId('requiredAction').textContent).toBe('connect-engine');
        expect(screen.getByTestId('engineConnected').textContent).toBe('false');
        expect(screen.getByTestId('boundProject').textContent).toBe('My Project');
      });
    });
  });
});

/**
 * Unit tests for TokenUsageDisplay component
 *
 * Tests the token usage display with various data states:
 * - Complete TokenUsageInfo data
 * - Partial/undefined fields (null safety)
 * - All fields as 0
 * - Loading state
 * - Error state
 */

import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import { TokenUsageDisplay } from '../TokenUsageDisplay';
import * as gatewayClient from '../../services/api/gateway-client';
import { TokenUsageInfo } from '../../services/api/gateway-client';

// Mock the gateway client
jest.mock('../../services/api/gateway-client');

const mockGetUsage = gatewayClient.getUsage as jest.MockedFunction<typeof gatewayClient.getUsage>;

// Complete token usage info for testing
const completeUsageInfo: TokenUsageInfo = {
  tier: 'paid',
  tier_display_name: 'Pro',
  daily_used: 5000,
  daily_limit: 10000,
  daily_remaining: 5000,
  monthly_used: 50000,
  monthly_limit: 100000,
  monthly_remaining: 50000,
  daily_requests: 25,
  monthly_requests: 250
};

// Usage info with all zeros
const zeroUsageInfo: TokenUsageInfo = {
  tier: 'free',
  tier_display_name: 'Free',
  daily_used: 0,
  daily_limit: 0,
  daily_remaining: 0,
  monthly_used: 0,
  monthly_limit: 0,
  monthly_remaining: 0,
  daily_requests: 0,
  monthly_requests: 0
};

describe('TokenUsageDisplay', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('Loading state', () => {
    it('should show loading message while fetching usage', async () => {
      // Create a promise that never resolves to keep loading state
      mockGetUsage.mockImplementation(() => new Promise(() => {}));

      render(<TokenUsageDisplay />);

      expect(screen.getByText('Loading usage information...')).toBeTruthy();
    });
  });

  describe('Error state', () => {
    it('should show error message when fetch fails', async () => {
      mockGetUsage.mockResolvedValue({
        success: false,
        error: 'Network error'
      });

      render(<TokenUsageDisplay />);

      await waitFor(() => {
        expect(screen.getByText('Network error')).toBeTruthy();
      });
    });

    it('asks someone who is not signed in to sign in, and reads the usage once they are', async () => {
      mockGetUsage.mockResolvedValue({ success: true, data: completeUsageInfo });
      const { rerender } = render(<TokenUsageDisplay signedIn={false} />);
      expect(screen.getByText('Sign in to see how many tokens you have used.')).toBeTruthy();
      expect(screen.queryByText('Retry')).toBeNull();
      expect(mockGetUsage).not.toHaveBeenCalled();

      rerender(<TokenUsageDisplay signedIn />);
      expect(await screen.findByText('Pro Plan')).toBeTruthy();
    });

    it('should show retry button on error', async () => {
      mockGetUsage.mockResolvedValue({
        success: false,
        error: 'Failed to load'
      });

      render(<TokenUsageDisplay />);

      await waitFor(() => {
        expect(screen.getByText('Retry')).toBeTruthy();
      });
    });
  });

  describe('Complete data rendering', () => {
    it('should render all usage information correctly', async () => {
      mockGetUsage.mockResolvedValue({
        success: true,
        data: completeUsageInfo
      });

      render(<TokenUsageDisplay />);

      await waitFor(() => {
        expect(screen.getByText('Pro Plan')).toBeTruthy();
      });

      // Check daily usage
      expect(screen.getByText('5,000 / 10,000 tokens')).toBeTruthy();
      expect(screen.getByText('5,000 tokens remaining today • Resets at midnight UTC')).toBeTruthy();

      // Check monthly usage
      expect(screen.getByText('50,000 / 100,000 tokens')).toBeTruthy();
      expect(screen.getByText('50,000 tokens remaining this month')).toBeTruthy();

      // Check request stats
      expect(screen.getByText('25 requests')).toBeTruthy();
      expect(screen.getByText('250 requests')).toBeTruthy();
    });

    it('should show upgrade button for free tier', async () => {
      mockGetUsage.mockResolvedValue({
        success: true,
        data: { ...completeUsageInfo, tier: 'free', tier_display_name: 'Free' }
      });

      render(<TokenUsageDisplay />);

      await waitFor(() => {
        expect(screen.getByText('Upgrade to Paid')).toBeTruthy();
      });
    });

    it('should not show upgrade button for paid tier', async () => {
      mockGetUsage.mockResolvedValue({
        success: true,
        data: completeUsageInfo
      });

      render(<TokenUsageDisplay />);

      await waitFor(() => {
        expect(screen.getByText('Pro Plan')).toBeTruthy();
      });

      expect(screen.queryByText('Upgrade to Paid')).toBeNull();
    });
  });

  describe('Null safety - partial/undefined fields', () => {
    it('should handle undefined daily_used without crashing', async () => {
      const partialData = {
        ...completeUsageInfo,
        daily_used: undefined
      } as unknown as TokenUsageInfo;

      mockGetUsage.mockResolvedValue({
        success: true,
        data: partialData
      });

      render(<TokenUsageDisplay />);

      await waitFor(() => {
        // Should render with 0 instead of crashing
        expect(screen.getByText('0 / 10,000 tokens')).toBeTruthy();
      });
    });

    it('should handle undefined daily_limit without crashing', async () => {
      const partialData = {
        ...completeUsageInfo,
        daily_limit: undefined
      } as unknown as TokenUsageInfo;

      mockGetUsage.mockResolvedValue({
        success: true,
        data: partialData
      });

      render(<TokenUsageDisplay />);

      await waitFor(() => {
        // Should render with 0 instead of crashing
        expect(screen.getByText('5,000 / 0 tokens')).toBeTruthy();
      });
    });

    it('should handle undefined monthly fields without crashing', async () => {
      const partialData = {
        ...completeUsageInfo,
        monthly_used: undefined,
        monthly_limit: undefined,
        monthly_remaining: undefined
      } as unknown as TokenUsageInfo;

      mockGetUsage.mockResolvedValue({
        success: true,
        data: partialData
      });

      render(<TokenUsageDisplay />);

      await waitFor(() => {
        expect(screen.getByText('0 / 0 tokens')).toBeTruthy();
        expect(screen.getByText('0 tokens remaining this month')).toBeTruthy();
      });
    });

    it('should handle undefined request counts without crashing', async () => {
      const partialData = {
        ...completeUsageInfo,
        daily_requests: undefined,
        monthly_requests: undefined
      } as unknown as TokenUsageInfo;

      mockGetUsage.mockResolvedValue({
        success: true,
        data: partialData
      });

      render(<TokenUsageDisplay />);

      await waitFor(() => {
        // Both daily and monthly requests should show 0
        const zeroRequests = screen.getAllByText('0 requests');
        expect(zeroRequests.length).toBe(2);
      });
    });

    it('should handle all numeric fields as undefined without crashing', async () => {
      const partialData = {
        tier: 'free',
        tier_display_name: 'Free',
        daily_used: undefined,
        daily_limit: undefined,
        daily_remaining: undefined,
        monthly_used: undefined,
        monthly_limit: undefined,
        monthly_remaining: undefined,
        daily_requests: undefined,
        monthly_requests: undefined
      } as unknown as TokenUsageInfo;

      mockGetUsage.mockResolvedValue({
        success: true,
        data: partialData
      });

      render(<TokenUsageDisplay />);

      await waitFor(() => {
        expect(screen.getByText('Free Plan')).toBeTruthy();
      });

      // All values should default to 0
      const zeroTokens = screen.getAllByText('0 / 0 tokens');
      expect(zeroTokens.length).toBe(2); // Daily and Monthly

      const zeroRequests = screen.getAllByText('0 requests');
      expect(zeroRequests.length).toBe(2); // Daily and Monthly
    });
  });

  describe('Zero values rendering', () => {
    it('should render correctly with all zero values', async () => {
      mockGetUsage.mockResolvedValue({
        success: true,
        data: zeroUsageInfo
      });

      render(<TokenUsageDisplay />);

      await waitFor(() => {
        expect(screen.getByText('Free Plan')).toBeTruthy();
      });

      // Check zero values render correctly
      const zeroTokens = screen.getAllByText('0 / 0 tokens');
      expect(zeroTokens.length).toBe(2);

      expect(screen.getByText('0 tokens remaining today • Resets at midnight UTC')).toBeTruthy();
      expect(screen.getByText('0 tokens remaining this month')).toBeTruthy();

      const zeroRequests = screen.getAllByText('0 requests');
      expect(zeroRequests.length).toBe(2);
    });

    it('should handle division by zero for progress bar gracefully', async () => {
      // When daily_limit is 0, division would cause issues
      mockGetUsage.mockResolvedValue({
        success: true,
        data: zeroUsageInfo
      });

      render(<TokenUsageDisplay />);

      await waitFor(() => {
        expect(screen.getByText('Free Plan')).toBeTruthy();
      });

      // Component should render without errors - progress bars should be at 0%
      // This test passes if no error is thrown
    });
  });

  describe('Progress bar calculations', () => {
    it('should calculate daily progress correctly', async () => {
      const halfUsed: TokenUsageInfo = {
        ...completeUsageInfo,
        daily_used: 5000,
        daily_limit: 10000
      };

      mockGetUsage.mockResolvedValue({
        success: true,
        data: halfUsed
      });

      render(<TokenUsageDisplay />);

      await waitFor(() => {
        expect(screen.getByText('5,000 / 10,000 tokens')).toBeTruthy();
      });
    });

    it('should cap progress at 100% when over limit', async () => {
      const overLimit: TokenUsageInfo = {
        ...completeUsageInfo,
        daily_used: 15000,
        daily_limit: 10000
      };

      mockGetUsage.mockResolvedValue({
        success: true,
        data: overLimit
      });

      render(<TokenUsageDisplay />);

      await waitFor(() => {
        expect(screen.getByText('15,000 / 10,000 tokens')).toBeTruthy();
      });

      // Progress bar should be capped at 100%
      // The component caps this with Math.min(..., 100)
    });
  });
});

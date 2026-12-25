/**
 * Token Usage Display Component
 * Shows the user's current token usage, limits, and subscription tier
 */

import React, { useEffect, useState } from 'react';
import { getUsage, TokenUsageInfo } from '../services/api/gateway-client';
import { plainError } from '../../shared/plain-error';

interface TokenUsageDisplayProps {
  className?: string;
  /** Without an account there is nothing to read, and nothing went wrong. */
  signedIn?: boolean;
}

export const TokenUsageDisplay: React.FC<TokenUsageDisplayProps> = ({ className, signedIn = true }) => {
  const [usage, setUsage] = useState<TokenUsageInfo | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  const fetchUsage = async (): Promise<void> => {
    try {
      setLoading(true);
      setError(null);
      const result = await getUsage();

      if (result.success && result.data) {
        setUsage(result.data);
      } else {
        setError(plainError(result.error, 'Your usage could not be read. Try again later.'));
      }
    } catch (err: any) {
      console.error('[TokenUsageDisplay] Error fetching usage:', err);
      setError(plainError(err.message, 'Your usage could not be read. Try again later.'));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (signedIn) fetchUsage();
  }, [signedIn]);

  if (!signedIn) {
    return (
      <div className={className}>
        <p className="text-sm text-gray-400">Sign in to see how many tokens you have used.</p>
      </div>
    );
  }

  if (loading) {
    return (
      <div className={className}>
        <p className="text-sm text-gray-400">Loading usage information...</p>
      </div>
    );
  }

  if (error) {
    return (
      <div className={className}>
        <p className="text-sm text-red-400">{error}</p>
        <button
          onClick={fetchUsage}
          className="mt-2 px-3 py-1 bg-blue-500 text-white text-sm rounded hover:bg-blue-600"
        >
          Retry
        </button>
      </div>
    );
  }

  if (!usage) {
    return null;
  }

  const dailyPercent = usage.daily_limit ? Math.min(((usage.daily_used ?? 0) / usage.daily_limit) * 100, 100) : 0;
  const monthlyPercent = usage.monthly_limit ? Math.min(((usage.monthly_used ?? 0) / usage.monthly_limit) * 100, 100) : 0;

  return (
    <div className={className}>
      <div className="space-y-4">
        {/* Subscription Tier */}
        <div>
          <h3 className="text-sm font-semibold text-gray-200 mb-2">Subscription Plan</h3>
          <div className="flex items-center justify-between">
            <span className="text-lg font-bold text-white">{usage.tier_display_name} Plan</span>
            {usage.tier === 'free' && (
              <button
                onClick={() => window.electronAPI.shell.openExternal('https://accounts.signalsandsorceryapi.com/user')}
                className="px-3 py-1 bg-gradient-to-r from-purple-500 to-pink-500 text-white text-sm rounded hover:opacity-90"
              >
                Upgrade to Paid
              </button>
            )}
          </div>
        </div>

        {/* Daily Usage */}
        <div>
          <div className="flex justify-between items-center mb-1">
            <h4 className="text-sm font-medium text-gray-300">Daily Usage</h4>
            <span className="text-sm text-gray-400">
              {(usage.daily_used ?? 0).toLocaleString()} / {(usage.daily_limit ?? 0).toLocaleString()} tokens
            </span>
          </div>
          <div className="w-full bg-gray-700 rounded-full h-2.5">
            <div
              className={`h-2.5 rounded-full ${
                dailyPercent >= 90 ? 'bg-red-500' : dailyPercent >= 70 ? 'bg-yellow-500' : 'bg-green-500'
              }`}
              style={{ width: `${dailyPercent}%` }}
            ></div>
          </div>
          <p className="text-xs text-gray-400 mt-1">
            {(usage.daily_remaining ?? 0).toLocaleString()} tokens remaining today • Resets at midnight UTC
          </p>
        </div>

        {/* Monthly Usage */}
        <div>
          <div className="flex justify-between items-center mb-1">
            <h4 className="text-sm font-medium text-gray-300">Monthly Usage</h4>
            <span className="text-sm text-gray-400">
              {(usage.monthly_used ?? 0).toLocaleString()} / {(usage.monthly_limit ?? 0).toLocaleString()} tokens
            </span>
          </div>
          <div className="w-full bg-gray-700 rounded-full h-2.5">
            <div
              className={`h-2.5 rounded-full ${
                monthlyPercent >= 90 ? 'bg-red-500' : monthlyPercent >= 70 ? 'bg-yellow-500' : 'bg-green-500'
              }`}
              style={{ width: `${monthlyPercent}%` }}
            ></div>
          </div>
          <p className="text-xs text-gray-400 mt-1">
            {(usage.monthly_remaining ?? 0).toLocaleString()} tokens remaining this month
          </p>
        </div>

        {/* Request Stats */}
        <div className="pt-3 border-t border-gray-700">
          <h4 className="text-xs font-medium text-gray-400 mb-2">Request Statistics</h4>
          <div className="grid grid-cols-2 gap-4 text-sm">
            <div>
              <p className="text-gray-400">Today:</p>
              <p className="text-white font-semibold">{usage.daily_requests ?? 0} requests</p>
            </div>
            <div>
              <p className="text-gray-400">This Month:</p>
              <p className="text-white font-semibold">{usage.monthly_requests ?? 0} requests</p>
            </div>
          </div>
        </div>

        {/* Refresh Button */}
        <button
          onClick={fetchUsage}
          className="w-full px-3 py-2 bg-gray-700 text-gray-200 text-sm rounded hover:bg-gray-600"
        >
          Refresh Usage
        </button>
      </div>
    </div>
  );
};

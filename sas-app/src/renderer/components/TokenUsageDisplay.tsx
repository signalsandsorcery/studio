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
        <p className="text-xs text-sas-muted">Sign in to see how many tokens you have used.</p>
      </div>
    );
  }

  if (loading) {
    return (
      <div className={className}>
        <p className="text-xs text-sas-muted">Loading usage information...</p>
      </div>
    );
  }

  if (error) {
    return (
      <div className={className}>
        <p className="text-xs text-sas-danger">{error}</p>
        <button
          onClick={fetchUsage}
          className="mt-2 sas-btn-secondary"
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
          <h3 className="text-xs font-mono uppercase tracking-wider text-sas-muted mb-1.5">Subscription Plan</h3>
          <div className="flex items-center justify-between gap-2">
            <span className="text-base font-display tracking-wide text-sas-text">{usage.tier_display_name} Plan</span>
            {usage.tier === 'free' && (
              <button
                onClick={() => window.electronAPI.shell.openExternal('https://accounts.signalsandsorceryapi.com/user')}
                className="px-3 py-1 bg-sas-accent hover:bg-sas-accent-hover text-sas-bg text-xs font-mono font-semibold uppercase tracking-wider rounded transition-colors"
              >
                ✦ Upgrade to Paid
              </button>
            )}
          </div>
        </div>

        {/* Daily Usage */}
        <div>
          <div className="flex justify-between items-center mb-1">
            <h4 className="text-xs font-medium text-sas-text">Daily Usage</h4>
            <span className="text-xs font-mono text-sas-muted tabular-nums">
              {(usage.daily_used ?? 0).toLocaleString()} / {(usage.daily_limit ?? 0).toLocaleString()} tokens
            </span>
          </div>
          <div className="w-full bg-sas-panel border border-sas-border rounded-full h-2.5 overflow-hidden">
            <div
              className={`h-full rounded-full ${
                dailyPercent >= 90 ? 'bg-sas-danger' : dailyPercent >= 70 ? 'bg-sas-brass' : 'bg-sas-accent'
              }`}
              style={{ width: `${dailyPercent}%` }}
            ></div>
          </div>
          <p className="text-[11px] text-sas-muted mt-1">
            {(usage.daily_remaining ?? 0).toLocaleString()} tokens remaining today • Resets at midnight UTC
          </p>
        </div>

        {/* Monthly Usage */}
        <div>
          <div className="flex justify-between items-center mb-1">
            <h4 className="text-xs font-medium text-sas-text">Monthly Usage</h4>
            <span className="text-xs font-mono text-sas-muted tabular-nums">
              {(usage.monthly_used ?? 0).toLocaleString()} / {(usage.monthly_limit ?? 0).toLocaleString()} tokens
            </span>
          </div>
          <div className="w-full bg-sas-panel border border-sas-border rounded-full h-2.5 overflow-hidden">
            <div
              className={`h-full rounded-full ${
                monthlyPercent >= 90 ? 'bg-sas-danger' : monthlyPercent >= 70 ? 'bg-sas-brass' : 'bg-sas-accent'
              }`}
              style={{ width: `${monthlyPercent}%` }}
            ></div>
          </div>
          <p className="text-[11px] text-sas-muted mt-1">
            {(usage.monthly_remaining ?? 0).toLocaleString()} tokens remaining this month
          </p>
        </div>

        {/* Request Stats */}
        <div className="pt-3 border-t border-sas-border/70">
          <h4 className="text-[11px] font-mono uppercase tracking-wider text-sas-muted mb-2">Request Statistics</h4>
          <div className="grid grid-cols-2 gap-3 text-xs">
            <div className="p-2 bg-sas-panel border border-sas-border/70 rounded">
              <p className="text-sas-muted">Today</p>
              <p className="text-sas-text font-mono font-semibold mt-0.5">{usage.daily_requests ?? 0} requests</p>
            </div>
            <div className="p-2 bg-sas-panel border border-sas-border/70 rounded">
              <p className="text-sas-muted">This Month</p>
              <p className="text-sas-text font-mono font-semibold mt-0.5">{usage.monthly_requests ?? 0} requests</p>
            </div>
          </div>
        </div>

        {/* Refresh Button */}
        <button
          onClick={fetchUsage}
          className="w-full sas-btn-secondary py-2"
        >
          Refresh Usage
        </button>
      </div>
    </div>
  );
};

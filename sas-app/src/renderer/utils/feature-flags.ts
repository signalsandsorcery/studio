/**
 * Feature Flag Management
 * 
 * Centralized feature flag system for gradual rollout of new features
 */

export interface FeatureFlags {
  layeredArchitecture: boolean;
  conversationTracking: boolean;
  debugMode: boolean;
  // Add more feature flags as needed
}

// Default feature flag values
const DEFAULT_FLAGS: FeatureFlags = {
  layeredArchitecture: false, // Off by default for backward compatibility
  conversationTracking: true,  // On by default for development
  debugMode: process.env.NODE_ENV === 'development'
};

// Feature flag descriptions for UI
export const FEATURE_FLAG_DESCRIPTIONS: Record<keyof FeatureFlags, { name: string; description: string }> = {
  layeredArchitecture: {
    name: 'Layered Architecture',
    description: 'Enable new modular architecture with improved validation and retry logic'
  },
  conversationTracking: {
    name: 'Conversation Tracking',
    description: 'Track conversation flow for debugging and analysis'
  },
  debugMode: {
    name: 'Debug Mode',
    description: 'Enable detailed logging and debug information'
  }
};

class FeatureFlagManager {
  private flags: FeatureFlags;
  private listeners: Array<(flags: FeatureFlags) => void> = [];

  constructor() {
    this.flags = this.loadFlags();
  }

  /**
   * Get current feature flags
   */
  getFlags(): FeatureFlags {
    return { ...this.flags };
  }

  /**
   * Check if a specific feature is enabled
   */
  isEnabled(feature: keyof FeatureFlags): boolean {
    return this.flags[feature];
  }

  /**
   * Update feature flags
   */
  setFlags(updates: Partial<FeatureFlags>): void {
    this.flags = { ...this.flags, ...updates };
    this.saveFlags();
    this.notifyListeners();
  }

  /**
   * Reset to default flags
   */
  resetToDefaults(): void {
    this.flags = { ...DEFAULT_FLAGS };
    this.saveFlags();
    this.notifyListeners();
  }

  /**
   * Add a listener for flag changes
   */
  addListener(callback: (flags: FeatureFlags) => void): () => void {
    this.listeners.push(callback);
    // Return unsubscribe function
    return () => {
      const index = this.listeners.indexOf(callback);
      if (index >= 0) {
        this.listeners.splice(index, 1);
      }
    };
  }

  /**
   * Get rollout percentage for gradual rollout
   * This could be based on user ID, random selection, etc.
   */
  getRolloutPercentage(feature: keyof FeatureFlags): number {
    // For now, return 0 or 100 based on flag
    return this.flags[feature] ? 100 : 0;
  }

  /**
   * Check if user is in rollout group
   * @param feature - Feature to check
   * @param userId - User identifier for consistent rollout
   */
  isInRolloutGroup(feature: keyof FeatureFlags, userId?: string): boolean {
    const percentage = this.getRolloutPercentage(feature);
    
    if (percentage === 0) return false;
    if (percentage === 100) return true;
    
    // For gradual rollout, use consistent hashing based on user ID
    if (userId) {
      const hash = this.simpleHash(userId + feature);
      return (hash % 100) < percentage;
    }
    
    // No user ID, use random selection
    return Math.random() * 100 < percentage;
  }

  private loadFlags(): FeatureFlags {
    try {
      const stored = localStorage.getItem('featureFlags');
      if (stored) {
        return { ...DEFAULT_FLAGS, ...JSON.parse(stored) };
      }
    } catch (error) {
      console.error('Failed to load feature flags:', error);
    }
    return { ...DEFAULT_FLAGS };
  }

  private saveFlags(): void {
    try {
      localStorage.setItem('featureFlags', JSON.stringify(this.flags));
    } catch (error) {
      console.error('Failed to save feature flags:', error);
    }
  }

  private notifyListeners(): void {
    const currentFlags = this.getFlags();
    this.listeners.forEach(listener => {
      try {
        listener(currentFlags);
      } catch (error) {
        console.error('Feature flag listener error:', error);
      }
    });
  }

  private simpleHash(str: string): number {
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
      const char = str.charCodeAt(i);
      hash = ((hash << 5) - hash) + char;
      hash = hash & hash; // Convert to 32-bit integer
    }
    return Math.abs(hash);
  }
}

// Singleton instance
export const featureFlags = new FeatureFlagManager();

// React hook for feature flags
export function useFeatureFlag(feature: keyof FeatureFlags): boolean {
  const [enabled, setEnabled] = React.useState(() => featureFlags.isEnabled(feature));

  React.useEffect(() => {
    const unsubscribe = featureFlags.addListener((flags) => {
      setEnabled(flags[feature]);
    });
    return unsubscribe;
  }, [feature]);

  return enabled;
}

// React hook for all feature flags
export function useFeatureFlags(): FeatureFlags {
  const [flags, setFlags] = React.useState(() => featureFlags.getFlags());

  React.useEffect(() => {
    const unsubscribe = featureFlags.addListener(setFlags);
    return unsubscribe;
  }, []);

  return flags;
}

// Helper to check if we're in development mode
export function isDevelopment(): boolean {
  return process.env.NODE_ENV === 'development';
}

// Helper to check if we're in test mode
export function isTest(): boolean {
  return process.env.NODE_ENV === 'test';
}

// Import React for hooks
import React from 'react';
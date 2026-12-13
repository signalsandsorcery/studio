/**
 * Tests for feature-flags.ts
 *
 * We test the exported singleton `featureFlags` directly.
 * Between tests we call `resetToDefaults()` to ensure clean state.
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';

// ---------------------------------------------------------------------------
// Mock localStorage before any import touches it
// ---------------------------------------------------------------------------
const localStorageStore: Record<string, string> = {};

const localStorageMock = {
  getItem: jest.fn((key: string): string | null => localStorageStore[key] ?? null),
  setItem: jest.fn((key: string, value: string): void => {
    localStorageStore[key] = value;
  }),
  removeItem: jest.fn((key: string): void => {
    delete localStorageStore[key];
  }),
  clear: jest.fn((): void => {
    for (const key of Object.keys(localStorageStore)) {
      delete localStorageStore[key];
    }
  }),
  length: 0,
  key: jest.fn((): string | null => null),
};

Object.defineProperty(globalThis, 'localStorage', { value: localStorageMock, writable: true });

// Mock React (imported at bottom of feature-flags.ts for hooks)
jest.mock('react', () => ({
  useState: jest.fn((init: unknown) => [typeof init === 'function' ? (init as () => unknown)() : init, jest.fn()]),
  useEffect: jest.fn(),
}));

import {
  featureFlags,
  isDevelopment,
  isTest,
  type FeatureFlags,
} from '../feature-flags';

describe('FeatureFlagManager', () => {
  beforeEach(() => {
    // Reset singleton state to defaults
    featureFlags.resetToDefaults();
    // Clear mock call counts but keep implementations
    jest.clearAllMocks();
    // Re-apply implementations since clearAllMocks removes them
    localStorageMock.getItem.mockImplementation((key: string): string | null => localStorageStore[key] ?? null);
    localStorageMock.setItem.mockImplementation((key: string, value: string): void => {
      localStorageStore[key] = value;
    });
    localStorageMock.removeItem.mockImplementation((key: string): void => {
      delete localStorageStore[key];
    });
  });

  // -----------------------------------------------------------------------
  // getFlags
  // -----------------------------------------------------------------------
  describe('getFlags', () => {
    it('should return a copy of the current flags (not a reference)', () => {
      const flags1 = featureFlags.getFlags();
      const flags2 = featureFlags.getFlags();

      expect(flags1).toEqual(flags2);
      expect(flags1).not.toBe(flags2); // different object references
    });

    it('should return defaults after reset', () => {
      const flags = featureFlags.getFlags();

      expect(flags.layeredArchitecture).toBe(false);
      expect(flags.conversationTracking).toBe(true);
      expect(typeof flags.debugMode).toBe('boolean');
    });
  });

  // -----------------------------------------------------------------------
  // isEnabled
  // -----------------------------------------------------------------------
  describe('isEnabled', () => {
    it('should return true for an enabled flag', () => {
      // conversationTracking defaults to true
      expect(featureFlags.isEnabled('conversationTracking')).toBe(true);
    });

    it('should return false for a disabled flag', () => {
      // layeredArchitecture defaults to false
      expect(featureFlags.isEnabled('layeredArchitecture')).toBe(false);
    });

    it('should reflect changes after setFlags', () => {
      featureFlags.setFlags({ layeredArchitecture: true });
      expect(featureFlags.isEnabled('layeredArchitecture')).toBe(true);
    });
  });

  // -----------------------------------------------------------------------
  // setFlags
  // -----------------------------------------------------------------------
  describe('setFlags', () => {
    it('should partially update flags', () => {
      featureFlags.setFlags({ layeredArchitecture: true });

      expect(featureFlags.isEnabled('layeredArchitecture')).toBe(true);
      // other flags remain unchanged
      expect(featureFlags.isEnabled('conversationTracking')).toBe(true);
    });

    it('should persist updated flags to localStorage', () => {
      featureFlags.setFlags({ layeredArchitecture: true });

      expect(localStorageMock.setItem).toHaveBeenCalled();
      const stored = JSON.parse(localStorageStore['featureFlags']);
      expect(stored.layeredArchitecture).toBe(true);
    });

    it('should notify listeners when flags change', () => {
      const listener = jest.fn<(flags: FeatureFlags) => void>();
      featureFlags.addListener(listener);

      featureFlags.setFlags({ layeredArchitecture: true });

      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith(
        expect.objectContaining({ layeredArchitecture: true })
      );
    });
  });

  // -----------------------------------------------------------------------
  // resetToDefaults
  // -----------------------------------------------------------------------
  describe('resetToDefaults', () => {
    it('should reset flags to their default values', () => {
      featureFlags.setFlags({ layeredArchitecture: true, conversationTracking: false });

      featureFlags.resetToDefaults();

      expect(featureFlags.isEnabled('layeredArchitecture')).toBe(false);
      expect(featureFlags.isEnabled('conversationTracking')).toBe(true);
    });

    it('should persist the reset to localStorage', () => {
      featureFlags.setFlags({ layeredArchitecture: true });
      jest.clearAllMocks();
      // Re-apply implementations
      localStorageMock.setItem.mockImplementation((key: string, value: string): void => {
        localStorageStore[key] = value;
      });

      featureFlags.resetToDefaults();

      expect(localStorageMock.setItem).toHaveBeenCalled();
    });

    it('should notify listeners after reset', () => {
      const listener = jest.fn<(flags: FeatureFlags) => void>();
      featureFlags.addListener(listener);

      featureFlags.resetToDefaults();

      expect(listener).toHaveBeenCalledTimes(1);
    });
  });

  // -----------------------------------------------------------------------
  // addListener / unsubscribe
  // -----------------------------------------------------------------------
  describe('listeners', () => {
    it('addListener should return an unsubscribe function', () => {
      const listener = jest.fn<(flags: FeatureFlags) => void>();
      const unsub = featureFlags.addListener(listener);

      featureFlags.setFlags({ layeredArchitecture: true });
      expect(listener).toHaveBeenCalledTimes(1);

      unsub();
      featureFlags.setFlags({ layeredArchitecture: false });
      // Should still be 1 -- no second call after unsubscribe
      expect(listener).toHaveBeenCalledTimes(1);
    });

    it('should support multiple listeners', () => {
      const listener1 = jest.fn<(flags: FeatureFlags) => void>();
      const listener2 = jest.fn<(flags: FeatureFlags) => void>();
      featureFlags.addListener(listener1);
      featureFlags.addListener(listener2);

      featureFlags.setFlags({ layeredArchitecture: true });

      expect(listener1).toHaveBeenCalledTimes(1);
      expect(listener2).toHaveBeenCalledTimes(1);
    });

    it('should not throw if a listener errors', () => {
      const badListener = jest.fn<(flags: FeatureFlags) => void>().mockImplementation(() => {
        throw new Error('listener boom');
      });
      const goodListener = jest.fn<(flags: FeatureFlags) => void>();

      featureFlags.addListener(badListener);
      featureFlags.addListener(goodListener);

      // Should not throw
      expect(() => featureFlags.setFlags({ layeredArchitecture: true })).not.toThrow();
      // The second listener should still be called despite the first throwing
      expect(goodListener).toHaveBeenCalledTimes(1);
    });
  });

  // -----------------------------------------------------------------------
  // getRolloutPercentage / isInRolloutGroup
  // -----------------------------------------------------------------------
  describe('rollout', () => {
    it('getRolloutPercentage should return 100 for enabled flags', () => {
      expect(featureFlags.getRolloutPercentage('conversationTracking')).toBe(100);
    });

    it('getRolloutPercentage should return 0 for disabled flags', () => {
      expect(featureFlags.getRolloutPercentage('layeredArchitecture')).toBe(0);
    });

    it('isInRolloutGroup should return true when flag is enabled', () => {
      expect(featureFlags.isInRolloutGroup('conversationTracking', 'user123')).toBe(true);
    });

    it('isInRolloutGroup should return false when flag is disabled', () => {
      expect(featureFlags.isInRolloutGroup('layeredArchitecture', 'user123')).toBe(false);
    });
  });

  // -----------------------------------------------------------------------
  // Utility exports
  // -----------------------------------------------------------------------
  describe('utility functions', () => {
    it('isDevelopment should return false in test env', () => {
      expect(isDevelopment()).toBe(false);
    });

    it('isTest should return true in test env', () => {
      expect(isTest()).toBe(true);
    });
  });
});

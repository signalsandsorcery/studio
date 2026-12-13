/**
 * Funnel ID tests.
 *
 * Verifies the get/getOrCreate/clear contract: persistence across calls,
 * single ID per install, and graceful behavior when storage returns
 * non-string garbage.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';

// Mock electron-store with a single shared in-memory store object so multiple
// `new Store()` calls in the module under test see the same backing data.
const mockStore = {
  get: jest.fn(),
  set: jest.fn(),
  delete: jest.fn(),
  has: jest.fn(),
};

jest.mock('electron-store', () => {
  return jest.fn().mockImplementation(() => mockStore);
});

// Mock uuid so the assertions are deterministic. The real uuid contract is
// covered by the uuid package's own tests.
let nextUuid = 'fixed-uuid-1';
jest.mock('uuid', () => ({
  v4: jest.fn(() => nextUuid),
}));

import { getFunnelId, getOrCreateFunnelId, clearFunnelId } from '../funnel-id';

describe('funnel-id', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    nextUuid = 'fixed-uuid-1';
  });

  describe('getFunnelId', () => {
    it('returns the persisted value when present', () => {
      mockStore.get.mockReturnValue('existing-funnel-uuid');
      expect(getFunnelId()).toBe('existing-funnel-uuid');
      expect(mockStore.get).toHaveBeenCalledWith('auth.funnelId');
    });

    it('returns null when storage is empty', () => {
      mockStore.get.mockReturnValue(undefined);
      expect(getFunnelId()).toBeNull();
    });

    it('returns null when storage returns non-string garbage', () => {
      mockStore.get.mockReturnValue({ not: 'a string' });
      expect(getFunnelId()).toBeNull();
    });

    it('returns null when storage returns an empty string', () => {
      mockStore.get.mockReturnValue('');
      expect(getFunnelId()).toBeNull();
    });
  });

  describe('getOrCreateFunnelId', () => {
    it('returns the existing value without writing', () => {
      mockStore.get.mockReturnValue('already-here');

      const result = getOrCreateFunnelId();

      expect(result).toBe('already-here');
      expect(mockStore.set).not.toHaveBeenCalled();
    });

    it('mints and persists a new UUID when storage is empty', () => {
      mockStore.get.mockReturnValue(undefined);

      const result = getOrCreateFunnelId();

      expect(result).toBe('fixed-uuid-1');
      expect(mockStore.set).toHaveBeenCalledWith('auth.funnelId', 'fixed-uuid-1');
    });
  });

  describe('clearFunnelId', () => {
    it('deletes the storage key', () => {
      clearFunnelId();
      expect(mockStore.delete).toHaveBeenCalledWith('auth.funnelId');
    });
  });
});

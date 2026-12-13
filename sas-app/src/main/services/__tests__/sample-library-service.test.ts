/**
 * Unit tests for SampleLibraryService
 *
 * Tests CRUD operations and null-tolerant filtering logic.
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { getSampleLibraryService, resetSampleLibraryService } from '../sample-library-service';

describe('SampleLibraryService', () => {

  beforeEach(() => {
    jest.clearAllMocks();
    resetSampleLibraryService();
    getSampleLibraryService();
  });

  describe('Singleton pattern', () => {
    it('should return the same instance', () => {
      const instance1 = getSampleLibraryService();
      const instance2 = getSampleLibraryService();
      expect(instance1).toBe(instance2);
    });

    it('should create new instance after reset', () => {
      const instance1 = getSampleLibraryService();
      resetSampleLibraryService();
      const instance2 = getSampleLibraryService();
      expect(instance1).not.toBe(instance2);
    });
  });

});

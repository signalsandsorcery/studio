/**
 * Tests for duplicate track creation prevention
 */

// Using Jest instead of Vitest
import { DuplicatePreventionTracker } from '../renderer/services/DuplicatePreventionTracker';

describe('Duplicate Prevention', () => {
  let tracker: DuplicatePreventionTracker;

  beforeEach(() => {
    tracker = new DuplicatePreventionTracker();
  });

  describe('DuplicatePreventionTracker', () => {
    it('should detect duplicate operations within time window', () => {
      const tool = 'dsl_track_create';
      const params = { name: 'bam' };

      // First call should not be duplicate
      expect(tracker.isDuplicate(tool, params)).toBe(false);
      tracker.trackOperation(tool, params);

      // Second call within window should be duplicate
      expect(tracker.isDuplicate(tool, params)).toBe(true);
    });

    it('should not flag different operations as duplicates', () => {
      tracker.trackOperation('dsl_track_create', { name: 'track1' });

      // Different tool
      expect(tracker.isDuplicate('dsl_track_delete', { name: 'track1' })).toBe(false);

      // Different params
      expect(tracker.isDuplicate('dsl_track_create', { name: 'track2' })).toBe(false);
    });

    it('should allow same operation after time window expires', async () => {
      const tool = 'dsl_track_create';
      const params = { name: 'test' };

      tracker.trackOperation(tool, params);
      expect(tracker.isDuplicate(tool, params)).toBe(true);

      // Wait for window to expire (using shorter window for testing)
      const originalWindow = (tracker as any).DEDUP_WINDOW_MS;
      (tracker as any).DEDUP_WINDOW_MS = 100; // 100ms for testing

      await new Promise(resolve => setTimeout(resolve, 150));

      // Should no longer be duplicate
      expect(tracker.isDuplicate(tool, params)).toBe(false);

      // Restore original window
      (tracker as any).DEDUP_WINDOW_MS = originalWindow;
    });

    it('should handle normalized parameter comparison', () => {
      // Track with params in one order
      tracker.trackOperation('dsl_track_create', { name: 'test', role: 'bass' });

      // Check with params in different order - should still be duplicate
      expect(tracker.isDuplicate('dsl_track_create', { role: 'bass', name: 'test' })).toBe(true);
    });

    it('should clean up old operations', () => {
      // Track many operations
      for (let i = 0; i < 150; i++) {
        tracker.trackOperation('dsl_track_create', { name: `track${i}` });
      }

      const stats = tracker.getStats();
      // Should not exceed MAX_TRACKED (100)
      expect(stats.tracked).toBeLessThanOrEqual(100);
    });
  });

  describe('Rapid successive calls', () => {
    it('should handle rapid successive calls correctly', async () => {
      const calls = [
        { tool: 'dsl_track_create', params: { name: 'track1' } },
        { tool: 'dsl_track_create', params: { name: 'track2' } },
        { tool: 'dsl_track_create', params: { name: 'track1' } } // Duplicate
      ];

      const executed: string[] = [];

      for (const call of calls) {
        if (!tracker.isDuplicate(call.tool, call.params)) {
          tracker.trackOperation(call.tool, call.params);
          executed.push(call.params.name);
        }
      }

      // Should have executed only unique operations
      expect(executed).toEqual(['track1', 'track2']);
    });
  });
});

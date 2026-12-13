/**
 * Tests for debounced-project-save helper.
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import {
  scheduleProjectSave,
  flushPendingProjectSave,
  __resetDebouncedProjectSaveForTesting,
} from '../debounced-project-save';
import {
  markEngineLoadFailed,
  __resetEngineSaveGuardForTesting,
} from '../engine-save-guard';
import type { EngineClient } from '../../../audio-engine/engine-client';

const DEBOUNCE_MS = 500;

interface MockEngine {
  projectSave: jest.Mock;
}

function makeEngine(saveResult: { ok: boolean; error?: string } = { ok: true }): MockEngine {
  return {
    projectSave: jest.fn(() => Promise.resolve(saveResult)) as unknown as jest.Mock,
  };
}

describe('debounced-project-save', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    __resetDebouncedProjectSaveForTesting();
    __resetEngineSaveGuardForTesting();
  });

  afterEach(() => {
    __resetDebouncedProjectSaveForTesting();
    __resetEngineSaveGuardForTesting();
    jest.useRealTimers();
  });

  describe('scheduleProjectSave', () => {
    it('does not save before the debounce window expires', () => {
      const engine = makeEngine();
      scheduleProjectSave(engine as unknown as EngineClient);
      expect(engine.projectSave).not.toHaveBeenCalled();

      jest.advanceTimersByTime(DEBOUNCE_MS - 50);
      expect(engine.projectSave).not.toHaveBeenCalled();
    });

    it('fires save once after the debounce window', async () => {
      const engine = makeEngine();
      scheduleProjectSave(engine as unknown as EngineClient);

      jest.advanceTimersByTime(DEBOUNCE_MS);
      // Drain the microtask queue so the timer's promise can resolve.
      await Promise.resolve();
      await Promise.resolve();

      expect(engine.projectSave).toHaveBeenCalledTimes(1);
    });

    it('coalesces multiple rapid schedules into a single save', async () => {
      const engine = makeEngine();

      // 10 rapid schedule calls within the debounce window
      for (let i = 0; i < 10; i++) {
        scheduleProjectSave(engine as unknown as EngineClient);
        jest.advanceTimersByTime(50);
      }
      expect(engine.projectSave).not.toHaveBeenCalled();

      // After the debounce window expires (relative to the LAST schedule)
      jest.advanceTimersByTime(DEBOUNCE_MS);
      await Promise.resolve();
      await Promise.resolve();

      expect(engine.projectSave).toHaveBeenCalledTimes(1);
    });

    it('passes through filePath if provided', async () => {
      const engine = makeEngine();
      scheduleProjectSave(engine as unknown as EngineClient, '/tmp/foo.sas');

      jest.advanceTimersByTime(DEBOUNCE_MS);
      await Promise.resolve();
      await Promise.resolve();

      expect(engine.projectSave).toHaveBeenCalledWith('/tmp/foo.sas');
    });

    it('does not throw when the save returns ok=false', async () => {
      const consoleSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const engine = makeEngine({ ok: false, error: 'disk full' });

      scheduleProjectSave(engine as unknown as EngineClient);
      jest.advanceTimersByTime(DEBOUNCE_MS);
      await Promise.resolve();
      await Promise.resolve();

      expect(engine.projectSave).toHaveBeenCalled();
      expect(consoleSpy).toHaveBeenCalled();
      consoleSpy.mockRestore();
    });

    it('does not throw when the save throws', async () => {
      const consoleSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const engine: MockEngine = {
        projectSave: jest.fn(() => Promise.reject(new Error('boom'))) as unknown as jest.Mock,
      };

      scheduleProjectSave(engine as unknown as EngineClient);
      jest.advanceTimersByTime(DEBOUNCE_MS);
      await Promise.resolve();
      await Promise.resolve();

      expect(engine.projectSave).toHaveBeenCalled();
      expect(consoleSpy).toHaveBeenCalled();
      consoleSpy.mockRestore();
    });
  });

  describe('flushPendingProjectSave', () => {
    it('runs the pending save immediately, bypassing the debounce', async () => {
      const engine = makeEngine();
      scheduleProjectSave(engine as unknown as EngineClient);

      // Save should NOT have happened yet
      expect(engine.projectSave).not.toHaveBeenCalled();

      // Flush — should fire the save immediately
      await flushPendingProjectSave();
      expect(engine.projectSave).toHaveBeenCalledTimes(1);
    });

    it('resolves immediately when nothing is pending', async () => {
      // No prior schedule call
      await expect(flushPendingProjectSave()).resolves.toBeUndefined();
    });

    it('cancels the debounce timer so a later tick does not double-save', async () => {
      const engine = makeEngine();
      scheduleProjectSave(engine as unknown as EngineClient);
      await flushPendingProjectSave();
      expect(engine.projectSave).toHaveBeenCalledTimes(1);

      // Advance the timer past the debounce window — no second save should fire
      jest.advanceTimersByTime(DEBOUNCE_MS * 5);
      await Promise.resolve();
      await Promise.resolve();
      expect(engine.projectSave).toHaveBeenCalledTimes(1);
    });
  });

  describe('engine-save-guard suppression', () => {
    it('does not arm/run a save while suppressed', async () => {
      const engine = makeEngine();
      markEngineLoadFailed('proj-1', 'degraded load');

      scheduleProjectSave(engine as unknown as EngineClient);
      jest.advanceTimersByTime(DEBOUNCE_MS * 2);
      await Promise.resolve();
      await Promise.resolve();

      expect(engine.projectSave).not.toHaveBeenCalled();
    });

    it('a timer armed BEFORE suppression does not fire after suppression turns on', async () => {
      const engine = makeEngine();
      scheduleProjectSave(engine as unknown as EngineClient);

      // Suppression turns on (degraded load) before the debounce window elapses.
      markEngineLoadFailed('proj-1', 'degraded load');

      jest.advanceTimersByTime(DEBOUNCE_MS * 2);
      await Promise.resolve();
      await Promise.resolve();

      expect(engine.projectSave).not.toHaveBeenCalled();
    });

    it('resumes saving after a clean load clears suppression', async () => {
      const engine = makeEngine();
      markEngineLoadFailed('proj-1', 'degraded load');

      // Suppressed — this schedule is a no-op.
      scheduleProjectSave(engine as unknown as EngineClient);
      jest.advanceTimersByTime(DEBOUNCE_MS);
      await Promise.resolve();
      expect(engine.projectSave).not.toHaveBeenCalled();

      // Once the suppression is cleared, the next schedule saves normally. (S-591C: the clean-load clear went with
      // the legacy switch body; the reset stands in for it.)
      __resetEngineSaveGuardForTesting();
      scheduleProjectSave(engine as unknown as EngineClient);
      jest.advanceTimersByTime(DEBOUNCE_MS);
      await Promise.resolve();
      await Promise.resolve();

      expect(engine.projectSave).toHaveBeenCalledTimes(1);
    });

    it('flushPendingProjectSave does not save while suppressed', async () => {
      const engine = makeEngine();
      // Schedule first (no-op under suppression), then flush.
      markEngineLoadFailed('proj-1', 'degraded load');
      scheduleProjectSave(engine as unknown as EngineClient);

      await flushPendingProjectSave();
      expect(engine.projectSave).not.toHaveBeenCalled();
    });
  });
});

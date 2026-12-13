/**
 * Tests for engine-save-guard — the suppression flag that preserves the engine
 * working file when a project load fails/degrades.
 */

import { describe, it, expect, beforeEach } from '@jest/globals';
import {
  isEngineSaveSuppressed,
  markEngineLoadFailed,
  getEngineSaveGuardState,
  __resetEngineSaveGuardForTesting,
} from '../engine-save-guard';

describe('engine-save-guard', () => {
  beforeEach(() => {
    __resetEngineSaveGuardForTesting();
  });

  it('is not suppressed by default', () => {
    expect(isEngineSaveSuppressed()).toBe(false);
    expect(getEngineSaveGuardState()).toEqual({
      suppressed: false,
      projectId: null,
      reason: null,
    });
  });

  it('suppresses after a failed load and records id + reason', () => {
    markEngineLoadFailed('proj-1', 'corrupt working file');
    expect(isEngineSaveSuppressed()).toBe(true);
    expect(getEngineSaveGuardState()).toEqual({
      suppressed: true,
      projectId: 'proj-1',
      reason: 'corrupt working file',
    });
  });

  it('a second failure overwrites the recorded id/reason and stays suppressed', () => {
    markEngineLoadFailed('proj-A', 'first');
    markEngineLoadFailed('proj-B', 'second');
    expect(isEngineSaveSuppressed()).toBe(true);
    expect(getEngineSaveGuardState()).toEqual({
      suppressed: true,
      projectId: 'proj-B',
      reason: 'second',
    });
  });

  it('__resetEngineSaveGuardForTesting clears all fields', () => {
    markEngineLoadFailed('proj-1', 'boom');
    __resetEngineSaveGuardForTesting();
    expect(getEngineSaveGuardState()).toEqual({
      suppressed: false,
      projectId: null,
      reason: null,
    });
  });
});

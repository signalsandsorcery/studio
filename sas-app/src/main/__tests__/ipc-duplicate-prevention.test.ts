/**
 * Tests for IPCDuplicatePrevention
 *
 * Verifies the IPC-level request deduplication:
 * - First call returns null (no duplicate)
 * - Subsequent identical calls within window return cached promise
 * - Different params return null
 * - Expired entries return null
 * - Special key generation for track/scene/folder create
 * - Non-deterministic ops bypass dedup
 * - cleanup() removes stale entries
 * - getStats() returns correct data
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { IPCDuplicatePrevention } from '../ipc-duplicate-prevention';

describe('IPCDuplicatePrevention', () => {
  let dedup: IPCDuplicatePrevention;

  beforeEach(() => {
    jest.useFakeTimers();
    dedup = new IPCDuplicatePrevention();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it.each([
    ['recording_sessions', {}],
    ['recording_sessions', { sessionId: 'take' }],
    ['sas_history_list', {}],
    ['sas_inspect_history', {}],
    ['midi_read_notes', { trackId: 't1' }],
    ['recording_tracks', {}],
  ] as Array<[string, Record<string, string>]>)('never replays a previous document response for %s', async (method, params) => {
    const old = Promise.resolve({ project: 'A' });
    dedup.trackRequest(method, params, old);
    expect(dedup.getDuplicatePromise(method, params)).toBeNull();
    await old;
    expect(dedup.getDuplicatePromise(method, params)).toBeNull();
    expect(dedup.getStats().pending).toBe(0);
  });

  it('still deduplicates destructive take operations', () => {
    const old = Promise.resolve({ success: true });
    const params = { sessionId: 'take' };
    dedup.trackRequest('recording_session_retire', params, old);
    expect(dedup.getDuplicatePromise('recording_session_retire', params)).toBe(old);
  });

  it.each([true, false])('retains a replacement request after earlier cleanup (rejection %s)', async (rejected) => {
    const key = 'recording_store_resolve';
    const params = { kind: 'retry' };
    let settle!: () => void;
    const first = new Promise<void>((resolve, reject) => { settle = rejected ? () => reject(new Error('failed')) : resolve; });
    dedup.trackRequest(key, params, first);
    jest.advanceTimersByTime(4000);
    settle();
    await first.catch(() => undefined);
    jest.advanceTimersByTime(1100);
    expect(dedup.getDuplicatePromise(key, params)).toBeNull();
    const replacement = new Promise<void>(() => {});
    dedup.trackRequest(key, params, replacement);
    jest.advanceTimersByTime(4000);
    expect(dedup.getDuplicatePromise(key, params)).toBe(replacement);
  });

  // --- Basic dedup behavior ---

  it('getDuplicatePromise() returns null on first call (no duplicate)', () => {
    const result = dedup.getDuplicatePromise('dsl_play', {});
    expect(result).toBeNull();
  });

  it('after trackRequest(), getDuplicatePromise() returns the same promise within 5s', () => {
    const promise = Promise.resolve({ success: true });
    dedup.trackRequest('dsl_play', {}, promise);

    const dup = dedup.getDuplicatePromise('dsl_play', {});
    expect(dup).toBe(promise);
  });

  it('getDuplicatePromise() returns null for different params', () => {
    const promise = Promise.resolve({ success: true });
    dedup.trackRequest('dsl_set_tempo', { bpm: 120 }, promise);

    const dup = dedup.getDuplicatePromise('dsl_set_tempo', { bpm: 140 });
    expect(dup).toBeNull();
  });

  it('getDuplicatePromise() returns null after dedup window expires', () => {
    const promise = Promise.resolve({ success: true });
    dedup.trackRequest('dsl_play', {}, promise);

    // Advance past the 5s dedup window
    jest.advanceTimersByTime(6000);

    const dup = dedup.getDuplicatePromise('dsl_play', {});
    expect(dup).toBeNull();
  });

  // --- Key generation: special tools use only name param ---

  it('dsl_track_create uses only name param for dedup key', () => {
    const promise = Promise.resolve({ success: true });
    dedup.trackRequest('dsl_track_create', { name: 'Bass', role: 'bass' }, promise);

    // Same name, different role should be considered duplicate
    const dup = dedup.getDuplicatePromise('dsl_track_create', { name: 'Bass', role: 'melody' });
    expect(dup).toBe(promise);
  });

  it('scene_create uses only name param for dedup key', () => {
    const promise = Promise.resolve({ success: true });
    dedup.trackRequest('scene_create', { name: 'Intro', extra: 'foo' }, promise);

    const dup = dedup.getDuplicatePromise('scene_create', { name: 'Intro', extra: 'bar' });
    expect(dup).toBe(promise);
  });

  it('dsl_folder_create uses only name param for dedup key', () => {
    const promise = Promise.resolve({ success: true });
    dedup.trackRequest('dsl_folder_create', { name: 'Drums', color: 'red' }, promise);

    const dup = dedup.getDuplicatePromise('dsl_folder_create', { name: 'Drums', color: 'blue' });
    expect(dup).toBe(promise);
  });

  it('other tools use full JSON-stringified params for key', () => {
    const promise = Promise.resolve({ success: true });
    dedup.trackRequest('dsl_set_tempo', { bpm: 120 }, promise);

    // Different params → different key → no dup
    const dup = dedup.getDuplicatePromise('dsl_set_tempo', { bpm: 120, extra: true });
    expect(dup).toBeNull();
  });

  // --- Non-deterministic ops always bypass dedup ---

  it('rack_apply_random_fx always bypasses dedup', () => {
    const promise = Promise.resolve({ success: true });
    dedup.trackRequest('rack_apply_random_fx', { trackGuid: 'abc' }, promise);

    const dup = dedup.getDuplicatePromise('rack_apply_random_fx', { trackGuid: 'abc' });
    expect(dup).toBeNull();
  });

  it('dsl_shuffle_preset always bypasses dedup', () => {
    const promise = Promise.resolve({ success: true });
    dedup.trackRequest('dsl_shuffle_preset', {}, promise);

    const dup = dedup.getDuplicatePromise('dsl_shuffle_preset', {});
    expect(dup).toBeNull();
  });

  it('dsl_generate_drums always bypasses dedup', () => {
    const promise = Promise.resolve({ success: true });
    dedup.trackRequest('dsl_generate_drums', { track: 'drums' }, promise);

    const dup = dedup.getDuplicatePromise('dsl_generate_drums', { track: 'drums' });
    expect(dup).toBeNull();
  });

  // --- cleanup ---

  it('cleanup() removes entries older than 2x window', () => {
    const promise = Promise.resolve({ success: true });
    dedup.trackRequest('dsl_play', {}, promise);

    expect(dedup.getStats().pending).toBe(1);

    // Advance past 2x window (10s)
    jest.advanceTimersByTime(11000);

    // trackRequest triggers cleanup internally; trigger another request to invoke cleanup
    dedup.trackRequest('dsl_stop', {}, Promise.resolve({ success: true }));

    // The old 'dsl_play' entry should have been cleaned up
    // We have 1 entry: the new 'dsl_stop' one
    expect(dedup.getStats().pending).toBe(1);
  });

  // --- getStats ---

  it('getStats() returns correct pending count and oldest timestamp', () => {
    const stats0 = dedup.getStats();
    expect(stats0.pending).toBe(0);
    expect(stats0.oldestTimestamp).toBeNull();

    const now = Date.now();
    dedup.trackRequest('dsl_play', {}, Promise.resolve({ success: true }));

    jest.advanceTimersByTime(100);
    dedup.trackRequest('dsl_stop', {}, Promise.resolve({ success: true }));

    const stats = dedup.getStats();
    expect(stats.pending).toBe(2);
    expect(stats.oldestTimestamp).toBe(now);
  });

  // --- Promise cleanup after resolve + dedup window ---

  it('after promise resolves, entry is removed after dedup window', async () => {
    let resolvePromise: (value: { success: boolean }) => void;
    const promise = new Promise<{ success: boolean }>((resolve) => {
      resolvePromise = resolve;
    });

    dedup.trackRequest('dsl_play', {}, promise);
    expect(dedup.getStats().pending).toBe(1);

    // Resolve the promise
    resolvePromise!({ success: true });
    await promise;

    // Still present (within dedup window)
    jest.advanceTimersByTime(1000);
    expect(dedup.getDuplicatePromise('dsl_play', {})).toBe(promise);

    // After dedup window, entry is cleaned up
    jest.advanceTimersByTime(5000);
    expect(dedup.getDuplicatePromise('dsl_play', {})).toBeNull();
  });
});

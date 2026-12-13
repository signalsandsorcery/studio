/**
 * Idempotency Cache — behavior spec.
 *
 * Written TDD-style: this file is the complete specification of what the
 * cache must do. Implementation follows from making every test pass.
 *
 * Design reference: Section 8 "Idempotency" in docs-ai-planning/ai-orchestration-design.md:
 *   - Every mutating tool accepts optional `idempotencyKey: string`.
 *   - Within a 60-second window, same key + same params returns the cached
 *     prior result (no re-execution).
 *   - Keys are scoped per-project to prevent cross-project collisions.
 *   - Failed results are NOT cached so an agent retry after a transient
 *     failure can actually succeed.
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { IdempotencyCache } from '../idempotency-cache';
import type { OperationResult } from '../../../shared/types/tool-registry.types';

function successResult(overrides: Partial<OperationResult> = {}): OperationResult {
  return {
    success: true,
    action: 'test_action',
    message: 'ok',
    ...overrides,
  };
}

function failureResult(overrides: Partial<OperationResult> = {}): OperationResult {
  return {
    success: false,
    action: 'test_action',
    message: 'fail',
    error: 'boom',
    ...overrides,
  };
}

describe('IdempotencyCache', () => {
  let cache: IdempotencyCache;

  beforeEach(() => {
    cache = new IdempotencyCache({ windowMs: 60_000 });
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'queueMicrotask'] });
  });

  afterEach(() => {
    cache.clear();
    jest.useRealTimers();
  });

  // ---------------------------------------------------------------------------
  // Core behavior: same key + same params → cached
  // ---------------------------------------------------------------------------

  describe('same key + same params', () => {
    it('returns the cached result on the second call, skipping the executor', async () => {
      const executor = jest.fn<() => Promise<OperationResult>>().mockResolvedValue(
        successResult({ message: 'executed' })
      );

      const first = await cache.getOrExecute({
        key: 'retry-1',
        action: 'scene_create',
        params: { name: 'Verse' },
        projectId: 'p1',
        executor,
      });
      const second = await cache.getOrExecute({
        key: 'retry-1',
        action: 'scene_create',
        params: { name: 'Verse' },
        projectId: 'p1',
        executor,
      });

      expect(first.message).toBe('executed');
      expect(second.message).toBe('executed');
      expect(executor).toHaveBeenCalledTimes(1);
    });

    it('returns a deeply-equal result object even when the cached one is mutated', async () => {
      // Design intent: the cache should not hand out a reference the caller
      // can use to mutate future cache hits. Protecting against this is
      // inexpensive and prevents a very nasty class of bug.
      const executor = jest.fn<() => Promise<OperationResult>>().mockResolvedValue(
        successResult({ message: 'original', changes: { count: 1 } })
      );

      const first = await cache.getOrExecute({
        key: 'retry-2',
        action: 'scene_create',
        params: {},
        projectId: 'p1',
        executor,
      });
      // Mutate the returned object — should NOT affect the cached copy
      first.message = 'tampered';
      if (first.changes) first.changes.count = 999;

      const second = await cache.getOrExecute({
        key: 'retry-2',
        action: 'scene_create',
        params: {},
        projectId: 'p1',
        executor,
      });

      expect(second.message).toBe('original');
      expect(second.changes?.count).toBe(1);
    });
  });

  // ---------------------------------------------------------------------------
  // Differentiation: same key BUT different params → new execution
  // ---------------------------------------------------------------------------

  describe('same key + different params', () => {
    it('does NOT treat them as duplicates — executes again', async () => {
      const executor = jest.fn<() => Promise<OperationResult>>()
        .mockResolvedValueOnce(successResult({ message: 'first' }))
        .mockResolvedValueOnce(successResult({ message: 'second' }));

      const first = await cache.getOrExecute({
        key: 'shared-key',
        action: 'scene_create',
        params: { name: 'Verse' },
        projectId: 'p1',
        executor,
      });
      const second = await cache.getOrExecute({
        key: 'shared-key',
        action: 'scene_create',
        params: { name: 'Chorus' }, // different param
        projectId: 'p1',
        executor,
      });

      expect(first.message).toBe('first');
      expect(second.message).toBe('second');
      expect(executor).toHaveBeenCalledTimes(2);
    });

    it('is insensitive to param-object key order (canonicalizes the hash)', async () => {
      // Agents may emit params in any key order; equivalent JSON should hit
      // the same cache entry.
      const executor = jest.fn<() => Promise<OperationResult>>().mockResolvedValue(successResult());

      await cache.getOrExecute({
        key: 'order',
        action: 'a',
        params: { a: 1, b: 2 },
        projectId: 'p1',
        executor,
      });
      await cache.getOrExecute({
        key: 'order',
        action: 'a',
        params: { b: 2, a: 1 }, // same keys, different order
        projectId: 'p1',
        executor,
      });

      expect(executor).toHaveBeenCalledTimes(1);
    });
  });

  // ---------------------------------------------------------------------------
  // Differentiation: different keys → independent
  // ---------------------------------------------------------------------------

  describe('different keys', () => {
    it('executes independently even with identical params', async () => {
      const executor = jest.fn<() => Promise<OperationResult>>().mockResolvedValue(successResult());

      await cache.getOrExecute({
        key: 'k1',
        action: 'a',
        params: { x: 1 },
        projectId: 'p1',
        executor,
      });
      await cache.getOrExecute({
        key: 'k2',
        action: 'a',
        params: { x: 1 },
        projectId: 'p1',
        executor,
      });

      expect(executor).toHaveBeenCalledTimes(2);
    });
  });

  // ---------------------------------------------------------------------------
  // Per-project scoping
  // ---------------------------------------------------------------------------

  describe('per-project scope', () => {
    it('does NOT share cache entries across projects (same key, different project)', async () => {
      const executor = jest.fn<() => Promise<OperationResult>>().mockResolvedValue(successResult());

      await cache.getOrExecute({
        key: 'shared-key',
        action: 'a',
        params: {},
        projectId: 'project-A',
        executor,
      });
      await cache.getOrExecute({
        key: 'shared-key',
        action: 'a',
        params: {},
        projectId: 'project-B',
        executor,
      });

      expect(executor).toHaveBeenCalledTimes(2);
    });

    it('treats undefined projectId as its own distinct scope (not shared)', async () => {
      const executor = jest.fn<() => Promise<OperationResult>>().mockResolvedValue(successResult());

      await cache.getOrExecute({
        key: 'k',
        action: 'a',
        params: {},
        projectId: undefined,
        executor,
      });
      await cache.getOrExecute({
        key: 'k',
        action: 'a',
        params: {},
        projectId: 'project-A',
        executor,
      });

      expect(executor).toHaveBeenCalledTimes(2);
    });
  });

  // ---------------------------------------------------------------------------
  // Window expiry
  // ---------------------------------------------------------------------------

  describe('window expiry', () => {
    it('re-executes after the window has elapsed', async () => {
      const executor = jest.fn<() => Promise<OperationResult>>().mockResolvedValue(successResult());

      await cache.getOrExecute({
        key: 'k',
        action: 'a',
        params: {},
        projectId: 'p1',
        executor,
      });

      // Advance past the window
      jest.advanceTimersByTime(60_001);

      await cache.getOrExecute({
        key: 'k',
        action: 'a',
        params: {},
        projectId: 'p1',
        executor,
      });

      expect(executor).toHaveBeenCalledTimes(2);
    });

    it('stays cached right up to (and including) the window edge', async () => {
      const executor = jest.fn<() => Promise<OperationResult>>().mockResolvedValue(successResult());

      await cache.getOrExecute({
        key: 'k',
        action: 'a',
        params: {},
        projectId: 'p1',
        executor,
      });

      // Just before the window expires
      jest.advanceTimersByTime(59_999);

      await cache.getOrExecute({
        key: 'k',
        action: 'a',
        params: {},
        projectId: 'p1',
        executor,
      });

      expect(executor).toHaveBeenCalledTimes(1);
    });

    it('honors a custom window passed to the constructor', async () => {
      const shortCache = new IdempotencyCache({ windowMs: 100 });
      const executor = jest.fn<() => Promise<OperationResult>>().mockResolvedValue(successResult());

      await shortCache.getOrExecute({
        key: 'k',
        action: 'a',
        params: {},
        projectId: 'p1',
        executor,
      });
      jest.advanceTimersByTime(101);
      await shortCache.getOrExecute({
        key: 'k',
        action: 'a',
        params: {},
        projectId: 'p1',
        executor,
      });

      expect(executor).toHaveBeenCalledTimes(2);
    });
  });

  // ---------------------------------------------------------------------------
  // Failure semantics: do NOT cache failures
  // ---------------------------------------------------------------------------

  describe('failed executions are NOT cached', () => {
    it('a failed result is not cached — a retry with the same key executes again', async () => {
      const executor = jest.fn<() => Promise<OperationResult>>()
        .mockResolvedValueOnce(failureResult({ error: 'transient' }))
        .mockResolvedValueOnce(successResult({ message: 'second attempt succeeded' }));

      const first = await cache.getOrExecute({
        key: 'retry-after-fail',
        action: 'a',
        params: {},
        projectId: 'p1',
        executor,
      });
      const second = await cache.getOrExecute({
        key: 'retry-after-fail',
        action: 'a',
        params: {},
        projectId: 'p1',
        executor,
      });

      expect(first.success).toBe(false);
      expect(second.success).toBe(true);
      expect(second.message).toBe('second attempt succeeded');
      expect(executor).toHaveBeenCalledTimes(2);
    });

    it('caches success even if a later call would fail (no silent overwrite)', async () => {
      const executor = jest.fn<() => Promise<OperationResult>>()
        .mockResolvedValueOnce(successResult({ message: 'cached' }))
        .mockResolvedValueOnce(failureResult());

      const first = await cache.getOrExecute({
        key: 'success-first',
        action: 'a',
        params: {},
        projectId: 'p1',
        executor,
      });
      const second = await cache.getOrExecute({
        key: 'success-first',
        action: 'a',
        params: {},
        projectId: 'p1',
        executor,
      });

      expect(first.success).toBe(true);
      expect(second.success).toBe(true);
      expect(second.message).toBe('cached');
      expect(executor).toHaveBeenCalledTimes(1);
    });

    it('does not cache when the executor throws (error path also skips cache)', async () => {
      const executor = jest.fn<() => Promise<OperationResult>>()
        .mockRejectedValueOnce(new Error('network'))
        .mockResolvedValueOnce(successResult({ message: 'recovered' }));

      // First call propagates the throw
      await expect(
        cache.getOrExecute({
          key: 'throw',
          action: 'a',
          params: {},
          projectId: 'p1',
          executor,
        })
      ).rejects.toThrow('network');

      // Second call re-executes
      const second = await cache.getOrExecute({
        key: 'throw',
        action: 'a',
        params: {},
        projectId: 'p1',
        executor,
      });

      expect(second.message).toBe('recovered');
      expect(executor).toHaveBeenCalledTimes(2);
    });
  });

  // ---------------------------------------------------------------------------
  // Concurrency: in-flight promise sharing
  // ---------------------------------------------------------------------------

  describe('concurrent same-key requests', () => {
    it('shares a single in-flight promise — executor runs exactly once', async () => {
      let resolveExecutor: (value: OperationResult) => void = () => {};
      const executor = jest.fn<() => Promise<OperationResult>>().mockImplementation(
        () => new Promise<OperationResult>((resolve) => { resolveExecutor = resolve; })
      );

      const p1 = cache.getOrExecute({
        key: 'concurrent',
        action: 'a',
        params: {},
        projectId: 'p1',
        executor,
      });
      const p2 = cache.getOrExecute({
        key: 'concurrent',
        action: 'a',
        params: {},
        projectId: 'p1',
        executor,
      });
      const p3 = cache.getOrExecute({
        key: 'concurrent',
        action: 'a',
        params: {},
        projectId: 'p1',
        executor,
      });

      resolveExecutor(successResult({ message: 'shared' }));

      const [r1, r2, r3] = await Promise.all([p1, p2, p3]);

      expect(r1.message).toBe('shared');
      expect(r2.message).toBe('shared');
      expect(r3.message).toBe('shared');
      expect(executor).toHaveBeenCalledTimes(1);
    });

    it('after a concurrent batch completes, the cached value is stored as success', async () => {
      const executor = jest.fn<() => Promise<OperationResult>>().mockResolvedValue(
        successResult({ message: 'stored' })
      );

      await Promise.all([
        cache.getOrExecute({ key: 'k', action: 'a', params: {}, projectId: 'p1', executor }),
        cache.getOrExecute({ key: 'k', action: 'a', params: {}, projectId: 'p1', executor }),
      ]);

      // A fourth call long after should hit the cache (not execute)
      const later = await cache.getOrExecute({
        key: 'k',
        action: 'a',
        params: {},
        projectId: 'p1',
        executor,
      });

      expect(later.message).toBe('stored');
      expect(executor).toHaveBeenCalledTimes(1);
    });

    it('if the shared in-flight promise fails, concurrent callers all see the error, and subsequent calls re-execute', async () => {
      let rejectExecutor: (err: Error) => void = () => {};
      const executor = jest.fn<() => Promise<OperationResult>>()
        .mockImplementationOnce(
          () => new Promise<OperationResult>((_, reject) => { rejectExecutor = reject; })
        )
        .mockResolvedValueOnce(successResult({ message: 'recovered' }));

      const p1 = cache.getOrExecute({ key: 'k', action: 'a', params: {}, projectId: 'p1', executor });
      const p2 = cache.getOrExecute({ key: 'k', action: 'a', params: {}, projectId: 'p1', executor });

      rejectExecutor(new Error('boom'));

      await expect(p1).rejects.toThrow('boom');
      await expect(p2).rejects.toThrow('boom');

      // Retry succeeds — failure wasn't cached
      const recovered = await cache.getOrExecute({
        key: 'k',
        action: 'a',
        params: {},
        projectId: 'p1',
        executor,
      });
      expect(recovered.message).toBe('recovered');
      expect(executor).toHaveBeenCalledTimes(2);
    });
  });

  // ---------------------------------------------------------------------------
  // No-key passthrough
  // ---------------------------------------------------------------------------

  describe('no idempotency key supplied', () => {
    it('always executes when key is empty string (treated as no-key)', async () => {
      const executor = jest.fn<() => Promise<OperationResult>>().mockResolvedValue(successResult());

      await cache.getOrExecute({
        key: '',
        action: 'a',
        params: {},
        projectId: 'p1',
        executor,
      });
      await cache.getOrExecute({
        key: '',
        action: 'a',
        params: {},
        projectId: 'p1',
        executor,
      });

      expect(executor).toHaveBeenCalledTimes(2);
    });
  });

  // ---------------------------------------------------------------------------
  // Introspection and housekeeping
  // ---------------------------------------------------------------------------

  describe('introspection', () => {
    it('size() reports the number of cached entries', async () => {
      const executor = jest.fn<() => Promise<OperationResult>>().mockResolvedValue(successResult());
      expect(cache.size()).toBe(0);

      await cache.getOrExecute({ key: 'k1', action: 'a', params: {}, projectId: 'p1', executor });
      await cache.getOrExecute({ key: 'k2', action: 'a', params: {}, projectId: 'p1', executor });
      expect(cache.size()).toBe(2);
    });

    it('clear() empties the cache immediately', async () => {
      const executor = jest.fn<() => Promise<OperationResult>>().mockResolvedValue(successResult());
      await cache.getOrExecute({ key: 'k', action: 'a', params: {}, projectId: 'p1', executor });
      expect(cache.size()).toBe(1);

      cache.clear();
      expect(cache.size()).toBe(0);

      // After clear, same key re-executes
      await cache.getOrExecute({ key: 'k', action: 'a', params: {}, projectId: 'p1', executor });
      expect(executor).toHaveBeenCalledTimes(2);
    });

    it('evicts expired entries lazily on access', async () => {
      const executor = jest.fn<() => Promise<OperationResult>>().mockResolvedValue(successResult());
      await cache.getOrExecute({ key: 'k', action: 'a', params: {}, projectId: 'p1', executor });
      expect(cache.size()).toBe(1);

      jest.advanceTimersByTime(60_001);

      // A fresh get for a different key should trigger eviction of the stale one
      await cache.getOrExecute({ key: 'other', action: 'a', params: {}, projectId: 'p1', executor });

      // Only the fresh entry should remain
      expect(cache.size()).toBe(1);
    });
  });
});

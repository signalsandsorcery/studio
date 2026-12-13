/**
 * IdempotencyCache — in-process idempotency key store.
 *
 * Makes mutating tool calls safe to retry by deduplicating on
 * (projectId, idempotencyKey, action, params-hash) within a time window.
 *
 * Behavior (see __tests__/idempotency-cache.test.ts for the full spec):
 *   - Same key + same params within the window → return cached result,
 *     executor is NOT re-run.
 *   - Same key + different params → cache miss (distinguished by params hash).
 *   - Different keys → independent executions.
 *   - Per-project scope — keys collide only within the same project.
 *   - Concurrent calls with the same cache identity share a single in-flight
 *     promise.
 *   - Failed results (success: false) and thrown errors are NOT cached so the
 *     agent's retry can actually succeed.
 *   - Cached results are deep-cloned on every read so callers can't mutate
 *     the stored copy.
 *
 * Design reference: Section 8 "Idempotency" in
 * docs-ai-planning/ai-orchestration-design.md.
 */

import type { OperationResult } from '../../shared/types/tool-registry.types';

export interface IdempotencyCacheOptions {
  /** Dedup window in milliseconds (default: 60_000). */
  windowMs?: number;
}

export interface GetOrExecuteInput {
  /** Agent-supplied idempotency token. Empty string = no caching. */
  key: string;
  /** Tool action name (part of the cache identity). */
  action: string;
  /** Tool parameters (hashed into the cache identity). */
  params: Record<string, unknown>;
  /** Project scope — undefined is its own distinct scope. */
  projectId: string | undefined;
  /** Optional private partition; default cache identity is unchanged. */
  namespace?: string;
  /** The code to run on cache miss. */
  executor: () => Promise<OperationResult>;
}

interface CacheEntry {
  /** Completed result (only set once the executor has resolved successfully). */
  result?: OperationResult;
  /** In-flight promise (set while executor is running). */
  inFlight?: Promise<OperationResult>;
  /** Timestamp (ms) this entry was first created. */
  storedAt: number;
}

const DEFAULT_WINDOW_MS = 60_000;

export class IdempotencyCache {
  private readonly windowMs: number;
  private readonly entries: Map<string, CacheEntry> = new Map();

  constructor(options: IdempotencyCacheOptions = {}) {
    this.windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  }

  /**
   * Look up or execute. Transparently caches successful results, shares
   * in-flight promises, and re-executes on cache miss, expiry, or failure.
   */
  async getOrExecute(input: GetOrExecuteInput): Promise<OperationResult> {
    // Empty/missing key → no caching at all (passthrough).
    if (input.key === '') {
      return await input.executor();
    }

    const cacheKey = this.buildKey(input);
    this.evictExpired(cacheKey);

    const existing = this.entries.get(cacheKey);

    // In-flight deduplication — return the shared promise
    if (existing?.inFlight) {
      return await existing.inFlight.then((r) => deepClone(r));
    }

    // Cached completed success — return a deep clone
    if (existing?.result && !this.isExpired(existing)) {
      return deepClone(existing.result);
    }

    // Miss: execute and register the in-flight promise atomically so
    // concurrent callers join
    const promise = input.executor();
    this.entries.set(cacheKey, { inFlight: promise, storedAt: Date.now() });

    try {
      const result = await promise;
      if (result.success === true) {
        // Cache successes only. Store a deep clone so caller-side mutation
        // of the returned object doesn't corrupt the cache.
        this.entries.set(cacheKey, {
          result: deepClone(result),
          storedAt: Date.now(),
        });
      } else {
        // Failed OperationResult — do not cache. Retry must be possible.
        this.entries.delete(cacheKey);
      }
      return deepClone(result);
    } catch (err) {
      // Executor threw — drop the in-flight entry so retries re-execute.
      this.entries.delete(cacheKey);
      throw err;
    }
  }

  /** Current number of cached entries (including in-flight). */
  size(): number {
    return this.entries.size;
  }

  /** Drop everything (test hygiene). */
  clear(): void {
    this.entries.clear();
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  private buildKey(input: GetOrExecuteInput): string {
    // Project scope first so cross-project keys never collide.
    // undefined projectId becomes the literal "__no_project__" so it's still a
    // distinct scope (tested explicitly).
    const scope = input.projectId ?? '__no_project__';
    const paramsHash = canonicalHash(input.params);
    return `${input.namespace === undefined ? '' : `${JSON.stringify([input.namespace])}\x1e`}${scope}\x1f${input.key}\x1f${input.action}\x1f${paramsHash}`;
  }

  private isExpired(entry: CacheEntry): boolean {
    // Use > (not >=) so an entry stored at t and read at t+windowMs is still valid.
    return Date.now() - entry.storedAt > this.windowMs;
  }

  /**
   * Evict expired entries. Called lazily on access so we don't need a timer.
   * Skips the entry being accessed right now (caller inspects it separately).
   */
  private evictExpired(activeKey: string): void {
    const now = Date.now();
    for (const [k, entry] of this.entries) {
      // In-flight entries never expire on their own — they'll be finalized
      // by the executor's resolution.
      if (entry.inFlight) continue;
      if (k === activeKey) continue;
      if (now - entry.storedAt > this.windowMs) {
        this.entries.delete(k);
      }
    }
  }
}

// -----------------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------------

/**
 * Canonical JSON stringify — sorts object keys recursively so that
 * { a: 1, b: 2 } and { b: 2, a: 1 } produce the same hash. Arrays keep
 * their order.
 */
function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return '[' + value.map(canonicalStringify).join(',') + ']';
  }
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0
  );
  return '{' + entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalStringify(v)}`).join(',') + '}';
}

/**
 * FNV-1a 64-bit-ish hash of a canonicalized JSON string. Adequate for
 * cache-identity use — we are NOT defending against adversarial collisions,
 * just avoiding accidental ones.
 */
function canonicalHash(value: unknown): string {
  const str = canonicalStringify(value);
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  for (let i = 0; i < str.length; i++) {
    hash ^= BigInt(str.charCodeAt(i));
    hash = (hash * prime) & 0xffffffffffffffffn;
  }
  return hash.toString(16);
}

/**
 * Deep-clone a JSON-safe value. OperationResult is JSON-safe by construction
 * (it's what gets serialized over the API), so structuredClone would also
 * work; we use JSON for the widest engine support and to avoid copying any
 * non-JSON properties an overzealous caller might have attached.
 */
function deepClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

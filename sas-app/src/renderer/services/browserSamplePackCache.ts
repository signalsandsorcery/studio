// Browser-mode OPFS / Cache-API sample pack cache for S-1109 Phase 3.
// Gracefully falls back when OPFS or Cache API is unavailable or pack list is empty.

import {
  DEFAULT_MAX_SAMPLE_PACK_BYTES,
  isSafeSamplePackId,
  resolveSamplePackAssetUrl,
  validateWebSamplePackManifest,
  type WebSamplePackManifest,
} from '../../shared/audio/webSamplePackManifest';
import { toErrorMessage } from '../../shared/utils/error-message';

export interface StarterPackDescriptor {
  id: string;
  name?: string;
  version?: string;
  url?: string;
  sha256?: string;
}

export type FetchPackErrorCode =
  | 'INVALID_MANIFEST'
  | 'OVERSIZED'
  | 'NETWORK_ERROR'
  | 'SIZE_MISMATCH'
  | 'SHA256_MISMATCH'
  | 'NOT_FOUND';

/** What a musician is told when a pack does not arrive. The technical reason is in the result's `error`. */
export function samplePackTrouble(code: FetchPackErrorCode): string {
  switch (code) {
    case 'NETWORK_ERROR':
      return 'The download did not finish. Check your connection and try again.';
    case 'NOT_FOUND':
      return 'This pack is not available right now. Try again later.';
    case 'OVERSIZED':
      return 'This pack is too large for the browser.';
    default:
      return 'The pack arrived damaged and was not kept. Try again.';
  }
}

export type FetchAndCachePackResult =
  | {
      ok: true;
      bytes: Uint8Array;
      /** Where the bytes were found or put; 'fetched' while they are still being put away (`storeLater`). */
      source: 'cache-hit' | 'opfs' | 'cache' | 'memory' | 'rejected' | 'fetched' | 'range';
      manifest: WebSamplePackManifest;
    }
  | {
      ok: false;
      code: FetchPackErrorCode;
      error: string;
    };

export interface FetchResilienceOptions {
  fetcher?: (url: string, init?: RequestInit) => Promise<Response>;
  /** Number of retry attempts after an initial transient failure (default: 3). */
  maxRetries?: number;
  /** Initial backoff delay in ms; doubles per retry (default: 400). */
  baseDelayMs?: number;
  /** Inactivity timeout per attempt in ms before aborting a stalled download. */
  stallTimeoutMs?: number;
  /** Injectable sleep for deterministic unit tests. */
  sleep?: (ms: number) => Promise<void>;
}

export interface FetchAndCachePackOptions extends FetchResilienceOptions {
  cache?: BrowserSamplePackCache;
  maxBytes?: number;
  /** Hand the checked bytes out at once, and put them away for the next visit meanwhile. Somebody waits to hear them. */
  storeLater?: boolean;
}

export interface FetchSamplePackSliceOptions extends FetchResilienceOptions {
  cache?: BrowserSamplePackCache;
  maxBytes?: number;
}

const CACHE_NAME = 'sas-studio-packs-v1';
const SLICE_CACHE_NAME = 'sas-studio-pack-slices-v1';
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_BASE_DELAY_MS = 400;
const DEFAULT_PACK_STALL_TIMEOUT_MS = 15_000;
const DEFAULT_SLICE_STALL_TIMEOUT_MS = 10_000;
const memorySliceCache = new Map<string, Uint8Array>();

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isHtmlContentType(res: Response): boolean {
  const ct = res.headers?.get?.('content-type') ?? '';
  return ct.toLowerCase().includes('text/html');
}

function isTransientStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

function hasValidWavHeader(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 12) return false;
  return (
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && // RIFF
    bytes[8] === 0x57 && bytes[9] === 0x41 && bytes[10] === 0x56 && bytes[11] === 0x45 // WAVE
  );
}

async function readResponseBytesWithStallTimeout(
  res: Response,
  stallTimeoutMs: number,
  maxBytes?: number,
  controller?: AbortController,
): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; code: FetchPackErrorCode; error: string }> {
  const body = res.body as ReadableStream<Uint8Array> | null | undefined;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const readNext = reader.read();
        const result = await Promise.race([
          readNext,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              controller?.abort();
              reader.cancel().catch(() => undefined);
              reject(new Error(`Download stalled after ${stallTimeoutMs}ms`));
            }, stallTimeoutMs);
          }),
        ]).finally(() => {
          if (timer !== undefined) clearTimeout(timer);
        });
        if (result.done) break;
        const chunk = result.value;
        if (!chunk || chunk.byteLength === 0) continue;
        total += chunk.byteLength;
        if (maxBytes !== undefined && total > maxBytes) {
          controller?.abort();
          reader.cancel().catch(() => undefined);
          return {
            ok: false,
            code: 'OVERSIZED',
            error: `Downloaded pack (${total} bytes) exceeds maxBytes (${maxBytes})`,
          };
        }
        chunks.push(chunk);
      }
    } catch (err) {
      return { ok: false, code: 'NETWORK_ERROR', error: toErrorMessage(err) };
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { ok: true, bytes: merged };
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const buf = await Promise.race([
      res.arrayBuffer(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller?.abort();
          reject(new Error(`Download stalled after ${stallTimeoutMs}ms`));
        }, stallTimeoutMs);
      }),
    ]);
    const bytes = new Uint8Array(buf);
    if (maxBytes !== undefined && bytes.byteLength > maxBytes) {
      return {
        ok: false,
        code: 'OVERSIZED',
        error: `Downloaded pack (${bytes.byteLength} bytes) exceeds maxBytes (${maxBytes})`,
      };
    }
    return { ok: true, bytes };
  } catch (err) {
    return { ok: false, code: 'NETWORK_ERROR', error: toErrorMessage(err) };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function fetchBytesWithRetry(
  url: string,
  init: RequestInit | undefined,
  opts?: FetchResilienceOptions & { maxBytes?: number; rejectHtml?: boolean },
): Promise<
  | { ok: true; status: number; bytes: Uint8Array; headers?: Headers }
  | { ok: false; code: FetchPackErrorCode; error: string; status?: number }
> {
  const doFetch = opts?.fetcher ?? (typeof fetch === 'function' ? fetch : undefined);
  if (!doFetch) {
    return { ok: false, code: 'NETWORK_ERROR', error: 'Fetch API unavailable' };
  }
  const maxRetries =
    typeof opts?.maxRetries === 'number' && Number.isFinite(opts.maxRetries) && opts.maxRetries >= 0
      ? Math.floor(opts.maxRetries)
      : DEFAULT_MAX_RETRIES;
  const baseDelayMs =
    typeof opts?.baseDelayMs === 'number' && Number.isFinite(opts.baseDelayMs) && opts.baseDelayMs >= 0
      ? opts.baseDelayMs
      : DEFAULT_BASE_DELAY_MS;
  const stallTimeoutMs =
    typeof opts?.stallTimeoutMs === 'number' && Number.isFinite(opts.stallTimeoutMs) && opts.stallTimeoutMs > 0
      ? opts.stallTimeoutMs
      : DEFAULT_PACK_STALL_TIMEOUT_MS;
  const sleep = opts?.sleep ?? defaultSleep;

  let lastError = 'Network error';
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const controller = typeof AbortController === 'function' ? new AbortController() : undefined;
    let headerTimer: ReturnType<typeof setTimeout> | undefined;
    let res: Response;
    try {
      const requestInit: RequestInit = {
        ...init,
        ...(controller ? { signal: controller.signal } : {}),
      };
      res = await Promise.race([
        doFetch(url, requestInit),
        new Promise<never>((_, reject) => {
          headerTimer = setTimeout(() => {
            controller?.abort();
            reject(new Error(`Request timed out after ${stallTimeoutMs}ms`));
          }, stallTimeoutMs);
        }),
      ]);
    } catch (err) {
      lastError = toErrorMessage(err);
      if (attempt < maxRetries) {
        await sleep(baseDelayMs * Math.pow(2, attempt));
        continue;
      }
      return { ok: false, code: 'NETWORK_ERROR', error: lastError };
    } finally {
      if (headerTimer !== undefined) clearTimeout(headerTimer);
    }

    if (res.status === 404) {
      return { ok: false, code: 'NOT_FOUND', error: `HTTP 404 fetching sample pack`, status: 404 };
    }
    if (res.status === 416) {
      return { ok: false, code: 'SIZE_MISMATCH', error: `HTTP 416 range not satisfiable`, status: 416 };
    }
    if (!res.ok) {
      lastError = `HTTP ${res.status} fetching sample pack`;
      if (isTransientStatus(res.status) && attempt < maxRetries) {
        await sleep(baseDelayMs * Math.pow(2, attempt));
        continue;
      }
      return { ok: false, code: 'NETWORK_ERROR', error: lastError, status: res.status };
    }

    if (opts?.rejectHtml !== false && isHtmlContentType(res)) {
      return {
        ok: false,
        code: 'SIZE_MISMATCH',
        error: 'Received HTML instead of audio asset (stale manifest or missing file)',
        status: res.status,
      };
    }

    if (opts?.maxBytes !== undefined) {
      const contentLengthHeader = res.headers?.get?.('content-length');
      if (contentLengthHeader) {
        const parsedLength = Number(contentLengthHeader);
        if (Number.isFinite(parsedLength) && parsedLength > opts.maxBytes) {
          return {
            ok: false,
            code: 'OVERSIZED',
            error: `Content-Length (${parsedLength}) exceeds maxBytes (${opts.maxBytes})`,
            status: res.status,
          };
        }
      }
    }

    const read = await readResponseBytesWithStallTimeout(res, stallTimeoutMs, opts?.maxBytes, controller);
    if (!read.ok) {
      if (read.code === 'OVERSIZED') {
        return { ...read, status: res.status };
      }
      lastError = read.error;
      if (attempt < maxRetries) {
        await sleep(baseDelayMs * Math.pow(2, attempt));
        continue;
      }
      return { ...read, status: res.status };
    }

    return { ok: true, status: res.status, bytes: read.bytes, headers: res.headers };
  }
  return { ok: false, code: 'NETWORK_ERROR', error: lastError };
}

async function getCachedSlice(sliceKey: string): Promise<Uint8Array | null> {
  const mem = memorySliceCache.get(sliceKey);
  if (mem) return mem;
  if (typeof caches !== 'undefined') {
    try {
      const cache = await caches.open(SLICE_CACHE_NAME);
      const res = await cache.match(`/lab/__pack-slices/${encodeURIComponent(sliceKey)}`);
      if (res) {
        const bytes = new Uint8Array(await res.arrayBuffer());
        memorySliceCache.set(sliceKey, bytes);
        return bytes;
      }
    } catch {
      // Ignore Cache API errors
    }
  }
  return null;
}

async function putCachedSlice(sliceKey: string, bytes: Uint8Array): Promise<void> {
  const copy = new Uint8Array(bytes);
  memorySliceCache.set(sliceKey, copy);
  if (typeof caches !== 'undefined') {
    try {
      const cache = await caches.open(SLICE_CACHE_NAME);
      await cache.put(
        new Request(`/lab/__pack-slices/${encodeURIComponent(sliceKey)}`),
        new Response(copy, { headers: { 'Content-Type': 'application/octet-stream' } }),
      );
    } catch {
      // Ignore Cache API errors
    }
  }
}

export function clearMemorySliceCache(): void {
  memorySliceCache.clear();
}

async function computeSha256Hex(bytes: Uint8Array): Promise<string | null> {
  try {
    const subtle = typeof globalThis !== 'undefined' ? globalThis.crypto?.subtle : undefined;
    if (!subtle || typeof subtle.digest !== 'function') return null;
    const copy = new Uint8Array(bytes);
    const digest = await subtle.digest('SHA-256', copy);
    const view = new Uint8Array(digest);
    let hex = '';
    for (let i = 0; i < view.length; i += 1) {
      hex += view[i].toString(16).padStart(2, '0');
    }
    return hex;
  } catch {
    return null;
  }
}

export class BrowserSamplePackCache {
  private memory = new Map<string, Uint8Array>();
  private knownPackIds = new Set<string>();

  public async hasOpfs(): Promise<boolean> {
    try {
      return typeof navigator !== 'undefined' && typeof navigator.storage?.getDirectory === 'function';
    } catch {
      return false;
    }
  }

  public async put(packId: string, bytes: Uint8Array): Promise<{ stored: 'opfs' | 'cache' | 'memory' | 'rejected' }> {
    if (!isSafeSamplePackId(packId)) {
      return { stored: 'rejected' };
    }
    const copy = new Uint8Array(bytes);
    if (await this.hasOpfs()) {
      try {
        const root = await navigator.storage.getDirectory();
        const dir = await root.getDirectoryHandle('sas-packs', { create: true });
        const fh = await dir.getFileHandle(`${packId}.bin`, { create: true });
        const writable = await fh.createWritable();
        await writable.write(copy);
        await writable.close();
        this.knownPackIds.add(packId);
        return { stored: 'opfs' };
      } catch {
        // Fall through to Cache API / memory
      }
    }
    if (typeof caches !== 'undefined') {
      try {
        const cache = await caches.open(CACHE_NAME);
        await cache.put(
          new Request(`/lab/__packs/${encodeURIComponent(packId)}`),
          new Response(copy, { headers: { 'Content-Type': 'application/octet-stream' } }),
        );
        this.knownPackIds.add(packId);
        return { stored: 'cache' };
      } catch {
        // Fall through to memory
      }
    }
    this.memory.set(packId, copy);
    this.knownPackIds.add(packId);
    return { stored: 'memory' };
  }

  public async get(packId: string): Promise<Uint8Array | null> {
    if (!isSafeSamplePackId(packId)) {
      return null;
    }
    if (await this.hasOpfs()) {
      try {
        const root = await navigator.storage.getDirectory();
        const dir = await root.getDirectoryHandle('sas-packs', { create: false });
        const fh = await dir.getFileHandle(`${packId}.bin`, { create: false });
        const file = await fh.getFile();
        this.knownPackIds.add(packId);
        return new Uint8Array(await file.arrayBuffer());
      } catch {
        // Fall through
      }
    }
    if (typeof caches !== 'undefined') {
      try {
        const cache = await caches.open(CACHE_NAME);
        const res = await cache.match(`/lab/__packs/${encodeURIComponent(packId)}`);
        if (res) {
          this.knownPackIds.add(packId);
          return new Uint8Array(await res.arrayBuffer());
        }
      } catch {
        // Fall through
      }
    }
    const mem = this.memory.get(packId) ?? null;
    if (mem) this.knownPackIds.add(packId);
    return mem;
  }

  public async delete(packId: string): Promise<boolean> {
    if (!isSafeSamplePackId(packId)) {
      return false;
    }
    let removed = false;
    if (await this.hasOpfs()) {
      try {
        const root = await navigator.storage.getDirectory();
        const dir = await root.getDirectoryHandle('sas-packs', { create: false });
        if (typeof dir.removeEntry === 'function') {
          await dir.removeEntry(`${packId}.bin`);
          removed = true;
        }
      } catch {
        // Ignore missing entry or OPFS errors
      }
    }
    if (typeof caches !== 'undefined') {
      try {
        const cache = await caches.open(CACHE_NAME);
        if (await cache.delete(`/lab/__packs/${encodeURIComponent(packId)}`)) {
          removed = true;
        }
      } catch {
        // Ignore Cache API errors
      }
    }
    if (this.memory.delete(packId)) {
      removed = true;
    }
    this.knownPackIds.delete(packId);
    return removed;
  }

  public listMemoryPackIds(): string[] {
    return Array.from(this.memory.keys());
  }

  public listCachedPackIds(): string[] {
    return Array.from(new Set([...this.knownPackIds, ...this.memory.keys()]));
  }

  public async getStatus(packId: string): Promise<WebSamplePackStatus> {
    if (!isSafeSamplePackId(packId)) {
      return { cached: false, location: 'none' };
    }
    if (await this.hasOpfs()) {
      try {
        const root = await navigator.storage.getDirectory();
        const dir = await root.getDirectoryHandle('sas-packs', { create: false });
        const fh = await dir.getFileHandle(`${packId}.bin`, { create: false });
        const file = await fh.getFile();
        // A tab closed in the middle of storing leaves an empty file behind.
        if (file.size > 0) {
          this.knownPackIds.add(packId);
          return { cached: true, location: 'opfs', byteSize: file.size };
        }
      } catch {
        // Fall through
      }
    }
    if (typeof caches !== 'undefined') {
      try {
        const cache = await caches.open(CACHE_NAME);
        const res = await cache.match(`/lab/__packs/${encodeURIComponent(packId)}`);
        if (res) {
          const buf = await res.arrayBuffer();
          this.knownPackIds.add(packId);
          return { cached: true, location: 'cache', byteSize: buf.byteLength };
        }
      } catch {
        // Fall through
      }
    }
    const mem = this.memory.get(packId);
    if (mem) {
      this.knownPackIds.add(packId);
      return { cached: true, location: 'memory', byteSize: mem.byteLength };
    }
    return { cached: false, location: 'none' };
  }

  public async listAvailable(
    fetcher: (path: string) => Promise<{ packs?: StarterPackDescriptor[] }>,
    hasAuth: boolean,
  ): Promise<StarterPackDescriptor[]> {
    if (!hasAuth) return [];
    try {
      const res = await fetcher('/v1/studio/packs');
      return Array.isArray(res?.packs) ? res.packs : [];
    } catch {
      return [];
    }
  }
}

let singleton: BrowserSamplePackCache | null = null;
export function getBrowserSamplePackCache(): BrowserSamplePackCache {
  if (!singleton) singleton = new BrowserSamplePackCache();
  return singleton;
}

export interface WebSamplePackStatus {
  cached: boolean;
  location: 'opfs' | 'cache' | 'memory' | 'none';
  byteSize?: number;
}

const PACK_STATUS_LOCATIONS = new Set(['opfs', 'cache', 'memory', 'none']);

export function isWebSamplePackStatus(value: unknown): value is WebSamplePackStatus {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  if (typeof v.cached !== 'boolean') return false;
  if (typeof v.location !== 'string' || !PACK_STATUS_LOCATIONS.has(v.location)) return false;
  if (v.byteSize !== undefined && (typeof v.byteSize !== 'number' || !Number.isFinite(v.byteSize) || v.byteSize < 0)) {
    return false;
  }
  return true;
}

export async function getWebSamplePackStatus(
  packId: string,
  cache?: BrowserSamplePackCache,
): Promise<WebSamplePackStatus> {
  return (cache ?? getBrowserSamplePackCache()).getStatus(packId);
}

export function formatSamplePackSize(bytes: unknown): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) {
    return '0 B';
  }
  if (bytes < 1024) {
    return `${Math.round(bytes)} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export async function fetchAndCacheSamplePack(
  manifestInput: unknown,
  options?: FetchAndCachePackOptions,
): Promise<FetchAndCachePackResult> {
  const maxBytes =
    typeof options?.maxBytes === 'number' && Number.isFinite(options.maxBytes) && options.maxBytes > 0
      ? Math.floor(options.maxBytes)
      : DEFAULT_MAX_SAMPLE_PACK_BYTES;

  const validated = validateWebSamplePackManifest(manifestInput, { maxBytes });
  if (!validated.ok) {
    const isOversized = validated.error.includes('exceeds maxBytes');
    return {
      ok: false,
      code: isOversized ? 'OVERSIZED' : 'INVALID_MANIFEST',
      error: validated.error,
    };
  }
  const { manifest } = validated;
  const cache = options?.cache ?? getBrowserSamplePackCache();

  // Check permanent cache first (zero egress on repeat loads)
  const cached = await cache.get(manifest.packId);
  if (cached && cached.byteLength === manifest.byteSize) {
    const cachedHash = await computeSha256Hex(cached);
    if (cachedHash === null || cachedHash === manifest.sha256) {
      return { ok: true, bytes: cached, source: 'cache-hit', manifest };
    }
  }

  const url = resolveSamplePackAssetUrl(manifest);
  const fetched = await fetchBytesWithRetry(url, undefined, {
    fetcher: options?.fetcher,
    maxRetries: options?.maxRetries,
    baseDelayMs: options?.baseDelayMs,
    stallTimeoutMs: options?.stallTimeoutMs ?? DEFAULT_PACK_STALL_TIMEOUT_MS,
    sleep: options?.sleep,
    maxBytes,
    rejectHtml: true,
  });
  if (!fetched.ok) {
    return { ok: false, code: fetched.code, error: fetched.error };
  }
  const bytes = fetched.bytes;

  if (bytes.byteLength !== manifest.byteSize) {
    return {
      ok: false,
      code: 'SIZE_MISMATCH',
      error: `Expected ${manifest.byteSize} bytes, received ${bytes.byteLength}`,
    };
  }

  const actualHash = await computeSha256Hex(bytes);
  if (actualHash !== null && actualHash !== manifest.sha256) {
    return {
      ok: false,
      code: 'SHA256_MISMATCH',
      error: `SHA-256 mismatch (expected ${manifest.sha256}, got ${actualHash})`,
    };
  }

  const putting = cache.put(manifest.packId, bytes);
  if (options?.storeLater) {
    putting.catch((error: unknown) => console.warn(`Sound pack ${manifest.packId} was not kept for the next visit:`, error));
    return { ok: true, bytes, source: 'fetched', manifest };
  }
  return { ok: true, bytes, source: (await putting).stored, manifest };
}

export async function fetchSamplePackSlice(
  manifestInput: unknown,
  slice: { offsetBytes: number; lengthBytes: number },
  options?: FetchSamplePackSliceOptions,
): Promise<FetchAndCachePackResult> {
  const maxBytes =
    typeof options?.maxBytes === 'number' && Number.isFinite(options.maxBytes) && options.maxBytes > 0
      ? Math.floor(options.maxBytes)
      : DEFAULT_MAX_SAMPLE_PACK_BYTES;

  const validated = validateWebSamplePackManifest(manifestInput, { maxBytes });
  if (!validated.ok) {
    const isOversized = validated.error.includes('exceeds maxBytes');
    return { ok: false, code: isOversized ? 'OVERSIZED' : 'INVALID_MANIFEST', error: validated.error };
  }
  const { manifest } = validated;
  const { offsetBytes, lengthBytes } = slice;
  if (
    !Number.isInteger(offsetBytes) || offsetBytes < 0 ||
    !Number.isInteger(lengthBytes) || lengthBytes <= 0 ||
    offsetBytes + lengthBytes > manifest.byteSize
  ) {
    return {
      ok: false,
      code: 'SIZE_MISMATCH',
      error: `Invalid slice bounds (${offsetBytes}+${lengthBytes} > ${manifest.byteSize})`,
    };
  }

  const cache = options?.cache ?? getBrowserSamplePackCache();

  // 1. Reuse full pack from permanent cache if already downloaded
  const fullCached = await cache.get(manifest.packId);
  if (fullCached && fullCached.byteLength === manifest.byteSize) {
    const cachedHash = await computeSha256Hex(fullCached);
    if (cachedHash === null || cachedHash === manifest.sha256) {
      return {
        ok: true,
        bytes: fullCached.slice(offsetBytes, offsetBytes + lengthBytes),
        source: 'cache-hit',
        manifest,
      };
    }
  }

  // 2. Reuse cached single slice
  const sliceKey = `${manifest.packId}:${manifest.sha256.slice(0, 12)}:${offsetBytes}:${lengthBytes}`;
  const sliceCached = await getCachedSlice(sliceKey);
  if (sliceCached && sliceCached.byteLength === lengthBytes) {
    return { ok: true, bytes: sliceCached, source: 'cache-hit', manifest };
  }

  // 3. Fetch only the requested byte range
  const url = resolveSamplePackAssetUrl(manifest);
  const endByte = offsetBytes + lengthBytes - 1;
  const fetched = await fetchBytesWithRetry(
    url,
    { headers: { Range: `bytes=${offsetBytes}-${endByte}` } },
    {
      fetcher: options?.fetcher,
      maxRetries: options?.maxRetries,
      baseDelayMs: options?.baseDelayMs,
      stallTimeoutMs: options?.stallTimeoutMs ?? DEFAULT_SLICE_STALL_TIMEOUT_MS,
      sleep: options?.sleep,
      maxBytes: manifest.byteSize,
      rejectHtml: true,
    },
  );
  if (!fetched.ok) {
    return { ok: false, code: fetched.code, error: fetched.error };
  }

  if (fetched.status === 206) {
    if (fetched.bytes.byteLength !== lengthBytes) {
      return {
        ok: false,
        code: 'SIZE_MISMATCH',
        error: `Expected ${lengthBytes} slice bytes, received ${fetched.bytes.byteLength}`,
      };
    }
    if (manifest.format === 'wav' && lengthBytes >= 44 && !hasValidWavHeader(fetched.bytes)) {
      return {
        ok: false,
        code: 'SIZE_MISMATCH',
        error: 'Slice does not begin with a valid RIFF/WAVE header',
      };
    }
    void putCachedSlice(sliceKey, fetched.bytes);
    return { ok: true, bytes: fetched.bytes, source: 'range', manifest };
  }

  // Server ignored Range and sent full pack (200)
  if (fetched.bytes.byteLength !== manifest.byteSize) {
    return {
      ok: false,
      code: 'SIZE_MISMATCH',
      error: `Expected ${manifest.byteSize} bytes, received ${fetched.bytes.byteLength}`,
    };
  }
  const actualHash = await computeSha256Hex(fetched.bytes);
  if (actualHash !== null && actualHash !== manifest.sha256) {
    return {
      ok: false,
      code: 'SHA256_MISMATCH',
      error: `SHA-256 mismatch (expected ${manifest.sha256}, got ${actualHash})`,
    };
  }
  cache.put(manifest.packId, fetched.bytes).catch((error: unknown) =>
    console.warn(`Sound pack ${manifest.packId} was not kept for the next visit:`, error),
  );
  return {
    ok: true,
    bytes: fetched.bytes.slice(offsetBytes, offsetBytes + lengthBytes),
    source: 'fetched',
    manifest,
  };
}

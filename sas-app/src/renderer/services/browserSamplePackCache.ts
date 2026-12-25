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
  | 'SHA256_MISMATCH';

export type FetchAndCachePackResult =
  | {
      ok: true;
      bytes: Uint8Array;
      /** Where the bytes were found or put; 'fetched' while they are still being put away (`storeLater`). */
      source: 'cache-hit' | 'opfs' | 'cache' | 'memory' | 'rejected' | 'fetched';
      manifest: WebSamplePackManifest;
    }
  | {
      ok: false;
      code: FetchPackErrorCode;
      error: string;
    };

export interface FetchAndCachePackOptions {
  cache?: BrowserSamplePackCache;
  maxBytes?: number;
  fetcher?: (url: string) => Promise<Response>;
  /** Hand the checked bytes out at once, and put them away for the next visit meanwhile. Somebody waits to hear them. */
  storeLater?: boolean;
}

const CACHE_NAME = 'sas-studio-packs-v1';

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
          new Request(`/studio/__packs/${encodeURIComponent(packId)}`),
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
        const res = await cache.match(`/studio/__packs/${encodeURIComponent(packId)}`);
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
        if (await cache.delete(`/studio/__packs/${encodeURIComponent(packId)}`)) {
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
        const res = await cache.match(`/studio/__packs/${encodeURIComponent(packId)}`);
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

  const doFetch = options?.fetcher ?? (typeof fetch === 'function' ? fetch : undefined);
  if (!doFetch) {
    return { ok: false, code: 'NETWORK_ERROR', error: 'Fetch API unavailable' };
  }

  const url = resolveSamplePackAssetUrl(manifest);
  let res: Response;
  try {
    res = await doFetch(url);
  } catch (err) {
    return {
      ok: false,
      code: 'NETWORK_ERROR',
      error: toErrorMessage(err),
    };
  }

  if (!res.ok) {
    return { ok: false, code: 'NETWORK_ERROR', error: `HTTP ${res.status} fetching sample pack` };
  }

  const contentLengthHeader = res.headers?.get?.('content-length');
  if (contentLengthHeader) {
    const parsedLength = Number(contentLengthHeader);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      return {
        ok: false,
        code: 'OVERSIZED',
        error: `Content-Length (${parsedLength}) exceeds maxBytes (${maxBytes})`,
      };
    }
  }

  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await res.arrayBuffer());
  } catch (err) {
    return {
      ok: false,
      code: 'NETWORK_ERROR',
      error: toErrorMessage(err),
    };
  }

  if (bytes.byteLength > maxBytes) {
    return {
      ok: false,
      code: 'OVERSIZED',
      error: `Downloaded pack (${bytes.byteLength} bytes) exceeds maxBytes (${maxBytes})`,
    };
  }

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

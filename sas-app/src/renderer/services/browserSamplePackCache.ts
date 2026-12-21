// Browser-mode OPFS / Cache-API sample pack cache for S-1109 Phase 3.
// Gracefully falls back when OPFS or Cache API is unavailable or pack list is empty.

export interface StarterPackDescriptor {
  id: string;
  name?: string;
  version?: string;
  url?: string;
  sha256?: string;
}

const CACHE_NAME = 'sas-studio-packs-v1';

function isSafePackId(packId: unknown): packId is string {
  return (
    typeof packId === 'string' &&
    packId.length > 0 &&
    packId.length <= 128 &&
    !packId.includes('..') &&
    !packId.includes('/') &&
    !packId.includes('\\') &&
    !/[\x00-\x1f]/.test(packId)
  );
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
    if (!isSafePackId(packId)) {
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
    if (!isSafePackId(packId)) {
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

  public listMemoryPackIds(): string[] {
    return Array.from(this.memory.keys());
  }

  public listCachedPackIds(): string[] {
    return Array.from(new Set([...this.knownPackIds, ...this.memory.keys()]));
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

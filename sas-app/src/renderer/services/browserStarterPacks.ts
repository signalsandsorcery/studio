import type { SamplePackCategory, WebSamplePackManifest } from '../../shared/audio/webSamplePackManifest';
import {
  BrowserSamplePackCache,
  fetchAndCacheSamplePack,
  getBrowserSamplePackCache,
  samplePackTrouble,
  type WebSamplePackStatus,
} from './browserSamplePackCache';
import type { BrowserSamples } from './browserSamples';

export interface WebStarterPackSummary {
  packId: string;
  category: SamplePackCategory;
  displayName: string;
  description: string;
  byteSize: number;
  soundCount: number;
  version: string;
  installed: boolean;
  location: WebSamplePackStatus['location'];
}

export interface BrowserStarterPacksDeps {
  loadCatalog: () => Promise<WebSamplePackManifest[]>;
  cache?: BrowserSamplePackCache;
  samples?: Pick<BrowserSamples, 'importStarterPack' | 'removeStarterPack'>;
  fetcher?: (url: string) => Promise<Response>;
}

const CATEGORY_ORDER: Readonly<Record<SamplePackCategory, number>> = {
  drums: 0,
  instruments: 1,
  loops: 2,
};

const FALLBACK_TITLES: Readonly<Record<SamplePackCategory, string>> = {
  drums: 'Starter Drums',
  instruments: 'Starter Instruments',
  loops: 'Starter Loops',
};

const FALLBACK_DESCRIPTIONS: Readonly<Record<SamplePackCategory, string>> = {
  drums: 'Shipped drum one-shots for a first groove.',
  instruments: 'Shipped instrument samples playable across the keyboard.',
  loops: 'Shipped audio loops ready for the Loops panel.',
};

const CHANNELS = new Set([
  'web-starter-packs:list',
  'web-starter-packs:install',
  'web-starter-packs:remove',
]);

export function starterPackDisplayName(manifest: WebSamplePackManifest): string {
  if (typeof manifest.displayName === 'string' && manifest.displayName.trim()) {
    return manifest.displayName.trim();
  }
  const cleaned = manifest.packId
    .replace(/^studio-/i, '')
    .replace(/-[0-9a-f]{8}(?=-|$)/gi, '')
    .replace(/-dev(?=-v?\d+|$)/gi, '')
    .replace(/-v\d+(?:\.\d+)*$/i, '')
    .trim();
  if (!cleaned) return FALLBACK_TITLES[manifest.category];
  return cleaned
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join(' ');
}

export function starterPackSoundCount(manifest: WebSamplePackManifest): number {
  if (manifest.category === 'instruments') {
    return Object.keys(manifest.notes ?? manifest.slices ?? {}).length;
  }
  return Object.keys(manifest.slices ?? manifest.notes ?? {}).length;
}

export class BrowserStarterPacks {
  private readonly loadCatalog: () => Promise<WebSamplePackManifest[]>;
  private readonly cache: BrowserSamplePackCache;
  private readonly samples?: Pick<BrowserSamples, 'importStarterPack' | 'removeStarterPack'>;
  private readonly fetcher?: (url: string) => Promise<Response>;

  constructor(deps: BrowserStarterPacksDeps) {
    this.loadCatalog = deps.loadCatalog;
    this.cache = deps.cache ?? getBrowserSamplePackCache();
    this.samples = deps.samples;
    this.fetcher = deps.fetcher;
  }

  handles(channel: string): boolean {
    return CHANNELS.has(channel);
  }

  async list(): Promise<{ success: true; packs: WebStarterPackSummary[] }> {
    const manifests = await this.loadCatalog();
    const packs = await Promise.all(
      manifests.map(async (manifest): Promise<WebStarterPackSummary> => {
        const status = await this.cache.getStatus(manifest.packId);
        return {
          packId: manifest.packId,
          category: manifest.category,
          displayName: starterPackDisplayName(manifest),
          description: manifest.description?.trim() || FALLBACK_DESCRIPTIONS[manifest.category],
          byteSize: manifest.byteSize,
          soundCount: starterPackSoundCount(manifest),
          version: manifest.version ?? '1',
          installed: status.cached,
          location: status.location,
        };
      }),
    );
    packs.sort((a, b) => {
      const catDiff = CATEGORY_ORDER[a.category] - CATEGORY_ORDER[b.category];
      return catDiff !== 0 ? catDiff : a.displayName.localeCompare(b.displayName);
    });
    return { success: true, packs };
  }

  async install(packId: string): Promise<{
    success: boolean;
    packId?: string;
    byteSize?: number;
    loopsImported?: number;
    error?: string;
  }> {
    if (typeof packId !== 'string' || !packId.trim()) {
      return { success: false, error: 'Choose a starter pack to download.' };
    }
    const manifests = await this.loadCatalog();
    const manifest = manifests.find((entry) => entry.packId === packId);
    if (!manifest) {
      return { success: false, error: 'That starter pack is not available on this server.' };
    }
    const res = await fetchAndCacheSamplePack(manifest, {
      cache: this.cache,
      fetcher: this.fetcher,
    });
    if (!res.ok) {
      console.warn(`[Starter packs] ${packId}: ${res.code}: ${res.error}`);
      return { success: false, error: samplePackTrouble(res.code) };
    }
    let loopsImported: number | undefined;
    if (manifest.category === 'loops' && this.samples) {
      const imported = await this.samples.importStarterPack(manifest.packId, manifest, res.bytes);
      loopsImported = imported.imported;
    }
    return {
      success: true,
      packId: manifest.packId,
      byteSize: res.bytes.byteLength,
      ...(loopsImported !== undefined ? { loopsImported } : {}),
    };
  }

  async remove(packId: string): Promise<{ success: true; removed: boolean; loopsRemoved: number }> {
    const removed = typeof packId === 'string' && packId.trim() ? await this.cache.delete(packId) : false;
    const loopsRemoved =
      typeof packId === 'string' && packId.trim() && this.samples
        ? this.samples.removeStarterPack(packId)
        : 0;
    return { success: true, removed, loopsRemoved };
  }

  async invoke(channel: string, args: unknown[]): Promise<unknown> {
    if (channel === 'web-starter-packs:list') {
      return this.list();
    }
    if (channel === 'web-starter-packs:install') {
      return this.install(typeof args[0] === 'string' ? args[0] : '');
    }
    if (channel === 'web-starter-packs:remove') {
      return this.remove(typeof args[0] === 'string' ? args[0] : '');
    }
    return { success: false, error: `Unknown starter pack command: ${channel}` };
  }
}

import { browserStorageKey } from './browserClerkLoader';
// localStorage-backed Web Audio-compatible masterMonitor FX chain (S-1109 / web-shim).

import type { StorageLike } from './browserProjectPersistence';
import { storageErrorWords, tellRefusedWrite } from './browserStoredRecords';
import {
  BrowserMasterFxAudioChain,
  type WebAudioContextLike,
} from './browserMasterFxAudio';

export interface AvailableMasterFx {
  id: string;
  pluginId: string;
  name: string;
  manufacturer: string;
  type: 'fx';
  category: 'eq' | 'dynamics' | 'reverb';
  webAudioNode: 'BiquadFilterNode' | 'DynamicsCompressorNode' | 'ConvolverNode';
  defaultParams: Record<string, number>;
}

export interface LoadedMasterFx {
  index: number;
  id: string;
  pluginId: string;
  name: string;
  category: 'eq' | 'dynamics' | 'reverb';
  webAudioNode: 'BiquadFilterNode' | 'DynamicsCompressorNode' | 'ConvolverNode';
  enabled: boolean;
  params: Record<string, number>;
}

export interface MasterFxSnapshot {
  version: 1;
  fx: LoadedMasterFx[];
}

export interface MasterFxOpResult {
  success: boolean;
  index?: number;
  error?: string;
  fx?: LoadedMasterFx[];
}

export interface MasterFxApplyPersistedResult extends MasterFxOpResult {
  available: boolean;
  restored: number;
  missing: string[];
}

export const WEB_AUDIO_MASTER_FX: readonly AvailableMasterFx[] = [
  {
    id: 'web-eq-3band',
    pluginId: 'web-eq-3band',
    name: 'Web Audio 3-Band EQ',
    manufacturer: 'Web Audio',
    type: 'fx',
    category: 'eq',
    webAudioNode: 'BiquadFilterNode',
    defaultParams: { lowGainDb: 0, midGainDb: 0, highGainDb: 0 },
  },
  {
    id: 'web-compressor',
    pluginId: 'web-compressor',
    name: 'Web Audio Dynamics Compressor',
    manufacturer: 'Web Audio',
    type: 'fx',
    category: 'dynamics',
    webAudioNode: 'DynamicsCompressorNode',
    defaultParams: { thresholdDb: -18, ratio: 4, attackMs: 10, releaseMs: 120 },
  },
  {
    id: 'web-limiter',
    pluginId: 'web-limiter',
    name: 'Web Audio Limiter', // it lets short peaks through: the one for tracks and panels (the rack's) holds its ceiling
    manufacturer: 'Web Audio',
    type: 'fx',
    category: 'dynamics',
    webAudioNode: 'DynamicsCompressorNode',
    defaultParams: { ceilingDb: -1, releaseMs: 60 },
  },
  {
    id: 'web-reverb',
    pluginId: 'web-reverb',
    name: 'Web Audio Convolver Reverb',
    manufacturer: 'Web Audio',
    type: 'fx',
    category: 'reverb',
    webAudioNode: 'ConvolverNode',
    defaultParams: { mix: 0.15, decaySec: 1.4 },
  },
];

const MASTER_FX_KEY = browserStorageKey('sas_browser_master_fx::v1');

function resolveStorage(storage?: StorageLike): StorageLike | null {
  if (storage) return storage;
  try {
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis) {
      return (globalThis as unknown as { localStorage?: StorageLike }).localStorage ?? null;
    }
  } catch {
    return null;
  }
  return null;
}

function cloneFx(item: LoadedMasterFx, indexOverride?: number): LoadedMasterFx {
  return {
    ...item,
    index: indexOverride ?? item.index,
    pluginId: item.pluginId || item.id,
    params: { ...item.params },
  };
}

function findAvailable(id: string): AvailableMasterFx | undefined {
  return WEB_AUDIO_MASTER_FX.find((item) => item.id === id);
}

export function serializeMasterFxState(fx: readonly LoadedMasterFx[]): MasterFxSnapshot {
  return {
    version: 1,
    fx: fx.map((item, idx) => cloneFx(item, idx)),
  };
}

function collectMissingMasterFxIds(raw: unknown): string[] {
  if (!raw || typeof raw !== 'object') return [];
  const obj = raw as { fx?: unknown };
  if (!Array.isArray(obj.fx)) return [];
  const missing: string[] = [];
  for (const entry of obj.fx) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Partial<LoadedMasterFx>;
    const rawId = typeof rec.pluginId === 'string' ? rec.pluginId : rec.id;
    if (typeof rawId === 'string' && !findAvailable(rawId)) {
      missing.push(rawId);
    }
  }
  return missing;
}

export function hydrateMasterFxState(raw: unknown): LoadedMasterFx[] {
  if (!raw || typeof raw !== 'object') return [];
  const obj = raw as { fx?: unknown };
  if (!Array.isArray(obj.fx)) return [];
  const seen = new Set<string>();
  const out: LoadedMasterFx[] = [];
  for (const entry of obj.fx) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Partial<LoadedMasterFx>;
    const rawId = typeof rec.id === 'string' ? rec.id : rec.pluginId;
    if (typeof rawId !== 'string' || seen.has(rawId)) continue;
    const spec = findAvailable(rawId);
    if (!spec) continue;
    seen.add(rawId);
    const params: Record<string, number> = { ...spec.defaultParams };
    if (rec.params && typeof rec.params === 'object') {
      for (const [k, v] of Object.entries(rec.params)) {
        if (
          Object.prototype.hasOwnProperty.call(spec.defaultParams, k) &&
          typeof v === 'number' &&
          Number.isFinite(v)
        ) {
          params[k] = v;
        }
      }
    }
    out.push({
      index: out.length,
      id: spec.id,
      pluginId: spec.pluginId,
      name: spec.name,
      category: spec.category,
      webAudioNode: spec.webAudioNode,
      enabled: typeof rec.enabled === 'boolean' ? rec.enabled : true,
      params,
    });
  }
  return out;
}

export class BrowserMasterFxStore {
  private chain: LoadedMasterFx[] = [];
  private listeners = new Set<(fx: LoadedMasterFx[]) => void>();
  private readonly storage?: StorageLike;
  private audioChain: BrowserMasterFxAudioChain | null = null;
  private audioSource?: { connect(dest: unknown): unknown; disconnect?: () => void };
  private audioDestination?: unknown;

  constructor(storage?: StorageLike) {
    this.storage = storage;
    this.loadFromStorage();
  }

  attachAudioContext(
    ctx: WebAudioContextLike | null,
    source?: { connect(dest: unknown): unknown; disconnect?: () => void },
    destination?: unknown,
  ): { applied: boolean; nodeCount: number } {
    this.detachAudioContext();
    if (!ctx) {
      return { applied: false, nodeCount: 0 };
    }
    this.audioChain = new BrowserMasterFxAudioChain(ctx);
    this.audioSource = source;
    this.audioDestination = destination;
    return this.syncAudioChain();
  }

  syncAudioChain(): { applied: boolean; nodeCount: number } {
    if (!this.audioChain) {
      return { applied: false, nodeCount: 0 };
    }
    return this.audioChain.applyChain(this.chain, this.audioSource, this.audioDestination);
  }

  detachAudioContext(): void {
    if (this.audioChain) {
      this.audioChain.dispose();
      this.audioChain = null;
    }
    this.audioSource = undefined;
    this.audioDestination = undefined;
  }

  private loadFromStorage(): void {
    const store = resolveStorage(this.storage);
    if (!store) return;
    try {
      const raw = store.getItem(MASTER_FX_KEY);
      if (!raw) return;
      this.chain = hydrateMasterFxState(JSON.parse(raw));
    } catch {
      this.chain = [];
    }
  }

  private persist(): { ok: boolean; error?: string } {
    const store = resolveStorage(this.storage);
    if (!store) return { ok: true };
    try {
      store.setItem(MASTER_FX_KEY, JSON.stringify(serializeMasterFxState(this.chain)));
      return { ok: true };
    } catch (err) {
      const words = storageErrorWords(err);
      tellRefusedWrite(words);
      return { ok: false, error: words };
    }
  }

  private snapshot(): LoadedMasterFx[] {
    return this.chain.map((item, idx) => cloneFx(item, idx));
  }

  private reindex(): void {
    this.chain = this.snapshot();
  }

  private notify(): void {
    this.reindex();
    this.syncAudioChain();
    const snap = this.snapshot();
    for (const cb of this.listeners) {
      cb(snap);
    }
  }

  private resolveIndex(idOrIndex: string | number): number {
    if (typeof idOrIndex === 'number') {
      return Number.isInteger(idOrIndex) && idOrIndex >= 0 && idOrIndex < this.chain.length
        ? idOrIndex
        : -1;
    }
    return this.chain.findIndex((item) => item.id === idOrIndex);
  }

  listAvailableFx(): { available: boolean; fx: AvailableMasterFx[] } {
    return {
      available: true,
      fx: WEB_AUDIO_MASTER_FX.map((item) => ({ ...item, defaultParams: { ...item.defaultParams } })),
    };
  }

  listFx(): { available: boolean; fx: LoadedMasterFx[] } {
    return { available: true, fx: this.snapshot() };
  }

  getStatus(): {
    active: boolean;
    available: boolean;
    fxCount: number;
    latencySamples: number;
    fx: LoadedMasterFx[];
  } {
    return {
      active: this.chain.some((item) => item.enabled),
      available: true,
      fxCount: this.chain.length,
      latencySamples: 0,
      fx: this.snapshot(),
    };
  }

  loadFx(id: string, index?: number): MasterFxOpResult {
    const spec = typeof id === 'string' ? findAvailable(id) : undefined;
    if (!spec) {
      return { success: false, error: `Unknown master FX id: ${String(id)}` };
    }
    if (this.chain.some((item) => item.id === id)) {
      return { success: false, error: `Duplicate master FX id: ${id}` };
    }
    if (index !== undefined && (!Number.isInteger(index) || index < 0 || index > this.chain.length)) {
      return { success: false, error: `Insert index out of range: ${index}` };
    }
    const insertedIndex = index === undefined ? this.chain.length : index;
    const nextItem: LoadedMasterFx = {
      index: insertedIndex,
      id: spec.id,
      pluginId: spec.pluginId,
      name: spec.name,
      category: spec.category,
      webAudioNode: spec.webAudioNode,
      enabled: true,
      params: { ...spec.defaultParams },
    };
    const prev = this.snapshot();
    if (index === undefined) {
      this.chain.push(nextItem);
    } else {
      this.chain.splice(index, 0, nextItem);
    }
    this.reindex();
    const saved = this.persist();
    if (!saved.ok) {
      this.chain = prev;
      return { success: false, error: saved.error };
    }
    this.notify();
    return { success: true, index: insertedIndex, fx: this.snapshot() };
  }

  moveFx(from: number | string, toIndex: number): MasterFxOpResult {
    const fromIndex = this.resolveIndex(from);
    if (fromIndex < 0) {
      return { success: false, error: `Source master FX not found or out of range: ${String(from)}` };
    }
    if (!Number.isInteger(toIndex) || toIndex < 0 || toIndex >= this.chain.length) {
      return { success: false, error: `Target index out of range: ${toIndex}` };
    }
    if (fromIndex === toIndex) {
      return { success: true, fx: this.snapshot() };
    }
    const prev = this.snapshot();
    const [moved] = this.chain.splice(fromIndex, 1);
    this.chain.splice(toIndex, 0, moved);
    this.reindex();
    const saved = this.persist();
    if (!saved.ok) {
      this.chain = prev;
      return { success: false, error: saved.error };
    }
    this.notify();
    return { success: true, fx: this.snapshot() };
  }

  removeFx(idOrIndex: string | number): MasterFxOpResult {
    const idx = this.resolveIndex(idOrIndex);
    if (idx < 0) {
      return { success: false, error: `Master FX not found: ${String(idOrIndex)}` };
    }
    const prev = this.snapshot();
    this.chain.splice(idx, 1);
    this.reindex();
    const saved = this.persist();
    if (!saved.ok) {
      this.chain = prev;
      return { success: false, error: saved.error };
    }
    this.notify();
    return { success: true, fx: this.snapshot() };
  }

  setFxEnabled(idOrIndex: string | number, enabled: boolean): MasterFxOpResult {
    const idx = this.resolveIndex(idOrIndex);
    if (idx < 0) {
      return { success: false, error: `Master FX not found: ${String(idOrIndex)}` };
    }
    const prev = this.snapshot();
    this.chain[idx] = { ...this.chain[idx], enabled: Boolean(enabled) };
    this.reindex();
    const saved = this.persist();
    if (!saved.ok) {
      this.chain = prev;
      return { success: false, error: saved.error };
    }
    this.notify();
    return { success: true, fx: this.snapshot() };
  }

  captureState(): MasterFxSnapshot {
    return serializeMasterFxState(this.chain);
  }

  applyPersisted(snapshot?: unknown): MasterFxApplyPersistedResult {
    if (snapshot === undefined) {
      this.loadFromStorage();
      this.reindex();
      this.syncAudioChain();
      return {
        success: true,
        available: true,
        restored: this.chain.length,
        missing: [],
        fx: this.snapshot(),
      };
    }
    const prev = this.snapshot();
    const missing = collectMissingMasterFxIds(snapshot);
    this.chain = hydrateMasterFxState(snapshot);
    const saved = this.persist();
    if (!saved.ok) {
      this.chain = prev;
      return {
        success: false,
        available: true,
        restored: 0,
        missing,
        error: saved.error,
      };
    }
    this.notify();
    return {
      success: true,
      available: true,
      restored: this.chain.length,
      missing,
      fx: this.snapshot(),
    };
  }

  onChanged(cb: (fx: LoadedMasterFx[]) => void): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }
}

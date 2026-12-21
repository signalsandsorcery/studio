// localStorage-backed Web Audio-compatible masterMonitor FX chain (S-1109 / web-shim).

import type { StorageLike } from './browserProjectPersistence';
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
  id: string;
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
  error?: string;
  fx?: LoadedMasterFx[];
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
    name: 'Web Audio Brickwall Limiter',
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

const MASTER_FX_KEY = 'sas_browser_master_fx::v1';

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

function cloneFx(item: LoadedMasterFx): LoadedMasterFx {
  return {
    ...item,
    params: { ...item.params },
  };
}

function findAvailable(id: string): AvailableMasterFx | undefined {
  return WEB_AUDIO_MASTER_FX.find((item) => item.id === id);
}

export function serializeMasterFxState(fx: readonly LoadedMasterFx[]): MasterFxSnapshot {
  return {
    version: 1,
    fx: fx.map(cloneFx),
  };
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
    if (typeof rec.id !== 'string' || seen.has(rec.id)) continue;
    const spec = findAvailable(rec.id);
    if (!spec) continue;
    seen.add(rec.id);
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
      id: spec.id,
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
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  private notify(): void {
    this.syncAudioChain();
    const snap = this.chain.map(cloneFx);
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
    return { available: true, fx: this.chain.map(cloneFx) };
  }

  getStatus(): { active: boolean; available: boolean; fx: LoadedMasterFx[] } {
    return {
      active: this.chain.some((item) => item.enabled),
      available: true,
      fx: this.chain.map(cloneFx),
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
    const nextItem: LoadedMasterFx = {
      id: spec.id,
      name: spec.name,
      category: spec.category,
      webAudioNode: spec.webAudioNode,
      enabled: true,
      params: { ...spec.defaultParams },
    };
    const prev = this.chain.map(cloneFx);
    if (index === undefined) {
      this.chain.push(nextItem);
    } else {
      this.chain.splice(index, 0, nextItem);
    }
    const saved = this.persist();
    if (!saved.ok) {
      this.chain = prev;
      return { success: false, error: saved.error };
    }
    this.notify();
    return { success: true, fx: this.chain.map(cloneFx) };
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
      return { success: true, fx: this.chain.map(cloneFx) };
    }
    const prev = this.chain.map(cloneFx);
    const [moved] = this.chain.splice(fromIndex, 1);
    this.chain.splice(toIndex, 0, moved);
    const saved = this.persist();
    if (!saved.ok) {
      this.chain = prev;
      return { success: false, error: saved.error };
    }
    this.notify();
    return { success: true, fx: this.chain.map(cloneFx) };
  }

  removeFx(idOrIndex: string | number): MasterFxOpResult {
    const idx = this.resolveIndex(idOrIndex);
    if (idx < 0) {
      return { success: false, error: `Master FX not found: ${String(idOrIndex)}` };
    }
    const prev = this.chain.map(cloneFx);
    this.chain.splice(idx, 1);
    const saved = this.persist();
    if (!saved.ok) {
      this.chain = prev;
      return { success: false, error: saved.error };
    }
    this.notify();
    return { success: true, fx: this.chain.map(cloneFx) };
  }

  setFxEnabled(idOrIndex: string | number, enabled: boolean): MasterFxOpResult {
    const idx = this.resolveIndex(idOrIndex);
    if (idx < 0) {
      return { success: false, error: `Master FX not found: ${String(idOrIndex)}` };
    }
    const prev = this.chain.map(cloneFx);
    this.chain[idx] = { ...this.chain[idx], enabled: Boolean(enabled) };
    const saved = this.persist();
    if (!saved.ok) {
      this.chain = prev;
      return { success: false, error: saved.error };
    }
    this.notify();
    return { success: true, fx: this.chain.map(cloneFx) };
  }

  captureState(): MasterFxSnapshot {
    return serializeMasterFxState(this.chain);
  }

  applyPersisted(snapshot: unknown): MasterFxOpResult {
    const prev = this.chain.map(cloneFx);
    this.chain = hydrateMasterFxState(snapshot);
    const saved = this.persist();
    if (!saved.ok) {
      this.chain = prev;
      return { success: false, error: saved.error };
    }
    this.notify();
    return { success: true, fx: this.chain.map(cloneFx) };
  }

  onChanged(cb: (fx: LoadedMasterFx[]) => void): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }
}

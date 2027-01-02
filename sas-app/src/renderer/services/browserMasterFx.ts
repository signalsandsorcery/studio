// The master's listening chain on Web: what the loudspeaker gets, as on Desktop. It is no part of a song and in no export,
// and it is kept for the browser. Its effects are the built-in ones of tracks and panels, played the same way
// (browserFxInsert.ts), so a limiter here holds its ceiling as one on a track does.
//
// What was saved before with one of the four older effects keeps it, and its sound, until its owner takes the newer one.
import { browserStorageKey } from './browserClerkLoader';
import type { FxEditorTarget } from './browserFxEditor';
import { BrowserFxInsert } from './browserFxInsert';
import {
  addPanelFx, availableWebFx, enablePanelFx, movePanelFx, panelFxEntries, panelFxLatency, playedPanelFx, removePanelFx, renewPanelFx, setPanelFxParam,
  toPanelFxChain, webFxSpec, type PanelFx,
} from './browserPanelFx';
import type { StorageLike } from './browserProjectPersistence';
import { storageErrorWords, tellRefusedWrite } from './browserStoredRecords';

/** What suits all that is heard: no delay, chorus or the like. */
const MASTER_CATEGORIES: readonly string[] = ['eq', 'dynamics', 'reverb'];

export interface AvailableMasterFx {
  id: string;
  pluginId: string;
  name: string;
  manufacturer: string;
  type: 'internal';
  category: string;
}

export interface LoadedMasterFx extends PanelFx {
  index: number;
  id: string;
  name: string;
  category: string;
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

const MASTER_FX_KEY = browserStorageKey('sas_browser_master_fx::v1');

function resolveStorage(storage?: StorageLike): StorageLike | null {
  if (storage) return storage;
  try {
    return (globalThis as unknown as { localStorage?: StorageLike }).localStorage ?? null;
  } catch {
    return null;
  }
}

const rowsOf = (raw: unknown): { pluginId: unknown }[] => {
  const fx = raw && typeof raw === 'object' ? (raw as { fx?: unknown }).fx : null;
  return Array.isArray(fx) ? fx.filter((row) => row && typeof row === 'object').map((row) => ({ ...row, pluginId: row.pluginId ?? row.id })) : [];
};

/** A saved or given chain, made safe. Each effect is in it once. One of a newer Lab stays, and is not heard. */
export function readMasterFx(raw: unknown): PanelFx[] {
  const chain = toPanelFxChain(rowsOf(raw));
  return chain.filter((fx, i) => chain.findIndex(({ pluginId }) => pluginId === fx.pluginId) === i);
}

export class BrowserMasterFxStore {
  private chain: PanelFx[] = [];
  private listeners = new Set<(fx: LoadedMasterFx[]) => void>();
  private out: { insert: BrowserFxInsert; source: AudioNode; rate: number } | null = null;

  constructor(private readonly storage?: StorageLike) {
    this.loadFromStorage();
  }

  /** From now on `source` is heard at `destination` through the chain. */
  attachAudioContext(ctx: BaseAudioContext, source: AudioNode, destination: AudioNode): void {
    this.detachAudioContext();
    source.disconnect();
    const insert = new BrowserFxInsert(ctx);
    insert.routeTo(destination);
    insert.set(this.chain, 0);
    source.connect(insert.input);
    this.out = { insert, source, rate: ctx.sampleRate };
  }

  detachAudioContext(): void {
    this.out?.source.disconnect();
    this.out?.insert.close();
    this.out = null;
  }

  private loadFromStorage(): void {
    try {
      this.chain = readMasterFx(JSON.parse(resolveStorage(this.storage)?.getItem(MASTER_FX_KEY) ?? 'null'));
    } catch {
      this.chain = [];
    }
  }

  private snapshot(): LoadedMasterFx[] {
    return panelFxEntries(this.chain).map((entry, i) => ({
      ...entry, id: entry.pluginId, category: webFxSpec(entry.pluginId)?.category ?? '', params: { ...this.chain[i].params },
    }));
  }

  /** Saves the chain, and only then is it heard and shown. */
  private take(next: PanelFx[]): MasterFxOpResult {
    const before = this.chain;
    this.chain = next;
    try {
      resolveStorage(this.storage)?.setItem(MASTER_FX_KEY, JSON.stringify(this.captureState()));
    } catch (err) {
      this.chain = before;
      const words = storageErrorWords(err);
      tellRefusedWrite(words);
      return { success: false, error: words };
    }
    this.out?.insert.set(next, 0);
    return { success: true, fx: this.tell() };
  }

  /** An open drawer, and the controls of an effect, show the chain as it is now. */
  private tell(): LoadedMasterFx[] {
    const fx = this.snapshot();
    for (const listener of this.listeners) listener(fx);
    return fx;
  }

  private at(idOrIndex: string | number): number {
    return typeof idOrIndex === 'number' ? idOrIndex : this.chain.findIndex(({ pluginId }) => pluginId === idOrIndex);
  }

  listAvailableFx(): { available: boolean; fx: AvailableMasterFx[] } {
    return { available: true, fx: availableWebFx().filter(({ category }) => MASTER_CATEGORIES.includes(category)).map((fx) => ({ ...fx, id: fx.pluginId })) };
  }

  listFx(): { available: boolean; fx: LoadedMasterFx[] } {
    return { available: true, fx: this.snapshot() };
  }

  getStatus(): { active: boolean; available: boolean; fxCount: number; latencySamples: number; fx: LoadedMasterFx[] } {
    return {
      active: playedPanelFx(this.chain).some(({ enabled }) => enabled), available: true, fxCount: this.chain.length,
      latencySamples: this.out ? Math.round(panelFxLatency(this.chain, this.out.rate) * this.out.rate) : 0, fx: this.snapshot(),
    };
  }

  loadFx(id: string, index = this.chain.length): MasterFxOpResult {
    if (!MASTER_CATEGORIES.includes(webFxSpec(id)?.category ?? '')) return { success: false, error: `Unknown master FX id: ${String(id)}` };
    if (this.at(id) >= 0) return { success: false, error: `Duplicate master FX id: ${id}` };
    if (!Number.isInteger(index) || index < 0 || index > this.chain.length) return { success: false, error: `Insert index out of range: ${index}` };
    const longer = addPanelFx(this.chain, id);
    const next = longer && movePanelFx(longer, longer.length - 1, index);
    if (!next) return { success: false, error: 'There is no room for another effect.' };
    const done = this.take(next);
    return done.success ? { ...done, index } : done;
  }

  moveFx(from: number | string, toIndex: number): MasterFxOpResult {
    const next = movePanelFx(this.chain, this.at(from), toIndex);
    return next ? this.take(next) : { success: false, error: `Master FX not found or out of range: ${String(from)} to ${toIndex}` };
  }

  removeFx(idOrIndex: string | number): MasterFxOpResult {
    const next = removePanelFx(this.chain, this.at(idOrIndex));
    return next ? this.take(next) : { success: false, error: `Master FX not found: ${String(idOrIndex)}` };
  }

  setFxEnabled(idOrIndex: string | number, enabled: boolean): MasterFxOpResult {
    const next = enablePanelFx(this.chain, this.at(idOrIndex), Boolean(enabled));
    return next ? this.take(next) : { success: false, error: `Master FX not found: ${String(idOrIndex)}` };
  }

  /** The controls of one effect, for the page's editor; null when there is no such effect. */
  editorOf(idOrIndex: string | number, bpm: () => number): FxEditorTarget | null {
    let id = this.chain[this.at(idOrIndex)]?.pluginId;
    if (id === undefined) return null;
    const change = (next: PanelFx[] | null): boolean => next !== null && this.take(next).success;
    return {
      master: true,
      read: () => this.chain[this.at(id)] ?? null,
      set: async (key, value) => change(setPanelFxParam(this.chain, this.at(id), key, value)),
      renew: async () => {
        const newer = webFxSpec(id)?.newer;
        if (newer === undefined) return false;
        // The newer one may be in the chain already, with its own settings: then the older one only goes.
        const older = id;
        const next = this.at(newer) >= 0 ? removePanelFx(this.chain, this.at(older)) : renewPanelFx(this.chain, this.at(older));
        // Named before it is saved: saving tells the open controls, and they read it at once.
        id = newer;
        if (change(next)) return true;
        id = older;
        return false;
      },
      bpm,
    };
  }

  captureState(): MasterFxSnapshot {
    return { version: 1, fx: this.snapshot() };
  }

  applyPersisted(snapshot?: unknown): MasterFxApplyPersistedResult {
    if (snapshot === undefined) {
      this.loadFromStorage();
      this.out?.insert.set(this.chain, 0);
      return { success: true, available: true, restored: this.chain.length, missing: [], fx: this.tell() };
    }
    const missing = rowsOf(snapshot).map(({ pluginId }) => pluginId).filter((id): id is string => typeof id === 'string' && !webFxSpec(id));
    const done = this.take(readMasterFx(snapshot));
    return { ...done, available: true, restored: done.success ? playedPanelFx(this.chain).length : 0, missing };
  }

  onChanged(cb: (fx: LoadedMasterFx[]) => void): () => void {
    this.listeners.add(cb);
    return () => { this.listeners.delete(cb); };
  }
}

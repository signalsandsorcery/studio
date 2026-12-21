/**
 * In-memory + localStorage-backed plugin host state for Web Lab browser mode.
 * Supports track lifecycle (addTrack/removeTrack/listSceneTracks/getSceneTracks/
 * updateTrack/setTrackMix) and scoped key-value persistence (save/delete/get).
 */

const STORAGE_KEY = 'sas-web-plugin-state-v1';

export interface BrowserPluginTrack {
  id: string;
  pluginId: string;
  sceneId: string;
  name: string;
  role: string | null;
  contentType: 'midi' | 'sample' | 'audio';
  volume: number;
  pan: number;
  muted: boolean;
  soloed: boolean;
  createdAt: string;
  updatedAt: string;
  meta?: Record<string, unknown>;
}

interface PersistedPluginState {
  tracks: BrowserPluginTrack[];
  kv: Record<string, unknown>;
}

function readStorage(): PersistedPluginState {
  try {
    if (typeof localStorage === 'undefined') return { tracks: [], kv: {} };
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { tracks: [], kv: {} };
    const parsed = JSON.parse(raw) as Partial<PersistedPluginState>;
    return {
      tracks: Array.isArray(parsed.tracks) ? parsed.tracks : [],
      kv: parsed.kv && typeof parsed.kv === 'object' ? parsed.kv : {},
    };
  } catch {
    return { tracks: [], kv: {} };
  }
}

function writeStorage(state: PersistedPluginState): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore quota / private-browsing storage errors
  }
}

export class BrowserPluginStateStore {
  private tracks: BrowserPluginTrack[] = [];
  private kv = new Map<string, unknown>();
  private seq = 1;

  constructor() {
    const initial = readStorage();
    this.tracks = initial.tracks;
    for (const [k, v] of Object.entries(initial.kv)) {
      this.kv.set(k, v);
    }
  }

  private persist(): void {
    writeStorage({
      tracks: this.tracks,
      kv: Object.fromEntries(this.kv.entries()),
    });
  }

  private sceneKey(activeSceneId?: string | null): string {
    return typeof activeSceneId === 'string' && activeSceneId.trim() ? activeSceneId.trim() : 'default';
  }

  private kvKey(pluginId: string, sceneId: string, key: string): string {
    return `${pluginId}::${sceneId}::${key}`;
  }

  addTrack(
    pluginId: string,
    opts: Record<string, unknown> = {},
    activeSceneId?: string | null,
  ): BrowserPluginTrack {
    const sceneId = this.sceneKey(
      typeof opts.sceneId === 'string' ? opts.sceneId : activeSceneId,
    );
    const now = new Date().toISOString();
    const contentType =
      opts.contentType === 'sample' || opts.contentType === 'audio' ? opts.contentType : 'midi';
    const track: BrowserPluginTrack = {
      id: typeof opts.id === 'string' && opts.id.trim() ? opts.id.trim() : `trk-${Date.now()}-${this.seq++}`,
      pluginId,
      sceneId,
      name: typeof opts.name === 'string' && opts.name.trim() ? opts.name.trim() : 'Track',
      role: typeof opts.role === 'string' ? opts.role : null,
      contentType,
      volume: typeof opts.volume === 'number' && Number.isFinite(opts.volume) ? opts.volume : 0.8,
      pan: typeof opts.pan === 'number' && Number.isFinite(opts.pan) ? opts.pan : 0,
      muted: opts.muted === true,
      soloed: opts.soloed === true,
      createdAt: now,
      updatedAt: now,
      ...(opts.meta && typeof opts.meta === 'object' ? { meta: opts.meta as Record<string, unknown> } : {}),
    };
    this.tracks.push(track);
    this.persist();
    return { ...track };
  }

  removeTrack(pluginId: string, trackId: string, activeSceneId?: string | null): { success: boolean; removed: boolean } {
    const sceneId = this.sceneKey(activeSceneId);
    const before = this.tracks.length;
    this.tracks = this.tracks.filter(
      (t) => !(t.id === trackId && t.pluginId === pluginId && (activeSceneId == null || t.sceneId === sceneId)),
    );
    const removed = this.tracks.length < before;
    if (removed) this.persist();
    return { success: true, removed };
  }

  listSceneTracks(activeSceneId?: string | null): BrowserPluginTrack[] {
    const sceneId = this.sceneKey(activeSceneId);
    return this.tracks.filter((t) => t.sceneId === sceneId).map((t) => ({ ...t }));
  }

  getSceneTracks(pluginId: string, activeSceneId?: string | null): BrowserPluginTrack[] {
    const sceneId = this.sceneKey(activeSceneId);
    return this.tracks
      .filter((t) => t.pluginId === pluginId && t.sceneId === sceneId)
      .map((t) => ({ ...t }));
  }

  updateTrack(
    pluginId: string,
    trackId: string,
    patch: Record<string, unknown> = {},
    activeSceneId?: string | null,
  ): BrowserPluginTrack | null {
    const sceneId = this.sceneKey(activeSceneId);
    const idx = this.tracks.findIndex(
      (t) => t.id === trackId && t.pluginId === pluginId && (activeSceneId == null || t.sceneId === sceneId),
    );
    if (idx === -1) return null;
    const cur = this.tracks[idx];
    const next: BrowserPluginTrack = {
      ...cur,
      ...(typeof patch.name === 'string' ? { name: patch.name } : {}),
      ...(typeof patch.role === 'string' || patch.role === null ? { role: patch.role as string | null } : {}),
      ...(typeof patch.volume === 'number' && Number.isFinite(patch.volume) ? { volume: patch.volume } : {}),
      ...(typeof patch.pan === 'number' && Number.isFinite(patch.pan) ? { pan: patch.pan } : {}),
      ...(typeof patch.muted === 'boolean' ? { muted: patch.muted } : {}),
      ...(typeof patch.soloed === 'boolean' ? { soloed: patch.soloed } : {}),
      updatedAt: new Date().toISOString(),
    };
    this.tracks[idx] = next;
    this.persist();
    return { ...next };
  }

  setTrackMix(
    pluginId: string,
    trackId: string,
    mix: { volume?: number; pan?: number; muted?: boolean; soloed?: boolean } = {},
    activeSceneId?: string | null,
  ): BrowserPluginTrack | null {
    return this.updateTrack(pluginId, trackId, mix, activeSceneId);
  }

  save(pluginId: string, key: string, value: unknown, activeSceneId?: string | null): { success: boolean } {
    const sceneId = this.sceneKey(activeSceneId);
    this.kv.set(this.kvKey(pluginId, sceneId, key), value);
    this.persist();
    return { success: true };
  }

  get(pluginId: string, key: string, activeSceneId?: string | null): unknown {
    const sceneId = this.sceneKey(activeSceneId);
    return this.kv.has(this.kvKey(pluginId, sceneId, key))
      ? this.kv.get(this.kvKey(pluginId, sceneId, key))
      : null;
  }

  delete(pluginId: string, key: string, activeSceneId?: string | null): { success: boolean; deleted: boolean } {
    const sceneId = this.sceneKey(activeSceneId);
    const deleted = this.kv.delete(this.kvKey(pluginId, sceneId, key));
    if (deleted) this.persist();
    return { success: true, deleted };
  }

  invoke(
    pluginId: string,
    method: string,
    args: unknown[] = [],
    activeSceneId?: string | null,
  ): { handled: boolean; result: unknown } {
    switch (method) {
      case 'addTrack':
      case 'createTrack': {
        const opts = (args[0] && typeof args[0] === 'object' ? args[0] : {}) as Record<string, unknown>;
        return { handled: true, result: this.addTrack(pluginId, opts, activeSceneId) };
      }
      case 'removeTrack':
      case 'deleteTrack': {
        const trackId = typeof args[0] === 'string' ? args[0] : '';
        return { handled: true, result: this.removeTrack(pluginId, trackId, activeSceneId) };
      }
      case 'listSceneTracks':
        return { handled: true, result: this.listSceneTracks(activeSceneId) };
      case 'getSceneTracks':
      case 'getPluginTracks':
        return { handled: true, result: this.getSceneTracks(pluginId, activeSceneId) };
      case 'updateTrack': {
        const trackId = typeof args[0] === 'string' ? args[0] : '';
        const patch = (args[1] && typeof args[1] === 'object' ? args[1] : {}) as Record<string, unknown>;
        return { handled: true, result: this.updateTrack(pluginId, trackId, patch, activeSceneId) };
      }
      case 'setTrackMix': {
        const trackId = typeof args[0] === 'string' ? args[0] : '';
        const mix = (args[1] && typeof args[1] === 'object' ? args[1] : {}) as {
          volume?: number;
          pan?: number;
          muted?: boolean;
          soloed?: boolean;
        };
        return { handled: true, result: this.setTrackMix(pluginId, trackId, mix, activeSceneId) };
      }
      case 'save': {
        const key = typeof args[0] === 'string' ? args[0] : 'default';
        return { handled: true, result: this.save(pluginId, key, args[1], activeSceneId) };
      }
      case 'delete': {
        const key = typeof args[0] === 'string' ? args[0] : 'default';
        return { handled: true, result: this.delete(pluginId, key, activeSceneId) };
      }
      case 'setSceneData': {
        const sceneId = typeof args[0] === 'string' ? args[0] : activeSceneId;
        const key = typeof args[1] === 'string' ? args[1] : 'default';
        return { handled: true, result: this.save(pluginId, key, args[2], sceneId) };
      }
      case 'getSceneData': {
        const sceneId = typeof args[0] === 'string' ? args[0] : activeSceneId;
        const key = typeof args[1] === 'string' ? args[1] : 'default';
        return { handled: true, result: this.get(pluginId, key, sceneId) };
      }
      case 'deleteSceneData': {
        const sceneId = typeof args[0] === 'string' ? args[0] : activeSceneId;
        const key = typeof args[1] === 'string' ? args[1] : 'default';
        return { handled: true, result: this.delete(pluginId, key, sceneId) };
      }
      default:
        return { handled: false, result: undefined };
    }
  }
}

let sharedStore: BrowserPluginStateStore | null = null;

export function getBrowserPluginStateStore(): BrowserPluginStateStore {
  if (!sharedStore) sharedStore = new BrowserPluginStateStore();
  return sharedStore;
}

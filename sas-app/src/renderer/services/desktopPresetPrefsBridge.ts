/**
 * Desktop Electron Preset Preferences Bridge (`globalThis.__sasPresetPrefs`)
 *
 * Connects the Plugin SDK's `TrackDrawer` (★ Favorites, Hide from Shuffle,
 * Reset Hidden) in Desktop Electron mode to `SimulacrumPresetService` in the
 * main process via the headless `dsl_preset_prefs` tool, using synchronous
 * SHA-256 content addressing to identify `simulacrum:sim_<16-hex>` preset IDs
 * from raw `PatchSpec` base64 descriptors without duplicate-name collisions.
 */

import { base64ToUint8Array, sha256HexSync } from '../../shared/utils/sha256-sync';
import { isBrowserShimActive } from './browserModeAuth';

const DESKTOP_PRESET_PREFS_EVENT = 'sas:desktop-preset-prefs-changed';

interface FavoriteSummary {
  presetId: string;
  label: string;
  category: string;
  role: string;
  descriptor: { state: string; stateType: 'raw'; instrumentId?: string };
}

interface PrefsPayload {
  favorites?: string[];
  favoriteSummaries?: FavoriteSummary[];
  hidden?: string[];
  shaMap?: Record<string, string>;
}

export function installDesktopPresetPrefsBridge(): void {
  if (typeof window === 'undefined') return;
  const api = (window as unknown as { electronAPI?: { isBrowserMode?: boolean; mcp?: { execute: (tool: string, args?: unknown) => Promise<{ success: boolean; result?: { changes?: PrefsPayload } }> } } }).electronAPI;
  if (!api || api.isBrowserMode === true || isBrowserShimActive(api) || typeof api.mcp?.execute !== 'function') {
    return;
  }

  let shaToId = new Map<string, string>();
  let favorites = new Set<string>();
  let hidden = new Set<string>();
  let favoriteSummaries: FavoriteSummary[] = [];

  const notify = (): void => {
    window.dispatchEvent(new CustomEvent(DESKTOP_PRESET_PREFS_EVENT));
  };

  const applyPayload = (changes?: PrefsPayload): void => {
    if (!changes) return;
    if (changes.shaMap && typeof changes.shaMap === 'object') {
      shaToId = new Map(Object.entries(changes.shaMap));
    }
    if (Array.isArray(changes.favorites)) {
      favorites = new Set(changes.favorites.filter((x): x is string => typeof x === 'string'));
    }
    if (Array.isArray(changes.hidden)) {
      hidden = new Set(changes.hidden.filter((x): x is string => typeof x === 'string'));
    }
    if (Array.isArray(changes.favoriteSummaries)) {
      favoriteSummaries = changes.favoriteSummaries;
    }
    notify();
  };

  const runTool = async (action: string, extra: Record<string, unknown> = {}): Promise<void> => {
    try {
      const resp = await api.mcp!.execute('dsl_preset_prefs', { action, ...extra });
      applyPayload(resp?.result?.changes);
    } catch {
      // Non-fatal in early boot before tool registry settles
    }
  };

  const extractPresetId = (descriptor: unknown): string | null => {
    if (!descriptor || typeof descriptor !== 'object') return null;
    const rec = descriptor as { state?: unknown; presetId?: unknown; instrumentId?: unknown };
    if (typeof rec.presetId === 'string' && rec.presetId.length > 0) return rec.presetId;
    if (typeof rec.state !== 'string' || rec.state.length === 0) return null;
    try {
      const bytes = base64ToUint8Array(rec.state);
      if (bytes.length === 0) return null;
      const sha = sha256HexSync(bytes);
      return shaToId.get(sha) ?? null;
    } catch {
      return null;
    }
  };

  (globalThis as unknown as { __sasPresetPrefs?: unknown }).__sasPresetPrefs = {
    extractPresetId,
    isFavoriteDescriptor: (descriptor: unknown): boolean => {
      const id = extractPresetId(descriptor);
      return id ? favorites.has(id) : false;
    },
    toggleFavoriteDescriptor: (descriptor: unknown): boolean | null => {
      const id = extractPresetId(descriptor);
      if (!id) return null;
      const next = !favorites.has(id);
      if (next) favorites.add(id);
      else favorites.delete(id);
      notify();
      void runTool('set_favorite', { presetId: id, value: next });
      return next;
    },
    setFavoriteDescriptor: (descriptor: unknown, fav: boolean): void => {
      const id = extractPresetId(descriptor);
      if (!id) return;
      if (fav) favorites.add(id);
      else favorites.delete(id);
      notify();
      void runTool('set_favorite', { presetId: id, value: fav });
    },
    isHiddenDescriptor: (descriptor: unknown): boolean => {
      const id = extractPresetId(descriptor);
      return id ? hidden.has(id) : false;
    },
    toggleHiddenDescriptor: (descriptor: unknown): boolean | null => {
      const id = extractPresetId(descriptor);
      if (!id) return null;
      const next = !hidden.has(id);
      if (next) hidden.add(id);
      else hidden.delete(id);
      notify();
      void runTool('set_hidden', { presetId: id, value: next });
      return next;
    },
    hiddenCount: (): number => hidden.size,
    resetHidden: (): void => {
      hidden.clear();
      notify();
      void runTool('reset_hidden');
    },
    listFavorites: (): FavoriteSummary[] => favoriteSummaries,
    unfavoriteById: (presetId: string): void => {
      if (!presetId) return;
      favorites.delete(presetId);
      favoriteSummaries = favoriteSummaries.filter((f) => f.presetId !== presetId);
      notify();
      void runTool('set_favorite', { presetId, value: false });
    },
    subscribe: (listener: () => void): (() => void) => {
      window.addEventListener(DESKTOP_PRESET_PREFS_EVENT, listener);
      return () => window.removeEventListener(DESKTOP_PRESET_PREFS_EVENT, listener);
    },
  };

  void runTool('include_sha_map');
}

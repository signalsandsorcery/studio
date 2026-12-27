/**
 * Multi-Synth Category & Preset CRUD Browser for Web Lab panels.
 *
 * Defaults to Surge XT WASM factory presets with role-aware category ordering
 * whenever the Surge catalog is loaded (leaving Surge XT default behavior 100% intact);
 * lets the user switch between any available browser synthesizer (`Surge XT`,
 * `Plaits`, `MSFA DX7`, `Open303`, `OB-Xf`, `sfizz`, `Web Poly Synth`), shuffle
 * within the active synth, browse categories, search presets, pin favorites,
 * and create/rename/delete saved user presets.
 * Strictly gated on browser audio engine presence so Electron UI is 100% untouched.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  WEB_SYNTH_CATEGORIES,
  getWebSynthPresetById,
  getWebSynthPresets,
  resolveDefaultWebSynthPreset,
} from '../../shared/audio/webSynthPresets';
import { isBrowserAudioActive } from '../services/browserConnectionStatus';
import { OPEN_WEB_SYNTH_PRESET_BROWSER_EVENT } from '../services/browserTrackSound';
import {
  getSurgeCategories,
  getSurgePresetById,
  getSurgePresets,
  isSurgeAvailable,
  resolveDefaultSurgePreset,
  SURGE_INSTRUMENT_ID,
  surgePreferredCategories,
} from '../services/browserSurgePresets';
import {
  deleteUserSynthPreset,
  getAnySynthPresetById,
  getOrderedCategoriesForInstrument,
  instrumentIdFromPresetId,
  isWasmInstrumentLoaded,
  listBrowserSynthEngines,
  listPresetsForInstrument,
  normalizeInstrumentAlias,
  renameUserSynthPreset,
  resolveDefaultPresetForInstrument,
  saveUserSynthPreset,
  SYNTH_PRESET_CRUD_EVENT,
  toggleFavoriteSynthPreset,
  WASM_INSTRUMENTS_READY_EVENT,
  WEB_SYNTH_INSTRUMENT_ID,
} from '../services/browserWasmInstruments';

const SYNTH_CAPABLE_PLUGINS = new Set([
  '@signalsandsorcery/synth-generator',
  '@signalsandsorcery/bass-generator',
  '@signalsandsorcery/pad-generator',
  '@signalsandsorcery/arp-generator',
  '@signalsandsorcery/ensemble-generator',
]);

interface BrowserPluginTrackRow {
  id: string;
  name?: string;
  role?: string | null;
  meta?: Record<string, unknown>;
}

export interface BrowserWebSynthPresetPickerProps {
  pluginId: string;
  activeSceneId: string | null;
  isExpanded: boolean;
}

export function BrowserWebSynthPresetPicker({
  pluginId,
  activeSceneId,
  isExpanded,
}: BrowserWebSynthPresetPickerProps): React.ReactElement | null {
  const eligible = SYNTH_CAPABLE_PLUGINS.has(pluginId) && isBrowserAudioActive();
  const [tracks, setTracks] = useState<BrowserPluginTrackRow[]>([]);
  const [selectedTrackId, setSelectedTrackId] = useState<string>('');
  const [previewing, setPreviewing] = useState(false);
  const [shuffling, setShuffling] = useState(false);
  const [catalogRevision, setCatalogRevision] = useState(0);
  const pendingEngineSwitchRef = useRef<Promise<void> | null>(null);
  const pickerRef = useRef<HTMLDivElement | null>(null);

  // Category & Preset CRUD Browser state
  const [browserOpen, setBrowserOpen] = useState(false);
  const [activeCategory, setActiveCategory] = useState<string>('ALL');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [newPresetName, setNewPresetName] = useState<string>('');
  const [newPresetCategory, setNewPresetCategory] = useState<string>('My Presets');
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState<string>('');
  const [crudStatus, setCrudStatus] = useState<string | null>(null);

  useEffect(() => {
    const bump = () => setCatalogRevision((r) => r + 1);
    window.addEventListener('sas:surge-catalog-ready', bump);
    window.addEventListener(WASM_INSTRUMENTS_READY_EVENT, bump);
    window.addEventListener(SYNTH_PRESET_CRUD_EVENT, bump);
    return () => {
      window.removeEventListener('sas:surge-catalog-ready', bump);
      window.removeEventListener(WASM_INSTRUMENTS_READY_EVENT, bump);
      window.removeEventListener(SYNTH_PRESET_CRUD_EVENT, bump);
    };
  }, []);

  const refreshTracks = useCallback(async () => {
    if (!eligible) return;
    const invoke = window.electronAPI?.pluginHost?.invoke;
    if (typeof invoke !== 'function') return;
    try {
      const list = await invoke(pluginId, 'getSceneTracks', [], activeSceneId);
      if (Array.isArray(list)) {
        const rows = list as BrowserPluginTrackRow[];
        setTracks(rows);
        setSelectedTrackId((prev) =>
          rows.some((r) => r.id === prev) ? prev : (rows[0]?.id ?? ''),
        );
      }
    } catch {
      // Non-fatal in browser mode
    }
  }, [eligible, pluginId, activeSceneId]);

  useEffect(() => {
    if (!eligible || !isExpanded) return;
    void refreshTracks();
    const onTracksChanged = (ev: Event) => {
      const detail = (ev as CustomEvent<{ pluginId?: string }>).detail;
      if (!detail?.pluginId || detail.pluginId === pluginId) {
        void refreshTracks();
      }
    };
    window.addEventListener('sas:browser-plugin-tracks-changed', onTracksChanged);
    return () => {
      window.removeEventListener('sas:browser-plugin-tracks-changed', onTracksChanged);
    };
  }, [eligible, isExpanded, pluginId, refreshTracks]);

  useEffect(() => {
    if (!eligible) return;
    const onOpenPresetBrowser = (ev: Event) => {
      const detail = (
        ev as CustomEvent<{
          pluginId?: string;
          trackId?: string;
          open?: boolean;
          source?: 'editor' | 'switch';
        }>
      ).detail;
      if (detail?.pluginId && detail.pluginId !== pluginId) return;
      if (detail?.source === 'switch' && pendingEngineSwitchRef.current !== null) return;
      if (typeof detail?.trackId === 'string' && detail.trackId) {
        setSelectedTrackId(detail.trackId);
      }
      const nextOpen = detail?.open !== false;
      setBrowserOpen(nextOpen);
      if (nextOpen) {
        setActiveCategory('ALL');
        setSearchQuery('');
        void refreshTracks();
        if (typeof pickerRef.current?.scrollIntoView === 'function') {
          pickerRef.current.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
      }
    };
    window.addEventListener(OPEN_WEB_SYNTH_PRESET_BROWSER_EVENT, onOpenPresetBrowser);
    return () => {
      window.removeEventListener(OPEN_WEB_SYNTH_PRESET_BROWSER_EVENT, onOpenPresetBrowser);
    };
  }, [eligible, pluginId, refreshTracks]);

  const activeTrack = tracks.find((t) => t.id === selectedTrackId) ?? tracks[0];
  const rawPresetId =
    activeTrack?.meta && typeof activeTrack.meta.presetId === 'string'
      ? activeTrack.meta.presetId
      : undefined;

  const engines = useMemo(() => {
    void catalogRevision;
    return listBrowserSynthEngines(pluginId);
  }, [pluginId, catalogRevision]);

  const activeInstrumentId = useMemo(() => {
    void catalogRevision;
    const fromPreset = instrumentIdFromPresetId(rawPresetId);
    if (fromPreset) {
      if (fromPreset === WEB_SYNTH_INSTRUMENT_ID) return WEB_SYNTH_INSTRUMENT_ID;
      if (fromPreset === SURGE_INSTRUMENT_ID && isSurgeAvailable()) return SURGE_INSTRUMENT_ID;
      if (isWasmInstrumentLoaded(fromPreset)) return fromPreset;
    }
    const explicit = normalizeInstrumentAlias(
      activeTrack?.meta && typeof activeTrack.meta.instrumentId === 'string'
        ? activeTrack.meta.instrumentId
        : null,
    );
    if (explicit) {
      if (explicit === WEB_SYNTH_INSTRUMENT_ID) return WEB_SYNTH_INSTRUMENT_ID;
      if (explicit === SURGE_INSTRUMENT_ID && isSurgeAvailable()) return SURGE_INSTRUMENT_ID;
      if (isWasmInstrumentLoaded(explicit)) return explicit;
    }
    return isSurgeAvailable() ? SURGE_INSTRUMENT_ID : WEB_SYNTH_INSTRUMENT_ID;
  }, [rawPresetId, activeTrack?.meta, catalogRevision]);

  const activeEngine = useMemo(
    () => engines.find((e) => e.id === activeInstrumentId) ?? engines[0],
    [engines, activeInstrumentId],
  );

  const orderedCategories = useMemo(() => {
    void catalogRevision;
    if (activeInstrumentId === SURGE_INSTRUMENT_ID && isSurgeAvailable()) {
      const all = getSurgeCategories();
      const preferred = surgePreferredCategories(pluginId, activeTrack?.role ?? null);
      const seen = new Set<string>();
      const out: string[] = [];
      for (const c of preferred) {
        if (all.includes(c) && !seen.has(c)) {
          seen.add(c);
          out.push(c);
        }
      }
      for (const c of all) {
        if (!seen.has(c)) out.push(c);
      }
      return out;
    }
    if (activeInstrumentId === WEB_SYNTH_INSTRUMENT_ID) {
      return [...WEB_SYNTH_CATEGORIES];
    }
    return getOrderedCategoriesForInstrument(activeInstrumentId, pluginId, activeTrack?.role ?? null);
  }, [activeInstrumentId, pluginId, activeTrack?.role, catalogRevision]);

  const allPresetsForActiveInstrument = useMemo(() => {
    void catalogRevision;
    return listPresetsForInstrument({
      instrumentId: activeInstrumentId,
      pluginId,
      role: activeTrack?.role ?? null,
    });
  }, [activeInstrumentId, pluginId, activeTrack?.role, catalogRevision]);

  const filteredBrowserPresets = useMemo(() => {
    void catalogRevision;
    return listPresetsForInstrument({
      instrumentId: activeInstrumentId,
      category: activeCategory === 'ALL' ? null : activeCategory,
      query: searchQuery,
      pluginId,
      role: activeTrack?.role ?? null,
    });
  }, [activeInstrumentId, activeCategory, searchQuery, pluginId, activeTrack?.role, catalogRevision]);

  if (!eligible || !isExpanded || tracks.length === 0) {
    return null;
  }

  let resolvedId = '';
  let resolvedName = '';
  if (rawPresetId) {
    const anyHit = getAnySynthPresetById(rawPresetId);
    if (anyHit && anyHit.instrumentId === activeInstrumentId) {
      resolvedId = anyHit.id;
      resolvedName = anyHit.name;
    }
  }
  if (!resolvedId) {
    if (activeInstrumentId === SURGE_INSTRUMENT_ID && isSurgeAvailable()) {
      const s = getSurgePresetById(rawPresetId) ?? resolveDefaultSurgePreset(pluginId, activeTrack?.role ?? null);
      resolvedId = s?.id ?? '';
      resolvedName = s?.name ?? '';
    } else if (activeInstrumentId === WEB_SYNTH_INSTRUMENT_ID) {
      const w = getWebSynthPresetById(rawPresetId) ?? resolveDefaultWebSynthPreset(pluginId, activeTrack?.role ?? null);
      resolvedId = w.id;
      resolvedName = w.name;
    } else {
      const d = resolveDefaultPresetForInstrument(activeInstrumentId, pluginId, activeTrack?.role ?? null);
      resolvedId = d?.id ?? '';
      resolvedName = d?.name ?? '';
    }
  }

  const userPresetsForEngine = allPresetsForActiveInstrument.filter((p) => p.isUserPreset);
  const favoritesCount = allPresetsForActiveInstrument.filter((p) => p.isFavorite).length;

  const duplicatePresetNames = (() => {
    const counts = new Map<string, number>();
    for (const p of allPresetsForActiveInstrument) {
      counts.set(p.name, (counts.get(p.name) ?? 0) + 1);
    }
    const dups = new Set<string>();
    for (const [name, count] of counts) {
      if (count > 1) dups.add(name);
    }
    return dups;
  })();

  const formatPresetDisplayName = (presetId: string, name: string): string => {
    if (!duplicatePresetNames.has(name)) return name;
    const stripped = presetId
      .replace(/^[a-z0-9_-]+:/i, '')
      .replace(/^(factory|starter|third_party)\//i, '');
    return stripped ? `${name} (${stripped})` : name;
  };

  const handlePresetChange = async (nextPresetId: string): Promise<void> => {
    const invoke = window.electronAPI?.pluginHost?.invoke;
    if (typeof invoke !== 'function' || !activeTrack) return;
    setTracks((prev) =>
      prev.map((t) =>
        t.id === activeTrack.id
          ? { ...t, meta: { ...(t.meta ?? {}), presetId: nextPresetId } }
          : t,
      ),
    );
    try {
      await invoke(
        pluginId,
        'updateTrack',
        [activeTrack.id, { meta: { presetId: nextPresetId } }],
        activeSceneId,
      );
    } catch {
      // Non-fatal
    }
  };

  const handleInstrumentChange = async (nextInstrumentId: string): Promise<void> => {
    const invoke = window.electronAPI?.pluginHost?.invoke;
    if (typeof invoke !== 'function' || !activeTrack) return;
    const nextDefault = resolveDefaultPresetForInstrument(
      nextInstrumentId,
      pluginId,
      activeTrack.role ?? null,
    );
    const nextPresetId = nextDefault?.id ?? resolvedId;
    setActiveCategory('ALL');
    setSearchQuery('');
    setTracks((prev) =>
      prev.map((t) =>
        t.id === activeTrack.id
          ? { ...t, meta: { ...(t.meta ?? {}), instrumentId: nextInstrumentId, presetId: nextPresetId } }
          : t,
      ),
    );
    const op = (async () => {
      try {
        await invoke(pluginId, 'setTrackInstrument', [activeTrack.id, nextInstrumentId], activeSceneId);
      } catch {
        // Fallback for mocked test hosts that only implement updateTrack
        try {
          await invoke(
            pluginId,
            'updateTrack',
            [activeTrack.id, { meta: { instrumentId: nextInstrumentId, presetId: nextPresetId } }],
            activeSceneId,
          );
        } catch {
          // Non-fatal
        }
      }
    })();
    pendingEngineSwitchRef.current = op;
    try {
      await op;
    } finally {
      if (pendingEngineSwitchRef.current === op) {
        pendingEngineSwitchRef.current = null;
      }
    }
  };

  const handleShuffle = async (): Promise<void> => {
    const invoke = window.electronAPI?.pluginHost?.invoke;
    if (typeof invoke !== 'function' || !activeTrack) return;
    setShuffling(true);
    try {
      if (pendingEngineSwitchRef.current) {
        await pendingEngineSwitchRef.current;
      }
      const catArg =
        activeCategory !== 'ALL' && activeCategory !== 'Favorites' && activeCategory !== 'My Presets'
          ? { category: activeCategory }
          : {};
      await invoke(pluginId, 'shufflePreset', [activeTrack.id, [], catArg], activeSceneId);
      await refreshTracks();
    } catch {
      // Non-fatal
    } finally {
      setShuffling(false);
    }
  };

  const handlePreview = async (targetPresetId?: string): Promise<void> => {
    const invoke = window.electronAPI?.pluginHost?.invoke;
    const pid = targetPresetId ?? resolvedId;
    if (typeof invoke !== 'function' || !pid) return;
    setPreviewing(true);
    try {
      await invoke(pluginId, 'previewPreset', [pid], activeSceneId);
    } catch {
      // Non-fatal
    } finally {
      setPreviewing(false);
    }
  };

  const handleSaveUserPreset = async (): Promise<void> => {
    const name = (newPresetName.trim() || `${resolvedName || 'Custom'} Copy`).trim();
    if (!resolvedId) return;
    try {
      const created = saveUserSynthPreset({
        name,
        sourcePresetId: resolvedId,
        category: newPresetCategory.trim() || 'My Presets',
        role: activeTrack?.role ?? 'lead',
        instrumentId: activeInstrumentId,
      });
      setNewPresetName('');
      setCrudStatus(`Saved "${created.name}"`);
      await handlePresetChange(created.id);
    } catch (err: unknown) {
      setCrudStatus(err instanceof Error ? err.message : 'Could not save preset');
    }
  };

  const handleCommitRename = (presetId: string): void => {
    if (!renameDraft.trim()) {
      setRenamingId(null);
      return;
    }
    try {
      renameUserSynthPreset(presetId, { name: renameDraft.trim() });
      setCrudStatus('Renamed preset');
    } catch {
      // Ignore empty/invalid rename
    }
    setRenamingId(null);
  };

  const handleDeleteUserPreset = async (presetId: string): Promise<void> => {
    const wasSelected = resolvedId === presetId;
    const fallbackId =
      resolveDefaultPresetForInstrument(activeInstrumentId, pluginId, activeTrack?.role ?? null)?.id ?? '';
    deleteUserSynthPreset(presetId);
    setCrudStatus('Deleted user preset');
    if (wasSelected && fallbackId) {
      await handlePresetChange(fallbackId);
    }
  };

  const engineDisplayLabel =
    activeInstrumentId === SURGE_INSTRUMENT_ID
      ? 'Surge XT'
      : activeInstrumentId === WEB_SYNTH_INSTRUMENT_ID
        ? 'Web Synth'
        : activeEngine?.shortLabel ?? 'Synth';

  return (
    <div
      ref={pickerRef}
      data-testid="web-synth-preset-picker"
      className="mx-2 mb-2 px-2.5 py-2 rounded-sm border border-sas-border/60 bg-sas-surface/70 space-y-2 text-xs min-w-0"
    >
      <div className="flex flex-wrap items-center gap-2 min-w-0">
        {engines.length > 1 ? (
          <div className="flex items-center gap-1.5 shrink-0">
            <span
              data-testid="web-synth-engine-label"
              className="sr-only"
            >
              {engineDisplayLabel}
            </span>
            <select
              data-testid="web-synth-engine-select"
              aria-label="Synthesizer Engine"
              value={activeInstrumentId}
              onChange={(e) => {
                void handleInstrumentChange(e.target.value);
              }}
              className="bg-sas-bg border border-sas-border rounded-sm px-1.5 py-1 text-[11px] font-medium text-sas-text shrink-0"
            >
              {engines.map((eng) => (
                <option key={eng.id} value={eng.id}>
                  {eng.shortLabel} ({eng.presetCount})
                </option>
              ))}
            </select>
          </div>
        ) : (
          <span
            data-testid="web-synth-engine-label"
            className="text-[10px] uppercase tracking-wider text-sas-muted shrink-0"
          >
            {engineDisplayLabel}
          </span>
        )}

        {tracks.length > 1 && (
          <select
            data-testid="web-synth-track-select"
            aria-label="Track for preset"
            value={activeTrack.id}
            onChange={(e) => setSelectedTrackId(e.target.value)}
            className="bg-sas-bg border border-sas-border rounded-sm px-1.5 py-1 text-xs text-sas-text min-w-0 max-w-[120px]"
          >
            {tracks.map((t, i) => (
              <option key={t.id} value={t.id}>
                {t.name || `Track ${i + 1}`}
              </option>
            ))}
          </select>
        )}

        <select
          data-testid="web-synth-preset-select"
          aria-label={activeInstrumentId === SURGE_INSTRUMENT_ID ? 'Surge XT Preset' : `${engineDisplayLabel} Preset`}
          value={resolvedId}
          onChange={(e) => {
            void handlePresetChange(e.target.value);
          }}
          className="flex-1 min-w-0 bg-sas-bg border border-sas-border rounded-sm px-2 py-1 text-xs text-sas-text"
        >
          {userPresetsForEngine.length > 0 && (
            <optgroup label="MY PRESETS">
              {userPresetsForEngine.map((up) => (
                <option key={up.id} value={up.id}>
                  [User · {up.category}] {formatPresetDisplayName(up.id, up.name)}
                </option>
              ))}
            </optgroup>
          )}
          {activeInstrumentId === SURGE_INSTRUMENT_ID && isSurgeAvailable()
            ? orderedCategories.map((category) => (
                <optgroup key={category} label={category.toUpperCase()}>
                  {getSurgePresets(category).map((preset) => (
                    <option key={preset.id} value={preset.id}>
                      [{preset.displayCategory}] {formatPresetDisplayName(preset.id, preset.name)}
                    </option>
                  ))}
                </optgroup>
              ))
            : activeInstrumentId === WEB_SYNTH_INSTRUMENT_ID
              ? WEB_SYNTH_CATEGORIES.map((category) => (
                  <optgroup key={category} label={category.toUpperCase()}>
                    {getWebSynthPresets(category).map((preset) => (
                      <option key={preset.id} value={preset.id}>
                        [{preset.category}] {formatPresetDisplayName(preset.id, preset.name)}
                      </option>
                    ))}
                  </optgroup>
                ))
              : orderedCategories.map((category) => (
                  <optgroup key={category} label={category.toUpperCase()}>
                    {listPresetsForInstrument({
                      instrumentId: activeInstrumentId,
                      category,
                      pluginId,
                      role: activeTrack?.role ?? null,
                    })
                      .filter((p) => !p.isUserPreset)
                      .map((preset) => (
                        <option key={preset.id} value={preset.id}>
                          [{preset.category}] {formatPresetDisplayName(preset.id, preset.name)}
                        </option>
                      ))}
                  </optgroup>
                ))}
        </select>

        <button
          type="button"
          data-testid="web-synth-preset-shuffle"
          aria-label="Shuffle preset"
          onClick={() => {
            void handleShuffle();
          }}
          disabled={shuffling}
          className="px-2 py-1 rounded-sm border border-sas-border bg-sas-bg text-sas-text hover:border-sas-accent/60 text-xs shrink-0 disabled:opacity-50"
        >
          {shuffling ? '...' : 'Shuffle'}
        </button>

        <button
          type="button"
          data-testid="web-synth-preset-preview"
          onClick={() => {
            void handlePreview();
          }}
          disabled={previewing}
          className="px-2.5 py-1 rounded-sm border border-sas-accent/50 bg-sas-accent/15 text-sas-accent hover:bg-sas-accent/25 text-xs shrink-0 disabled:opacity-50"
        >
          {previewing ? 'Playing...' : 'Preview'}
        </button>

        <button
          type="button"
          data-testid="web-synth-browser-toggle"
          aria-expanded={browserOpen}
          onClick={() => setBrowserOpen((prev) => !prev)}
          className="px-2 py-1 rounded-sm border border-sas-border bg-sas-bg text-sas-muted hover:text-sas-text text-xs shrink-0"
        >
          {browserOpen ? 'Close' : 'Browse'}
        </button>
      </div>

      {browserOpen && (
        <div
          data-testid="web-synth-category-browser"
          className="pt-2 border-t border-sas-border/60 space-y-2"
        >
          {/* Category Filter Pills */}
          <div className="flex flex-wrap items-center gap-1" role="tablist" aria-label="Preset categories">
            {['ALL', 'Favorites', 'My Presets', ...orderedCategories].map((cat) => {
              const selected = activeCategory === cat;
              const label =
                cat === 'ALL'
                  ? `All (${allPresetsForActiveInstrument.length})`
                  : cat === 'Favorites'
                    ? `★ Favorites (${favoritesCount})`
                    : cat === 'My Presets'
                      ? `My Presets (${userPresetsForEngine.length})`
                      : cat;
              return (
                <button
                  key={cat}
                  type="button"
                  data-testid={`web-synth-category-${cat.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`}
                  aria-pressed={selected}
                  onClick={() => setActiveCategory(cat)}
                  className={`px-2 py-0.5 rounded-sm text-[11px] border transition-colors ${
                    selected
                      ? 'border-sas-accent bg-sas-accent/20 text-sas-accent font-medium'
                      : 'border-sas-border/70 bg-sas-bg text-sas-muted hover:text-sas-text'
                  }`}
                >
                  {label}
                </button>
              );
            })}
          </div>

          {/* Search & Save User Preset CRUD Bar */}
          <div className="flex flex-wrap items-center gap-1.5">
            <input
              type="search"
              data-testid="web-synth-preset-search"
              aria-label="Search presets"
              placeholder={`Search ${activeEngine?.name ?? engineDisplayLabel} presets...`}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="flex-1 min-w-[140px] bg-sas-bg border border-sas-border rounded-sm px-2 py-1 text-xs text-sas-text"
            />
            <input
              type="text"
              data-testid="web-synth-save-name-input"
              aria-label="New user preset name"
              placeholder="Save current as..."
              value={newPresetName}
              onChange={(e) => setNewPresetName(e.target.value)}
              className="w-36 bg-sas-bg border border-sas-border rounded-sm px-2 py-1 text-xs text-sas-text"
            />
            <input
              type="text"
              data-testid="web-synth-save-category-input"
              aria-label="New user preset category"
              placeholder="Category"
              value={newPresetCategory}
              onChange={(e) => setNewPresetCategory(e.target.value)}
              className="w-24 bg-sas-bg border border-sas-border rounded-sm px-2 py-1 text-xs text-sas-text"
            />
            <button
              type="button"
              data-testid="web-synth-save-preset-btn"
              onClick={() => {
                void handleSaveUserPreset();
              }}
              className="px-2 py-1 rounded-sm border border-sas-accent/50 bg-sas-accent/15 text-sas-accent hover:bg-sas-accent/25 text-[11px] shrink-0"
            >
              + Save Preset
            </button>
          </div>

          {crudStatus && (
            <p data-testid="web-synth-crud-status" className="text-[11px] text-sas-muted">
              {crudStatus}
            </p>
          )}

          {/* Filtered Preset List with Favorites & User Preset Rename/Delete */}
          <div
            data-testid="web-synth-browser-list"
            className="max-h-48 overflow-y-auto border border-sas-border/50 rounded-sm divide-y divide-sas-border/30 bg-sas-bg/80"
          >
            {filteredBrowserPresets.length === 0 ? (
              <div className="px-2.5 py-3 text-[11px] text-sas-muted text-center">
                No presets match this filter.
              </div>
            ) : (
              filteredBrowserPresets.slice(0, 200).map((preset) => {
                const isCurrent = preset.id === resolvedId;
                const isRenaming = renamingId === preset.id;
                const displayName = formatPresetDisplayName(preset.id, preset.name);
                return (
                  <div
                    key={preset.id}
                    data-testid={`web-synth-row-${preset.id}`}
                    className={`flex items-center justify-between gap-2 px-2 py-1 text-xs ${
                      isCurrent ? 'bg-sas-accent/15 text-sas-text' : 'hover:bg-sas-surface/60 text-sas-text'
                    }`}
                  >
                    <button
                      type="button"
                      aria-label={`Favorite ${displayName}`}
                      data-testid={`web-synth-fav-${preset.id}`}
                      onClick={() => toggleFavoriteSynthPreset(preset.id)}
                      className={`text-xs shrink-0 ${preset.isFavorite ? 'text-amber-400' : 'text-sas-muted hover:text-sas-text'}`}
                    >
                      {preset.isFavorite ? '★' : '☆'}
                    </button>

                    {isRenaming ? (
                      <div className="flex-1 flex items-center gap-1 min-w-0">
                        <input
                          type="text"
                          data-testid="web-synth-rename-input"
                          aria-label="Rename user preset"
                          value={renameDraft}
                          onChange={(e) => setRenameDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') handleCommitRename(preset.id);
                            if (e.key === 'Escape') setRenamingId(null);
                          }}
                          className="flex-1 min-w-0 bg-sas-surface border border-sas-border rounded-sm px-1.5 py-0.5 text-xs"
                        />
                        <button
                          type="button"
                          data-testid="web-synth-rename-save"
                          onClick={() => handleCommitRename(preset.id)}
                          className="text-[11px] text-sas-accent hover:underline"
                        >
                          Save
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => {
                          void handlePresetChange(preset.id);
                        }}
                        className="flex-1 text-left truncate min-w-0"
                      >
                        <span className="text-[10px] text-sas-muted mr-1.5">[{preset.category}]</span>
                        <span className={isCurrent ? 'font-medium' : ''}>{displayName}</span>
                      </button>
                    )}

                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        aria-label={`Audition ${displayName}`}
                        onClick={() => {
                          void handlePreview(preset.id);
                        }}
                        className="text-[10px] text-sas-accent hover:underline"
                      >
                        Play
                      </button>
                      {preset.isUserPreset && !isRenaming && (
                        <>
                          <button
                            type="button"
                            data-testid={`web-synth-rename-${preset.id}`}
                            onClick={() => {
                              setRenamingId(preset.id);
                              setRenameDraft(preset.name);
                            }}
                            className="text-[10px] text-sas-muted hover:text-sas-text"
                          >
                            Rename
                          </button>
                          <button
                            type="button"
                            data-testid={`web-synth-delete-${preset.id}`}
                            onClick={() => {
                              void handleDeleteUserPreset(preset.id);
                            }}
                            className="text-[10px] text-red-400 hover:underline"
                          >
                            Delete
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>

          {/* Active Synth License & Provenance Line */}
          {activeEngine && (
            <div
              data-testid="web-synth-provenance-bar"
              className="flex flex-wrap items-center justify-between gap-2 pt-1 text-[10px] text-sas-muted"
            >
              <span>
                {activeEngine.name} · <span className="font-mono">{activeEngine.license}</span>
                {activeEngine.nonAffiliationNotice ? ` — ${activeEngine.nonAffiliationNotice}` : ''}
              </span>
              <a
                href={activeEngine.sourceUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="text-sas-accent hover:underline shrink-0"
              >
                Source ↗
              </a>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export default BrowserWebSynthPresetPicker;

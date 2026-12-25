/**
 * Browser-mode preset selector for synth/bass/pad/arp/ensemble panels.
 * Defaults to Surge XT WASM factory presets with role-aware category ordering
 * whenever the Surge catalog is loaded; falls back cleanly to Web Poly Synth
 * when Surge assets are unavailable (e.g., standalone dev build or unit tests).
 * Strictly gated on browser audio engine presence so Electron UI is 100% untouched.
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  WEB_SYNTH_CATEGORIES,
  getWebSynthPresetById,
  getWebSynthPresets,
  resolveDefaultWebSynthPreset,
} from '../../shared/audio/webSynthPresets';
import { isBrowserAudioActive } from '../services/browserConnectionStatus';
import {
  getSurgeCategories,
  getSurgePresetById,
  getSurgePresets,
  isSurgeAvailable,
  resolveDefaultSurgePreset,
  surgePreferredCategories,
} from '../services/browserSurgePresets';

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
  const [surgeReady, setSurgeReady] = useState(() => isSurgeAvailable());

  useEffect(() => {
    const onSurgeReady = () => setSurgeReady(isSurgeAvailable());
    window.addEventListener('sas:surge-catalog-ready', onSurgeReady);
    return () => {
      window.removeEventListener('sas:surge-catalog-ready', onSurgeReady);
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

  const activeTrack = tracks.find((t) => t.id === selectedTrackId) ?? tracks[0];
  const useSurge = surgeReady && isSurgeAvailable();

  const orderedSurgeCategories = useMemo(() => {
    if (!useSurge) return [];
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
  }, [useSurge, pluginId, activeTrack?.role]);

  if (!eligible || !isExpanded || tracks.length === 0) {
    return null;
  }

  const rawPresetId =
    activeTrack?.meta && typeof activeTrack.meta.presetId === 'string'
      ? activeTrack.meta.presetId
      : undefined;

  const resolvedSurge = useSurge
    ? (getSurgePresetById(rawPresetId) ?? resolveDefaultSurgePreset(pluginId, activeTrack?.role ?? null))
    : null;
  const resolvedWeb =
    !resolvedSurge
      ? (getWebSynthPresetById(rawPresetId) ?? resolveDefaultWebSynthPreset(pluginId, activeTrack?.role ?? null))
      : null;
  const resolvedId = resolvedSurge?.id ?? resolvedWeb?.id ?? '';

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

  const handlePreview = async (): Promise<void> => {
    const invoke = window.electronAPI?.pluginHost?.invoke;
    if (typeof invoke !== 'function' || !resolvedId) return;
    setPreviewing(true);
    try {
      await invoke(pluginId, 'previewPreset', [resolvedId], activeSceneId);
    } catch {
      // Non-fatal
    } finally {
      setPreviewing(false);
    }
  };

  return (
    <div
      data-testid="web-synth-preset-picker"
      className="mx-2 mb-2 px-2.5 py-2 rounded-sm border border-sas-border/60 bg-sas-surface/70 flex flex-wrap items-center gap-2 text-xs min-w-0"
    >
      <span
        data-testid="web-synth-engine-label"
        className="text-[10px] uppercase tracking-wider text-sas-muted shrink-0"
      >
        {resolvedSurge ? 'Surge XT' : 'Web Synth'}
      </span>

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
        aria-label={resolvedSurge ? 'Surge XT Preset' : 'Web Synth Preset'}
        value={resolvedId}
        onChange={(e) => {
          void handlePresetChange(e.target.value);
        }}
        className="flex-1 min-w-0 bg-sas-bg border border-sas-border rounded-sm px-2 py-1 text-xs text-sas-text"
      >
        {resolvedSurge
          ? orderedSurgeCategories.map((category) => (
              <optgroup key={category} label={category.toUpperCase()}>
                {getSurgePresets(category).map((preset) => (
                  <option key={preset.id} value={preset.id}>
                    [{preset.displayCategory}] {preset.name}
                  </option>
                ))}
              </optgroup>
            ))
          : WEB_SYNTH_CATEGORIES.map((category) => (
              <optgroup key={category} label={category.toUpperCase()}>
                {getWebSynthPresets(category).map((preset) => (
                  <option key={preset.id} value={preset.id}>
                    [{preset.category}] {preset.name}
                  </option>
                ))}
              </optgroup>
            ))}
      </select>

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
    </div>
  );
}

export default BrowserWebSynthPresetPicker;

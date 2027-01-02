/**
 * MasterFxDrawer — the expanding half of the master monitor surface.
 *
 * Rendered BETWEEN the scene tab and the transport bar and welded to the bar's
 * top edge (`border-b-0 rounded-t-sm`), so it reads as opening upward out of
 * the footer. This mirrors the track drawer, which welds to the BOTTOM of its
 * row (`border-t-0 rounded-b-sm`, `TrackRow.tsx`). Note that neither is a
 * portal or an animated overlay — in this codebase a "drawer" is an inline
 * conditional block, and a modal was explicitly not wanted here.
 *
 * The picker is open by default and stays open after a pick, matching the SDK
 * 3.1.0 "stop hiding the options" change to the track drawer.
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';

import type { MasterMonitorFxEntry } from '../../shared/types/master-monitor.types';
import type { InstrumentDescriptor } from '../../shared/types/plugin-sdk.types';
import { MASTER_DRAWER_EVENT } from '../services/browserFxEditor';

export interface MasterFxDrawerProps {
  fx: MasterMonitorFxEntry[];
  availableFx: InstrumentDescriptor[];
  fxLoading: boolean;
  lastError: string | null;
  onRefreshFx: () => void;
  onAddFx: (pluginId: string) => void;
  onRemoveFx: (index: number) => void;
  onMoveFx: (fromIndex: number, toIndex: number) => void;
  onSetFxEnabled: (index: number, enabled: boolean) => void;
  onShowFxEditor: (index: number) => void;
}

export const MasterFxDrawer: React.FC<MasterFxDrawerProps> = ({
  fx,
  availableFx,
  fxLoading,
  lastError,
  onRefreshFx,
  onAddFx,
  onRemoveFx,
  onMoveFx,
  onSetFxEnabled,
  onShowFxEditor,
}) => {
  const [search, setSearch] = useState('');
  const [draggingFx, setDraggingFx] = useState<number | null>(null);
  const [dragOverFx, setDragOverFx] = useState<number | null>(null);
  const dragFromRef = useRef<number | null>(null);

  useEffect(() => {
    const tell = (): void => { window.dispatchEvent(new Event(MASTER_DRAWER_EVENT)); };
    tell();
    return tell;
  }, []);

  const canReorderFx = fx.length > 1;

  const filtered = useMemo((): InstrumentDescriptor[] => {
    const needle = search.trim().toLowerCase();
    if (!needle) return availableFx;
    return availableFx.filter(
      (candidate: InstrumentDescriptor) =>
        (candidate.name ?? '').toLowerCase().includes(needle) ||
        (candidate.manufacturer ?? '').toLowerCase().includes(needle)
    );
  }, [availableFx, search]);

  return (
    <div
      data-testid="master-fx-drawer"
      className="border border-b-0 border-sas-border bg-sas-bg rounded-t-sm px-3 py-2 max-h-[260px] overflow-y-auto flex flex-col gap-2 flex-shrink-0"
    >
      {/* The guarantee, stated where the user is about to load a plugin. It is
          structural — the chain lives downstream of the audio device, and every
          export is an offline file render — not a setting that can drift. */}
      <div className="flex items-center gap-2">
        <span className="text-[10px] text-sas-accent uppercase tracking-wider">Master</span>
        <span className="text-[10px] text-sas-muted/75">
          Monitor only — never printed to renders, freezes or exports
        </span>
      </div>

      {lastError && (
        <div data-testid="master-fx-error" className="text-[10px] text-sas-danger">
          {lastError}
        </div>
      )}

      {/* Loaded chain, in signal order */}
      {fx.length > 0 && (
        <div className="flex items-center gap-1 flex-wrap" data-testid="master-fx-chips">
          {fx.map((entry: MasterMonitorFxEntry) => (
            <span
              key={`${entry.index}:${entry.pluginId}`}
              data-testid={`master-fx-chip-${entry.index}`}
              draggable={canReorderFx}
              onDragStart={(e: React.DragEvent<HTMLSpanElement>) => {
                if (!canReorderFx) return;
                dragFromRef.current = entry.index;
                setDraggingFx(entry.index);
                if (e.dataTransfer) {
                  e.dataTransfer.effectAllowed = 'move';
                  try {
                    // Firefox refuses to start a drag without this; value unused.
                    e.dataTransfer.setData('text/plain', String(entry.index));
                  } catch {
                    /* some environments disallow setData — drag still works */
                  }
                }
              }}
              onDragEnd={() => {
                dragFromRef.current = null;
                setDraggingFx(null);
                setDragOverFx(null);
              }}
              onDragEnter={(e: React.DragEvent<HTMLSpanElement>) => {
                if (dragFromRef.current === null) return;
                e.preventDefault();
                setDragOverFx(entry.index);
              }}
              onDragOver={(e: React.DragEvent<HTMLSpanElement>) => {
                if (dragFromRef.current === null) return;
                e.preventDefault(); // allow drop
                if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
              }}
              onDragLeave={() => {
                setDragOverFx((current: number | null) =>
                  current === entry.index ? null : current
                );
              }}
              onDrop={(e: React.DragEvent<HTMLSpanElement>) => {
                e.preventDefault();
                const from = dragFromRef.current;
                dragFromRef.current = null;
                setDraggingFx(null);
                setDragOverFx(null);
                if (from === null || from === entry.index) return;
                onMoveFx(from, entry.index);
              }}
              className={`flex items-center gap-1 max-w-full px-1.5 py-0.5 rounded-sm border text-[10px] whitespace-nowrap ${
                entry.enabled
                  ? 'border-sas-accent/60 text-sas-accent bg-sas-accent/10'
                  : 'border-sas-border text-sas-muted/75 bg-sas-panel'
              }${draggingFx === entry.index ? ' opacity-50' : ''}${
                dragOverFx === entry.index && draggingFx !== entry.index
                  ? ' ring-1 ring-sas-accent'
                  : ''
              }${canReorderFx ? ' cursor-grab' : ''}`}
              title={`${entry.name}${entry.enabled ? '' : ' (bypassed)'}${
                canReorderFx ? ' — drag to reorder' : ''
              }`}
            >
              <button
                data-testid={`master-fx-bypass-${entry.index}`}
                onClick={() => onSetFxEnabled(entry.index, !entry.enabled)}
                className="hover:opacity-70"
                aria-label={entry.enabled ? `Bypass ${entry.name}` : `Enable ${entry.name}`}
                title={entry.enabled ? `Bypass ${entry.name}` : `Enable ${entry.name}`}
              >
                {entry.enabled ? '●' : '○'}
              </button>
              <button
                data-testid={`master-fx-edit-${entry.index}`}
                onClick={() => onShowFxEditor(entry.index)}
                className="min-w-0 max-w-[300px] truncate hover:underline"
                title={`Open the ${entry.name} editor`}
              >
                {entry.name}
              </button>
              <button
                data-testid={`master-fx-remove-${entry.index}`}
                onClick={() => onRemoveFx(entry.index)}
                className="text-sas-muted/75 hover:text-sas-danger"
                title={`Remove ${entry.name} from the monitor chain`}
                aria-label={`Remove ${entry.name} from the monitor chain`}
              >
                ✕
              </button>
            </span>
          ))}
        </div>
      )}

      {/* Picker — open by default, stays open after a pick (SDK 3.1.0 idiom) */}
      <div className="flex items-center gap-2 min-w-0">
        <input
          type="text"
          value={search}
          onChange={(e: React.ChangeEvent<HTMLInputElement>) => setSearch(e.target.value)}
          placeholder="Search FX..."
          className="sas-input flex-1 min-w-0 px-2 py-1 text-base sm:text-xs"
          data-testid="master-fx-search"
        />
        <button
          onClick={onRefreshFx}
          disabled={fxLoading}
          className="px-2 py-1 text-xs rounded-sm border border-sas-border text-sas-muted hover:text-sas-accent hover:border-sas-accent transition-colors disabled:opacity-50"
          title="Re-scan plugins — picks up newly installed FX and retries any that failed a previous scan"
          data-testid="master-fx-refresh"
        >
          {fxLoading ? '...' : 'Refresh'}
        </button>
      </div>

      {fxLoading && availableFx.length === 0 ? (
        <div className="text-xs text-sas-muted/75 text-center py-3">Scanning plugins...</div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-1 max-h-[140px] overflow-y-auto">
          {filtered.map((candidate: InstrumentDescriptor) => (
            <button
              key={candidate.pluginId}
              data-testid={`master-fx-pick-${candidate.pluginId}`}
              onClick={() => onAddFx(candidate.pluginId)}
              className="flex flex-col items-start px-2 py-1.5 rounded-sm border text-left transition-colors border-sas-border bg-sas-panel-alt text-sas-muted hover:border-sas-accent hover:text-sas-accent"
              title={`${candidate.name} by ${candidate.manufacturer ?? ''} (${(candidate.type ?? 'fx').toUpperCase()})`}
            >
              <span className="text-xs font-medium truncate w-full">{candidate.name}</span>
              <span className="text-[9px] text-sas-muted/75 truncate w-full">
                {candidate.manufacturer || (candidate.type ?? 'fx').toUpperCase()}
              </span>
            </button>
          ))}
          {filtered.length === 0 && (
            <div className="sm:col-span-3 text-xs text-sas-muted/75 text-center py-2">
              {search.trim() ? 'No matches' : 'No FX plugins found'}
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export default MasterFxDrawer;

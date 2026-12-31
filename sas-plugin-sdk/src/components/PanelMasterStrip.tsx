/**
 * PanelMasterStrip — the panel's mix-bus master section (docs/panel-bus.md §10).
 *
 * One compact strip: BUS label + master fader + M/S + the bus FX chain as
 * chips (bypass toggle, remove, optional native-editor open) + an "FX +"
 * picker that reuses the TrackDrawer Synth-tab grid idiom over FX descriptors.
 *
 * Fully CONTROLLED and presentational: the panel owns `bus` (from
 * `host.getPanelBusState`), the picker-open flag, and wires every callback to
 * the corresponding `host.*PanelBus*` method. A disengaged bus renders the
 * same strip at neutral values — the first interaction engages it host-side,
 * so there is no separate "create bus" affordance to learn.
 */

import React, { useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { usePhoneWidth } from '../hooks/usePhoneWidth';
import type { PanelBusMeterHandle } from '../hooks/usePanelBus';
import type {
  InstrumentDescriptor,
  PanelBusFxEntry,
  PanelBusLevels,
  PanelBusMotionState,
  PanelBusSidechainState,
  PanelBusState,
} from '../types/plugin-sdk.types';
import { LevelMeter } from './LevelMeter';
import { VolumeSlider } from './VolumeSlider';
import { dbToSlider, sliderToDb } from '../utils/volume-conversion';

const SIDECHAIN_PRESETS: ReadonlyArray<{ id: PanelBusSidechainState['presetId']; label: string }> = [
  { id: 'subtle', label: 'Subtle' },
  { id: 'classic', label: 'Classic' },
  { id: 'hard', label: 'Hard' },
];

/** Duck onset sources: real kicks, or synthetic ghost grids (pump without kicks). */
const SIDECHAIN_SOURCES: ReadonlyArray<{ id: PanelBusSidechainState['source']; label: string }> = [
  { id: 'kicks', label: 'Kicks' },
  { id: 'four-floor', label: '4-Flr' },
  { id: 'eighths', label: '8ths' },
];

/** Duck length divisions — how long each dip lasts. 'preset' keeps the
 *  preset curve's own span; 'bar' follows the scene's meter. */
const SIDECHAIN_LENGTHS: ReadonlyArray<{ id: PanelBusSidechainState['length']; label: string }> = [
  { id: 'preset', label: 'Auto' },
  { id: '1/8', label: '1/8' },
  { id: '1/4', label: '1/4' },
  { id: '1/2', label: '1/2' },
  { id: 'bar', label: 'Bar' },
];

/** What the motion envelope drives. */
const MOTION_TARGETS: ReadonlyArray<{ id: PanelBusMotionState['target']; label: string }> = [
  { id: 'filter', label: 'Filt' },
  { id: 'amp', label: 'Gate' },
  { id: 'pan', label: 'Pan' },
];

/** Strip-pickable wobble rates (LFO period in quarter-notes). */
const MOTION_RATES: ReadonlyArray<{ qn: number; label: string }> = [
  { qn: 2, label: '1/2' },
  { qn: 1, label: '1/4' },
  { qn: 0.5, label: '1/8' },
  { qn: 1 / 3, label: '1/8T' },
  { qn: 0.25, label: '1/16' },
  { qn: 1 / 6, label: '1/16T' },
];

const MOTION_SHAPES: ReadonlyArray<{ id: PanelBusMotionState['shape']; label: string }> = [
  { id: 'sine', label: 'Sine' },
  { id: 'triangle', label: 'Tri' },
  { id: 'saw', label: 'Saw' },
  { id: 'square', label: 'Gate' },
  { id: 'random', label: 'Rnd' },
];

function BusMeterBars({ levels }: { levels: PanelBusLevels | null }): React.ReactElement {
  return (
    <>
      <LevelMeter
        peakDb={levels?.leftDb ?? -120}
        active={levels != null}
        clipped={levels?.clipped}
        compact
        data-testid="bus-meter-left"
      />
      <LevelMeter
        peakDb={levels?.rightDb ?? -120}
        active={levels != null}
        compact
        data-testid="bus-meter-right"
      />
    </>
  );
}

function LiveBusMeter({ meter }: { meter: PanelBusMeterHandle }): React.ReactElement {
  return <BusMeterBars levels={useSyncExternalStore(meter.subscribe, meter.getLevels, meter.getLevels)} />;
}

export interface PanelMasterStripProps {
  /** Bus state from `host.getPanelBusState(sceneId)`. */
  bus: PanelBusState;
  /**
   * Stereo output levels from `host.getPanelBusLevels` (polled by
   * usePanelBus). Null floors the meter (disengaged / engine quiet).
   */
  levels?: PanelBusLevels | null;
  /** `busMeter` of usePanelBus. In place of `levels`: a new level then redraws the two bars and nothing else. */
  meter?: PanelBusMeterHandle;
  /** FX descriptors from `host.getAvailableFx()` (lazy-load on picker open). */
  availableFx?: InstrumentDescriptor[];
  /** True while `availableFx` is loading. */
  fxLoading?: boolean;
  /**
   * Another panel/track solo is active and this bus is NOT soloed — render
   * dimmed, mirroring TrackRow's soloed-out treatment. Feed
   * `anySolo && !bus.soloed` from the panel's `useAnySolo(host)` hook.
   */
  soloedOut?: boolean;
  /** Disable all controls (e.g. while the panel is generating). */
  disabled?: boolean;
  /** Controlled FX-picker visibility. */
  fxPickerOpen: boolean;
  onToggleFxPicker: (open: boolean) => void;
  /** Re-scan / refresh the FX list. */
  onRefreshFx?: () => void;

  onVolumeChange: (volumeDb: number) => void;
  onMuteToggle: () => void;
  onSoloToggle: () => void;
  onAddFx: (pluginId: string) => void;
  onRemoveFx: (fxIndex: number) => void;
  onToggleFxEnabled: (fxIndex: number, enabled: boolean) => void;
  /** Optional: open the FX plugin's native editor window. */
  onShowFxEditor?: (fxIndex: number) => void;
  /**
   * Optional: move an FX chip to another slot (drag-to-reorder). Chips are
   * draggable only when provided (the shell gates on host support). Both
   * args are `PanelBusFxEntry.index` values — splice semantics, the FX
   * lands AT `toFxIndex`. @since 2.53.0
   */
  onMoveFx?: (fromFxIndex: number, toFxIndex: number) => void;

  /**
   * Sidechain (kick→bass ducking) cluster — renders ONLY when all three
   * props are provided (panels opt in via `features.busSidechain`; the shell
   * additionally gates on host support). @since 2.52.0
   */
  sidechain?: PanelBusSidechainState | null;
  onSidechainAmountChange?: (amount: number) => void;
  onSidechainPresetChange?: (presetId: PanelBusSidechainState['presetId']) => void;
  /** Optional (2.54.0 hosts): duck onset source select. */
  onSidechainSourceChange?: (source: PanelBusSidechainState['source']) => void;
  /** Optional (3.2.0 hosts): tempo-synced duck length select. */
  onSidechainLengthChange?: (length: PanelBusSidechainState['length']) => void;

  /**
   * Motion (tempo-locked filter wobble) cluster — renders ONLY when all four
   * props are provided (panels opt in via `features.busMotion`; the shell
   * additionally gates on host support). @since 2.54.0
   */
  motion?: PanelBusMotionState | null;
  onMotionAmountChange?: (amount: number) => void;
  onMotionRateChange?: (rateQn: number) => void;
  onMotionShapeChange?: (shape: PanelBusMotionState['shape']) => void;
  /** Optional (2.54.0 hosts): envelope target select (Filter | Gate). */
  onMotionTargetChange?: (target: PanelBusMotionState['target']) => void;
  /** On phone width (< 640px), start expanded instead of collapsed to the VU meter strip. */
  defaultMobileExpanded?: boolean;
}

/** As high as the strip is on a computer's screen with all its controls in one row: its place is kept for it. */
const STRIP_MIN_HEIGHT = 'min-h-[38px] sm:min-h-[53px]';

/**
 * The strip's place while the bus is being read. Without it the strip pushes the track rows down when it comes, away
 * from under the pointer of a musician who has just taken hold of a slider.
 */
export function PanelMasterStripPlace(): React.ReactElement {
  return <div data-testid="panel-master-strip-place" aria-hidden="true" className={STRIP_MIN_HEIGHT} />;
}

export function PanelMasterStrip({
  bus,
  levels = null,
  meter,
  availableFx = [],
  fxLoading = false,
  soloedOut = false,
  disabled = false,
  fxPickerOpen,
  onToggleFxPicker,
  onRefreshFx,
  onVolumeChange,
  onMuteToggle,
  onSoloToggle,
  onAddFx,
  onRemoveFx,
  onToggleFxEnabled,
  onShowFxEditor,
  onMoveFx,
  sidechain = null,
  onSidechainAmountChange,
  onSidechainPresetChange,
  onSidechainSourceChange,
  onSidechainLengthChange,
  motion = null,
  onMotionAmountChange,
  onMotionRateChange,
  onMotionShapeChange,
  onMotionTargetChange,
  defaultMobileExpanded = false,
}: PanelMasterStripProps): React.ReactElement {
  const isPhone = usePhoneWidth();
  const [mobileExpanded, setMobileExpanded] = useState(defaultMobileExpanded);
  const [search, setSearch] = useState('');
  const showSidechain = sidechain != null && !!onSidechainAmountChange && !!onSidechainPresetChange;
  const showMotion =
    motion != null && !!onMotionAmountChange && !!onMotionRateChange && !!onMotionShapeChange;
  const motionHasPattern = showMotion && motion.patternQn.length > 0;
  // Match the stored period to a strip option (float-tolerant); an
  // agent-authored custom rate or pattern renders as its own option.
  const motionRateValue = motionHasPattern
    ? 'pattern'
    : (MOTION_RATES.find((r) => Math.abs(r.qn - (motion?.rateQn ?? 0.5)) < 1e-3)?.label ?? 'custom');

  // --- Drag-to-reorder (useTrackReorder's HTML5 DnD idiom, chip-sized —
  // the same interaction as the track drawer's 3rd-party FX chips) ---
  const [draggingFx, setDraggingFx] = useState<number | null>(null);
  const [dragOverFx, setDragOverFx] = useState<number | null>(null);
  // Source chip of the in-flight drag; a ref avoids stale-closure reads in
  // the drop handler (useTrackReorder's fromRef shape).
  const dragFromRef = useRef<number | null>(null);
  const canReorderFx = !!onMoveFx && !disabled && bus.fx.length > 1;
  const sidechainNoKicks =
    showSidechain && sidechain.amount > 0 && sidechain.kickOnsetCount === 0
    && (sidechain.source ?? 'kicks') === 'kicks';

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return availableFx;
    return availableFx.filter(
      (fx: InstrumentDescriptor) =>
        (fx.name ?? '').toLowerCase().includes(q) || (fx.manufacturer ?? '').toLowerCase().includes(q)
    );
  }, [availableFx, search]);

  const hasActiveProcessing =
    bus.fx.some((fx) => fx.enabled)
    || (showSidechain && sidechain.amount > 0)
    || (showMotion && motion.amount > 0);
  const volumeLabel = bus.volume <= -60 ? '-∞' : `${bus.volume > 0 ? '+' : ''}${Math.round(bus.volume)} dB`;
  const showCollapsedDb = Math.round(bus.volume) !== 0;

  const sidechainControl = showSidechain && (
    <div
      data-testid="bus-sidechain"
      className={`flex flex-wrap sm:flex-nowrap items-center gap-1.5 sm:gap-1 px-2 sm:px-1.5 py-1 sm:py-0.5 rounded-sm border w-full sm:w-auto max-w-full min-w-0 xl:shrink-0 sm:whitespace-nowrap ${
        sidechain.amount > 0
          ? 'border-sas-accent/60 bg-sas-accent/10'
          : 'border-sas-border bg-sas-panel'
      }`}
      title={
        sidechainNoKicks
          ? 'No kicks in this scene — the duck is armed but has nothing to pump against'
          : 'Sidechain duck: this bus dips on every kick in the scene (0 = off)'
      }
    >
      <span
        className={`text-[9px] font-bold tracking-widest select-none ${
          sidechain.amount > 0 ? 'text-sas-accent' : 'text-sas-muted/70'
        }`}
      >
        DUCK
      </span>
      <input
        data-testid="bus-sidechain-amount"
        type="range"
        min={0}
        max={100}
        step={1}
        value={Math.round(sidechain.amount * 100)}
        onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
          onSidechainAmountChange(Number(e.target.value) / 100)
        }
        disabled={disabled}
        className="flex-1 min-w-[5rem] sm:flex-none sm:w-16 accent-sas-accent disabled:opacity-50"
        aria-label="Sidechain duck amount"
      />
      <span className="text-[9px] text-sas-muted/70 w-6 text-right select-none" data-testid="bus-sidechain-amount-label">
        {sidechain.amount > 0 ? `${Math.round(sidechain.amount * 100)}%` : 'Off'}
      </span>
      <select
        data-testid="bus-sidechain-preset"
        value={sidechain.presetId}
        onChange={(e: React.ChangeEvent<HTMLSelectElement>) =>
          onSidechainPresetChange(e.target.value as PanelBusSidechainState['presetId'])
        }
        disabled={disabled}
        className="sas-input min-h-[32px] sm:min-h-0 text-[11px] sm:text-[10px] px-1.5 sm:px-1 py-0.5"
        aria-label="Sidechain duck preset"
      >
        {SIDECHAIN_PRESETS.map((preset) => (
          <option key={preset.id} value={preset.id}>
            {preset.label}
          </option>
        ))}
      </select>
      {onSidechainSourceChange && (
        <select
          data-testid="bus-sidechain-source"
          value={sidechain.source ?? 'kicks'}
          onChange={(e: React.ChangeEvent<HTMLSelectElement>) =>
            onSidechainSourceChange(e.target.value as PanelBusSidechainState['source'])
          }
          disabled={disabled}
          className="sas-input min-h-[32px] sm:min-h-0 text-[11px] sm:text-[10px] px-1.5 sm:px-1 py-0.5"
          aria-label="Sidechain onset source"
          title="What triggers the duck: the scene's kicks, or a synthetic ghost grid (pump without kicks)"
        >
          {SIDECHAIN_SOURCES.map((src) => (
            <option key={src.id} value={src.id}>
              {src.label}
            </option>
          ))}
        </select>
      )}
      {onSidechainLengthChange && (
        <select
          data-testid="bus-sidechain-length"
          value={sidechain.length ?? 'preset'}
          onChange={(e: React.ChangeEvent<HTMLSelectElement>) =>
            onSidechainLengthChange(e.target.value as PanelBusSidechainState['length'])
          }
          disabled={disabled}
          className="sas-input min-h-[32px] sm:min-h-0 text-[11px] sm:text-[10px] px-1.5 sm:px-1 py-0.5"
          aria-label="Sidechain duck length"
          title="How long each dip lasts: Auto follows the preset curve, the divisions rescale it to a musical length"
        >
          {SIDECHAIN_LENGTHS.map((len) => (
            <option key={len.id} value={len.id}>
              {len.label}
            </option>
          ))}
        </select>
      )}
      {sidechainNoKicks && (
        <span
          data-testid="bus-sidechain-no-kicks"
          className="text-[10px] text-sas-brass select-none"
        >
          no kicks
        </span>
      )}
    </div>
  );

  const motionControl = showMotion && (
    <div
      data-testid="bus-motion"
      className={`flex flex-wrap sm:flex-nowrap items-center gap-1.5 sm:gap-1 px-2 sm:px-1.5 py-1 sm:py-0.5 rounded-sm border w-full sm:w-auto sm:whitespace-nowrap ${
        motion.amount > 0
          ? 'border-sas-accent/60 bg-sas-accent/10'
          : 'border-sas-border bg-sas-panel'
      }`}
      title="Filter motion: a tempo-locked wobble on this bus's summed output (0 = off)"
    >
      <span
        className={`text-[9px] font-bold tracking-widest select-none ${
          motion.amount > 0 ? 'text-sas-accent' : 'text-sas-muted/70'
        }`}
      >
        WOB
      </span>
      <input
        data-testid="bus-motion-amount"
        type="range"
        min={0}
        max={100}
        step={1}
        value={Math.round(motion.amount * 100)}
        onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
          onMotionAmountChange(Number(e.target.value) / 100)
        }
        disabled={disabled}
        className="flex-1 min-w-[5rem] sm:flex-none sm:w-16 accent-sas-accent disabled:opacity-50"
        aria-label="Filter motion depth"
      />
      <span className="text-[9px] text-sas-muted/70 w-6 text-right select-none" data-testid="bus-motion-amount-label">
        {motion.amount > 0 ? `${Math.round(motion.amount * 100)}%` : 'Off'}
      </span>
      {onMotionTargetChange && (
        <select
          data-testid="bus-motion-target"
          value={motion.target ?? 'filter'}
          onChange={(e: React.ChangeEvent<HTMLSelectElement>) =>
            onMotionTargetChange(e.target.value as PanelBusMotionState['target'])
          }
          disabled={disabled}
          className="sas-input min-h-[32px] sm:min-h-0 text-[11px] sm:text-[10px] px-1.5 sm:px-1 py-0.5"
          aria-label="Motion target"
          title="What the envelope drives: the filter cutoff, the level (trance gate), or the pan (auto-pan)"
        >
          {MOTION_TARGETS.map((t) => (
            <option key={t.id} value={t.id}>
              {t.label}
            </option>
          ))}
        </select>
      )}
      <select
        data-testid="bus-motion-rate"
        value={motionRateValue}
        onChange={(e: React.ChangeEvent<HTMLSelectElement>) => {
          const picked = MOTION_RATES.find((r) => r.label === e.target.value);
          if (picked) onMotionRateChange(picked.qn);
        }}
        disabled={disabled}
        className="sas-input min-h-[32px] sm:min-h-0 text-[11px] sm:text-[10px] px-1.5 sm:px-1 py-0.5"
        aria-label="Filter motion rate"
        title={motionHasPattern ? 'An agent-set per-bar pattern is active — picking a rate replaces it' : 'Wobble rate (note value)'}
      >
        {MOTION_RATES.map((rate) => (
          <option key={rate.label} value={rate.label}>
            {rate.label}
          </option>
        ))}
        {motionHasPattern && (
          <option value="pattern" disabled>
            Pattern
          </option>
        )}
        {!motionHasPattern && motionRateValue === 'custom' && (
          <option value="custom" disabled>
            Custom
          </option>
        )}
      </select>
      <select
        data-testid="bus-motion-shape"
        value={motion.shape}
        onChange={(e: React.ChangeEvent<HTMLSelectElement>) =>
          onMotionShapeChange(e.target.value as PanelBusMotionState['shape'])
        }
        disabled={disabled}
        className="sas-input min-h-[32px] sm:min-h-0 text-[11px] sm:text-[10px] px-1.5 sm:px-1 py-0.5"
        aria-label="Filter motion shape"
      >
        {MOTION_SHAPES.map((shape) => (
          <option key={shape.id} value={shape.id}>
            {shape.label}
          </option>
        ))}
      </select>
    </div>
  );

  const fxChips = (
    <div className="flex flex-wrap sm:flex-nowrap items-center gap-1 max-w-full sm:max-w-[45%] min-w-0 sm:overflow-x-auto">
      {bus.fx.map((fx: PanelBusFxEntry) => (
        <span
          key={`${fx.index}:${fx.pluginId}`}
          data-testid={`bus-fx-chip-${fx.index}`}
          draggable={canReorderFx}
          onDragStart={(e: React.DragEvent<HTMLSpanElement>) => {
            if (!canReorderFx) return;
            dragFromRef.current = fx.index;
            setDraggingFx(fx.index);
            if (e.dataTransfer) {
              e.dataTransfer.effectAllowed = 'move';
              // Required by Firefox to start a drag; the value is unused.
              try {
                e.dataTransfer.setData('text/plain', String(fx.index));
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
            setDragOverFx(fx.index);
          }}
          onDragOver={(e: React.DragEvent<HTMLSpanElement>) => {
            if (dragFromRef.current === null) return;
            e.preventDefault(); // allow drop
            if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
            setDragOverFx((cur: number | null) => (cur === fx.index ? cur : fx.index));
          }}
          onDragLeave={() => {
            setDragOverFx((cur: number | null) => (cur === fx.index ? null : cur));
          }}
          onDrop={(e: React.DragEvent<HTMLSpanElement>) => {
            e.preventDefault();
            const from = dragFromRef.current;
            dragFromRef.current = null;
            setDraggingFx(null);
            setDragOverFx(null);
            if (from === null || from === fx.index || !onMoveFx) return;
            onMoveFx(from, fx.index);
          }}
          className={`flex items-center gap-1 min-h-[30px] sm:min-h-0 px-2 sm:px-1.5 py-0.5 rounded-sm border text-[10px] whitespace-nowrap ${
            fx.enabled
              ? 'border-sas-accent/60 text-sas-accent bg-sas-accent/10'
              : 'border-sas-border text-sas-muted/50 bg-sas-panel'
          }${draggingFx === fx.index ? ' opacity-50' : ''}${
            dragOverFx === fx.index && draggingFx !== fx.index ? ' ring-1 ring-sas-accent' : ''
          }${canReorderFx ? ' cursor-grab' : ''}`}
          title={`${fx.name}${fx.enabled ? '' : ' (bypassed)'}${canReorderFx ? ' — drag to reorder, or press Shift with the left and right arrow keys' : ''}`}
          onKeyDown={(e) => {
            const to = fx.index + (e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0);
            if (!canReorderFx || !onMoveFx || !e.shiftKey || to === fx.index) return;
            e.preventDefault();
            if (bus.fx.some((other) => other.index === to)) onMoveFx(fx.index, to);
          }}
        >
          <button
            data-testid={`bus-fx-toggle-${fx.index}`}
            onClick={() => onToggleFxEnabled(fx.index, !fx.enabled)}
            disabled={disabled}
            className="min-w-[24px] min-h-[24px] sm:min-w-0 sm:min-h-0 flex items-center justify-center hover:opacity-70 disabled:opacity-50 touch-manipulation"
            title={fx.enabled ? `Bypass ${fx.name}` : `Enable ${fx.name}`}
            aria-label={`${fx.name} on`}
            aria-pressed={fx.enabled}
          >
            {fx.enabled ? '●' : '○'}
          </button>
          {onShowFxEditor ? (
            <button
              data-testid={`bus-fx-edit-${fx.index}`}
              onClick={() => onShowFxEditor(fx.index)}
              disabled={disabled}
              className="max-w-[110px] sm:max-w-[80px] truncate hover:underline disabled:opacity-50 touch-manipulation"
              title={`Open ${fx.name} editor`}
            >
              {fx.name}
            </button>
          ) : (
            <span className="max-w-[110px] sm:max-w-[80px] truncate">{fx.name}</span>
          )}
          <button
            data-testid={`bus-fx-remove-${fx.index}`}
            onClick={() => onRemoveFx(fx.index)}
            disabled={disabled}
            className="min-w-[24px] min-h-[24px] sm:min-w-0 sm:min-h-0 flex items-center justify-center text-sas-muted/60 hover:text-sas-danger disabled:opacity-50 touch-manipulation"
            title={`Remove ${fx.name} from the bus`}
            aria-label={`Remove ${fx.name}`}
          >
            ✕
          </button>
        </span>
      ))}
    </div>
  );

  const fxPickerTray = fxPickerOpen && (
    <div data-testid="bus-fx-picker" className="flex flex-col gap-2 pt-1">
      <div className="flex items-center gap-2 min-w-0">
        <input
          type="text"
          value={search}
          onChange={(e: React.ChangeEvent<HTMLInputElement>) => setSearch(e.target.value)}
          placeholder="Search FX..."
          aria-label="Search FX"
          className="sas-input flex-1 min-w-0 px-2 py-1 text-xs"
        />
        {onRefreshFx && (
          <button
            onClick={() => onRefreshFx()}
            disabled={fxLoading}
            className="px-2 py-1 text-xs rounded-sm border border-sas-border text-sas-muted hover:text-sas-accent hover:border-sas-accent transition-colors disabled:opacity-50"
            title="Re-scan plugins — picks up newly installed FX and retries any that failed a previous scan"
          >
            {fxLoading ? '...' : 'Refresh'}
          </button>
        )}
      </div>

      {fxLoading && availableFx.length === 0 ? (
        <div className="text-xs text-sas-muted/60 text-center py-3">Scanning plugins...</div>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-1 max-h-[140px] overflow-y-auto">
          {filtered.map((fx: InstrumentDescriptor) => (
            <button
              key={fx.pluginId}
              data-testid={`bus-fx-pick-${fx.pluginId}`}
              onClick={() => onAddFx(fx.pluginId)}
              className="flex flex-col items-start px-2 py-1.5 rounded-sm border text-left transition-colors border-sas-border bg-sas-panel-alt text-sas-muted hover:border-sas-accent hover:text-sas-accent"
              title={`${fx.name ?? ''} by ${fx.manufacturer ?? ''} (${(fx.type ?? '').toUpperCase()})`}
            >
              <span className="text-xs font-medium truncate w-full">{fx.name}</span>
              <span className="text-[9px] text-sas-muted/50 truncate w-full">
                {fx.manufacturer || (fx.type ?? '').toUpperCase()}
              </span>
            </button>
          ))}
          {filtered.length === 0 && (
            <div className="col-span-2 sm:col-span-3 text-xs text-sas-muted/60 text-center py-2">
              {search.trim() ? 'No matches' : 'No FX plugins found'}
            </div>
          )}
        </div>
      )}
    </div>
  );

  if (isPhone && !mobileExpanded) {
    return (
      <div
        data-testid="panel-master-strip"
        role="group"
        aria-label="Panel mix bus"
        onClick={() => setMobileExpanded(true)}
        className={`min-h-[38px] flex items-center gap-2 px-2 py-1 rounded-sm border border-sas-border border-l-2 border-l-sas-accent/50 bg-sas-accent/5 cursor-pointer touch-manipulation transition-opacity ${
          soloedOut ? 'opacity-40' : ''
        }`}
      >
        <span
          className="text-[9px] font-bold tracking-widest text-sas-muted/70 select-none shrink-0"
          title="Panel mix bus — tap to expand volume, mute/solo and FX controls"
        >
          BUS
        </span>
        {bus.muted && (
          <span className="px-1 rounded text-[9px] font-bold bg-sas-danger text-sas-bg shrink-0" data-testid="bus-collapsed-muted">
            M
          </span>
        )}
        {bus.soloed && (
          <span className="px-1 rounded text-[9px] font-bold bg-sas-brass text-sas-bg shrink-0" data-testid="bus-collapsed-soloed">
            S
          </span>
        )}
        {hasActiveProcessing && (
          <span
            className="w-1.5 h-1.5 rounded-full bg-sas-accent shrink-0"
            data-testid="bus-collapsed-fx-dot"
            title="Bus processing active"
          />
        )}
        <div className="flex-1 min-w-0 flex flex-col gap-0.5" data-testid="bus-meter">
          {meter ? <LiveBusMeter meter={meter} /> : <BusMeterBars levels={levels} />}
        </div>
        {showCollapsedDb && (
          <span
            data-testid="bus-collapsed-db"
            className="text-[9px] font-mono text-sas-muted tabular-nums shrink-0 select-none"
          >
            {volumeLabel}
          </span>
        )}
        <button
          type="button"
          data-testid="bus-mobile-toggle"
          aria-expanded={false}
          aria-label="Expand panel bus controls"
          title="Expand bus controls"
          onClick={(e) => {
            e.stopPropagation();
            setMobileExpanded(true);
          }}
          className="min-w-[36px] min-h-[36px] -my-1 -mr-1 flex items-center justify-center rounded text-sas-muted hover:text-sas-accent border border-transparent hover:border-sas-border shrink-0 touch-manipulation"
        >
          <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
          </svg>
        </button>
      </div>
    );
  }

  if (isPhone && mobileExpanded) {
    return (
      <div
        data-testid="panel-master-strip"
        role="group"
        aria-label="Panel mix bus"
        className={`flex flex-col gap-1.5 px-2 py-1 rounded-sm border border-sas-border border-l-2 border-l-sas-accent/50 bg-sas-accent/5 transition-opacity ${
          soloedOut ? 'opacity-40' : ''
        }`}
      >
        {/* Pinned header row keeps BUS, live VU meter, dB and collapse chevron at the exact same thumb target */}
        <div
          onClick={() => setMobileExpanded(false)}
          className="min-h-[38px] flex items-center gap-2 cursor-pointer touch-manipulation"
        >
          <span
            className="text-[9px] font-bold tracking-widest text-sas-muted/70 select-none shrink-0"
            title="Panel mix bus — tap to collapse"
          >
            BUS
          </span>
          <div className="flex-1 min-w-0 flex flex-col gap-0.5" data-testid="bus-meter">
            {meter ? <LiveBusMeter meter={meter} /> : <BusMeterBars levels={levels} />}
          </div>
          <span
            data-testid="bus-volume-readout"
            className="text-[10px] font-mono text-sas-muted tabular-nums w-10 text-right select-none shrink-0"
            title="Panel bus volume"
          >
            {volumeLabel}
          </span>
          <button
            type="button"
            data-testid="bus-mobile-toggle"
            aria-expanded={true}
            aria-label="Collapse panel bus controls"
            title="Collapse bus controls"
            onClick={(e) => {
              e.stopPropagation();
              setMobileExpanded(false);
            }}
            className="min-w-[36px] min-h-[36px] -my-1 -mr-1 flex items-center justify-center rounded text-sas-muted hover:text-sas-accent border border-transparent hover:border-sas-border shrink-0 touch-manipulation"
          >
            <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 15l7-7 7 7" />
            </svg>
          </button>
        </div>

        {/* Row 1: full-width fader + touch-sized M / S / FX+ */}
        <div className="flex items-center gap-2 pt-1.5 border-t border-sas-border/50">
          <div className="flex-1 min-w-0">
            <VolumeSlider
              label="Panel volume"
              value={dbToSlider(bus.volume)}
              onChange={(sliderValue: number) => onVolumeChange(sliderToDb(sliderValue))}
              disabled={disabled}
            />
          </div>
          <button
            data-testid="bus-mute-button"
            onClick={onMuteToggle}
            disabled={disabled}
            className={`min-w-[36px] min-h-[36px] px-2 text-xs font-bold rounded touch-manipulation transition-colors ${
              bus.muted ? 'bg-sas-danger text-sas-bg' : 'bg-sas-panel-alt text-sas-muted hover:bg-sas-border'
            } disabled:opacity-50`}
            title={bus.muted ? 'Unmute panel bus' : 'Mute panel bus (silences the whole panel)'}
            aria-label="Mute panel"
            aria-pressed={bus.muted}
          >
            M
          </button>
          <button
            data-testid="bus-solo-button"
            onClick={onSoloToggle}
            disabled={disabled}
            className={`min-w-[36px] min-h-[36px] px-2 text-xs font-bold rounded touch-manipulation transition-colors ${
              bus.soloed ? 'bg-sas-brass text-sas-bg' : 'bg-sas-panel-alt text-sas-muted hover:bg-sas-border'
            } disabled:opacity-50`}
            title={bus.soloed ? 'Unsolo panel bus' : 'Solo this panel (silences other panels/tracks in scope)'}
            aria-label="Solo panel"
            aria-pressed={bus.soloed}
          >
            S
          </button>
          <button
            data-testid="bus-fx-add-button"
            onClick={() => onToggleFxPicker(!fxPickerOpen)}
            disabled={disabled}
            className={`min-h-[36px] px-2.5 rounded-sm border text-xs whitespace-nowrap touch-manipulation transition-colors ${
              fxPickerOpen
                ? 'border-sas-accent text-sas-accent bg-sas-accent/10'
                : 'border-sas-border text-sas-muted hover:border-sas-accent hover:text-sas-accent'
            } disabled:opacity-50`}
            title={fxPickerOpen ? 'Close the FX picker' : 'Add an FX plugin to the panel bus'}
            aria-label="Add FX to the panel"
            aria-expanded={fxPickerOpen}
          >
            {fxPickerOpen ? 'FX \u25B4' : 'FX +'}
          </button>
        </div>

        {bus.fx.length > 0 && fxChips}
        {sidechainControl}
        {motionControl}
        {fxPickerTray}
      </div>
    );
  }

  return (
    <div
      data-testid="panel-master-strip"
      role="group"
      aria-label="Panel mix bus"
      className={`${STRIP_MIN_HEIGHT} flex flex-col justify-center gap-1 px-2 py-1.5 rounded-sm border border-sas-border border-l-2 border-l-sas-accent/50 bg-sas-accent/5 transition-opacity ${
        soloedOut ? 'opacity-40' : ''
      }`}
    >
      {/* Strip row: label | fader | M | S | chips | FX+ */}
      <div className="flex flex-wrap xl:flex-nowrap items-center gap-1.5 sm:gap-2 min-w-0">
        <span
          className="text-[9px] font-bold tracking-widest text-sas-muted/70 select-none"
          title="Panel mix bus — volume, mute/solo and FX applied to this panel's summed output"
        >
          BUS
        </span>

        <div className="flex-1 min-w-[4.5rem] sm:min-w-[8rem] flex flex-col gap-0.5">
          <VolumeSlider
            label="Panel volume"
            value={dbToSlider(bus.volume)}
            onChange={(sliderValue: number) => onVolumeChange(sliderToDb(sliderValue))}
            disabled={disabled}
          />
          {/* Stereo OUTPUT meter: the bus folder's post-fader Level Meter —
              the summed contribution of everything routed through the bus. */}
          <div className="flex flex-col gap-px" data-testid="bus-meter">
            {meter ? <LiveBusMeter meter={meter} /> : <BusMeterBars levels={levels} />}
          </div>
        </div>

        <span
          data-testid="bus-volume-readout"
          className="text-[9px] font-mono text-sas-muted tabular-nums w-9 text-right select-none shrink-0"
          title="Panel bus volume"
        >
          {volumeLabel}
        </span>

        <button
          data-testid="bus-mute-button"
          onClick={onMuteToggle}
          disabled={disabled}
          className={`px-1.5 py-0.5 text-xs font-bold rounded transition-colors ${
            bus.muted ? 'bg-sas-danger text-sas-bg' : 'bg-sas-panel-alt text-sas-muted hover:bg-sas-border'
          } disabled:opacity-50`}
          title={bus.muted ? 'Unmute panel bus' : 'Mute panel bus (silences the whole panel)'}
          aria-label="Mute panel"
          aria-pressed={bus.muted}
        >
          M
        </button>
        <button
          data-testid="bus-solo-button"
          onClick={onSoloToggle}
          disabled={disabled}
          className={`px-1.5 py-0.5 text-xs font-bold rounded transition-colors ${
            bus.soloed ? 'bg-sas-brass text-sas-bg' : 'bg-sas-panel-alt text-sas-muted hover:bg-sas-border'
          } disabled:opacity-50`}
          title={bus.soloed ? 'Unsolo panel bus' : 'Solo this panel (silences other panels/tracks in scope)'}
          aria-label="Solo panel"
          aria-pressed={bus.soloed}
        >
          S
        </button>

        {sidechainControl}
        {motionControl}
        {fxChips}

        <button
          data-testid="bus-fx-add-button"
          onClick={() => onToggleFxPicker(!fxPickerOpen)}
          disabled={disabled}
          className={`px-1.5 py-0.5 rounded-sm border text-xs whitespace-nowrap transition-colors ${
            fxPickerOpen
              ? 'border-sas-accent text-sas-accent bg-sas-accent/10'
              : 'border-sas-border text-sas-muted hover:border-sas-accent hover:text-sas-accent'
          } disabled:opacity-50`}
          title={fxPickerOpen ? 'Close the FX picker' : 'Add an FX plugin to the panel bus'}
          aria-label="Add FX to the panel"
          aria-expanded={fxPickerOpen}
        >
          {fxPickerOpen ? 'FX \u25B4' : 'FX +'}
        </button>
      </div>

      {fxPickerTray}
    </div>
  );
}

/**
 * Canvas waveform strip: peak bars + block boundaries/labels + playhead.
 * Click/tap to seek — and to AIM: a click outside a selection zone also
 * reports its time through `onAim`, so the owner can select the section or
 * seam under the mouse. A hovering mouse previews that window via
 * `aimWindowAt` — an overlay div moved imperatively, never a canvas repaint.
 *
 * NOTHING repaints per animation frame: the scene is painted twice into
 * stacked canvases (dim "ahead" and bright "played") and the playhead reveals
 * the bright copy with a clip-path while a transformed div draws the line.
 *
 * Lifted from the web app (plan §9) — CSS-free: theme tokens for colour,
 * inline styles for structure, `classNames` + `data-sas-part` hooks for skins.
 */
import { memo, useCallback, useEffect, useMemo, useRef } from 'react';
import type { BlockSpan, PeaksDoc } from '@signalsandsorcery/arranger-contract';

import { cx, resolveTheme, type ArrangerTheme, type PositionStore } from '../theme';

/**
 * A sub-window of a seam selection (tail / blend / head). `active` means the
 * user has narrowed the aim to this zone: it keeps full brightness while its
 * siblings get a half-veil.
 */
export interface WaveformSelectionZone {
  startSec: number;
  endSec: number;
  label: string;
  active: boolean;
}

/** The window the user's feedback is aimed at, or null when nothing is selected. */
export interface WaveformSelection {
  startSec: number;
  endSec: number;
  kind: 'section' | 'seam';
  label: string;
  zones?: WaveformSelectionZone[];
}

/** The window a hover/click at some time would select. */
export interface WaveformAimWindow {
  startSec: number;
  endSec: number;
  kind: 'section' | 'seam';
  label: string;
}

export interface WaveformClassNames {
  root?: string;
  base?: string;
  bright?: string;
  /** The kind ('section' | 'seam') is appended to it. */
  hover?: string;
  playhead?: string;
}

export interface WaveformProps {
  peaks: PeaksDoc | null;
  spans: BlockSpan[];
  durationSec: number;
  /** Playhead position in SECONDS. */
  positionStore: PositionStore;
  onSeek: (sec: number) => void;
  selection?: WaveformSelection | null;
  /** Fired when a click lands inside a selection zone (index into zones). */
  onZoneClick?: (index: number) => void;
  /** Fired (before onSeek) when a click lands OUTSIDE any selection zone. */
  onAim?: (sec: number) => void;
  /** Resolves the window a click at `sec` would aim at; drives the hover preview. */
  aimWindowAt?: (sec: number) => WaveformAimWindow | null;
  heightPx?: number;
  theme?: Partial<ArrangerTheme>;
  classNames?: WaveformClassNames;
}

const MIN_AIM_PX = 6;

/**
 * Zone pixel windows, each widened to MIN_AIM_PX around its midpoint when
 * degenerate (a hard cut's blend zone is zero-width but must stay clickable).
 * Shared by the paint and the hit-test so what you see is what you can hit.
 */
export function zonePixelRanges(
  zones: WaveformSelectionZone[],
  durationSec: number,
  width: number
): Array<{ x0: number; x1: number; zone: WaveformSelectionZone }> {
  return zones.map((zone) => {
    let x0 = (Math.max(0, zone.startSec) / durationSec) * width;
    let x1 = (Math.min(durationSec, zone.endSec) / durationSec) * width;
    if (x1 - x0 < MIN_AIM_PX) {
      const mid = (x0 + x1) / 2;
      x0 = Math.max(0, mid - MIN_AIM_PX / 2);
      x1 = Math.min(width, mid + MIN_AIM_PX / 2);
    }
    return { x0, x1, zone };
  });
}

export const Waveform = memo(function Waveform({
  peaks,
  spans,
  durationSec,
  positionStore,
  onSeek,
  selection = null,
  onZoneClick,
  onAim,
  aimWindowAt,
  heightPx = 148,
  theme: themeProp,
  classNames = {},
}: WaveformProps): JSX.Element {
  const theme = useMemo(() => resolveTheme(themeProp), [themeProp]);
  const baseRef = useRef<HTMLCanvasElement | null>(null);
  const brightRef = useRef<HTMLCanvasElement | null>(null);
  const playheadRef = useRef<HTMLDivElement | null>(null);
  const hoverRef = useRef<HTMLDivElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const widthRef = useRef(0);

  /** One full static scene; the two canvases differ only in bar colour. */
  const paintScene = useCallback(
    (canvas: HTMLCanvasElement | null, barColor: string) => {
      const container = containerRef.current;
      if (!canvas || !container) return;
      const dpr = window.devicePixelRatio || 1;
      const width = container.clientWidth;
      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(heightPx * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${heightPx}px`;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.scale(dpr, dpr);
      ctx.fillStyle = theme.background;
      ctx.fillRect(0, 0, width, heightPx);

      for (const span of spans) {
        if (span.kind !== 'blend' || durationSec <= 0) continue;
        const x0 = (span.startSec / durationSec) * width;
        const x1 = (span.endSec / durationSec) * width;
        ctx.fillStyle = theme.blend;
        ctx.fillRect(x0, 0, x1 - x0, heightPx);
      }

      if (peaks && peaks.buckets > 0) {
        const mid = heightPx * 0.56;
        const amp = heightPx * 0.42;
        const barWidth = width / peaks.buckets;
        ctx.fillStyle = barColor;
        for (let i = 0; i < peaks.buckets; i++) {
          const x = i * barWidth;
          const hi = (peaks.max[i] / peaks.scale) * amp;
          const lo = (peaks.min[i] / peaks.scale) * amp;
          const top = mid - Math.max(hi, 1 / dpr);
          ctx.fillRect(x, top, Math.max(barWidth - 0.5, 0.5), Math.max(hi - lo, 1));
        }
      }

      ctx.font = `10px ${theme.fontFamily}`;
      for (const span of spans) {
        if (durationSec <= 0) continue;
        const x0 = (span.startSec / durationSec) * width;
        ctx.strokeStyle = theme.boundary;
        ctx.beginPath();
        ctx.moveTo(x0, 0);
        ctx.lineTo(x0, heightPx);
        ctx.stroke();
        ctx.fillStyle = theme.text;
        ctx.fillText(span.label, x0 + 4, 12, ((span.endSec - span.startSec) / durationSec) * width - 8);
      }

      // The aim: everything outside the selection veiled, the window bright
      // behind kind-coloured brackets and a name tag.
      if (selection && durationSec > 0) {
        const aim = selection.kind === 'seam' ? theme.aimSeam : theme.aimSection;
        let x0 = (Math.max(0, selection.startSec) / durationSec) * width;
        let x1 = (Math.min(durationSec, selection.endSec) / durationSec) * width;
        if (x1 - x0 < MIN_AIM_PX) {
          const mid = (x0 + x1) / 2;
          x0 = Math.max(0, mid - MIN_AIM_PX / 2);
          x1 = Math.min(width, mid + MIN_AIM_PX / 2);
        }
        ctx.fillStyle = theme.veil;
        ctx.fillRect(0, 0, x0, heightPx);
        ctx.fillRect(x1, 0, width - x1, heightPx);
        ctx.fillStyle = aim;
        ctx.globalAlpha = 0.1;
        ctx.fillRect(x0, 0, x1 - x0, heightPx);
        ctx.globalAlpha = 1;

        const ranges = zonePixelRanges(selection.zones ?? [], durationSec, width);
        const active = ranges.find((range) => range.zone.active);
        if (active) {
          ctx.fillStyle = theme.veil;
          ctx.globalAlpha = 0.55;
          if (active.x0 > x0) ctx.fillRect(x0, 0, active.x0 - x0, heightPx);
          if (x1 > active.x1) ctx.fillRect(active.x1, 0, x1 - active.x1, heightPx);
          ctx.globalAlpha = 1;
        }
        ctx.strokeStyle = aim;
        ctx.setLineDash([3, 3]);
        for (const range of ranges) {
          for (const edge of [range.x0, range.x1]) {
            if (edge <= x0 + 1 || edge >= x1 - 1) continue; // window edges get brackets
            ctx.beginPath();
            ctx.moveTo(edge, 0);
            ctx.lineTo(edge, heightPx);
            ctx.stroke();
          }
        }
        ctx.setLineDash([]);
        ctx.fillStyle = aim;
        ctx.fillRect(x0, 0, 2, heightPx);
        ctx.fillRect(x1 - 2, 0, 2, heightPx);
        ctx.fillRect(x0, heightPx - 3, x1 - x0, 3);

        ctx.font = `600 10px ${theme.fontFamily}`;
        const text = `${selection.kind === 'seam' ? '⇄ ' : ''}${active ? active.zone.label : selection.label}`;
        const tagW = Math.min(ctx.measureText(text).width + 12, width - 4);
        const tagX = Math.min(Math.max(active ? active.x0 : x0, 2), width - tagW - 2);
        const tagY = heightPx - 20;
        ctx.fillStyle = aim;
        ctx.fillRect(tagX, tagY, tagW, 17);
        ctx.fillStyle = theme.background;
        ctx.fillText(text, tagX + 6, tagY + 12, tagW - 12);
      }
    },
    [peaks, spans, durationSec, heightPx, selection, theme]
  );

  /** Per-frame path: two style writes, zero canvas work. */
  const applyPosition = useCallback(
    (sec: number) => {
      const bright = brightRef.current;
      const playhead = playheadRef.current;
      if (!bright || !playhead) return;
      const width = widthRef.current;
      const x = width > 0 && durationSec > 0 ? Math.min(width, Math.max(0, (sec / durationSec) * width)) : 0;
      bright.style.clipPath = `inset(0 ${Math.max(0, width - x)}px 0 0)`;
      playhead.style.transform = `translateX(${x}px)`;
    },
    [durationSec]
  );

  const drawStatic = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;
    widthRef.current = container.clientWidth;
    paintScene(baseRef.current, theme.waveDim);
    paintScene(brightRef.current, theme.wave);
    applyPosition(positionStore.get());
  }, [paintScene, applyPosition, positionStore, theme]);

  useEffect(() => {
    drawStatic();
    const onResize = (): void => drawStatic();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [drawStatic]);

  useEffect(() => positionStore.subscribe(applyPosition), [positionStore, applyPosition]);

  // Seek on CLICK, not pointerdown: with touch-action pan-y, a vertical
  // touch-drag scrolls the page and the browser suppresses the click.
  const handleSeekClick = (event: React.MouseEvent<HTMLCanvasElement>): void => {
    const rect = event.currentTarget.getBoundingClientRect();
    const x = Math.min(rect.width, Math.max(0, event.clientX - rect.left));
    const frac = rect.width > 0 ? x / rect.width : 0;
    const sec = frac * durationSec;
    let zoneHit = false;
    if (onZoneClick && selection?.zones && durationSec > 0) {
      const hit = zonePixelRanges(selection.zones, durationSec, rect.width).findIndex(
        (range) => x >= range.x0 && x <= range.x1
      );
      if (hit >= 0) {
        onZoneClick(hit);
        zoneHit = true;
      }
    }
    if (!zoneHit && onAim) onAim(sec);
    onSeek(sec);
  };

  // Hover preview (mouse only): the window a click here would aim at.
  const handlePointerMove = (event: React.PointerEvent<HTMLCanvasElement>): void => {
    const hover = hoverRef.current;
    if (!hover) return;
    if (event.pointerType !== 'mouse' || !aimWindowAt || durationSec <= 0) {
      hover.style.display = 'none';
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    const x = Math.min(rect.width, Math.max(0, event.clientX - rect.left));
    const aimWindow = aimWindowAt((x / rect.width) * durationSec);
    const isSelection =
      aimWindow && selection && aimWindow.startSec === selection.startSec && aimWindow.endSec === selection.endSec;
    if (!aimWindow || isSelection) {
      hover.style.display = 'none';
      return;
    }
    const x0 = (Math.max(0, aimWindow.startSec) / durationSec) * rect.width;
    const x1 = (Math.min(durationSec, aimWindow.endSec) / durationSec) * rect.width;
    hover.style.display = 'block';
    hover.style.left = `${x0}px`;
    hover.style.width = `${Math.max(MIN_AIM_PX, x1 - x0)}px`;
    hover.className = cx(classNames.hover, classNames.hover ? aimWindow.kind : undefined) ?? '';
    hover.dataset.sasKind = aimWindow.kind;
    hover.textContent = `${aimWindow.kind === 'seam' ? '⇄ ' : ''}${aimWindow.label}`;
  };
  const handlePointerLeave = (): void => {
    if (hoverRef.current) hoverRef.current.style.display = 'none';
  };

  return (
    <div ref={containerRef} className={classNames.root} data-sas-part="waveform" style={{ position: 'relative' }}>
      <canvas
        ref={baseRef}
        className={classNames.base}
        style={{ display: 'block', width: '100%', touchAction: 'pan-y', cursor: 'pointer' }}
        onClick={handleSeekClick}
        onPointerMove={handlePointerMove}
        onPointerLeave={handlePointerLeave}
      />
      <canvas
        ref={brightRef}
        className={classNames.bright}
        aria-hidden="true"
        style={{ position: 'absolute', top: 0, left: 0, pointerEvents: 'none', display: 'block', width: '100%' }}
      />
      <div
        ref={hoverRef}
        className={classNames.hover}
        aria-hidden="true"
        style={{ position: 'absolute', top: 0, height: '100%', display: 'none', pointerEvents: 'none' }}
      />
      <div
        ref={playheadRef}
        className={classNames.playhead}
        aria-hidden="true"
        style={{
          position: 'absolute',
          top: 0,
          left: 0,
          width: 1.5,
          height: '100%',
          background: theme.playhead,
          pointerEvents: 'none',
        }}
      />
    </div>
  );
});

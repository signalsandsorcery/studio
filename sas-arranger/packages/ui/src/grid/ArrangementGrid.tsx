/**
 * ArrangementGrid — a contract as a read-only labeled grid, one row per
 * layer, quarter-note horizontal resolution, aligned with the waveform's
 * timeline. Collapsible; the playhead and playing-layer highlight track a
 * PositionStore (seconds) without re-rendering.
 *
 * Painted straight from the contract: section lanes (enter/exit + fades),
 * blend lanes (hold / out / in), seam fills (stutter-roll bar in amber) and
 * treatment glyphs. Lifted from the web app (plan §9) — CSS-free: colours
 * from the theme, structure from minimal inline styles, the rest through the
 * `classNames` hooks.
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ArrangementContract, StemRef } from '@signalsandsorcery/arranger-contract';
import { qnPerBar } from '@signalsandsorcery/arranger-contract';

import { cx, resolveTheme, type ArrangerTheme, type PositionStore } from '../theme';
import { barIndexAtQn, buildActiveBars } from './activeRows';
import { loopGlyph } from './loopGlyph';

const ROW_H = 9;
const HEADER_H = 16;
const GUTTER_W = 132;

interface RowInfo {
  ref: string;
  label: string;
}

export interface ArrangementGridClassNames {
  root?: string;
  toggle?: string;
  canvasWrap?: string;
  overlay?: string;
  legend?: string;
}

export interface ArrangementGridProps {
  contract: ArrangementContract | undefined;
  /** Playhead position in SECONDS. */
  positionStore: PositionStore;
  durationSec: number;
  /** Row label for a layer stem (default: its handle, else role, else the ref). */
  rowLabel?: (ref: string, entry: StemRef) => string;
  /** Start collapsed (e.g. on a phone). Default false. */
  defaultCollapsed?: boolean;
  theme?: Partial<ArrangerTheme>;
  classNames?: ArrangementGridClassNames;
}

const defaultRowLabel = (ref: string, entry: StemRef): string => entry.name ?? entry.role ?? ref;

export const ArrangementGrid = memo(function ArrangementGrid({
  contract,
  positionStore,
  durationSec,
  rowLabel = defaultRowLabel,
  defaultCollapsed = false,
  theme: themeProp,
  classNames = {},
}: ArrangementGridProps): JSX.Element | null {
  const theme = useMemo(() => resolveTheme(themeProp), [themeProp]);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const overlayRef = useRef<HTMLCanvasElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  // Playhead position lives in a ref, fed by the store subscription below —
  // the overlay repaints per frame without a single React render.
  const positionRef = useRef(positionStore.get());
  // Sizing decided by the static paint; the overlay follows it so the two
  // canvases can never drift on DPR or resize.
  const sizingRef = useRef<{ width: number; height: number; dpr: number } | null>(null);
  const [collapsed, setCollapsed] = useState(defaultCollapsed);

  // Shared layout + per-bar audibility, computed once per contract.
  const layout = useMemo(() => {
    if (!contract) return null;
    const entries = Object.entries(contract.stem_refs);
    // Mix-asset stems are a one-shot palette, not lanes: one row per distinct
    // variant (shared handle) at the bottom; placements paint as glyphs there.
    const isAsset = (e: StemRef): boolean => Boolean(e.asset_kind);
    const rows: RowInfo[] = entries.filter(([, e]) => !isAsset(e)).map(([ref, entry]) => ({ ref, label: rowLabel(ref, entry) }));
    const rowIndex = new Map(rows.map((r, i) => [r.ref, i]));
    const assetRowByLabel = new Map<string, number>();
    for (const [ref, entry] of entries) {
      if (!isAsset(entry)) continue;
      const label = entry.name ?? ref;
      let idx = assetRowByLabel.get(label);
      if (idx === undefined) {
        idx = rows.length;
        rows.push({ ref, label });
        assetRowByLabel.set(label, idx);
      }
      rowIndex.set(ref, idx);
    }
    return { rows, rowIndex, activeBars: buildActiveBars(contract) };
  }, [contract, rowLabel]);

  // Letter → scene-name legend (A=groove B=complex …) from section handles.
  const sceneLegend = useMemo((): string => {
    if (!contract) return '';
    const parts: string[] = [];
    const seen = new Set<string>();
    for (const block of contract.blocks) {
      if (block.kind !== 'section') continue;
      const letter = block.section_handle?.replace(/[0-9]+$/, '');
      if (!letter || !block.scene_name || seen.has(letter)) continue;
      seen.add(letter);
      parts.push(`${letter}=${block.scene_name}`);
    }
    return parts.join(' ');
  }, [contract]);

  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    const container = containerRef.current;
    if (!canvas || !container || !contract || !layout) return;
    const { rows, rowIndex } = layout;
    const blockSpans = contract.blocks.map((b) => ({ block: b, qn: b.length_bars * qnPerBar(b.time_signature) }));
    const totalQn = blockSpans.reduce((a, b) => a + b.qn, 0);
    if (totalQn <= 0 || rows.length === 0) return;

    const dpr = window.devicePixelRatio || 1;
    const width = container.clientWidth;
    const height = HEADER_H + rows.length * ROW_H;
    canvas.width = Math.floor(width * dpr);
    canvas.height = Math.floor(height * dpr);
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    sizingRef.current = { width, height, dpr };
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.scale(dpr, dpr);

    const plotW = width - GUTTER_W;
    const x = (qn: number): number => GUTTER_W + (qn / totalQn) * plotW;
    const rowY = (i: number): number => HEADER_H + i * ROW_H;

    ctx.fillStyle = theme.background;
    ctx.fillRect(0, 0, width, height);
    for (let i = 0; i < rows.length; i++) {
      ctx.strokeStyle = theme.gridLine;
      ctx.beginPath();
      ctx.moveTo(GUTTER_W, rowY(i) + ROW_H);
      ctx.lineTo(width, rowY(i) + ROW_H);
      ctx.stroke();
    }

    let cursorQn = 0;
    ctx.font = `9px ${theme.fontFamily}`;
    for (const { block, qn } of blockSpans) {
      const x0 = x(cursorQn);
      ctx.strokeStyle = theme.boundary;
      ctx.beginPath();
      ctx.moveTo(x0, 0);
      ctx.lineTo(x0, height);
      ctx.stroke();
      // Handle-first headers (A2 · drop); old contracts fall back to FORM · scene.
      const label =
        block.kind === 'section'
          ? block.section_handle
            ? `${block.section_handle} · ${block.form_role ?? ''}`
            : `${(block.form_role ?? '').toUpperCase()}${block.scene_name ? ` · ${block.scene_name}` : ''}`
          : '⇄';
      ctx.fillStyle = theme.text;
      ctx.fillText(label, x0 + 3, 11, (qn / totalQn) * plotW - 6);

      const qpb = qnPerBar(block.time_signature);
      if (block.kind === 'section') {
        for (const lane of block.lanes) {
          const i = rowIndex.get(lane.stem_ref);
          if (i === undefined) continue;
          const enterQn = (lane.enter_bar - 1) * qpb;
          // exit_bar is EXCLUSIVE; absent / null / 0 = the block's end (the compiler reads it falsy).
          // source_offset_beats and gain_db only move the loop phase and level: nothing to draw.
          const endQn = lane.exit_bar ? (lane.exit_bar - 1) * qpb : block.length_bars * qpb;
          const fadeIn = lane.fade_in_beats ?? 0;
          const fadeOut = lane.fade_out_beats ?? 0;
          const bodyStart = cursorQn + enterQn;
          const bodyEnd = cursorQn + endQn;
          const y = rowY(i) + 1;
          ctx.fillStyle = theme.on;
          ctx.globalAlpha = 0.45;
          if (fadeIn > 0) ctx.fillRect(x(bodyStart), y, x(bodyStart + fadeIn) - x(bodyStart), ROW_H - 2);
          if (fadeOut > 0) ctx.fillRect(x(bodyEnd - fadeOut), y, x(bodyEnd) - x(bodyEnd - fadeOut), ROW_H - 2);
          ctx.globalAlpha = 1;
          const solidStart = bodyStart + fadeIn;
          const solidEnd = bodyEnd - fadeOut;
          if (solidEnd > solidStart) ctx.fillRect(x(solidStart), y, x(solidEnd) - x(solidStart), ROW_H - 2);
        }
        // Treatment glyphs: amber = fill/stutter, gradient = sweep, ◀ reverse, ▼ tape-stop, notch = gap.
        for (const t of block.treatments ?? []) {
          const i = rowIndex.get(t.stem_ref);
          if (i === undefined) continue;
          const y = rowY(i) + 1;
          if (t.type === 'loop') {
            const stemBars = contract.stem_refs[t.stem_ref]?.bars ?? block.length_bars;
            const glyph = loopGlyph(t, cursorQn, qpb, block.length_bars, stemBars);
            if (!glyph) continue;
            ctx.fillStyle = glyph.follows ? theme.loopMirror : theme.loop;
            ctx.fillRect(x(glyph.startQn), y, x(glyph.endQn) - x(glyph.startQn), ROW_H - 2);
            ctx.fillStyle = theme.loopTick;
            for (const tickQn of glyph.repeatStartsQn) ctx.fillRect(x(tickQn), y, 1, ROW_H - 2);
            continue;
          }
          const barQn = (t.bar - 1) * qpb;
          const rangeBars = t.type === 'hp_sweep' || t.type === 'lp_sweep' ? Math.max(1, Number(t.params?.bars ?? 1)) : 1;
          const x0t = x(cursorQn + barQn);
          const x1t = x(cursorQn + barQn + rangeBars * qpb);
          if (t.type === 'asset_riser') {
            const beats = Math.max(1, Number(t.params?.beats ?? 8));
            const endAbs = cursorQn + barQn + qpb;
            const startAbs = Math.max(cursorQn, endAbs - beats);
            const grad = ctx.createLinearGradient(x(startAbs), 0, x(endAbs), 0);
            grad.addColorStop(0, 'rgba(255,179,71,0.1)');
            grad.addColorStop(1, 'rgba(255,179,71,0.9)');
            ctx.fillStyle = grad;
            ctx.fillRect(x(startAbs), y, x(endAbs) - x(startAbs), ROW_H - 2);
          } else if (t.type === 'hp_sweep' || t.type === 'lp_sweep') {
            const grad = ctx.createLinearGradient(x0t, 0, x1t, 0);
            grad.addColorStop(0, 'rgba(255,179,71,0.15)');
            grad.addColorStop(1, 'rgba(255,179,71,0.85)');
            ctx.fillStyle = grad;
            ctx.fillRect(x0t, y, x1t - x0t, ROW_H - 2);
          } else if (t.type === 'gap') {
            ctx.fillStyle = theme.background;
            ctx.fillRect(x0t + (x1t - x0t) / 2, y, (x1t - x0t) / 2, ROW_H - 2);
          } else {
            ctx.fillStyle = theme.fill;
            ctx.fillRect(x0t, y, x1t - x0t, ROW_H - 2);
            if (t.type === 'reverse_bar' || t.type === 'tape_stop') {
              ctx.fillStyle = theme.background;
              ctx.font = `7px ${theme.monoFontFamily}`;
              ctx.fillText(t.type === 'reverse_bar' ? '◀' : '▼', x0t + 1, y + ROW_H - 3);
            }
          }
        }
      } else {
        for (const lane of block.lanes) {
          const i = rowIndex.get(lane.stem_ref);
          if (i === undefined) continue;
          const y = rowY(i) + 1;
          const w = (qn / totalQn) * plotW;
          if (lane.direction === 'hold') {
            const fillQn = lane.fill === 'stutter_roll' ? qpb : lane.fill === 'gap' ? qpb / 2 : 0;
            ctx.fillStyle = theme.on;
            ctx.fillRect(x(cursorQn), y, x(cursorQn + qn - fillQn) - x(cursorQn), ROW_H - 2);
            if (lane.fill === 'stutter_roll') {
              ctx.fillStyle = theme.fill;
              ctx.fillRect(x(cursorQn + qn - fillQn), y, x(cursorQn + qn) - x(cursorQn + qn - fillQn), ROW_H - 2);
            }
          } else {
            const grad = ctx.createLinearGradient(x(cursorQn), 0, x(cursorQn) + w, 0);
            grad.addColorStop(lane.direction === 'out' ? 0 : 1, 'rgba(59,174,142,0.8)');
            grad.addColorStop(lane.direction === 'out' ? 1 : 0, 'rgba(59,174,142,0)');
            ctx.fillStyle = grad;
            ctx.fillRect(x(cursorQn), y, w, ROW_H - 2);
          }
        }
        // Asset risers on the seam: a rising wedge resolving at the arrival downbeat.
        for (const t of block.treatments ?? []) {
          const i = rowIndex.get(t.stem_ref);
          if (i === undefined) continue;
          const y = rowY(i) + 1;
          const beats = Math.max(1, Number(t.params?.beats ?? 8));
          const endAbs = cursorQn + qn;
          const startAbs = Math.max(cursorQn, endAbs - beats);
          const grad = ctx.createLinearGradient(x(startAbs), 0, x(endAbs), 0);
          grad.addColorStop(0, 'rgba(255,179,71,0.1)');
          grad.addColorStop(1, 'rgba(255,179,71,0.9)');
          ctx.fillStyle = grad;
          ctx.fillRect(x(startAbs), y, x(endAbs) - x(startAbs), ROW_H - 2);
        }
      }
      cursorQn += qn;
    }

    // Row labels over a gutter backdrop.
    ctx.fillStyle = theme.background;
    ctx.fillRect(0, 0, GUTTER_W, height);
    ctx.fillStyle = theme.text;
    ctx.font = `8.5px ${theme.monoFontFamily}`;
    rows.forEach((row, i) => ctx.fillText(row.label, 4, rowY(i) + ROW_H - 2, GUTTER_W - 8));
  }, [contract, layout, theme]);

  // Overlay: playhead + currently-playing layer highlights, per animation frame.
  const drawOverlay = useCallback(() => {
    const overlay = overlayRef.current;
    const sizing = sizingRef.current;
    if (!overlay || !sizing || !layout || durationSec <= 0) return;
    const { width, height, dpr } = sizing;
    if (overlay.width !== Math.floor(width * dpr) || overlay.height !== Math.floor(height * dpr)) {
      overlay.width = Math.floor(width * dpr);
      overlay.height = Math.floor(height * dpr);
      overlay.style.width = `${width}px`;
      overlay.style.height = `${height}px`;
    }
    const ctx = overlay.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    const { rows, rowIndex, activeBars } = layout;
    const plotW = width - GUTTER_W;
    const frac = Math.min(1, Math.max(0, positionRef.current / durationSec));
    const barIdx = barIndexAtQn(activeBars, frac * activeBars.totalQn);
    if (barIdx >= 0) {
      const barX0 = GUTTER_W + (activeBars.barStartQn[barIdx] / activeBars.totalQn) * plotW;
      const barX1 = GUTTER_W + ((activeBars.barStartQn[barIdx] + activeBars.barQn[barIdx]) / activeBars.totalQn) * plotW;
      ctx.font = `8.5px ${theme.monoFontFamily}`;
      for (const ref of activeBars.barActiveRefs[barIdx]) {
        const i = rowIndex.get(ref);
        if (i === undefined) continue;
        const y = HEADER_H + i * ROW_H;
        ctx.fillStyle = theme.activeBand;
        ctx.fillRect(barX0, y + 1, barX1 - barX0, ROW_H - 2);
        ctx.fillStyle = theme.activeEdge;
        ctx.fillRect(barX0, y + 1, barX1 - barX0, 1);
        ctx.fillStyle = theme.background;
        ctx.fillRect(0, y, GUTTER_W - 2, ROW_H);
        ctx.fillStyle = theme.textStrong;
        ctx.fillText(rows[i].label, 4, y + ROW_H - 2, GUTTER_W - 8);
      }
    }
    const px = GUTTER_W + frac * plotW;
    ctx.strokeStyle = theme.playhead;
    ctx.beginPath();
    ctx.moveTo(px, 0);
    ctx.lineTo(px, height);
    ctx.stroke();
  }, [layout, durationSec, theme]);

  useEffect(() => {
    if (!collapsed) {
      draw();
      drawOverlay();
    }
    const onResize = (): void => {
      if (!collapsed) {
        draw();
        drawOverlay();
      }
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [draw, collapsed]); // eslint-disable-line react-hooks/exhaustive-deps -- overlay has its own effect

  useEffect(() => {
    if (!collapsed) drawOverlay();
  }, [drawOverlay, collapsed]);

  useEffect(
    () =>
      positionStore.subscribe((sec) => {
        positionRef.current = sec;
        if (!collapsed) drawOverlay();
      }),
    [positionStore, drawOverlay, collapsed]
  );

  if (!contract) return null;
  return (
    <div className={classNames.root} data-sas-part="grid">
      <button
        type="button"
        className={classNames.toggle}
        data-sas-part="grid-toggle"
        aria-expanded={!collapsed}
        onClick={() => setCollapsed((c) => !c)}
      >
        {collapsed ? '▸' : '▾'} layer grid
      </button>
      {!collapsed && (
        <>
          <div ref={containerRef} className={classNames.canvasWrap} data-sas-part="grid-canvas" style={{ position: 'relative' }}>
            <canvas ref={canvasRef} style={{ display: 'block', width: '100%' }} />
            <canvas
              ref={overlayRef}
              className={cx(classNames.overlay)}
              aria-hidden="true"
              style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }}
            />
          </div>
          <p className={classNames.legend} data-sas-part="grid-legend">
            {sceneLegend ? `${sceneLegend} · ` : ''}
            amber = fill/stutter · gradient = sweep · ◀ reverse · ▼ tape-stop · notch = gap
          </p>
        </>
      )}
    </div>
  );
});

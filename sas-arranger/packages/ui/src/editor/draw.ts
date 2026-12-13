/**
 * Canvas painters for the editor: the lane body and the ruler. Both paint only
 * the visible viewport (content coordinates), so the cost is bounded by what
 * is on screen — 64 instances × 60 lanes stays cheap at any zoom — and a drag
 * repaints on the next animation frame without any React render.
 */
import type { InstanceId, RegionSelection, TrackId } from '@signalsandsorcery/arranger-contract';

import type { ArrangerTheme } from '../theme';
import { beatStart, spanBeats } from './beatGrid';
import { coversWholeArrangement, type ArrangerLoop } from './loop';
import { barBeats, beatToX, rowAt, type CellRef, type LaneRun, type RowLayout, type TimelineModel, type TreatmentRef } from './model';
import {
  dbToY,
  displayGain,
  envelopeLine,
  fadeCurve,
  fadeHandleRect,
  forEachWaveColumn,
  runEnvelope,
  type LanePeaks,
  type RunEnvelope,
  type WaveScale,
} from './waveform';

export type StemStatus = 'fresh' | 'stale' | 'rendering' | 'missing';

export interface Viewport {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** What a drag in progress wants drawn over the lanes. */
export interface DragPreview {
  paint?: { trackId: TrackId; from: CellRef; to: CellRef; value: boolean };
  /** An instance being resized to `lengthBars`. */
  resize?: { instanceIndex: number; lengthBars: number };
  /** A fade handle being dragged: the run and the new fade length. */
  fade?: { run: LaneRun; edge: 'in' | 'out'; beats: number };
  /** A treatment being dropped or dragged: where it would land. */
  treatment?: { trackId: TrackId; startBeat: number; endBeat: number };
  /** A clip's edge being dragged (S-286): the clip as it is, and the bars it would span (absolute). */
  /**
   * A clip edge being dragged: by the beat (S-373) — the clip's [start, end)
   * and where it would be, in timeline beats — or, as before, in whole bars.
   */
  clipEdge?:
    | { trackId: TrackId; edge: 'start' | 'end'; clip: [number, number]; to: [number, number] }
    | { trackId: TrackId; edge: 'start' | 'end'; clip: { fromBar: number; toBar: number }; fromBar: number; toBar: number };
}

export interface LaneDrawInput {
  model: TimelineModel;
  layout: RowLayout;
  pxPerBeat: number;
  theme: ArrangerTheme;
  viewport: Viewport;
  selection: ReadonlySet<InstanceId>;
  preview?: DragPreview;
  /** The selected placed treatment (outlined). */
  selectedTreatment?: TreatmentRef | null;
  /** Selected regions (absolute bars per lane): shaded and outlined. */
  region?: RegionSelection | null;
  /** The paste caret: a line at a beat (S-373; a bar's downbeat when `beat` is absent) on one lane. */
  caret?: { trackId: TrackId; bar: number; beat?: number } | null;
  /** Stems' waveforms (S-100): drawn in their runs, through each run's fades and gain. */
  peaks?: LanePeaks | null;
  /** How they're drawn (S-116): normalised to each stem's own peak (default), or at the true level. */
  waveScale?: WaveScale;
  /** Draw the fade handles at runs' top corners (the host allows fades). */
  fadeHandles?: boolean;
  /** Rows to draw dimmed (S-166): silenced by the arrangement's mute / solo, or by the host (the composer's mute). */
  dimmed?: ReadonlySet<TrackId>;
  /** The loop range (S-177): a light wash behind the runs and a line at each edge — dimmer when it's off. */
  loop?: ArrangerLoop | null;
}

/** How strongly the loop reads: full while it plays, faint while it's off. */
const LOOP_OFF_ALPHA = 0.35;
/** The lanes' wash is lighter than the ruler's band (it sits behind the runs). */
const LOOP_LANE_ALPHA = 0.3;
/** The loop's edges across the lanes: clear for a narrowed loop, faint for the whole-arrangement default (S-191). */
const LOOP_EDGE_ALPHA = 0.8;
const LOOP_WHOLE_EDGE_ALPHA = 0.3;

/** Instances whose span meets [x0, x1) in content px. */
function visibleInstances(model: TimelineModel, pxPerBeat: number, x0: number, x1: number) {
  return model.instances.filter((inst) => {
    const a = beatToX(inst.startBeat, pxPerBeat);
    const b = beatToX(inst.startBeat + inst.lengthBeats, pxPerBeat);
    return b > x0 && a < x1;
  });
}

/**
 * One fade as a DAW draws it: the equal-power curve the export applies, with
 * the part it takes away shaded above it.
 */
function drawFade(ctx: CanvasRenderingContext2D, env: RunEnvelope, edge: 'in' | 'out', ppb: number, top: number, h: number, theme: ArrangerTheme): void {
  const points = fadeCurve(env, edge);
  if (!points || beatToX(points[points.length - 1].beat - points[0].beat, ppb) < 2) return; // under 2 px: nothing to see
  const y = (gain: number): number => top + h * (1 - gain);
  ctx.fillStyle = theme.background;
  ctx.globalAlpha = 0.55;
  ctx.beginPath();
  ctx.moveTo(beatToX(points[0].beat, ppb), top);
  for (const p of points) ctx.lineTo(beatToX(p.beat, ppb), y(p.gain));
  ctx.lineTo(beatToX(points[points.length - 1].beat, ppb), top);
  ctx.closePath();
  ctx.fill();
  ctx.globalAlpha = 1;
  ctx.strokeStyle = theme.fadeCurve;
  ctx.lineWidth = 1.25;
  ctx.beginPath();
  points.forEach((p, i) => (i === 0 ? ctx.moveTo(beatToX(p.beat, ppb), y(p.gain)) : ctx.lineTo(beatToX(p.beat, ppb), y(p.gain))));
  ctx.stroke();
}

/** Paint the lane body for the visible viewport. */
/** How a resting take (S-319) is drawn: faint, never mistaken for what plays. */
/** The pickup bars' runs (S-385): what the first instance's loop plays there, fainter than what you arrange. */
const PICKUP_ALPHA = 0.45;
const RESTING_ALPHA = 0.18;

export function drawLanes(ctx: CanvasRenderingContext2D, input: LaneDrawInput): void {
  const { model, layout, pxPerBeat: ppb, theme, viewport: vp, selection, preview, selectedTreatment } = input;
  const x0 = vp.x;
  const x1 = vp.x + vp.width;
  ctx.save();
  ctx.translate(-vp.x, -vp.y);
  ctx.fillStyle = theme.background;
  ctx.fillRect(vp.x, vp.y, vp.width, vp.height);

  const instances = visibleInstances(model, ppb, x0, x1);
  const contentBottom = Math.min(layout.height, vp.y + vp.height);

  // The loop range: a wash behind everything on the lanes — none for the
  // whole-arrangement default (S-191), which only shows faint edges.
  const loop = input.loop && input.loop.endBeat > input.loop.startBeat ? input.loop : null;
  const wholeLoop = !!loop && coversWholeArrangement(loop, model.totalBeats);
  if (loop && !wholeLoop) {
    ctx.globalAlpha = LOOP_LANE_ALPHA * (loop.enabled ? 1 : LOOP_OFF_ALPHA);
    ctx.fillStyle = theme.loopRegion;
    ctx.fillRect(beatToX(loop.startBeat, ppb), vp.y, beatToX(loop.endBeat - loop.startBeat, ppb), contentBottom - vp.y);
    ctx.globalAlpha = 1;
  }

  // Columns: selection tint, missing scenes, bar lines, loop seams, boundaries.
  for (const inst of instances) {
    const a = beatToX(inst.startBeat, ppb);
    const w = beatToX(inst.lengthBeats, ppb);
    if (selection.has(inst.id)) {
      ctx.fillStyle = theme.selection;
      ctx.fillRect(a, vp.y, w, contentBottom - vp.y);
    }
    if (inst.missing) {
      ctx.fillStyle = theme.missing;
      ctx.fillRect(a, vp.y, w, contentBottom - vp.y);
    }
    const barPx = beatToX(inst.qpb, ppb);
    if (barPx >= 4) {
      for (let bar = 1; bar < inst.lengthBars; bar++) {
        const x = a + bar * barPx;
        if (x < x0 || x > x1) continue;
        const seam = inst.loopBars !== null && bar % inst.loopBars === 0;
        ctx.fillStyle = seam ? theme.boundary : theme.barLine;
        ctx.fillRect(x, vp.y, 1, contentBottom - vp.y);
      }
    }
    ctx.fillStyle = theme.boundary;
    ctx.fillRect(a, vp.y, 2, contentBottom - vp.y);
  }

  // The pickup bars (S-385): a band before bar 1 — read-only, filled by the first instance's loop.
  const pickup = model.pickup;
  if (pickup && pickup.beats > 0 && beatToX(0, ppb) <= x1) {
    const w = beatToX(pickup.beats, ppb);
    ctx.fillStyle = theme.surface;
    ctx.fillRect(0, vp.y, w, contentBottom - vp.y);
    const barPx = beatToX(pickup.qpb, ppb);
    if (barPx >= 4) {
      ctx.fillStyle = theme.barLine;
      for (let bar = 1; bar < pickup.bars; bar++) ctx.fillRect(bar * barPx, vp.y, 1, contentBottom - vp.y);
    }
    ctx.fillStyle = theme.boundary;
    ctx.fillRect(w, vp.y, 2, contentBottom - vp.y);
  }

  // Rows.
  const first = rowAt(layout, Math.max(0, vp.y));
  const startIndex = first ? layout.rows.indexOf(first) : layout.rows.length;
  for (let r = startIndex; r < layout.rows.length; r++) {
    const row = layout.rows[r];
    if (row.top > vp.y + vp.height) break;
    if (row.kind === 'group') {
      ctx.fillStyle = theme.surface;
      ctx.fillRect(x0, row.top, vp.width, row.height);
      continue;
    }
    ctx.fillStyle = theme.gridLine;
    ctx.fillRect(x0, row.top + row.height - 1, vp.width, 1);
    if (row.kind === 'summary') {
      // Collapsed scene: its tracks' guest runs stay visible as one strip.
      ctx.fillStyle = theme.guest;
      for (const run of model.guestSummary.get(row.group.sceneId) ?? []) {
        const a = beatToX(run.startBeat, ppb);
        const b = beatToX(run.endBeat, ppb);
        if (b < x0 || a > x1) continue;
        ctx.fillRect(a, row.top + 2, b - a, row.height - 4);
      }
      continue;
    }
    const top = row.top + 2;
    const h = row.height - 4;
    // Resting takes (S-319): where another unit of the group plays, the take is drawn faint and dashed — silent there.
    for (const rest of model.restingRuns.get(row.track.id) ?? []) {
      const a = beatToX(rest.startBeat, ppb);
      const b = beatToX(rest.endBeat, ppb);
      if (b < x0 || a > x1) continue;
      ctx.globalAlpha = RESTING_ALPHA;
      ctx.fillStyle = theme.on;
      ctx.fillRect(a + 1, top, b - a - 1, h);
      ctx.globalAlpha = 1;
      ctx.strokeStyle = theme.on;
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.strokeRect(a + 1.5, top + 0.5, b - a - 2, h - 1);
      ctx.setLineDash([]);
    }
    // What the pickup plays (S-385): the first instance's loop leading in — drawn fainter and dashed, not editable here.
    const lead = pickup?.runs.get(row.track.id);
    if (lead && beatToX(lead.startBeat, ppb) <= x1) {
      const a = beatToX(lead.startBeat, ppb);
      const b = beatToX(lead.endBeat, ppb);
      ctx.globalAlpha = PICKUP_ALPHA * (lead.guest ? 0.55 : 1);
      ctx.fillStyle = lead.guest ? theme.guest : theme.on;
      ctx.fillRect(a + 1, top, b - a - 1, h);
      const env = runEnvelope(lead, null);
      const stem = input.peaks?.[lead.trackId];
      if (stem) {
        const mid = top + h / 2;
        const half = (h / 2 - 1) * (input.waveScale === 'linear' ? 1 : displayGain(stem));
        ctx.fillStyle = theme.laneWave;
        ctx.beginPath();
        forEachWaveColumn(lead, env, stem, ppb, Math.max(x0, a), Math.min(x1, b), (x, min, max) => {
          const y0 = mid - (max > 1 ? 1 : max < -1 ? -1 : max) * half;
          const y1 = mid - (min > 1 ? 1 : min < -1 ? -1 : min) * half;
          ctx.rect(x, y0, 1, y1 - y0 > 1 ? y1 - y0 : 1);
        });
        ctx.fill();
      }
      ctx.globalAlpha = 1;
      drawFade(ctx, env, 'in', ppb, top, h, theme);
      ctx.strokeStyle = lead.guest ? theme.guest : theme.on;
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.strokeRect(a + 1.5, top + 0.5, b - a - 2, h - 1);
      ctx.setLineDash([]);
    }
    for (const run of model.runs.get(row.track.id) ?? []) {
      const a = beatToX(run.startBeat, ppb);
      const b = beatToX(run.endBeat, ppb);
      if (b < x0 || a > x1) continue;
      ctx.fillStyle = run.guest ? theme.guest : theme.on;
      ctx.globalAlpha = run.guest ? 0.55 : 1;
      ctx.fillRect(a + 1, top, b - a - 1, h);
      ctx.globalAlpha = 1;
      if (run.guest) {
        // Guests are outlined: a layer visiting another scene's instance.
        ctx.strokeStyle = theme.guest;
        ctx.lineWidth = 1;
        ctx.strokeRect(a + 1.5, top + 0.5, b - a - 2, h - 1);
      }
      // The gain envelope (S-102): a line on the editor's dB scale.
      if (run.gainPoints.length > 0 && b - a >= 4) {
        const line = envelopeLine(run.gainPoints, run.startBeat, run.endBeat);
        ctx.strokeStyle = theme.gainLine;
        ctx.lineWidth = 1.25;
        ctx.beginPath();
        line.forEach((p, i) => (i === 0 ? ctx.moveTo(beatToX(p.beat, ppb), dbToY(p.db, top, h)) : ctx.lineTo(beatToX(p.beat, ppb), dbToY(p.db, top, h))));
        ctx.stroke();
      }
    }
    // Each clip (S-381): its waveform at its own level, its own fades and their handles, its gain.
    for (const clip of model.clips.get(row.track.id) ?? []) {
      const a = beatToX(clip.startBeat, ppb);
      const b = beatToX(clip.endBeat, ppb);
      if (b < x0 || a > x1) continue;
      // A fade handle being dragged previews on its clip: curve, waveform and handle.
      const edit = preview?.fade && sameRun(preview.fade.run, clip) ? preview.fade : null;
      const env = runEnvelope(clip, edit);
      const stem = input.peaks?.[clip.trackId];
      if (stem) {
        const mid = top + h / 2;
        const half = (h / 2 - 1) * (input.waveScale === 'linear' ? 1 : displayGain(stem));
        let any = false;
        ctx.fillStyle = theme.laneWave;
        ctx.beginPath();
        forEachWaveColumn(clip, env, stem, ppb, Math.max(x0, a), Math.min(x1, b), (x, min, max) => {
          const y0 = mid - (max > 1 ? 1 : max < -1 ? -1 : max) * half;
          const y1 = mid - (min > 1 ? 1 : min < -1 ? -1 : min) * half;
          ctx.rect(x, y0, 1, y1 - y0 > 1 ? y1 - y0 : 1);
          any = true;
        });
        if (any) ctx.fill();
      }
      drawFade(ctx, env, 'in', ppb, top, h, theme);
      drawFade(ctx, env, 'out', ppb, top, h, theme);
      if (input.fadeHandles) {
        for (const edge of ['in', 'out'] as const) {
          const box = fadeHandleRect(clip, env, edge, ppb, top);
          if (!box) continue;
          ctx.fillStyle = theme.background;
          ctx.fillRect(box.x - 1, box.y - 1, box.size + 2, box.size + 2);
          ctx.fillStyle = edit?.edge === edge ? theme.accent : theme.fadeHandle;
          ctx.fillRect(box.x, box.y, box.size, box.size);
        }
      }
      if (clip.gainDb !== 0 && b - a > 34) {
        ctx.fillStyle = theme.textStrong;
        ctx.font = `9px ${theme.monoFontFamily}`;
        ctx.fillText(`${clip.gainDb > 0 ? '+' : ''}${clip.gainDb}dB`, a + 4, top + h - 3);
      }
    }
    // Clip boundaries (S-117): each clip its own block — a gap where one starts inside a run.
    for (const beat of model.clipStarts.get(row.track.id) ?? []) {
      const x = beatToX(beat, ppb);
      if (x < x0 - 2 || x > x1 + 2) continue;
      ctx.fillStyle = theme.background;
      ctx.fillRect(x - 1, top - 1, 2, h + 2);
      ctx.fillStyle = theme.clipEdge;
      ctx.fillRect(x - 3, top, 2, 3);
      ctx.fillRect(x + 1, top, 2, 3);
      ctx.fillRect(x - 3, top + h - 3, 2, 3);
      ctx.fillRect(x + 1, top + h - 3, 2, 3);
    }
    drawTreatments(ctx, input, row.track.id, top, h, x0, x1, selectedTreatment ?? null);
    if (input.dimmed?.has(row.track.id)) {
      // Not heard: the whole row reads dimmer (runs, waveforms, treatments alike).
      ctx.fillStyle = theme.background;
      ctx.globalAlpha = 0.6;
      ctx.fillRect(x0, row.top, vp.width, row.height - 1);
      ctx.globalAlpha = 1;
    }
  }

  // Phase jumps: a home run re-anchoring at an instance downbeat.
  ctx.fillStyle = theme.phaseJump;
  for (const jump of model.phaseJumps) {
    const row = layout.byTrack.get(jump.trackId);
    if (!row) continue;
    const x = beatToX(jump.beat, ppb);
    if (x < x0 - 6 || x > x1 + 6) continue;
    ctx.beginPath();
    ctx.moveTo(x - 4, row.top);
    ctx.lineTo(x + 4, row.top);
    ctx.lineTo(x, row.top + 6);
    ctx.closePath();
    ctx.fill();
  }

  // Region selection: a shade per lane span, outlined.
  for (const span of input.region?.spans ?? []) {
    const row = layout.byTrack.get(span.trackId);
    const extent = spanBeats(model, span);
    if (!row || !extent) continue;
    const x = beatToX(extent[0], ppb);
    const w = beatToX(extent[1], ppb) - x;
    if (x + w < x0 || x > x1) continue;
    ctx.fillStyle = theme.selection;
    ctx.fillRect(x, row.top, w, row.height);
    ctx.strokeStyle = theme.accent;
    ctx.lineWidth = 1;
    ctx.strokeRect(x + 0.5, row.top + 0.5, w - 1, row.height - 1);
  }
  if (input.caret) {
    const row = layout.byTrack.get(input.caret.trackId);
    const at = beatStart(model, { bar: input.caret.bar, beat: input.caret.beat ?? 1 });
    if (row && at !== null) {
      ctx.fillStyle = theme.insertion;
      ctx.fillRect(beatToX(at, ppb) - 1, row.top, 2, row.height);
    }
  }

  // Drag previews.
  if (preview?.paint) {
    const { trackId, from, to, value } = preview.paint;
    const row = layout.byTrack.get(trackId);
    if (row) {
      const [a, b] = from.instanceIndex < to.instanceIndex || (from.instanceIndex === to.instanceIndex && from.bar <= to.bar) ? [from, to] : [to, from];
      const ia = model.instances[a.instanceIndex];
      const ib = model.instances[b.instanceIndex];
      const start = ia.startBeat + (a.bar - 1) * ia.qpb;
      const end = ib.startBeat + b.bar * ib.qpb;
      ctx.fillStyle = value ? theme.paintOn : theme.paintOff;
      ctx.fillRect(beatToX(start, ppb), row.top + 1, beatToX(end - start, ppb), row.height - 2);
    }
  }
  if (preview?.treatment) {
    const { trackId, startBeat, endBeat } = preview.treatment;
    const row = layout.byTrack.get(trackId);
    if (row) {
      ctx.fillStyle = theme.paintOn;
      ctx.fillRect(beatToX(startBeat, ppb), row.top + 1, Math.max(3, beatToX(endBeat - startBeat, ppb)), row.height - 2);
    }
  }
  if (preview?.clipEdge) {
    // The beats the clip gains (shaded on), the ones it loses (shaded off), and the edge where it lands.
    const ce = preview.clipEdge;
    const row = layout.byTrack.get(ce.trackId);
    if (row && !Array.isArray(ce.clip) && 'fromBar' in ce) {
      // Whole bars (the older shape): a shade per bar gained or lost.
      const { edge, clip, fromBar, toBar } = ce;
      for (let bar = Math.min(fromBar, clip.fromBar); bar <= Math.max(toBar, clip.toBar); bar++) {
        const kept = bar >= fromBar && bar <= toBar;
        if (kept === (bar >= clip.fromBar && bar <= clip.toBar)) continue;
        const span = barBeats(model, bar);
        if (!span) continue;
        ctx.fillStyle = kept ? theme.paintOn : theme.paintOff;
        ctx.fillRect(beatToX(span.startBeat, ppb), row.top + 1, beatToX(span.endBeat - span.startBeat, ppb), row.height - 2);
      }
      const at = barBeats(model, edge === 'start' ? fromBar : toBar);
      if (at) {
        ctx.fillStyle = theme.insertion;
        ctx.fillRect(beatToX(edge === 'start' ? at.startBeat : at.endBeat, ppb) - 1, row.top, 2, row.height);
      }
    } else if (row && Array.isArray(ce.clip) && 'to' in ce) {
      // By the beat (S-373): the stretch gained (shaded on) or lost (shaded off), and the line where the edge lands.
      const { edge, clip, to } = ce;
      const shade = (a: number, b: number, on: boolean): void => {
        if (b - a <= 1e-9) return;
        ctx.fillStyle = on ? theme.paintOn : theme.paintOff;
        ctx.fillRect(beatToX(a, ppb), row.top + 1, beatToX(b - a, ppb), row.height - 2);
      };
      if (edge === 'start') {
        shade(to[0], clip[0], true);
        shade(clip[0], to[0], false);
      } else {
        shade(clip[1], to[1], true);
        shade(to[1], clip[1], false);
      }
      ctx.fillStyle = theme.insertion;
      ctx.fillRect(beatToX(edge === 'start' ? to[0] : to[1], ppb) - 1, row.top, 2, row.height);
    }
  }
  if (preview?.resize) {
    const inst = model.instances[preview.resize.instanceIndex];
    if (inst) {
      const x = beatToX(inst.startBeat + preview.resize.lengthBars * inst.qpb, ppb);
      ctx.fillStyle = theme.insertion;
      ctx.fillRect(x - 1, vp.y, 2, contentBottom - vp.y);
    }
  }
  // The loop's edges, over the runs, so the range reads on busy lanes too.
  if (loop) {
    const edge = wholeLoop ? LOOP_WHOLE_EDGE_ALPHA : LOOP_EDGE_ALPHA;
    ctx.globalAlpha = loop.enabled ? edge : edge * LOOP_OFF_ALPHA;
    ctx.fillStyle = theme.loopMarker;
    for (const beat of [loop.startBeat, loop.endBeat]) {
      const x = beatToX(beat, ppb);
      if (x >= x0 - 1 && x <= x1 + 1) ctx.fillRect(x, vp.y, 1, contentBottom - vp.y);
    }
    ctx.globalAlpha = 1;
  }
  ctx.restore();
}

function sameRun(a: LaneRun, b: LaneRun): boolean {
  return a.trackId === b.trackId && a.instanceIndex === b.instanceIndex && a.startBeat === b.startBeat;
}

/**
 * Placed treatments on one lane row, in its lower half (the upper half keeps
 * the fade handles): a replacing treatment as a band over the bars it
 * replaces, a riser as a ramp into its bar's end, anything else added on top
 * as a tag on its bar — each with its short glyph when there is room.
 */
function drawTreatments(
  ctx: CanvasRenderingContext2D,
  input: LaneDrawInput,
  trackId: TrackId,
  top: number,
  h: number,
  x0: number,
  x1: number,
  selected: TreatmentRef | null
): void {
  const { model, pxPerBeat: ppb, theme } = input;
  const band = Math.max(6, Math.round(h * 0.5));
  const y = top + h - band;
  for (const t of model.treatments.get(trackId) ?? []) {
    const a = beatToX(t.startBeat, ppb);
    const b = beatToX(t.endBeat, ppb);
    if (b < x0 || a > x1) continue;
    const colour = t.mode === 'replace' ? theme.treatment : theme.treatmentAdd;
    // On a resting take (S-319): kept and editable, but silent there — drawn faint.
    const dim = t.resting ? RESTING_ALPHA * 2 : 1;
    ctx.fillStyle = colour;
    if (t.spec.anchor === 'end') {
      ctx.globalAlpha = 0.8 * dim;
      ctx.beginPath();
      ctx.moveTo(a, top + h);
      ctx.lineTo(b, y);
      ctx.lineTo(b, top + h);
      ctx.closePath();
      ctx.fill();
    } else {
      const width = t.mode === 'replace' ? b - a - 2 : Math.min(b - a - 2, 22);
      ctx.globalAlpha = (t.mode === 'replace' ? 0.85 : 0.95) * dim;
      ctx.fillRect(a + 1, y, Math.max(3, width), band);
      if (width >= 14) {
        ctx.globalAlpha = 1;
        ctx.fillStyle = theme.background;
        ctx.font = `bold 9px ${theme.monoFontFamily}`;
        ctx.fillText(t.spec.short, a + 3, top + h - 2);
      }
    }
    ctx.globalAlpha = 1;
    if (selected && selected.trackId === trackId && selected.instanceId === t.instanceId && selected.treatmentId === t.treatment.id) {
      ctx.strokeStyle = theme.accent;
      ctx.lineWidth = 1.5;
      ctx.strokeRect(a + 0.75, y - 0.75, Math.max(3, b - a - 1.5), band + 0.5);
    }
  }
}

/** Paint the ruler (bar numbers; instance downbeats emphasised) for the visible x range. */
export function drawRuler(
  ctx: CanvasRenderingContext2D,
  model: TimelineModel,
  pxPerBeat: number,
  theme: ArrangerTheme,
  viewport: { x: number; width: number; height: number },
  /** The instance being looped (legacy loop-this-instance): its span is tinted. */
  loopInstanceId?: InstanceId | null,
  /** The loop range (S-177): a band between the markers, faint while it's off. */
  loop?: ArrangerLoop | null
): void {
  const x0 = viewport.x;
  const x1 = viewport.x + viewport.width;
  ctx.save();
  ctx.translate(-x0, 0);
  ctx.fillStyle = theme.surface;
  ctx.fillRect(x0, 0, viewport.width, viewport.height);
  const looped = loopInstanceId ? model.byId.get(loopInstanceId) : undefined;
  if (looped) {
    ctx.fillStyle = theme.loopRegion;
    ctx.fillRect(beatToX(looped.startBeat, pxPerBeat), 0, beatToX(looped.lengthBeats, pxPerBeat), viewport.height);
  }
  // The band between the markers; none for the whole-arrangement default (S-191).
  if (loop && loop.endBeat > loop.startBeat && !coversWholeArrangement(loop, model.totalBeats)) {
    ctx.globalAlpha = loop.enabled ? 1 : LOOP_OFF_ALPHA;
    ctx.fillStyle = theme.loopRegion;
    ctx.fillRect(beatToX(loop.startBeat, pxPerBeat), 0, beatToX(loop.endBeat - loop.startBeat, pxPerBeat), viewport.height);
    ctx.globalAlpha = 1;
  }
  ctx.font = `9px ${theme.monoFontFamily}`;
  // The pickup bars (S-385): song bars 1 − n … 0, before bar 1 — a band, numbered fainter.
  const pickup = model.pickup;
  if (pickup && pickup.beats > 0) {
    const barPx = beatToX(pickup.qpb, pxPerBeat);
    ctx.fillStyle = theme.surfaceRaised;
    ctx.fillRect(0, 0, beatToX(pickup.beats, pxPerBeat), viewport.height);
    const every = barPx >= 28 ? 1 : barPx >= 12 ? 2 : barPx >= 6 ? 4 : 8;
    for (let k = 0; k < pickup.bars; k++) {
      const x = k * barPx;
      const bar = k + 1 - pickup.bars;
      if (x < x0 - 40 || x > x1 || (k > 0 && bar % every !== 0)) continue;
      ctx.fillStyle = theme.boundary;
      ctx.fillRect(x, viewport.height / 2, 1, viewport.height / 2);
      ctx.fillStyle = theme.textMuted;
      ctx.fillText(String(bar), x + 3, viewport.height - 5);
    }
  }
  for (const inst of visibleInstances(model, pxPerBeat, x0, x1)) {
    const barPx = beatToX(inst.qpb, pxPerBeat);
    const every = barPx >= 28 ? 1 : barPx >= 12 ? 2 : barPx >= 6 ? 4 : 8;
    for (let bar = 0; bar < inst.lengthBars; bar++) {
      const x = beatToX(inst.startBeat, pxPerBeat) + bar * barPx;
      if (x < x0 - 40 || x > x1) continue;
      const absolute = inst.startBar + bar;
      const downbeat = bar === 0;
      if (!downbeat && (absolute - 1) % every !== 0) continue;
      ctx.fillStyle = downbeat ? theme.textStrong : theme.boundary;
      ctx.fillRect(x, downbeat ? 0 : viewport.height / 2, 1, downbeat ? viewport.height : viewport.height / 2);
      ctx.fillStyle = downbeat ? theme.textStrong : theme.textMuted;
      ctx.fillText(String(absolute), x + 3, viewport.height - 5);
    }
  }
  ctx.restore();
}

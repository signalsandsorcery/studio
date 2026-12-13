/**
 * The wave edit view (S-102, D-050; S-381: one CLIP): one clip, zoomed to fill a drawer
 * under the timeline — its waveform in detail (the `peaks` prop, the finer
 * levels), its fades with their shapes, and the lane's gain envelope as a
 * line with points. It stays on the bar grid: points snap to 1/16 beat
 * (Alt = free), fades too.
 *
 * Every gesture is ONE op with a clear label — add, move or delete a point
 * (set_layer_gain_envelope with the whole new list), drag a fade handle or
 * pick a shape (the clip's own: clipEditOps → set_clip_fade, S-381), Reset
 * (both, one batch) — so undo / redo
 * are the host's op log. The envelope is the VARIANT's (linked copies share
 * it; it applies wherever the lane plays there), so points are variant-local
 * beats; the drawer shows the stretch of the run you opened.
 */
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';

import { clipEditOps, FADE_CURVES, type ArrangementDoc, type FadeCurve, type GainPoint, type InstanceId, type Op, type TrackId } from '@signalsandsorcery/arranger-contract';

import type { ArrangerTheme, PositionStore } from '../theme';
import { clipAt } from './gestures';
import type { LaneRun, TimelineModel } from './model';
import {
  dbToY,
  envelopeLine,
  ENVELOPE_DB_BOTTOM,
  ENVELOPE_DB_TOP,
  displayGain,
  fadeCurve,
  forEachWaveColumn,
  formatFadeLength,
  runEnvelope,
  yToDb,
  type LanePeaks,
  type WaveScale,
} from './waveform';

/** Which run the drawer edits: its instance, lane, and where it starts (absolute beats). */
export interface WaveEditTarget {
  instanceId: InstanceId;
  trackId: TrackId;
  startBeat: number;
}

const HEIGHT = 150;
const PAD_X = 14;
const PAD_Y = 10;
const HANDLE = 9;
const POINT_R = 4.5;
const GRID = 1 / 16;
const CURVE_LABELS: Record<FadeCurve, string> = { equalPower: 'Equal power', linear: 'Linear', exponential: 'Exponential', sCurve: 'S-curve' };

type Drag =
  | { kind: 'fade'; edge: 'in' | 'out'; beats: number; free: boolean }
  | { kind: 'point'; index: number; beat: number; db: number; moved: boolean; x: number; y: number };

export function WaveEditor(props: {
  doc: ArrangementDoc;
  model: TimelineModel;
  target: WaveEditTarget;
  theme: ArrangerTheme;
  peaks?: LanePeaks | null;
  /** The timeline's display scale: where the drawer's "Normalise view" starts (S-116). */
  waveScale?: WaveScale;
  canFade: boolean;
  canGain: boolean;
  emit: (ops: Op[], label: string) => void;
  onClose: () => void;
  playheadBeat?: number | null;
  playheadStore?: PositionStore;
  className?: string;
}): JSX.Element | null {
  const { doc, model, target, theme, canFade, canGain, emit } = props;
  const inst = model.byId.get(target.instanceId);
  const run: LaneRun | undefined = inst
    ? (model.clips.get(target.trackId) ?? []).find((r) => r.instanceIndex === inst.index && r.startBeat <= target.startBeat + 1e-9 && target.startBeat < r.endBeat)
    : undefined;
  const lane = inst ? doc.variants[inst.variantId]?.layers[target.trackId] : undefined;
  const points: GainPoint[] = lane?.gainEnvelope ?? [];
  const name = model.trackById.get(target.trackId)?.name ?? target.trackId;

  const rootRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const playheadRef = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(800);
  const [selected, setSelected] = useState<number | null>(null); // a point's variant-local beat
  const [drag, setDrag] = useState<Drag | null>(null);
  const [readout, setReadout] = useState('');
  // Normalise view (S-116): the drawn waveform to the stem's own peak — visual only.
  const [normalize, setNormalize] = useState(props.waveScale !== 'linear');

  // Gone (deleted, undone away): close.
  const gone = !inst || !run;
  useEffect(() => {
    if (gone) props.onClose();
  }, [gone]); // eslint-disable-line react-hooks/exhaustive-deps
  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const measure = (): void => setWidth(Math.max(240, el.clientWidth || 800));
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  useEffect(() => rootRef.current?.focus({ preventScroll: true }), []);

  // Geometry: the run fills the canvas; beats ↔ x, dB ↔ y.
  const startBeat = run?.startBeat ?? 0;
  const endBeat = run?.endBeat ?? 1;
  const ppb = (width - 2 * PAD_X) / Math.max(1e-6, endBeat - startBeat);
  const x = (beat: number): number => PAD_X + (beat - startBeat) * ppb;
  const toBeat = (px: number): number => startBeat + (px - PAD_X) / ppb;
  const boxH = HEIGHT - 2 * PAD_Y;
  const origin = inst?.startBeat ?? 0; // variant-local beat 0
  const env = run ? runEnvelope(run, drag?.kind === 'fade' ? { edge: drag.edge, beats: drag.beats } : null) : null;
  // Points as drawn: the one being dragged in its new place.
  const shown: GainPoint[] = points.map((p, i) => (drag?.kind === 'point' && drag.index === i ? { beat: drag.beat, db: drag.db } : p));

  // --- painting ---
  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !run || !env) return;
    const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
    canvas.width = Math.floor(width * dpr);
    canvas.height = Math.floor(HEIGHT * dpr);
    canvas.style.width = `${width}px`;
    canvas.style.height = `${HEIGHT}px`;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = theme.background;
    ctx.fillRect(0, 0, width, HEIGHT);
    ctx.fillStyle = run.guest ? theme.guest : theme.on;
    ctx.globalAlpha = run.guest ? 0.55 : 0.9; // as the lanes draw it: the waveform reads on it the same way
    ctx.fillRect(PAD_X, PAD_Y, width - 2 * PAD_X, boxH);
    ctx.globalAlpha = 1;
    // Bars and beats.
    const qpb = inst!.qpb;
    for (let b = Math.ceil(startBeat); b <= endBeat; b++) {
      const bar = (b - inst!.startBeat) % qpb === 0;
      ctx.fillStyle = bar ? theme.boundary : theme.barLine;
      ctx.fillRect(Math.round(x(b)), PAD_Y, 1, boxH);
    }
    // The waveform, through the whole envelope.
    const stem = props.peaks?.[run.trackId];
    if (stem) {
      const mid = PAD_Y + boxH / 2;
      const half = (boxH / 2 - 1) * (normalize ? displayGain(stem) : 1);
      ctx.fillStyle = theme.laneWave;
      ctx.beginPath();
      const envShown = { ...env, gainPoints: shown.map((p) => ({ beat: origin + p.beat, db: p.db })) };
      forEachWaveColumn(run, envShown, stem, ppb, startBeat * ppb, endBeat * ppb, (col, min, max) => {
        const px = PAD_X + col - startBeat * ppb;
        const y0 = mid - Math.max(-1, Math.min(1, max)) * half;
        const y1 = mid - Math.max(-1, Math.min(1, min)) * half;
        ctx.rect(px, y0, 1, Math.max(1, y1 - y0));
      });
      ctx.fill();
    }
    // 0 dB guide.
    ctx.fillStyle = theme.gridLine;
    ctx.fillRect(PAD_X, Math.round(dbToY(0, PAD_Y, boxH)), width - 2 * PAD_X, 1);
    // Fades: the curve (full height), the part taken away shaded.
    for (const edge of ['in', 'out'] as const) {
      const curve = fadeCurve(env, edge);
      if (!curve) continue;
      const y = (g: number): number => PAD_Y + boxH * (1 - g);
      ctx.fillStyle = theme.background;
      ctx.globalAlpha = 0.5;
      ctx.beginPath();
      ctx.moveTo(x(curve[0].beat), PAD_Y);
      for (const p of curve) ctx.lineTo(x(p.beat), y(p.gain));
      ctx.lineTo(x(curve[curve.length - 1].beat), PAD_Y);
      ctx.closePath();
      ctx.fill();
      ctx.globalAlpha = 1;
      ctx.strokeStyle = theme.fadeCurve;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      curve.forEach((p, i) => (i === 0 ? ctx.moveTo(x(p.beat), y(p.gain)) : ctx.lineTo(x(p.beat), y(p.gain))));
      ctx.stroke();
    }
    // Fade handles.
    if (canFade) {
      for (const edge of ['in', 'out'] as const) {
        const box = handleBox(edge);
        if (!box) continue;
        ctx.fillStyle = theme.background;
        ctx.fillRect(box.x - 1, box.y - 1, HANDLE + 2, HANDLE + 2);
        ctx.fillStyle = drag?.kind === 'fade' && drag.edge === edge ? theme.accent : theme.fadeHandle;
        ctx.fillRect(box.x, box.y, HANDLE, HANDLE);
      }
    }
    // The gain envelope: its line across the run, and its points.
    const line = envelopeLine(
      shown.map((p) => ({ beat: origin + p.beat, db: p.db })),
      startBeat,
      endBeat
    );
    if (line.length > 0) {
      ctx.strokeStyle = theme.gainLine;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      line.forEach((p, i) => (i === 0 ? ctx.moveTo(x(p.beat), dbToY(p.db, PAD_Y, boxH)) : ctx.lineTo(x(p.beat), dbToY(p.db, PAD_Y, boxH))));
      ctx.stroke();
    }
    shown.forEach((p) => {
      const at = origin + p.beat;
      if (at < startBeat - 1e-9 || at > endBeat + 1e-9) return;
      ctx.beginPath();
      ctx.arc(x(at), dbToY(p.db, PAD_Y, boxH), POINT_R, 0, Math.PI * 2);
      ctx.fillStyle = selected !== null && Math.abs(p.beat - selected) < 1e-9 ? theme.accent : theme.gainLine;
      ctx.fill();
      ctx.strokeStyle = theme.background;
      ctx.lineWidth = 1;
      ctx.stroke();
    });
  });

  // --- the playhead (per frame, no render) ---
  useEffect(() => {
    const place = (beat: number | null | undefined): void => {
      const el = playheadRef.current;
      if (!el) return;
      if (beat == null || beat < startBeat || beat > endBeat) {
        el.style.display = 'none';
        return;
      }
      el.style.display = 'block';
      el.style.transform = `translateX(${x(beat)}px)`;
    };
    place(props.playheadStore ? props.playheadStore.get() : props.playheadBeat);
    return props.playheadStore?.subscribe(place);
  });

  if (!inst || !run || !env) return null;

  function handleBox(edge: 'in' | 'out'): { x: number; y: number } | null {
    if (!run || !env || (edge === 'in' ? run.continuesIn : run.continuesOut)) return null;
    const at = edge === 'in' ? x(startBeat + env.fadeInBeats) : x(endBeat - env.fadeOutBeats);
    return { x: Math.max(PAD_X, Math.min(width - PAD_X - HANDLE, at - HANDLE / 2)), y: PAD_Y };
  }
  const local = (event: { clientX: number; clientY: number }): { px: number; py: number } => {
    const rect = canvasRef.current!.getBoundingClientRect();
    return { px: event.clientX - rect.left, py: event.clientY - rect.top };
  };
  const snapBeat = (beat: number, free: boolean): number => (free ? Number(beat.toFixed(3)) : Math.round(beat / GRID) * GRID);
  /** This clip's own settings (S-381): the contract's clip edit, only this clip. */
  const clipEdit = (change: { fadeIn?: { beats?: number | null; curve?: FadeCurve | null }; fadeOut?: { beats?: number | null; curve?: FadeCurve | null } }): Op[] => {
    const at = clipAt(model, run);
    return at ? clipEditOps(doc, model.catalog, [{ ...at, ...change }]).ops : [];
  };
  const dbAt = (py: number): number => Math.round(Math.max(-24, Math.min(24, yToDb(py, PAD_Y, boxH))) * 10) / 10;
  const barBeat = (local: number): string => {
    const qpb = inst.qpb;
    const bar = Math.floor(local / qpb + 1e-9) + 1;
    const beat = Number((local - (bar - 1) * qpb + 1).toFixed(3));
    return `bar ${bar} beat ${beat}`;
  };
  const describe = (p: GainPoint): string => `${p.db > 0 ? '+' : ''}${p.db.toFixed(1)} dB at ${barBeat(p.beat)}`;
  const writePoints = (next: GainPoint[]): void => {
    const sorted = [...next].sort((a, b) => a.beat - b.beat);
    emit(
      [{ op: 'set_layer_gain_envelope', variantId: inst.variantId, trackId: target.trackId, points: sorted.length > 0 ? sorted : null }],
      `Gain envelope ${name}: ${sorted.length} point${sorted.length === 1 ? '' : 's'}`
    );
  };
  const pointAt = (px: number, py: number): number => {
    for (let i = shown.length - 1; i >= 0; i--) {
      const p = shown[i];
      if (Math.hypot(x(origin + p.beat) - px, dbToY(p.db, PAD_Y, boxH) - py) <= POINT_R + 3) return i;
    }
    return -1;
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLCanvasElement>): void => {
    if (event.button !== 0) return;
    const { px, py } = local(event);
    if (canFade) {
      for (const edge of ['in', 'out'] as const) {
        const box = handleBox(edge);
        if (box && px >= box.x - 3 && px <= box.x + HANDLE + 3 && py <= box.y + HANDLE + 3) {
          event.preventDefault();
          (event.target as Element).setPointerCapture?.(event.pointerId);
          setDrag({ kind: 'fade', edge, beats: edge === 'in' ? env.fadeInBeats : env.fadeOutBeats, free: false });
          return;
        }
      }
    }
    if (!canGain) return;
    const hit = pointAt(px, py);
    if (hit >= 0) {
      event.preventDefault();
      (event.target as Element).setPointerCapture?.(event.pointerId);
      setSelected(points[hit].beat);
      setReadout(describe(points[hit]));
      setDrag({ kind: 'point', index: hit, beat: points[hit].beat, db: points[hit].db, moved: false, x: event.clientX, y: event.clientY });
      return;
    }
    // Click on empty: a new point here (one op).
    const beat = Math.max(0, snapBeat(toBeat(px), event.altKey) - origin);
    if (points.some((p) => Math.abs(p.beat - beat) < 1e-9)) return;
    const added = { beat: Number(beat.toFixed(6)), db: dbAt(py) };
    setSelected(added.beat);
    setReadout(describe(added));
    writePoints([...points, added]);
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLCanvasElement>): void => {
    const { px, py } = local(event);
    if (!drag) {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const overHandle = canFade && (['in', 'out'] as const).some((edge) => {
        const box = handleBox(edge);
        return box && px >= box.x - 3 && px <= box.x + HANDLE + 3 && py <= box.y + HANDLE + 3;
      });
      const overPoint = canGain && pointAt(px, py) >= 0;
      canvas.style.cursor = overHandle ? 'ew-resize' : overPoint ? 'grab' : canGain ? 'crosshair' : 'default';
      if (overPoint) setReadout(describe(points[pointAt(px, py)]));
      return;
    }
    if (drag.kind === 'fade') {
      const length = endBeat - startBeat;
      const raw = drag.edge === 'in' ? toBeat(px) - startBeat : endBeat - toBeat(px);
      const beats = Math.max(0, Math.min(length, snapBeat(raw, event.altKey)));
      setDrag({ ...drag, beats, free: event.altKey });
      setReadout(`Fade ${drag.edge}: ${beats > 0 ? formatFadeLength(beats, inst.qpb) : 'none'}`);
      return;
    }
    if (!drag.moved && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 3) return;
    // Between its neighbours (strictly), on the grid unless Alt.
    const prev = drag.index > 0 ? points[drag.index - 1].beat : -Infinity;
    const next = drag.index < points.length - 1 ? points[drag.index + 1].beat : Infinity;
    let beat = Math.max(0, snapBeat(toBeat(px), event.altKey) - origin);
    const eps = event.altKey ? 0.001 : GRID;
    beat = Math.max(prev + eps, Math.min(next - eps, beat));
    const moved = { ...drag, beat: Number(beat.toFixed(6)), db: dbAt(py), moved: true };
    setDrag(moved);
    setReadout(describe(moved));
  };

  const onPointerUp = (): void => {
    const d = drag;
    setDrag(null);
    if (!d) return;
    if (d.kind === 'fade') {
      emit(
        clipEdit({ [d.edge === 'in' ? 'fadeIn' : 'fadeOut']: { beats: d.beats > 0 ? (d.free ? Number(d.beats.toFixed(3)) : Math.round(d.beats / GRID) * GRID) : null } }),
        d.beats > 0 ? `Fade ${d.edge} ${name}: ${formatFadeLength(d.beats, inst.qpb)}` : `Remove fade ${d.edge} ${name}`
      );
      return;
    }
    if (!d.moved) return;
    const next = points.map((p, i) => (i === d.index ? { beat: d.beat, db: d.db } : p));
    setSelected(d.beat);
    writePoints(next);
  };

  const onKeyDown = (event: ReactKeyboardEvent): void => {
    if (event.target instanceof HTMLSelectElement) return;
    if ((event.key === 'Delete' || event.key === 'Backspace') && selected !== null && canGain) {
      event.preventDefault();
      event.stopPropagation(); // not the timeline's Delete
      const next = points.filter((p) => Math.abs(p.beat - selected) > 1e-9);
      if (next.length === points.length) return;
      setSelected(null);
      setReadout('');
      writePoints(next);
      return;
    }
    if (event.key === 'Escape') {
      event.stopPropagation();
      if (selected !== null) setSelected(null);
      else props.onClose();
    }
  };

  const setShape = (edge: 'in' | 'out', value: FadeCurve): void => {
    emit(clipEdit({ [edge === 'in' ? 'fadeIn' : 'fadeOut']: { curve: value } }), `Fade ${edge} shape ${name}: ${CURVE_LABELS[value]}`);
  };
  const reset = (): void => {
    const ops: Op[] = [];
    if (points.length > 0 && canGain) ops.push({ op: 'set_layer_gain_envelope', variantId: inst.variantId, trackId: target.trackId, points: null });
    // The clip's own shapes back to equal-power (S-381): only this clip.
    if ((run.fadeInCurve !== 'equalPower' || run.fadeOutCurve !== 'equalPower') && canFade) {
      ops.push(...clipEdit({ ...(run.fadeInCurve !== 'equalPower' ? { fadeIn: { curve: null } } : {}), ...(run.fadeOutCurve !== 'equalPower' ? { fadeOut: { curve: null } } : {}) }));
    }
    setSelected(null);
    setReadout('');
    emit(ops, `Reset ${name} envelope`);
  };

  const control: CSSProperties = { font: 'inherit', fontSize: 11 };
  const shapeSelect = (edge: 'in' | 'out') => (
    <label style={{ display: 'inline-flex', gap: 4, alignItems: 'center', color: theme.textMuted }}>
      Fade {edge}
      <select
        aria-label={`Fade ${edge} shape`}
        value={((edge === 'in' ? run.fadeInCurve : run.fadeOutCurve) ?? 'equalPower') as FadeCurve}
        disabled={!canFade || (edge === 'in' ? run.continuesIn : run.continuesOut)}
        onChange={(event) => setShape(edge, event.target.value as FadeCurve)}
        style={control}
      >
        {FADE_CURVES.map((c) => (
          <option key={c} value={c}>
            {CURVE_LABELS[c]}
          </option>
        ))}
      </select>
    </label>
  );
  const bars = `bars ${run.enterBar}–${run.endBar}`;

  return (
    <div
      ref={rootRef}
      className={props.className}
      data-sas-part="wave-editor"
      role="dialog"
      aria-label={`Edit ${name} in ${inst.label}`}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      style={{ flex: 'none', borderTop: `1px solid ${theme.boundary}`, background: theme.surface, outline: 'none' }}
    >
      <div style={{ display: 'flex', gap: 12, alignItems: 'center', padding: '4px 10px', fontSize: 11, flexWrap: 'wrap' }}>
        <strong style={{ color: theme.textStrong }}>
          {name} · {inst.label} · {bars}
        </strong>
        {shapeSelect('in')}
        {shapeSelect('out')}
        <span style={{ color: theme.textMuted }}>
          {points.length} gain point{points.length === 1 ? '' : 's'}
          {canGain ? ' — click to add, drag to move, Delete removes' : ''}
        </span>
        <span data-sas-part="wave-readout" aria-live="polite" style={{ color: theme.gainLine, minWidth: 140 }}>
          {readout}
        </span>
        <span style={{ flex: 1 }} />
        <label style={{ display: 'inline-flex', gap: 4, alignItems: 'center', color: theme.textMuted }}>
          <input type="checkbox" checked={normalize} onChange={(event) => setNormalize(event.target.checked)} />
          Normalise view
        </label>
        <button type="button" onClick={reset} disabled={!(points.length > 0 && canGain) && !((lane?.fadeInCurve || lane?.fadeOutCurve) && canFade)} style={control}>
          Reset
        </button>
        <button type="button" aria-label="Close" onClick={props.onClose} style={control}>
          ×
        </button>
      </div>
      <div style={{ position: 'relative', height: HEIGHT }}>
        <canvas
          ref={canvasRef}
          data-sas-part="wave-canvas"
          data-wave-scale={normalize ? 'normalized' : 'linear'}
          aria-label={`${name} waveform, fades and gain envelope (${ENVELOPE_DB_TOP} to ${ENVELOPE_DB_BOTTOM} dB)`}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={() => setDrag(null)}
          style={{ display: 'block', touchAction: 'none' }}
        />
        <div ref={playheadRef} data-sas-part="wave-playhead" style={{ position: 'absolute', top: 0, left: 0, width: 1.5, height: '100%', background: theme.playhead, display: 'none', pointerEvents: 'none' }} />
      </div>
    </div>
  );
}

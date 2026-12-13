/**
 * The shared timeline geometry (J9): contract blocks → per-layer runs and
 * non-wrapping passes in quarter notes, plus fade envelopes. The desktop adds
 * stems, faders, pan, buses and seconds; the cloud renderer executes the same
 * reads. A port of sas-gateway compiler.py (`lane_segments`, `_fade_pieces`,
 * the blend and stutter-roll lowering, bar loops) and sas-app
 * planArrangementClips, pinned by the golden fixtures.
 *
 * Section lanes follow the pinned `source_offset_beats` rule:
 * - no offset, stem in the block's meter: the LEGACY block-anchored passes
 *   (pass p covers block bars [p·bars + 1, (p + 1)·bars]);
 * - an offset, or a cross-meter stem (StemRef.time_signature ≠ the block's
 *   meter): the phase at enter_bar's downbeat is the offset (default: the
 *   implicit (enter_bar − 1) × qpb) mod the stem's OWN loop length, and reads
 *   run on from there, wrapping wherever the loop ends.
 * Either way each fade is the span's own equal-power curve across its loop
 * passes, clamped only to the span (S-078: the legacy path used to clamp a
 * fade to its first / last pass — J13 — until the compiler dropped it, D-045).
 * Treatments and blends read the stem in the block's meter at the
 * block-anchored phase. With `carve: 'all'` every treatment that makes audio
 * also gets its render job (treatments.ts) in `treatments`.
 *
 * Frames: see `FrameConvention` ('j15' by default; 'compiler' for render
 * parity). Under 'j15' no read passes its stem (S-168): where the
 * grid-rounded end would take a run's last pass one frame past its loop's
 * end, a run that CONTINUES plays that frame from source 0 (a 1-frame
 * trailing pass the next run extends), and any other run ENDS with its loop —
 * endFrame one frame before the grid (`assignJ15Frames`). Run edges (J14): lane runs carry `entry` / `exit` / `continues`;
 * with `edges: 'exact'` (S-063c, edges.ts) every edge a sidecar can't
 * reproduce gets its own windowed render, listed in `edgeRenders`.
 */
import { loopRange, loopWindow } from '../loops';
import { jsRound, qnPerBar } from '../time';
import type { BlendBlock, ContractBlock, ContractTreatment, SectionBlock } from '../types';
import { applyExactEdges, phaseJumps } from './edges';
import { PHASE_EPS, wrapPhase } from './phase';
import { buildTreatmentJob, isTreatmentType, TREATMENT_SPECS, type TreatmentJobContext } from './treatments';
import { PICKUP_BLOCK_ID } from './types';
import type {
  ArrangementGeometry,
  EnvelopePoint,
  FrameConvention,
  GeometryBlock,
  GeometryOptions,
  GeometryPass,
  GeometryRun,
  GeometryStems,
  GeometryTempo,
  LayerGeometry,
  RenderedOnly,
  SceneId,
  TrackId,
  TreatmentJob,
} from './types';

/** Segments per fade curve (17 breakpoints) — compiler.py ENV_POINTS. */
export const ENV_POINTS = 16;
const STUTTER_SLOT_QN = 0.5;
const DECLICK_SECONDS = 0.005;
const SWEEP_TYPES = new Set(['hp_sweep', 'lp_sweep']);
/** Treatments that REPLACE their lane's plain audio — compiler.py _CARVING_TYPES. */
const CARVING_TYPES = new Set([
  'fill_roll8',
  'fill_roll16',
  'fill_accel',
  'stutter',
  'reverse_bar',
  'gap',
  'hp_sweep',
  'lp_sweep',
  'tape_stop',
  'loop',
]);

/** Python's round(x, 6) for the values envelopes produce. */
function round6(x: number): number {
  const v = Number(x.toFixed(6));
  return v === 0 ? 0 : v;
}

/** Python's round(x): halves go to the even neighbour. */
function roundHalfEven(x: number): number {
  const floor = Math.floor(x);
  const diff = x - floor;
  if (diff > 0.5) return floor + 1;
  if (diff < 0.5) return floor;
  return floor % 2 === 0 ? floor : floor + 1;
}

function mod(a: number, n: number): number {
  const r = a % n;
  return r < 0 ? r + n : r;
}

/**
 * A fade's gain at t ∈ [0, 1] — compiler.py `_fade_gain` (contract 0.6.0):
 * equalPower sin/cos(tπ/2) (the default, and what an unknown name plays),
 * linear, exponential t³, sCurve (1 ∓ cos tπ)/2.
 */
export function fadeShapeGain(t: number, shape: 'in' | 'out', kind: string = 'equalPower'): number {
  const rising = shape === 'in';
  if (kind === 'linear') return rising ? t : 1 - t;
  if (kind === 'exponential') return rising ? t ** 3 : (1 - t) ** 3;
  if (kind === 'sCurve') return rising ? (1 - Math.cos(t * Math.PI)) / 2 : (1 + Math.cos(t * Math.PI)) / 2;
  return rising ? Math.sin((t * Math.PI) / 2) : Math.cos((t * Math.PI) / 2);
}

/** The compiler's `_env`: 17 breakpoints of a fade from `start` to `end`, positions unrounded. */
function curve(start: number, end: number, shape: 'in' | 'out', kind: string = 'equalPower'): Array<{ at: number; gain: number }> {
  const points: Array<{ at: number; gain: number }> = [];
  for (let k = 0; k <= ENV_POINTS; k++) {
    const t = k / ENV_POINTS;
    points.push({ at: start + t * (end - start), gain: round6(fadeShapeGain(t, shape, kind)) });
  }
  return points;
}

/** The compiler's `_env` in beats (17 equal-power breakpoints). */
export function equalPowerFade(startBeat: number, endBeat: number, shape: 'in' | 'out'): EnvelopePoint[] {
  return curve(startBeat, endBeat, shape).map((p) => ({ beat: p.at, gain: p.gain }));
}

/** Any fade shape in beats (contract 0.6.0): 17 breakpoints, like `equalPowerFade`. */
export function fadeCurve(kind: string, startBeat: number, endBeat: number, shape: 'in' | 'out'): EnvelopePoint[] {
  return curve(startBeat, endBeat, shape, kind).map((p) => ({ beat: p.at, gain: p.gain }));
}

// ---------------------------------------------------------------------------
// The RUN envelope (contract 0.6.0, S-102/S-103): compiler.py `_run_envelope`,
// `_eval_env`, `_clip_env`, `_mul_env` — on one axis: block frames under the
// 'compiler' convention (rounded like the compiler), else block beats.
// ---------------------------------------------------------------------------

interface AxisPoint {
  at: number;
  gain: number;
}

/** compiler.py `_eval_env`: piecewise linear, the ends held; at repeated positions the later wins. */
function evalEnv(points: readonly AxisPoint[], at: number): number {
  if (points.length === 0) return 1;
  if (at <= points[0].at) return points[0].gain;
  let i = 0;
  while (i + 1 < points.length && points[i + 1].at <= at) i++;
  if (i + 1 >= points.length) return points[points.length - 1].gain;
  const a = points[i];
  const b = points[i + 1];
  if (b.at === a.at) return b.gain;
  return a.gain + ((b.gain - a.gain) * (at - a.at)) / (b.at - a.at);
}

/**
 * A lane run's product envelope: breakpoints at the run's start and end, its
 * fades' (each clamped to the run; fade-in points at or past the fade-out's
 * start dropped), its gain points, and k/16 of every CHANGING dB segment;
 * valued fade × 10^(dB/20), 6 dp. `round` places positions on the axis.
 */
function runEnvelope(
  start: number,
  end: number,
  fadeIn: number,
  fadeOut: number,
  inCurve: string,
  outCurve: string,
  gain: ReadonlyArray<AxisPoint>,
  round: (x: number) => number
): AxisPoint[] {
  const length = end - start;
  const place = (points: Array<{ at: number; gain: number }>): AxisPoint[] => points.map((p) => ({ at: round(p.at), gain: p.gain }));
  const inPts = fadeIn > 0 ? place(curve(start, start + Math.min(fadeIn, length), 'in', inCurve)) : [];
  const outPts = fadeOut > 0 ? place(curve(end - Math.min(fadeOut, length), end, 'out', outCurve)) : [];
  const fades = [...inPts.filter((p) => outPts.length === 0 || p.at < outPts[0].at), ...outPts];
  const at = new Set<number>([start, end, ...fades.map((p) => p.at), ...gain.map((p) => p.at)]);
  for (let i = 0; i + 1 < gain.length; i++) {
    const a = gain[i];
    const b = gain[i + 1];
    if (a.gain !== b.gain && b.at > a.at) for (let k = 0; k <= ENV_POINTS; k++) at.add(round(a.at + (k / ENV_POINTS) * (b.at - a.at)));
  }
  const level = (x: number): number => round6(evalEnv(fades, x) * 10 ** ((gain.length > 0 ? evalEnv(gain, x) : 0) / 20));
  return [...at]
    .filter((x) => x >= start && x <= end)
    .sort((a, b) => a - b)
    .map((x) => ({ at: x, gain: level(x) }));
}

/** compiler.py `_clip_env`: the slice over [start, end] — its value at both ends (6 dp), every breakpoint strictly between. */
function clipEnv(points: readonly AxisPoint[], start: number, end: number): AxisPoint[] {
  const out: AxisPoint[] = [{ at: start, gain: round6(evalEnv(points, start)) }];
  for (const p of points) if (p.at > start && p.at < end) out.push({ ...p });
  if (end > start) out.push({ at: end, gain: round6(evalEnv(points, end)) });
  return out;
}

/** compiler.py `_mul_env`: an input's own envelope (or none) × a lane slice, at the union of their breakpoints, 6 dp. */
function mulEnv(own: readonly AxisPoint[] | undefined, lane: readonly AxisPoint[]): AxisPoint[] {
  if (!own || own.length === 0) return lane.map((p) => ({ ...p }));
  const at = [...new Set([...own.map((p) => p.at), ...lane.map((p) => p.at)])].sort((a, b) => a - b);
  return at.map((x) => ({ at: x, gain: round6(evalEnv(own, x) * evalEnv(lane, x)) }));
}

/** The block bars a treatment covers (compiler.py `_treatment_bars`): a loop its range, a sweep params.bars, else its bar. */
function coveredBars(t: ContractTreatment, lengthBars: number): [number, number] | null {
  if (t.type === 'loop') {
    const range = loopRange(t, lengthBars);
    return range ? [range.startBar, range.endBar] : null;
  }
  const start = Math.trunc(t.bar);
  const count = SWEEP_TYPES.has(t.type) ? Math.max(1, Math.trunc(Number(t.params?.bars ?? 1))) : 1;
  return [start, start + count - 1];
}

/** A lane on the run model in one block: its bars and its envelope on the block's axis. */
interface LaneEnvelope {
  enterBar: number;
  audibleEnd: number;
  points: AxisPoint[];
}

interface StemLoop {
  bars: number;
  /** The stem's own meter; null = the block's (a bare contract without time_signature). */
  meter: string | null;
  trackId?: TrackId;
  sceneId?: SceneId;
  /** Which exact-edge renders the host can make for this layer (CatalogTrack.edgeRenders). */
  edgeRenders: boolean | 'exit-only';
}

function stemTable(stems: GeometryStems): Map<string, StemLoop> {
  const table = new Map<string, StemLoop>();
  if ('scenes' in stems) {
    const scenes = new Map(stems.scenes.map((scene) => [scene.id, scene]));
    for (const track of stems.tracks) {
      const home = scenes.get(track.homeSceneId);
      if (!home) continue;
      table.set(track.stemRef ?? track.id, {
        bars: home.loopBars,
        meter: home.meter,
        trackId: track.id,
        sceneId: home.id,
        edgeRenders: track.edgeRenders === false ? false : track.edgeRenders === 'exit-only' ? 'exit-only' : true,
      });
    }
  } else {
    for (const [ref, entry] of Object.entries(stems.stem_refs)) {
      table.set(ref, { bars: entry.bars, meter: entry.time_signature ?? null, sceneId: entry.scene_id as SceneId, edgeRenders: true });
    }
  }
  return table;
}

/** One contiguous read in block-local quarter notes (compiler.py `Segment`). */
interface Segment {
  startQn: number;
  srcQn: number;
  durQn: number;
}

/**
 * Port of compiler.py `lane_segments` (S-056). `insets` (S-373): the span
 * starts / ends that many quarter notes inside its first / last bar — a
 * lane edited at beat resolution. Any inset takes the continuous path.
 */
function laneSegments(
  spanEnter: number,
  spanEnd: number,
  enterBar: number,
  loopBars: number,
  qpb: number,
  offsetBeats: number | null,
  loopQpb: number,
  insets: { start: number; end: number } = { start: 0, end: 0 }
): Segment[] {
  const crossMeter = loopQpb !== qpb;
  if (offsetBeats === null && !crossMeter && insets.start === 0 && insets.end === 0) {
    const segments: Segment[] = [];
    const firstPass = Math.floor((spanEnter - 1) / loopBars);
    const lastPass = Math.floor((spanEnd - 1) / loopBars);
    for (let p = firstPass; p <= lastPass; p++) {
      const passStart = p * loopBars + 1;
      const segStart = Math.max(passStart, spanEnter);
      const segBars = Math.min((p + 1) * loopBars, spanEnd) - segStart + 1;
      segments.push({ startQn: (segStart - 1) * qpb, srcQn: (segStart - passStart) * qpb, durQn: segBars * qpb });
    }
    return segments;
  }
  const loopQn = loopBars * (crossMeter ? loopQpb : qpb);
  const offset = offsetBeats ?? (enterBar - 1) * qpb;
  if (!Number.isFinite(offset)) throw new RangeError('source_offset_beats must be finite');
  const start = (spanEnter - 1) * qpb + insets.start;
  const end = spanEnd * qpb - insets.end;
  const phase = wrapPhase(offset + (spanEnter - enterBar) * qpb + insets.start, loopQn);
  const firstWrap = start + (loopQn - phase);
  const segments: Segment[] = [];
  for (let k = 0; ; k++) {
    const t = k === 0 ? start : firstWrap + (k - 1) * loopQn;
    if (end - t <= PHASE_EPS) return segments;
    const src = k === 0 ? phase : 0;
    segments.push({ startQn: t, srcQn: src, durQn: Math.min(loopQn - src, end - t) });
  }
}

/** Maximal un-carved runs of [enterBar, endBar] — compiler.py `_spans`. */
function spans(enterBar: number, endBar: number, carved: number[]): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let cursor = enterBar;
  for (const bar of carved) {
    if (bar > cursor) out.push([cursor, bar - 1]);
    cursor = bar + 1;
  }
  if (cursor <= endBar) out.push([cursor, endBar]);
  return out;
}

/** stem_ref → block-local bars whose plain audio a treatment replaces. */
function carvedBars(block: SectionBlock, mode: 'loops' | 'all'): Map<string, Set<number>> {
  const carved = new Map<string, Set<number>>();
  for (const t of block.treatments ?? []) {
    let range: { startBar: number; endBar: number } | null;
    if (t.type === 'loop') {
      range = loopRange(t, Math.trunc(block.length_bars));
    } else if (mode === 'all' && CARVING_TYPES.has(t.type)) {
      const bars = SWEEP_TYPES.has(t.type) ? Math.max(1, Math.trunc(Number(t.params?.bars ?? 1))) : 1;
      range = { startBar: Math.trunc(t.bar), endBar: Math.trunc(t.bar) + bars - 1 };
    } else {
      continue;
    }
    if (!range) continue;
    const set = carved.get(t.stem_ref) ?? new Set<number>();
    for (let b = range.startBar; b <= range.endBar; b++) set.add(b);
    carved.set(t.stem_ref, set);
  }
  return carved;
}

/** Per-plan state shared by the block planners. */
interface Plan {
  table: Map<string, StemLoop>;
  carve: 'loops' | 'all';
  bpm: number;
  sampleRate: number | null;
  /** Frames per quarter note, or null without a sample rate. */
  fpq: number | null;
  convention: FrameConvention;
  /** 5 ms de-click in frames (compiler), or null. */
  ramp: number | null;
  emit(ref: string, run: GeometryRun): void;
  renderedOnly: RenderedOnly[];
  /** Treatment render jobs (carve 'all' only), in contract order. */
  jobs: TreatmentJob[];
  /** The run a lane run carries on from (J14 continuity), for chaining J15 frames. */
  chain: Map<GeometryRun, GeometryRun>;
}

interface BlockFrame {
  index: number;
  id: string;
  startBeat: number;
  /** Compiler-convention block start/length in frames (null otherwise). */
  compilerStart: number | null;
  compilerLength: number | null;
}

const useCompilerFrames = (plan: Plan, block: BlockFrame): boolean =>
  plan.convention === 'compiler' && plan.fpq !== null && block.compilerStart !== null;

function pass(plan: Plan, block: BlockFrame, localQn: number, durQn: number, srcQn: number): GeometryPass {
  const out: GeometryPass = { startBeat: block.startBeat + localQn, lengthBeats: durQn, sourceOffsetBeats: srcQn };
  if (useCompilerFrames(plan, block)) {
    out.startFrame = block.compilerStart! + jsRound(localQn * plan.fpq!);
    out.lengthFrames = jsRound(durQn * plan.fpq!);
  }
  return out;
}

/** Where a treatment job in this block lands (frames under the plan's convention). */
function jobContext(
  plan: Plan,
  block: BlockFrame,
  kind: 'section' | 'blend',
  lengthBars: number,
  qpb: number,
  stem: StemLoop
): TreatmentJobContext {
  const ctx: TreatmentJobContext = {
    blockId: block.id,
    blockIndex: block.index,
    blockKind: kind,
    blockStartBeat: block.startBeat,
    lengthBars,
    qpb,
    stemBars: stem.bars,
    bpm: plan.bpm,
  };
  if (stem.trackId !== undefined) ctx.trackId = stem.trackId;
  if (stem.sceneId !== undefined) ctx.sceneId = stem.sceneId;
  if (plan.fpq !== null && plan.sampleRate !== null) {
    const fpq = plan.fpq;
    const compiler = useCompilerFrames(plan, block);
    ctx.frames = {
      fpq,
      sampleRate: plan.sampleRate,
      frameAt: (qn) => (compiler ? block.compilerStart! + jsRound(qn * fpq) : jsRound((block.startBeat + qn) * fpq)),
      blockEndFrame: compiler
        ? block.compilerStart! + block.compilerLength!
        : jsRound((block.startBeat + lengthBars * qpb) * fpq),
    };
  }
  return ctx;
}

/** A treatment's render job, when the plan lists jobs (carve 'all') and it makes audio. */
function planJob(plan: Plan, t: ContractTreatment, ctx: () => TreatmentJobContext): boolean {
  if (plan.carve !== 'all' || !isTreatmentType(t.type) || t.type === 'loop') return false;
  const job = buildTreatmentJob(t, ctx());
  if (job) plan.jobs.push(job);
  return true;
}

/**
 * A span's fade envelope — compiler.py `_fade_pieces` seen as ONE curve over
 * the span: each fade is clamped to the span and runs across its loop passes.
 * Under the 'compiler' convention the points are rounded in block frames, as
 * the compiler does; 'j15' frames are assigned later from the beats.
 */
function spanEnvelope(
  plan: Plan,
  block: BlockFrame,
  segments: Segment[],
  fadeInQn: number,
  fadeOutQn: number,
  inCurve = 'equalPower',
  outCurve = 'equalPower'
): EnvelopePoint[] | undefined {
  if (!(fadeInQn > 0) && !(fadeOutQn > 0)) return undefined;
  const first = segments[0];
  const last = segments[segments.length - 1];
  const startQn = first.startQn;
  const endQn = last.startQn + last.durQn;
  const inQn = fadeInQn > 0 ? Math.min(fadeInQn, endQn - startQn) : 0;
  const outQn = fadeOutQn > 0 ? Math.min(fadeOutQn, endQn - startQn) : 0;
  const inB = inQn > 0 ? curve(startQn, startQn + inQn, 'in', inCurve) : [];
  const outB = outQn > 0 ? curve(endQn - outQn, endQn, 'out', outCurve) : [];
  const compiler = useCompilerFrames(plan, block);
  let inF: number[] = [];
  let outF: number[] = [];
  if (compiler) {
    const fpq = plan.fpq!;
    const spanStart = jsRound(first.startQn * fpq);
    const spanEnd = jsRound(last.startQn * fpq) + jsRound(last.durQn * fpq);
    if (inB.length > 0) {
      const fade = Math.min(jsRound(fadeInQn * fpq), spanEnd - spanStart);
      inF = curve(spanStart, spanStart + fade, 'in', inCurve).map((p) => jsRound(p.at));
    }
    if (outB.length > 0) {
      const fade = Math.min(jsRound(fadeOutQn * fpq), spanEnd - spanStart);
      outF = curve(spanEnd - fade, spanEnd, 'out', outCurve).map((p) => jsRound(p.at));
    }
  }
  // In-points at or past the fade-out's start give way to it (compiler rule).
  const outStart = compiler ? outF[0] : outB[0]?.at;
  const points: EnvelopePoint[] = [];
  inB.forEach((p, k) => {
    if (outStart !== undefined && (compiler ? inF[k] : p.at) >= outStart) return;
    const pt: EnvelopePoint = { beat: block.startBeat + p.at, gain: p.gain };
    if (compiler) pt.frame = block.compilerStart! + inF[k];
    points.push(pt);
  });
  outB.forEach((p, k) => {
    const pt: EnvelopePoint = { beat: block.startBeat + p.at, gain: p.gain };
    if (compiler) pt.frame = block.compilerStart! + outF[k];
    points.push(pt);
  });
  return points;
}

/**
 * A treatment job inside a run on the run model plays at the run's level: each
 * clip's envelope becomes its own × the lane's slice (compiler.py `_mul_env`),
 * in absolute frames (`frameOf` maps the slice's axis). Clip fades no longer
 * describe that envelope, so they go.
 */
function followLane(job: TreatmentJob, slice: readonly AxisPoint[], frameOf: (at: number) => number): void {
  if (job.startFrame === undefined) return;
  const lane = slice.map((p) => ({ at: frameOf(p.at), gain: p.gain }));
  for (const clip of job.clips) {
    if (clip.offsetFrames === undefined) continue;
    const start = job.startFrame + clip.offsetFrames;
    const own = clip.envelope?.map((p) => ({ at: start + p.frame, gain: p.gain }));
    clip.envelope = mulEnv(own, lane).map((p) => ({ frame: p.at - start, gain: p.gain }));
    delete clip.fadeInFrames;
    delete clip.fadeOutFrames;
  }
}

/** A lane run's source phase lands on a pass seam at its end. */
function endsOnSeam(run: GeometryRun): boolean {
  return wrapPhase(run.sourceOffsetBeats + run.lengthBeats, run.loopBeats) === 0;
}

function sectionRuns(
  plan: Plan,
  block: SectionBlock,
  frame: BlockFrame,
  continuing: Map<string, GeometryRun>
): Map<string, GeometryRun> {
  const qpb = qnPerBar(block.time_signature);
  const lengthBars = Math.trunc(block.length_bars);
  const carved = carvedBars(block, plan.carve);
  /** Lane runs reaching this block's end with no fade-out: the next block may carry them on. */
  const reachingEnd = new Map<string, GeometryRun>();
  /** Lanes on the run model, per stem: their treatments follow the run's envelope. */
  const laneEnvs = new Map<string, LaneEnvelope[]>();
  const compiler = useCompilerFrames(plan, frame);
  // The block's axis: compiler frames (rounded as the compiler does), else beats.
  const axisRound = compiler ? jsRound : (x: number): number => x;
  const toAxis = (qn: number): number => (compiler ? jsRound(qn * plan.fpq!) : qn);
  const toPoint = (p: AxisPoint): EnvelopePoint =>
    compiler
      ? { beat: frame.startBeat + p.at / plan.fpq!, gain: p.gain, frame: frame.compilerStart! + p.at }
      : { beat: frame.startBeat + p.at, gain: p.gain };

  for (const lane of block.lanes) {
    const stem = plan.table.get(lane.stem_ref);
    if (!stem || !(stem.bars > 0)) continue;
    const loopQpb = stem.meter ? qnPerBar(stem.meter) : qpb;
    const offset =
      lane.source_offset_beats === undefined || lane.source_offset_beats === null
        ? null
        : Number(lane.source_offset_beats);
    const loopBeats = stem.bars * loopQpb;
    const enterBar = Math.max(1, Math.trunc(lane.enter_bar ?? 1));
    // exit_bar is EXCLUSIVE; absent / null / 0 = to the block's end (the compiler's `if exit_raw`).
    const exit = lane.exit_bar ? Math.trunc(lane.exit_bar) - 1 : lengthBars;
    const audibleEnd = Math.min(lengthBars, exit);
    if (audibleEnd < enterBar) continue;
    // Sub-bar edges (S-373): the lane starts / stops this far inside its first / last covering bar.
    const enterInset = Math.max(0, Number(lane.enter_inset_beats ?? 0)) || 0;
    const exitInset = exit <= lengthBars ? Math.max(0, Number(lane.exit_inset_beats ?? 0)) || 0 : 0;
    if (audibleEnd * qpb - exitInset - ((enterBar - 1) * qpb + enterInset) <= PHASE_EPS) continue;
    const laneCarved = [...(carved.get(lane.stem_ref) ?? [])]
      .filter((b) => b >= enterBar && b <= audibleEnd)
      .sort((a, b) => a - b);
    const fadeIn = Number(lane.fade_in_beats ?? 0);
    const fadeOut = Number(lane.fade_out_beats ?? 0);
    const inCurve = lane.fade_in_curve || 'equalPower';
    const outCurve = lane.fade_out_curve || 'equalPower';
    // The RUN model (compiler.py, S-103 / J22): a lane with gain points, or a
    // faded lane with a treatment inside its run, has ONE envelope over the
    // run — its fades × its gain envelope — sliced over each read; its
    // treatments follow it. Every other lane: the per-span fades, as ever.
    const gainPoints = lane.gain_points && lane.gain_points.length > 0 ? lane.gain_points : null;
    const treated = (block.treatments ?? []).some((t) => t.stem_ref === lane.stem_ref && Math.trunc(t.bar) >= enterBar && Math.trunc(t.bar) <= audibleEnd);
    let runEnv: AxisPoint[] | null = null;
    if (gainPoints || (treated && (fadeIn > 0 || fadeOut > 0))) {
      runEnv = runEnvelope(
        toAxis((enterBar - 1) * qpb + enterInset),
        toAxis(audibleEnd * qpb - exitInset),
        fadeIn > 0 ? toAxis(fadeIn) : 0,
        fadeOut > 0 ? toAxis(fadeOut) : 0,
        inCurve,
        outCurve,
        (gainPoints ?? []).map((p) => ({ at: toAxis(Number(p.beat)), gain: Number(p.db) })),
        axisRound
      );
      const list = laneEnvs.get(lane.stem_ref) ?? [];
      list.push({ enterBar, audibleEnd, points: runEnv });
      laneEnvs.set(lane.stem_ref, list);
    }
    for (const [spanEnter, spanEnd] of spans(enterBar, audibleEnd, laneCarved)) {
      const insets = { start: spanEnter === enterBar ? enterInset : 0, end: spanEnd === audibleEnd ? exitInset : 0 };
      if ((spanEnd - spanEnter + 1) * qpb - insets.start - insets.end <= PHASE_EPS) continue;
      const segments = laneSegments(spanEnter, spanEnd, enterBar, stem.bars, qpb, offset, loopQpb, insets);
      if (segments.length === 0) continue;
      const spanFadeIn = spanEnter === enterBar ? fadeIn : 0;
      const spanFadeOut = spanEnd === audibleEnd ? fadeOut : 0;
      const run: GeometryRun = {
        kind: 'lane',
        blockId: frame.id,
        blockIndex: frame.index,
        startBeat: frame.startBeat + segments[0].startQn,
        lengthBeats: (spanEnd - spanEnter + 1) * qpb - insets.start - insets.end,
        sourceOffsetBeats: segments[0].srcQn,
        loopBeats,
        gainDb: Number(lane.gain_db ?? 0),
        passes: segments.map((s) => pass(plan, frame, s.startQn, s.durQn, s.srcQn)),
      };
      if (runEnv) {
        // Each read carries the run envelope's slice over its own extent.
        const union = new Map<number, AxisPoint>();
        for (const p of run.passes) {
          const a = compiler ? p.startFrame! - frame.compilerStart! : p.startBeat - frame.startBeat;
          const b = compiler ? a + p.lengthFrames! : a + p.lengthBeats;
          for (const pt of clipEnv(runEnv, a, b)) if (!union.has(pt.at)) union.set(pt.at, pt);
        }
        run.envelope = [...union.values()].sort((x, y) => x.at - y.at).map(toPoint);
      } else {
        const envelope = spanEnvelope(plan, frame, segments, spanFadeIn, spanFadeOut, inCurve, outCurve);
        if (envelope) run.envelope = envelope;
      }

      // J14 run edges: a butt join onto the same stem's run in the previous
      // block (no fades at the join) carries it on; anything else starts cold.
      const previous = spanEnter === 1 && insets.start === 0 && !(spanFadeIn > 0) ? continuing.get(lane.stem_ref) : undefined;
      if (previous) {
        continuing.delete(lane.stem_ref);
        previous.exit = 'continue';
        run.continues = true;
        run.entry = 'cyclic';
        plan.chain.set(run, previous);
      } else {
        run.entry = 'cold';
        run.coldEndBeat = run.startBeat + Math.min(run.lengthBeats, run.loopBeats - run.sourceOffsetBeats);
      }
      run.exit = endsOnSeam(run) ? 'tail' : 'cut';
      if (spanEnd === lengthBars && insets.end === 0 && !(spanFadeOut > 0)) reachingEnd.set(lane.stem_ref, run);
      plan.emit(lane.stem_ref, run);
    }
  }

  /** The run envelope's slice over the bars a treatment covers, when its bar is inside a run on the run model. */
  const laneSlice = (t: ContractTreatment): AxisPoint[] | null => {
    const bar = Math.trunc(t.bar);
    const run = (laneEnvs.get(t.stem_ref) ?? []).find((e) => e.enterBar <= bar && bar <= e.audibleEnd);
    const covered = run ? coveredBars(t, lengthBars) : null;
    return run && covered ? clipEnv(run.points, toAxis((covered[0] - 1) * qpb), toAxis(covered[1] * qpb)) : null;
  };
  for (const t of block.treatments ?? []) {
    const known = plan.table.get(t.stem_ref);
    const playable = known && known.bars > 0 ? known : undefined;
    const jobsBefore = plan.jobs.length;
    if (playable && planJob(plan, t, () => jobContext(plan, frame, 'section', lengthBars, qpb, playable))) {
      const slice = plan.jobs.length > jobsBefore ? laneSlice(t) : null;
      if (slice && plan.fpq !== null) followLane(plan.jobs[plan.jobs.length - 1], slice, compiler ? (x) => frame.compilerStart! + x : (x) => jsRound((frame.startBeat + x) * plan.fpq!));
      continue;
    }
    const stem = t.type === 'loop' ? playable : undefined;
    if (!stem) {
      // Render-only audio (fills, sweeps, washes, assets…): the clean stem
      // plays straight through in the clip plan (carve 'loops').
      const bars = Math.max(1, Number(t.params?.bars ?? 1) || 1);
      const bar = Math.trunc(t.bar);
      plan.renderedOnly.push({
        blockId: frame.id,
        stemRef: t.stem_ref,
        kind: t.type,
        bar,
        bars: Math.max(1, Math.min(bars, lengthBars - bar + 1)),
      });
      continue;
    }
    const range = loopRange(t, lengthBars);
    if (!range) continue;
    const { windowBars, srcBar } = loopWindow(t, stem.bars);
    const srcQn = (srcBar - 1) * qpb;
    // In a run on the run model, every repeat carries the lane's slice over the loop's range.
    const slice = laneSlice(t);
    for (let repStart = range.startBar; repStart <= range.endBar; repStart += windowBars) {
      const repBars = Math.min(windowBars, range.endBar - repStart + 1);
      const localQn = (repStart - 1) * qpb;
      plan.emit(t.stem_ref, {
        ...(slice ? { envelope: slice.map(toPoint) } : {}),
        kind: 'loop',
        blockId: frame.id,
        blockIndex: frame.index,
        startBeat: frame.startBeat + localQn,
        lengthBeats: repBars * qpb,
        sourceOffsetBeats: srcQn,
        loopBeats: stem.bars * qpb,
        gainDb: 0,
        passes: [pass(plan, frame, localQn, repBars * qpb, srcQn)],
      });
    }
  }
  return reachingEnd;
}

function blendRuns(plan: Plan, block: BlendBlock, frame: BlockFrame): void {
  const qpb = qnPerBar(block.time_signature);
  const blendQn = block.length_bars * qpb;
  const compiler = useCompilerFrames(plan, frame);
  for (const lane of block.lanes) {
    const stem = plan.table.get(lane.stem_ref);
    if (!stem || !(stem.bars > 0)) continue;
    const stemQn = stem.bars * qpb;
    // Both directions play the stem's TAIL bars: phase-continuous for the
    // outgoing loop; the incoming loop lands on its bar 1 at the next section.
    const startQn = Math.max(0, stemQn - blendQn);
    const fill = lane.direction === 'hold' ? lane.fill : undefined;
    let bodyQn = blendQn;
    if (fill === 'stutter_roll') bodyQn = Math.max(0, blendQn - qpb);
    else if (fill === 'gap') bodyQn = Math.max(0, blendQn - qpb / 2);

    if (bodyQn > 0) {
      // A stem shorter than the blend wraps (the clip plan's looped clip).
      const passes: GeometryPass[] = [];
      let local = 0;
      let src = startQn;
      while (bodyQn - local > PHASE_EPS) {
        const take = Math.min(bodyQn - local, stemQn - src);
        passes.push(pass(plan, frame, local, take, src));
        local += take;
        src = 0;
      }
      const run: GeometryRun = {
        kind: 'blend',
        blockId: frame.id,
        blockIndex: frame.index,
        startBeat: frame.startBeat,
        lengthBeats: bodyQn,
        sourceOffsetBeats: startQn,
        loopBeats: stemQn,
        gainDb: 0,
        direction: lane.direction,
        passes,
      };
      if (lane.direction !== 'hold') {
        // The crossfade spans the whole BLOCK (compiler: _env(0, length_frames)).
        const shape = lane.direction === 'out' ? 'out' : 'in';
        const frames = compiler ? curve(0, frame.compilerLength!, shape) : null;
        run.envelope = curve(0, blendQn, shape).map((p, k) => {
          const pt: EnvelopePoint = { beat: frame.startBeat + p.at, gain: p.gain };
          if (frames) pt.frame = frame.compilerStart! + jsRound(frames[k].at);
          return pt;
        });
      }
      plan.emit(lane.stem_ref, run);
    }

    if (fill === 'stutter_roll') {
      // Half-beat slice from the downbeat of the lane's final bar, rolled
      // across that bar into the seam; gains rise 0.65 → 1.0, 5 ms de-click.
      // The slice's source wraps into the loop (S-078): a stem no longer than
      // the body would otherwise be read past its own end — a silent roll.
      const repeats = Math.max(2, roundHalfEven(qpb / STUTTER_SLOT_QN));
      const sliceQn = (startQn + bodyQn) % stemQn;
      const rampBeats = (DECLICK_SECONDS * plan.bpm) / 60;
      for (let k = 0; k < repeats; k++) {
        const beat = frame.startBeat + bodyQn + k * STUTTER_SLOT_QN;
        const slice: GeometryPass = { startBeat: beat, lengthBeats: STUTTER_SLOT_QN, sourceOffsetBeats: sliceQn };
        const envelope: EnvelopePoint[] = [
          { beat, gain: 0 },
          { beat: beat + rampBeats, gain: 1 },
          { beat: beat + STUTTER_SLOT_QN - rampBeats, gain: 1 },
          { beat: beat + STUTTER_SLOT_QN, gain: 0 },
        ];
        if (compiler) {
          const slot = jsRound(STUTTER_SLOT_QN * plan.fpq!);
          const offset = frame.compilerStart! + jsRound(bodyQn * plan.fpq!) + k * slot;
          slice.startFrame = offset;
          slice.lengthFrames = slot;
          const at = [offset, offset + plan.ramp!, offset + slot - plan.ramp!, offset + slot];
          envelope.forEach((pt, i) => (pt.frame = at[i]));
        }
        plan.emit(lane.stem_ref, {
          kind: 'fill',
          blockId: frame.id,
          blockIndex: frame.index,
          startBeat: beat,
          lengthBeats: STUTTER_SLOT_QN,
          sourceOffsetBeats: sliceQn,
          loopBeats: stemQn,
          gainDb: 0,
          crescendo: 0.65 + (0.35 * (k + 1)) / repeats,
          direction: 'hold',
          passes: [slice],
          envelope,
        });
      }
    }
  }
  for (const t of block.treatments ?? []) {
    // The compiler lowers only asset placements on a blend (a riser into the arrival).
    const stem = plan.table.get(t.stem_ref);
    const asset = isTreatmentType(t.type) && TREATMENT_SPECS[t.type].source === 'asset';
    if (asset && stem && stem.bars > 0 && planJob(plan, t, () => jobContext(plan, frame, 'blend', block.length_bars, qpb, stem))) continue;
    plan.renderedOnly.push({ blockId: frame.id, stemRef: t.stem_ref, kind: t.type, bar: Math.trunc(t.bar), bars: 1 });
  }
  if (block.bed) {
    plan.renderedOnly.push({ blockId: frame.id, stemRef: block.bed.ref, kind: 'ai_seam_bed', bar: 1, bars: block.length_bars });
  }
}

/**
 * J15 frames for one run (see FrameConvention): absolute rounding, one looped
 * source. `carriesOn` false: its 'continue' exit is a phase jump exact edges
 * will turn into a free end (S-370), so it ends like one.
 */
function assignJ15Frames(run: GeometryRun, fpb: number, chainFrom: GeometryRun | undefined, carriesOn = run.exit === 'continue'): void {
  const frame = (beat: number): number => jsRound(beat * fpb);
  const start = frame(run.startBeat);
  const end = frame(run.startBeat + run.lengthBeats);
  const n = jsRound(run.loopBeats * fpb);
  let offset: number;
  if (
    chainFrom &&
    run.sourceOffsetBeats !== 0 &&
    chainFrom.loopFrames === n &&
    chainFrom.sourceOffsetFrames !== undefined &&
    chainFrom.startFrame !== undefined &&
    chainFrom.endFrame !== undefined
  ) {
    // Carried on mid-loop: continue the SAME looped source, sample for sample.
    offset = mod(chainFrom.sourceOffsetFrames + (chainFrom.endFrame - chainFrom.startFrame), n);
  } else {
    offset = n > 0 ? mod(frame(run.sourceOffsetBeats), n) : 0;
  }
  run.startFrame = start;
  run.endFrame = end;
  run.loopFrames = n;
  run.sourceOffsetFrames = offset;
  run.passes.forEach((p, i) => {
    p.startFrame = i === 0 ? start : Math.min(Math.max(start - offset + i * n, start), end);
  });
  run.passes.forEach((p, i) => {
    const next = i + 1 < run.passes.length ? run.passes[i + 1].startFrame! : end;
    p.lengthFrames = next - p.startFrame!;
  });
  // A pass never reads past its loop (S-168). The run's end is rounded on the
  // absolute grid, its passes on the loop's own (n frames each), so the LAST
  // pass can come out one frame longer than the loop has left — a read past
  // the stem's end (89 bpm: 2071012 frames of a 2071011-frame stem).
  // - Carried on ('continue'): that frame is the loop's first — a tiny trailing
  //   pass from source 0, which the next run's clip simply extends (exact).
  // - Any other end (a tail, or a free 'cut'): the run ends where its loop
  //   does, one frame early — under the tail, or inside the free end's
  //   declick, which then lands on a real clip (a 1-frame last clip can't
  //   carry one: sas-app's seam check heard the click).
  if (n > 0 && run.passes.length > 0) {
    const k = run.passes.length - 1;
    const last = run.passes[k];
    const room = n - (k === 0 ? offset : 0);
    const over = last.lengthFrames! - room;
    if (over > 0) {
      last.lengthFrames = room;
      if (carriesOn) {
        const overBeats = over / fpb;
        last.lengthBeats -= overBeats;
        run.passes.push({
          startBeat: last.startBeat + last.lengthBeats,
          lengthBeats: overBeats,
          sourceOffsetBeats: 0,
          startFrame: last.startFrame! + room,
          lengthFrames: over,
        });
      } else {
        run.endFrame = last.startFrame! + room;
      }
    }
  }
  if (run.coldEndBeat !== undefined) run.coldEndFrame = Math.min(start - offset + n, run.endFrame);
  for (const pt of run.envelope ?? []) pt.frame = frame(pt.beat);
}

/** Run-level frame fields under the 'compiler' convention (passes already carry theirs). */
function assignCompilerRunFrames(run: GeometryRun, fpq: number): void {
  const first = run.passes[0];
  const last = run.passes[run.passes.length - 1];
  if (first?.startFrame === undefined || last?.startFrame === undefined || last.lengthFrames === undefined) return;
  const n = jsRound(run.loopBeats * fpq);
  run.startFrame = first.startFrame;
  run.endFrame = last.startFrame + last.lengthFrames;
  run.loopFrames = n;
  run.sourceOffsetFrames = n > 0 ? mod(jsRound(run.sourceOffsetBeats * fpq), n) : 0;
  if (run.coldEndBeat !== undefined) {
    run.coldEndFrame = run.passes.length > 1 ? run.passes[1].startFrame : run.endFrame;
  }
}

/**
 * The shared timeline geometry (J9): contract blocks → per-layer runs and
 * non-wrapping passes in quarter notes, plus fade envelopes (the render
 * compiler's 16-segment equal-power curve). With `tempo.sampleRate`, every
 * position also carries frames under `opts.frames` (default 'j15').
 */
export function planGeometry(
  lowered: { blocks: readonly ContractBlock[]; pickup?: { block: ContractBlock } },
  stems: GeometryStems,
  tempo: GeometryTempo,
  opts: GeometryOptions = {}
): ArrangementGeometry {
  const byRef = new Map<string, GeometryRun[]>();
  const fpq = tempo.sampleRate ? (tempo.sampleRate * 60) / tempo.bpm : null;
  const plan: Plan = {
    table: stemTable(stems),
    carve: opts.carve ?? 'loops',
    bpm: tempo.bpm,
    sampleRate: tempo.sampleRate ?? null,
    fpq,
    convention: opts.frames ?? 'j15',
    ramp: tempo.sampleRate ? jsRound(DECLICK_SECONDS * tempo.sampleRate) : null,
    emit(ref, run) {
      const list = byRef.get(ref);
      if (list) list.push(run);
      else byRef.set(ref, [run]);
    },
    renderedOnly: [],
    jobs: [],
    chain: new Map(),
  };

  const blocks: GeometryBlock[] = [];
  let pickup: GeometryBlock | undefined;
  let beat = 0;
  let compilerCursor = 0;
  let continuing = new Map<string, GeometryRun>();
  // Pickup bars (S-385) play first, as block −1, so `blocks` stay one per instance: a lowering's `pickup`,
  // or a contract's leading block_id PICKUP_BLOCK_ID (toContract puts it there) — the same geometry either way.
  const leading = !lowered.pickup && lowered.blocks[0]?.block_id === PICKUP_BLOCK_ID ? 1 : 0;
  const laid: Array<[ContractBlock, number]> = lowered.blocks.slice(leading).map((block, index) => [block, index]);
  if (lowered.pickup) laid.unshift([lowered.pickup.block, -1]);
  else if (leading) laid.unshift([lowered.blocks[0], -1]);
  laid.forEach(([block, index]) => {
    const qpb = qnPerBar(block.time_signature);
    const lengthBeats = block.length_bars * qpb;
    const compilerLength = fpq !== null ? jsRound(block.length_bars * qpb * fpq) : null;
    const frame: BlockFrame = {
      index,
      id: block.block_id,
      startBeat: beat,
      compilerStart: fpq !== null ? compilerCursor : null,
      compilerLength,
    };
    const out: GeometryBlock = {
      blockId: block.block_id,
      kind: block.kind,
      startBeat: beat,
      lengthBeats,
      lengthBars: block.length_bars,
      meter: block.time_signature,
    };
    if (fpq !== null) {
      if (plan.convention === 'compiler') {
        out.startFrame = compilerCursor;
        out.lengthFrames = compilerLength!;
      } else {
        out.startFrame = jsRound(beat * fpq);
        out.lengthFrames = jsRound((beat + lengthBeats) * fpq) - out.startFrame;
      }
    }
    if (index < 0) pickup = out;
    else blocks.push(out);
    if (block.kind === 'section') {
      continuing = sectionRuns(plan, block, frame, continuing);
    } else {
      blendRuns(plan, block, frame);
      continuing = new Map();
    }
    beat += lengthBeats;
    if (compilerLength !== null) compilerCursor += compilerLength;
  });

  // Exact edges are the desktop's (S-063c); the compiler convention reproduces the
  // cloud render, which keeps J14's approximation.
  const exact = opts.edges === 'exact' && !(fpq !== null && plan.convention === 'compiler');
  const layers: LayerGeometry[] = [];
  for (const [ref, stem] of plan.table) {
    const runs = byRef.get(ref);
    if (!runs) continue;
    runs.sort((a, b) => a.startBeat - b.startBeat);
    if (fpq !== null) {
      // Under exact edges a phase jump is no carry-on (applyExactEdges exits the
      // previous run and enters this one at its own phase): neither run's frames
      // may assume it is (S-370; a span after one read its tail before 0).
      const reanchored = new Set<GeometryRun>();
      const freeEnds = new Set<GeometryRun>();
      if (exact && plan.convention === 'j15' && stem.edgeRenders !== false) {
        for (const run of runs) {
          const prev = plan.chain.get(run);
          if (prev && phaseJumps(prev, run)) {
            reanchored.add(run);
            freeEnds.add(prev);
          }
        }
      }
      for (const run of runs) {
        if (plan.convention === 'j15') {
          const from = reanchored.has(run) ? undefined : plan.chain.get(run);
          assignJ15Frames(run, fpq, from, run.exit === 'continue' && !freeEnds.has(run));
        } else assignCompilerRunFrames(run, fpq);
      }
    }
    const layer: LayerGeometry = { stemRef: ref, runs };
    if (stem.trackId !== undefined) layer.trackId = stem.trackId;
    if (stem.sceneId !== undefined) layer.sceneId = stem.sceneId;
    layers.push(layer);
  }

  const geometry: ArrangementGeometry = {
    bpm: tempo.bpm,
    totalBeats: beat,
    blocks,
    layers,
    renderedOnly: plan.renderedOnly,
  };
  if (pickup) geometry.pickup = pickup;
  if (plan.carve === 'all') geometry.treatments = plan.jobs;
  if (exact) {
    geometry.edgeRenders = applyExactEdges(
      layers.map((layer) => ({
        stemRef: layer.stemRef,
        trackId: layer.trackId,
        sceneId: layer.sceneId,
        renderable: plan.table.get(layer.stemRef)?.edgeRenders ?? true,
        runs: layer.runs,
      })),
      plan.chain,
      fpq
    );
  }
  if (fpq !== null) {
    geometry.sampleRate = tempo.sampleRate;
    geometry.frameConvention = plan.convention;
    geometry.totalFrames = plan.convention === 'compiler' ? compilerCursor : jsRound(beat * fpq);
  }
  return geometry;
}

/**
 * The frame of an absolute beat under the plan's convention. 'j15':
 * jsRound(beat × fpb), from the song start. 'compiler': the start frame of
 * the block containing it (the sum of rounded block lengths) plus
 * jsRound(local beats × fpb) — the two drift apart by up to ½ frame per block
 * boundary. Needs a plan made with a sample rate.
 */
export function frameAtBeat(geometry: ArrangementGeometry, beat: number): number {
  if (geometry.sampleRate === undefined) throw new Error('frameAtBeat: geometry has no sample rate');
  const fpq = (geometry.sampleRate * 60) / geometry.bpm;
  if (geometry.frameConvention !== 'compiler' || geometry.blocks.length === 0) return jsRound(beat * fpq);
  let block = geometry.blocks[geometry.blocks.length - 1];
  for (const candidate of geometry.blocks) {
    if (beat < candidate.startBeat + candidate.lengthBeats - PHASE_EPS) {
      block = candidate;
      break;
    }
  }
  return (block.startFrame ?? 0) + jsRound((beat - block.startBeat) * fpq);
}

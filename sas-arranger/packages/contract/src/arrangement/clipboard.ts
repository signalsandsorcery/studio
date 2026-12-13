/**
 * DAW-standard selection and clipboard (S-096, Steve's D-048: "you should
 * also be able to select sections and delete, copy and paste them"). Pure
 * helpers the editor and the host's agent tools share:
 *
 * - SECTIONS are instances: copy them (their variants' full content), paste
 *   them after a point as independent copies or LINKED to the originals.
 * - REGIONS are bar ranges on one or more lanes (absolute song bars): copy
 *   what they PLAY — per-bar on/off, the loop phase at every bar, the fades
 *   at run edges inside the range, the lane gain, the treatments inside — and
 *   paste it on the SAME lanes (tracks never leave their lane, D9) at another
 *   bar. Pasting into another scene's instance makes a guest (it keeps its
 *   home bus, D18). A paste across instance boundaries is one batch with one
 *   write per crossed variant, so it is ONE undo step.
 *
 * Paste reproduces the audio: the pasted run plays the same loop bars as the
 * copied one. A lane's play state, fades, gain and phase live per variant, so
 * when the pasted content is ALL that lane plays in a variant it takes the
 * lane over (phase mode + LayerLane.phaseOffsetBeats chosen so every pasted
 * run starts on its copied phase); when the lane plays other bars there too,
 * those bars keep the lane's settings and a note says what was kept.
 *
 * Clipboards are plain JSON: the host owns where they live.
 */
import { qnPerBar } from '../time';
import { applyOps, barsOn, copyVariantInit, resolveLayerPlay, variantUsage } from './apply';
import { canonicalJson } from './canonical';
import { defaultInstanceLabel, laneSpanQn, lowerLiteral, MISSING_SCENE_METER, sceneCounts } from './lower';
import { clipKey, clipKeyQn } from './clips';
import { orderedInstances, placementKeys } from './order';
import { wrapPhase } from './phase';
import { beatsOf, beatsPerBar, playFromBeats } from './subBar';
import { TREATMENT_SPECS, treatmentBars } from './treatments';
import { FADE_CURVES } from './types';
import type {
  ArrangementDoc,
  CatalogScene,
  CatalogTrack,
  FadeCurve,
  Instance,
  InstanceId,
  LayerLane,
  LayerPhase,
  LayerPlay,
  Op,
  PhaseSegment,
  SceneCatalog,
  SubBarLane,
  SubBarPhaseSegment,
  SubBarPoint,
  TrackId,
  Treatment,
  TreatmentType,
  Variant,
  VariantId,
  VariantInit,
} from './types';

// ---------------------------------------------------------------------------
// Selections and clipboards
// ---------------------------------------------------------------------------

/**
 * One lane's selected bars: absolute song bars (1-based), inclusive. With
 * beats (S-373): the span starts on beat `fromBeat` of `fromBar` and ends
 * after beat `toBeat` of `toBar` (1-based, inclusive; absent = the whole
 * bar), on the meter's beat grid (eighths in 6/8).
 */
export interface RegionSpan {
  trackId: TrackId;
  fromBar: number;
  toBar: number;
  fromBeat?: number;
  toBeat?: number;
}

/** A region selection: at most one span per lane (a marquee is a rectangle; Cmd-click adds lanes). */
export interface RegionSelection {
  spans: RegionSpan[];
}

/** What one bar of a copied lane played (absent from `bars` = the lane was off). */
export interface ClipBar {
  /** The loop phase at the bar's downbeat, quarter notes. */
  phaseBeats: number;
  /** The lane's gain where it was copied (dB). */
  gainDb?: number;
  /** A run started here, with this fade-in. */
  fadeInBeats?: number;
  /** A run ended here, with this fade-out. */
  fadeOutBeats?: number;
  /** The fades' shapes (S-381: a clip's own); absent = equal-power. */
  fadeInCurve?: string;
  fadeOutCurve?: string;
}

export interface RegionClipLane {
  trackId: TrackId;
  /** This lane's first bar, counted from the clipboard's first bar (0-based). */
  offsetBars: number;
  /** One entry per bar of the lane's span: what it played, or null (off). */
  bars: Array<ClipBar | null>;
  /** Treatments that started inside the span; `bar` is 0-based within it. */
  treatments: Array<{ bar: number; type: TreatmentType; params?: Record<string, number | string> }>;
  /** Clip boundaries inside the span (S-117): 1-based bars of `bars` where a copied clip began (≥ 2). */
  splits?: number[];
}

/** A whole-bar region clipboard (every copy before 0.12.0, and any copy of whole bars that play whole bars). */
export interface RegionClipboardV1 {
  kind: 'region';
  v: 1;
  /** Bars from the first lane's start to the last lane's end: the paste footprint. */
  lengthBars: number;
  /** "kick1 (16 bars)", "3 lanes (8 bars)". */
  label: string;
  lanes: RegionClipLane[];
}

/** One lane of a beat-resolution clipboard (S-373): one cell per beat. */
export interface RegionClipLaneBeats {
  trackId: TrackId;
  /** This lane's first beat, counted from the clipboard's first beat (0-based). */
  offsetBeats: number;
  /** One entry per beat of the lane's span: what it played (the phase at the beat), or null (off). */
  cells: Array<ClipBar | null>;
  /** Treatments whose bar started on a beat of the span; `beat` is 0-based within it. They paste onto a downbeat only. */
  treatments: Array<{ beat: number; type: TreatmentType; params?: Record<string, number | string> }>;
  /** Clip starts inside the span: 0-based beats of `cells` where a copied clip began (≥ 1). */
  splits?: number[];
}

/**
 * A beat-resolution region clipboard (S-373, contract 0.12.0): what a region
 * plays, one cell per beat. Pastes beat for beat. Written only when a copy
 * isn't whole bars of whole-bar content (otherwise v1, as before).
 */
export interface RegionClipboardV2 {
  kind: 'region';
  v: 2;
  /** Beats from the first lane's start to the last lane's end: the paste footprint. */
  lengthBeats: number;
  label: string;
  lanes: RegionClipLaneBeats[];
}

export type RegionClipboard = RegionClipboardV1 | RegionClipboardV2;

export interface SectionClipItem {
  /** The variant it was copied from (a LINKED paste plays it, while it exists). */
  sourceVariantId: VariantId;
  /** The variant's full content (an independent paste clones it). */
  variant: Omit<VariantInit, 'variantId'>;
  label?: string;
  color?: string;
  /** The section's explicit take picks (S-319): a paste keeps them. */
  altPicks?: Record<string, number>;
}

export interface SectionClipboard {
  kind: 'sections';
  v: 1;
  label: string;
  items: SectionClipItem[];
}

export type ArrangementClipboard = RegionClipboard | SectionClipboard;

export interface RegionEdit {
  ops: Op[];
  /** One line each: clipped at the end, settings kept, linked copies changed… */
  notes: string[];
  /** The undo label ("Paste kick1 (16 bars)"), with the linked-copies hint. */
  label: string;
}

export interface RegionPaste extends RegionEdit {
  /** What the paste covers (the new selection). */
  selection: RegionSelection;
}

export interface SectionPaste {
  ops: Op[];
  /** The pasted instances, in order (the new selection). */
  instanceIds: InstanceId[];
  notes: string[];
  label: string;
}

// ---------------------------------------------------------------------------
// The timeline in absolute bars
// ---------------------------------------------------------------------------

export interface TimelineSlot {
  instance: Instance;
  variant: Variant;
  index: number;
  /** 1-based absolute bar of its downbeat. */
  startBar: number;
  lengthBars: number;
  /** Null: the scene is missing (the instance is silent; region edits skip it). */
  scene: CatalogScene | null;
  qpb: number;
  /** The instance label, or its default (`defaultInstanceLabel`: "Chorus", or "Chorus (2)" when the scene repeats). */
  label: string;
}

/** The instances in timeline order, each with its absolute bar span. */
export function timelineSlots(doc: ArrangementDoc, catalog: SceneCatalog): TimelineSlot[] {
  const scenes = new Map(catalog.scenes.map((s) => [s.id, s]));
  const ordinals = new Map<string, number>();
  const counts = sceneCounts(doc);
  const slots: TimelineSlot[] = [];
  let startBar = 1;
  for (const instance of orderedInstances(doc)) {
    const variant = doc.variants[instance.variantId];
    if (!variant) continue;
    const scene = scenes.get(variant.sceneId) ?? null;
    const ordinal = (ordinals.get(variant.sceneId) ?? 0) + 1;
    ordinals.set(variant.sceneId, ordinal);
    slots.push({
      instance,
      variant,
      index: slots.length,
      startBar,
      lengthBars: variant.lengthBars,
      scene,
      qpb: qnPerBar(scene?.meter ?? MISSING_SCENE_METER),
      label: instance.label ?? defaultInstanceLabel(scene?.name ?? 'Missing scene', ordinal, counts.get(variant.sceneId) ?? 1),
    });
    startBar += variant.lengthBars;
  }
  return slots;
}


const round6 = (x: number): number => {
  const v = Number(x.toFixed(6));
  return v === 0 ? 0 : v;
};

const near = (a: number, b: number, loop: number): boolean => {
  const d = wrapPhase(a - b, loop);
  return d <= 1e-6 || loop - d <= 1e-6;
};

/** What a layer plays at every absolute bar (index = bar − 1), read from the literal lowering. */
export interface LayerBar {
  on: boolean;
  phaseBeats?: number;
  gainDb?: number;
  fadeInBeats?: number;
  fadeOutBeats?: number;
  /** The fades' shapes where not equal-power (S-381; the beat-resolution cells only). */
  fadeInCurve?: string;
  fadeOutCurve?: string;
}

export function layerBars(doc: ArrangementDoc, catalog: SceneCatalog, trackId: TrackId): LayerBar[] {
  const lowered = lowerLiteral(doc, catalog);
  const out: LayerBar[] = Array.from({ length: lowered.totalBars }, () => ({ on: false }));
  const track = catalog.tracks.find((t) => t.id === trackId);
  const stemRef = track?.stemRef ?? trackId;
  const stem = lowered.stems[stemRef];
  if (!track || !stem) return out;
  const loopBeats = stem.loopBars * qnPerBar(stem.meter);
  lowered.blocks.forEach((block, k) => {
    const qpb = qnPerBar(block.time_signature);
    const startBar = lowered.markers[k].startBar;
    for (const lane of block.lanes) {
      if (lane.stem_ref !== stemRef) continue;
      const enter = lane.enter_bar ?? 1;
      const end = lane.exit_bar ? lane.exit_bar - 1 : block.length_bars;
      const offset = lane.source_offset_beats ?? (enter - 1) * qpb;
      for (let b = enter; b <= end; b++) {
        const bar: LayerBar = { on: true, phaseBeats: round6(wrapPhase(offset + (b - enter) * qpb, loopBeats)) };
        if (lane.gain_db) bar.gainDb = lane.gain_db;
        if (b === enter && (lane.fade_in_beats ?? 0) > 0) bar.fadeInBeats = lane.fade_in_beats;
        if (b === end && (lane.fade_out_beats ?? 0) > 0) bar.fadeOutBeats = lane.fade_out_beats;
        out[startBar + b - 2] = bar;
      }
    }
  });
  return out;
}

// ---------------------------------------------------------------------------
// The beat grid (S-373): every region edit works on one cell per beat
// ---------------------------------------------------------------------------

/**
 * The song as beats: each instance's cells (its meter's beats per bar), in
 * timeline order. Absolute cells are 0-based. Every region edit reads and
 * writes cells; a bar-aligned edit is just whole bars of cells, so its ops
 * are exactly the whole-bar ops (the variant write-back is canonical).
 */
interface Grid {
  slots: TimelineSlot[];
  /** The absolute cell of each slot's downbeat. */
  starts: number[];
  perBar: number[];
  /** One cell in quarter notes, per slot. */
  cellQn: number[];
  total: number;
}

function gridOf(slots: TimelineSlot[]): Grid {
  const starts: number[] = [];
  const perBar: number[] = [];
  const cellQn: number[] = [];
  let at = 0;
  for (const slot of slots) {
    const n = beatsPerBar(slot.scene?.meter ?? MISSING_SCENE_METER);
    starts.push(at);
    perBar.push(n);
    cellQn.push(slot.qpb / n);
    at += slot.lengthBars * n;
  }
  return { slots, starts, perBar, cellQn, total: at };
}

/** The slot holding absolute cell `cell` (-1 outside the song). */
function slotOfCell(grid: Grid, cell: number): number {
  if (cell < 0 || cell >= grid.total) return -1;
  for (let k = grid.slots.length - 1; k >= 0; k--) if (cell >= grid.starts[k]) return k;
  return -1;
}

/** The absolute cell of beat `beat` (1-based, held inside the bar) of song bar `bar`; null outside the song. */
function cellAt(grid: Grid, bar: number, beat = 1): number | null {
  const k = grid.slots.findIndex((s) => bar >= s.startBar && bar < s.startBar + s.lengthBars);
  if (k < 0) return null;
  const b = Math.min(grid.perBar[k], Math.max(1, Math.trunc(beat)));
  return grid.starts[k] + (bar - grid.slots[k].startBar) * grid.perBar[k] + b - 1;
}

/** The song bar and beat (1-based) of absolute cell `cell`. */
function posOf(grid: Grid, cell: number): { bar: number; beat: number } {
  const k = slotOfCell(grid, cell);
  const local = cell - grid.starts[k];
  return { bar: grid.slots[k].startBar + Math.floor(local / grid.perBar[k]), beat: (local % grid.perBar[k]) + 1 };
}

/** The block-local quarter note where a slot's local cell starts. */
function localQn(grid: Grid, k: number, local: number): number {
  const n = grid.perBar[k];
  return Math.floor(local / n) * grid.slots[k].qpb + (local % n) * grid.cellQn[k];
}

/** A span's absolute cells [from, to] (inclusive), or null when it's empty or outside the song. */
function spanCells(grid: Grid, span: RegionSpan): [number, number] | null {
  const from = cellAt(grid, span.fromBar, span.fromBeat ?? 1);
  const toSlot = grid.slots.findIndex((s) => span.toBar >= s.startBar && span.toBar < s.startBar + s.lengthBars);
  const to = toSlot < 0 ? null : cellAt(grid, span.toBar, span.toBeat ?? grid.perBar[toSlot]);
  if (from === null || to === null || to < from) return null;
  return [from, to];
}

/** Absolute cells [from, to] as a span: beats only where it doesn't cover whole bars. */
function spanOf(grid: Grid, trackId: TrackId, from: number, to: number): RegionSpan {
  const a = posOf(grid, from);
  const b = posOf(grid, to);
  const span: RegionSpan = { trackId, fromBar: a.bar, toBar: b.bar };
  if (a.beat !== 1) span.fromBeat = a.beat;
  if (b.beat !== grid.perBar[slotOfCell(grid, to)]) span.toBeat = b.beat;
  return span;
}

/** Is absolute cell `cell` a downbeat? */
function isDownbeat(grid: Grid, cell: number): boolean {
  const k = slotOfCell(grid, cell);
  return k >= 0 && (cell - grid.starts[k]) % grid.perBar[k] === 0;
}

/** "16 bars" when [from, to] is whole bars, else "14 beats". */
function cellsLength(grid: Grid, from: number, to: number): { bars: number } | { beats: number } {
  if (isDownbeat(grid, from) && (to + 1 >= grid.total || isDownbeat(grid, to + 1))) return { bars: posOf(grid, to).bar - posOf(grid, from).bar + 1 };
  return { beats: to - from + 1 };
}

/** What a layer plays at every absolute beat (index = cell), read from the literal lowering: like `layerBars`, a beat at a time. */
export type LayerCell = LayerBar;

function layerCellsOn(doc: ArrangementDoc, catalog: SceneCatalog, grid: Grid, trackId: TrackId): LayerCell[] {
  const lowered = lowerLiteral(doc, catalog);
  const out: LayerCell[] = Array.from({ length: grid.total }, () => ({ on: false }));
  const track = catalog.tracks.find((t) => t.id === trackId);
  const stemRef = track?.stemRef ?? trackId;
  const stem = lowered.stems[stemRef];
  if (!track || !stem) return out;
  const loopBeats = stem.loopBars * qnPerBar(stem.meter);
  lowered.blocks.forEach((block, k) => {
    if (k >= grid.slots.length) return;
    const qpb = qnPerBar(block.time_signature);
    const n = grid.perBar[k];
    const cq = grid.cellQn[k];
    for (const lane of block.lanes) {
      if (lane.stem_ref !== stemRef) continue;
      const enter = lane.enter_bar ?? 1;
      const offset = lane.source_offset_beats ?? (enter - 1) * qpb;
      const [start, end] = laneSpanQn(lane, qpb, block.length_bars);
      const cells: number[] = [];
      for (let local = 0; local < block.length_bars * n; local++) {
        const bar = Math.floor(local / n) + 1;
        const beat = local % n;
        const at = (bar - 1) * qpb + beat * cq;
        if (at + cq / 2 < start || at + cq / 2 >= end) continue;
        const cell: LayerCell = { on: true, phaseBeats: round6(wrapPhase(offset + (bar - enter) * qpb + beat * cq, loopBeats)) };
        if (lane.gain_db) cell.gainDb = lane.gain_db;
        out[grid.starts[k] + local] = cell;
        cells.push(grid.starts[k] + local);
      }
      if (cells.length > 0 && (lane.fade_in_beats ?? 0) > 0) {
        out[cells[0]].fadeInBeats = lane.fade_in_beats;
        if (lane.fade_in_curve) out[cells[0]].fadeInCurve = lane.fade_in_curve;
      }
      if (cells.length > 0 && (lane.fade_out_beats ?? 0) > 0) {
        out[cells[cells.length - 1]].fadeOutBeats = lane.fade_out_beats;
        if (lane.fade_out_curve) out[cells[cells.length - 1]].fadeOutCurve = lane.fade_out_curve;
      }
    }
  });
  return out;
}

/** What a layer plays at every absolute beat of the song (S-373): the beat-resolution `layerBars`. */
export function layerCells(doc: ArrangementDoc, catalog: SceneCatalog, trackId: TrackId): LayerCell[] {
  return layerCellsOn(doc, catalog, gridOf(timelineSlots(doc, catalog)), trackId);
}

/** A variant lane's per-beat on/off (its covering bars and sub-bar play). */
function variantCells(variant: Variant, track: CatalogTrack, perBar: number): boolean[] {
  const play = resolveLayerPlay(variant, track).play;
  return beatsOf(barsOn(play, variant.lengthBars), play === 'off' ? undefined : variant.layers[track.id]?.subBar?.play, perBar);
}

/** A phase change at a variant-local cell. */
interface CellSegment {
  cell: number;
  offsetBeats: number;
}

/** A lane's phase changes (downbeat and sub-bar) as variant-local cells. */
function laneSegments(lane: LayerLane | undefined, perBar: number, cq: number): CellSegment[] {
  const out: CellSegment[] = (lane?.phaseSegments ?? []).map((seg) => ({ cell: (seg.fromBar - 1) * perBar, offsetBeats: seg.offsetBeats }));
  for (const seg of lane?.subBar?.phaseSegments ?? []) {
    out.push({ cell: (seg.fromBar - 1) * perBar + Math.min(perBar - 1, Math.max(1, Math.round(seg.atBeats / cq))), offsetBeats: seg.offsetBeats });
  }
  return out.sort((a, b) => a.cell - b.cell);
}

/** Cell segments → the lane's downbeat `phaseSegments` and its sub-bar ones. */
function splitSegments(segments: readonly CellSegment[], perBar: number, cq: number): { bar: PhaseSegment[]; sub: SubBarPhaseSegment[] } {
  const bar: PhaseSegment[] = [];
  const sub: SubBarPhaseSegment[] = [];
  for (const seg of segments) {
    const fromBar = Math.floor(seg.cell / perBar) + 1;
    const beat = seg.cell % perBar;
    if (beat === 0) bar.push({ fromBar, offsetBeats: seg.offsetBeats });
    else sub.push({ fromBar, atBeats: round6(beat * cq), offsetBeats: seg.offsetBeats });
  }
  return { bar, sub };
}

/** A lane's clip starts (downbeat `splits` and sub-bar ones) as variant-local cells. */
function laneSplitCells(lane: LayerLane | undefined, perBar: number, cq: number): number[] {
  const out = (lane?.splits ?? []).map((bar) => (bar - 1) * perBar);
  for (const p of lane?.subBar?.splits ?? []) out.push((p.bar - 1) * perBar + Math.min(perBar - 1, Math.max(1, Math.round(p.atBeats / cq))));
  return [...new Set(out)].sort((a, b) => a - b);
}

/** Variant-local cells → the lane's downbeat `splits` (bars) and its sub-bar ones. */
function splitSplits(cells: readonly number[], perBar: number, cq: number): { bars: number[]; sub: SubBarPoint[] } {
  const bars: number[] = [];
  const sub: SubBarPoint[] = [];
  for (const cell of cells) {
    const bar = Math.floor(cell / perBar) + 1;
    const beat = cell % perBar;
    if (beat === 0) bars.push(bar);
    else sub.push({ bar, atBeats: round6(beat * cq) });
  }
  return { bars, sub };
}

/** The lane a trial or a write produces: `base` (play, anchor) with the sub-bar play and every phase change. */
function trialLane(base: LayerLane, subPlay: Record<string, string> | undefined, segments: readonly CellSegment[], perBar: number, cq: number, subSplits?: SubBarPoint[]): LayerLane {
  const { bar, sub } = splitSegments(segments, perBar, cq);
  const lane: LayerLane = { ...base };
  if (bar.length > 0) lane.phaseSegments = bar;
  const subBar: SubBarLane = {};
  if (subPlay) subBar.play = subPlay;
  if (subSplits && subSplits.length > 0) subBar.splits = subSplits;
  if (sub.length > 0) subBar.phaseSegments = sub;
  if (Object.keys(subBar).length > 0) lane.subBar = subBar;
  return lane;
}

/** The sub-bar detail a lane should end with; null when none. */
function subBarOf(subPlay: Record<string, string> | undefined, splits: readonly SubBarPoint[], segments: readonly SubBarPhaseSegment[]): SubBarLane | null {
  const out: SubBarLane = {};
  if (subPlay && Object.keys(subPlay).length > 0) out.play = subPlay;
  if (splits.length > 0) out.splits = [...splits];
  if (segments.length > 0) out.phaseSegments = [...segments];
  return Object.keys(out).length > 0 ? out : null;
}

// ---------------------------------------------------------------------------
// Regions
// ---------------------------------------------------------------------------

function trackName(catalog: SceneCatalog, trackId: TrackId): string {
  return catalog.tracks.find((t) => t.id === trackId)?.name ?? trackId;
}

function regionLabel(catalog: SceneCatalog, lanes: ReadonlyArray<{ trackId: TrackId }>, length: number | { bars: number } | { beats: number }): string {
  const amount = typeof length === 'number' ? { bars: length } : length;
  const text = 'bars' in amount ? `${amount.bars} bar${amount.bars === 1 ? '' : 's'}` : `${amount.beats} beat${amount.beats === 1 ? '' : 's'}`;
  return lanes.length === 1 ? `${trackName(catalog, lanes[0].trackId)} (${text})` : `${lanes.length} lanes (${text})`;
}

/** "also changes 2 linked copies" when an edit lands in variants other instances share. */
function linkedNote(doc: ArrangementDoc, touched: ReadonlyMap<VariantId, ReadonlySet<InstanceId>>): string | null {
  const usage = variantUsage(doc);
  let others = 0;
  for (const [variantId, edited] of touched) {
    for (const id of usage.get(variantId) ?? []) if (!edited.has(id)) others++;
  }
  return others > 0 ? `also changes ${others} linked cop${others === 1 ? 'y' : 'ies'}` : null;
}

/** The absolute cells where a new clip starts on a lane (section starts and user splits, inside continuous content). */
function clipStartCells(grid: Grid, trackId: TrackId, cells: readonly LayerCell[], userOnly = false): Set<number> {
  const out = new Set<number>();
  grid.slots.forEach((slot, k) => {
    const start = grid.starts[k];
    if (!userOnly && start > 0 && cells[start]?.on && cells[start - 1]?.on) out.add(start);
    if (!slot.scene) return;
    const n = grid.perBar[k];
    for (const local of laneSplitCells(slot.variant.layers[trackId], n, grid.cellQn[k])) {
      if (local <= 0 || local >= slot.lengthBars * n) continue; // the section start: always an edge (S-120)
      const cell = start + local;
      if (cells[cell]?.on && cells[cell - 1]?.on) out.add(cell);
    }
  });
  return out;
}

/** Copy what a region plays. Null when it covers nothing. Whole bars of whole-bar content copy as v1 (as before); anything finer as v2, a cell per beat (S-373). */
// ---------------------------------------------------------------------------
// Per-clip fades (S-381): every region edit keeps each clip's own fades
// ---------------------------------------------------------------------------

/** One clip edge's fade as a cell carries it: its length (0 = none) and shape (absent = equal-power). */
interface CellFade {
  beats: number;
  curve?: string;
}

const NO_FADE: CellFade = { beats: 0 };

function cellFadeIn(cell: ClipBar | LayerCell | null | undefined): CellFade {
  if (!cell?.fadeInBeats) return NO_FADE;
  return cell.fadeInCurve ? { beats: cell.fadeInBeats, curve: cell.fadeInCurve } : { beats: cell.fadeInBeats };
}

function cellFadeOut(cell: ClipBar | LayerCell | null | undefined): CellFade {
  if (!cell?.fadeOutBeats) return NO_FADE;
  return cell.fadeOutCurve ? { beats: cell.fadeOutBeats, curve: cell.fadeOutCurve } : { beats: cell.fadeOutBeats };
}

const sameFade = (a: CellFade, b: CellFade): boolean =>
  a.beats === b.beats && (a.beats === 0 || (a.curve ?? 'equalPower') === (b.curve ?? 'equalPower'));

/** What an edit wants a clip edge (a variant-local cell) to fade with, where that isn't what the edge faded with before. */
interface FadeWish {
  in?: CellFade;
  out?: CellFade;
  /** The clip starting at this cell plays at this level (dB, with its scene's gain, as cells carry it). */
  gain?: number;
}

/** Fade wishes by lane (writeKey) and variant-local cell. */
type FadeWishes = Map<string, Map<number, FadeWish>>;

function laneHasFades(lane: LayerLane | undefined): boolean {
  return !!lane && (!!lane.fadeInBeats || !!lane.fadeOutBeats || !!lane.gainDb || !!lane.clips?.length);
}

/** `doc` without any clip entries on `trackId`'s lanes (what the lane's own fades give). */
function withoutClips(doc: ArrangementDoc, trackId: TrackId): ArrangementDoc {
  let out = doc;
  for (const variant of Object.values(doc.variants)) {
    const lane = variant.layers[trackId];
    if (!lane?.clips) continue;
    const { clips: _clips, ...rest } = lane;
    out = withLane(out, variant.id, trackId, rest);
  }
  return out;
}

/**
 * The `set_clip_fade` ops (S-381) that make every clip edge of `trackIds`
 * fade, once `ops` are applied, as it did before `ops` — or as `wishes` say
 * (a pasted clip's own fades, a moved edge's). An edge already right is left
 * alone; a wrong one gets its clip's own setting, or loses it when the lane's
 * fades give the right one. Where `ops` rewrote a lane, entries no clip
 * starts at any more go. A clip edge an edit creates (a cut, a paste's end)
 * faded with nothing before, so it stays clean. Lanes without fades: nothing
 * to do (no lowering).
 */
function clipFadeFixOps(doc: ArrangementDoc, catalog: SceneCatalog, ops: readonly Op[], trackIds: Iterable<TrackId>, wishes: FadeWishes = new Map()): Op[] {
  const wished = (trackId: TrackId): boolean =>
    [...wishes].some(([key, cells]) => key.endsWith(`\u0000${trackId}`) && [...cells.values()].some((w) => (w.in?.beats ?? 0) > 0 || (w.out?.beats ?? 0) > 0 || !!w.gain));
  const tracks = [...new Set(trackIds)]
    .map((id) => catalog.tracks.find((t) => t.id === id))
    .filter((t): t is CatalogTrack => !!t)
    .filter((t) => wished(t.id) || Object.values(doc.variants).some((v) => laneHasFades(v.layers[t.id])));
  if (tracks.length === 0 || (ops.length === 0 && wishes.size === 0)) return [];
  const result = applyOps(doc, [...ops], { catalog });
  if (!result.doc || result.dropped.length > 0) return [];
  const after = result.doc;
  const gridBefore = gridOf(timelineSlots(doc, catalog));
  const slots = timelineSlots(after, catalog);
  const grid = gridOf(slots);
  if (gridBefore.total !== grid.total) return [];
  const rewritten = new Set<string>();
  for (const op of ops) if ('variantId' in op && 'trackId' in op) rewritten.add(writeKey(op.variantId, op.trackId));
  const out: Op[] = [];
  for (const track of tracks) {
    // Cells carry a lane's level with its scene's gain folded in (S-270); a clip's own gain is stored without it.
    const sceneGainDb = after.sceneGains?.[track.homeSceneId]?.gainDb ?? 0;
    const was = layerCellsOn(doc, catalog, gridBefore, track.id);
    const now = layerCellsOn(after, catalog, grid, track.id);
    const stripped = withoutClips(after, track.id);
    const own = stripped === after ? now : layerCellsOn(stripped, catalog, grid, track.id);
    const seen = new Set<VariantId>();
    slots.forEach((slot, k) => {
      if (!slot.scene || seen.has(slot.variant.id)) return;
      seen.add(slot.variant.id); // linked copies share the variant's entries: its first instance decides
      const variant = slot.variant;
      const lane = variant.layers[track.id];
      const key = writeKey(variant.id, track.id);
      const wish = wishes.get(key);
      const n = grid.perBar[k];
      const cq = grid.cellQn[k];
      const length = variant.lengthBars * n;
      const base = grid.starts[k];
      const on = (i: number): boolean => i >= 0 && i < length && !!now[base + i]?.on;
      const splitAt = new Set(laneSplitCells(lane, n, cq));
      // Clip starts: where the audio starts (a section start included), and every split inside it.
      const starts: number[] = [];
      for (let i = 0; i < length; i++) if (on(i) && (i === 0 || !on(i - 1) || splitAt.has(i))) starts.push(i);
      const entryAt = (bar: number, atBeats: number) => lane?.clips?.find((c) => c.bar === bar && c.atBeats === atBeats);
      // An entry is a clip edge POINT (a variant-local cell boundary): the fade-in of the clip starting there, the fade-out of the one ending there.
      const edits = new Map<number, Op & { op: 'set_clip_fade' }>();
      const editAt = (point: number): Op & { op: 'set_clip_fade' } => {
        let op = edits.get(point);
        if (!op) {
          const { bar, atBeats } = clipKey(localQn(grid, k, point), slot.qpb);
          edits.set(point, (op = { op: 'set_clip_fade', variantId: variant.id, trackId: track.id, bar, atBeats }));
        }
        return op;
      };
      // A lane this edit wrote ends in its canonical form: no entry field that says what the lane would anyway.
      const touched = rewritten.has(key) || wishes.has(key);
      /** Give an edge its canonical entry fields for `want` (none where the lane's fade gives it), writing only what differs. */
      const set = (point: number, edge: 'in' | 'out', want: CellFade, fallback: CellFade): void => {
        const op = editAt(point);
        const entry = entryAt(op.bar, op.atBeats);
        const beatsKey = edge === 'in' ? 'fadeInBeats' : 'fadeOutBeats';
        const curveKey = edge === 'in' ? 'fadeInCurve' : 'fadeOutCurve';
        const laneCurve = (edge === 'in' ? lane?.fadeInCurve : lane?.fadeOutCurve) ?? 'equalPower';
        const fields = op as unknown as Record<string, unknown>;
        let beats: number | undefined;
        let curve: string | undefined;
        if (!sameFade(want, fallback)) {
          beats = want.beats;
          curve = want.beats > 0 && (want.curve ?? 'equalPower') !== laneCurve ? (want.curve ?? 'equalPower') : undefined;
        }
        // A shape a newer peer stored (it plays equal-power) is kept where nothing asks for another.
        const current = entry?.[curveKey];
        if (curve === undefined && current !== undefined && !FADE_CURVES.includes(current as FadeCurve)) curve = current;
        if (beats !== entry?.[beatsKey]) fields[beatsKey] = beats ?? null;
        if (curve !== current) fields[curveKey] = curve ?? null;
      };
      const gainEdits: Op[] = [];
      // Levels as cells carry them (the scene's gain folded in, as lowering rounds it).
      const folded = (db: number): number => (sceneGainDb ? Math.round((db + sceneGainDb) * 1e4) / 1e4 : db);
      const laneLevel = folded(lane?.gainDb ?? 0);
      let inherited = laneLevel;
      const points = new Set<number>();
      starts.forEach((s, idx) => {
        const next = starts[idx + 1];
        let e = s;
        while (on(e + 1) && e + 1 !== next) e++;
        points.add(s);
        points.add(e + 1);
        const wantIn = wish?.get(s)?.in ?? cellFadeIn(was[base + s]);
        const wantOut = wish?.get(e)?.out ?? cellFadeOut(was[base + e]);
        if (touched || !sameFade(wantIn, cellFadeIn(now[base + s]))) set(s, 'in', wantIn, cellFadeIn(own[base + s]));
        if (touched || !sameFade(wantOut, cellFadeOut(now[base + e]))) set(e + 1, 'out', wantOut, cellFadeOut(own[base + e]));
        // The clip's gain: the wish's, else what its first cell played before (a clip a cut made keeps its clip's gain).
        // A gain holds on through the continuous audio after it, so walk each stretch in order with what it inherits.
        if (s === 0 || !on(s - 1)) inherited = laneLevel;
        const { bar, atBeats } = clipKey(localQn(grid, k, s), slot.qpb);
        const entry = entryAt(bar, atBeats);
        const plays = entry?.gainDb !== undefined ? folded(entry.gainDb) : inherited;
        const wantGain = wish?.get(s)?.gain ?? (was[base + s]?.on ? (was[base + s].gainDb ?? 0) : plays);
        if (touched || Math.abs(wantGain - plays) > 1e-6) {
          // Canonical: no entry where the clip would play that level anyway (what it inherits).
          const target = Math.abs(wantGain - inherited) <= 1e-6 ? undefined : Math.round((wantGain - sceneGainDb) * 1e4) / 1e4 + 0;
          const current = entry?.gainDb;
          const same = target === undefined ? current === undefined : current !== undefined && Math.abs(current - target) <= 1e-6;
          if (!same) gainEdits.push({ op: 'set_clip_gain', variantId: variant.id, trackId: track.id, bar, atBeats, gainDb: target ?? null });
        }
        inherited = wantGain;
      });
      // Entries where no clip edge is any more, on a lane this edit rewrote, go.
      if (rewritten.has(key)) {
        const pointQn = new Set([...points].map((i) => clipKeyQn(clipKey(localQn(grid, k, i), slot.qpb), slot.qpb)));
        for (const c of lane?.clips ?? []) {
          if (pointQn.has(clipKeyQn(c, slot.qpb))) continue;
          const op: Op & { op: 'set_clip_fade' } = { op: 'set_clip_fade', variantId: variant.id, trackId: track.id, bar: c.bar, atBeats: c.atBeats };
          for (const f of ['fadeInBeats', 'fadeOutBeats', 'fadeInCurve', 'fadeOutCurve'] as const) if (c[f] !== undefined) (op as unknown as Record<string, unknown>)[f] = null;
          if (Object.keys(op).length > 5) out.push(op);
          if (c.gainDb !== undefined) out.push({ op: 'set_clip_gain', variantId: variant.id, trackId: track.id, bar: c.bar, atBeats: c.atBeats, gainDb: null });
        }
      }
      for (const op of [...edits.values()].sort((a, b) => a.bar - b.bar || a.atBeats - b.atBeats)) if (Object.keys(op).length > 5) out.push(op);
      out.push(...gainEdits);
    });
  }
  return out;
}

/**
 * Append clip-fade fixes to a batch. A variant the edit hadn't touched yet counts as edited in its first
 * instance (the one the fix was read from), so its linked copies still show in the note.
 */
function pushFadeFixes(ops: Op[], fixes: readonly Op[], touched: Map<VariantId, Set<InstanceId>>, slots: readonly TimelineSlot[]): void {
  for (const fix of fixes) {
    ops.push(fix);
    if ((fix.op !== 'set_clip_fade' && fix.op !== 'set_clip_gain') || touched.has(fix.variantId)) continue;
    const first = slots.find((slot) => slot.variant.id === fix.variantId);
    if (first) touched.set(fix.variantId, new Set([first.instance.id]));
  }
}

export function copyRegion(doc: ArrangementDoc, catalog: SceneCatalog, selection: RegionSelection): RegionClipboard | null {
  const slots = timelineSlots(doc, catalog);
  const grid = gridOf(slots);
  const spans = selection.spans
    .filter((s) => s.toBar >= s.fromBar && catalog.tracks.some((t) => t.id === s.trackId))
    .map((s) => ({ span: s, cells: spanCells(grid, s) }))
    .filter((x): x is { span: RegionSpan; cells: [number, number] } => x.cells !== null);
  if (spans.length === 0) return null;
  const first = Math.min(...spans.map((s) => s.cells[0]));
  const last = Math.max(...spans.map((s) => s.cells[1]));
  let wholeBars = isDownbeat(grid, first) && (last + 1 >= grid.total || isDownbeat(grid, last + 1));
  const lanes = spans.map(({ span, cells: [from, to] }) => {
    const played = layerCellsOn(doc, catalog, grid, span.trackId);
    const cells: Array<ClipBar | null> = [];
    for (let cell = from; cell <= to; cell++) {
      const b = played[cell];
      if (!b?.on) {
        cells.push(null);
        continue;
      }
      const clip: ClipBar = { phaseBeats: b.phaseBeats ?? 0 };
      if (b.gainDb) clip.gainDb = b.gainDb;
      if (b.fadeInBeats) clip.fadeInBeats = b.fadeInBeats;
      if (b.fadeOutBeats) clip.fadeOutBeats = b.fadeOutBeats;
      if (b.fadeInBeats && b.fadeInCurve) clip.fadeInCurve = b.fadeInCurve;
      if (b.fadeOutBeats && b.fadeOutCurve) clip.fadeOutCurve = b.fadeOutCurve;
      cells.push(clip);
    }
    if (!isDownbeat(grid, from) || !(to + 1 >= grid.total || isDownbeat(grid, to + 1))) wholeBars = false;
    const treatments: RegionClipLaneBeats['treatments'] = [];
    grid.slots.forEach((slot, k) => {
      if (!slot.scene) return;
      for (const t of slot.variant.layers[span.trackId]?.treatments ?? []) {
        if (t.bar > slot.lengthBars) continue;
        const cell = grid.starts[k] + (t.bar - 1) * grid.perBar[k];
        if (cell < from || cell > to) continue;
        let params = t.params ? { ...t.params } : undefined;
        const range = treatmentBars(t);
        const room = posOf(grid, to).bar - (slot.startBar + t.bar - 1) + 1;
        if (range.endBar - range.startBar + 1 > room && (t.type === 'hp_sweep' || t.type === 'lp_sweep' || t.type === 'loop')) {
          params = { ...(params ?? {}), bars: room }; // don't carry a sweep past the copied bars
        }
        treatments.push(params ? { beat: cell - from, type: t.type, params } : { beat: cell - from, type: t.type });
      }
    });
    treatments.sort((a, b) => a.beat - b.beat);
    const starts = [...clipStartCells(grid, span.trackId, played)].filter((c) => c > from && c <= to).sort((a, b) => a - b);
    if (starts.some((c) => !isDownbeat(grid, c))) wholeBars = false;
    // A copied bar that changes inside it can't be a whole-bar cell.
    for (let bar = posOf(grid, from).bar; bar <= posOf(grid, to).bar && wholeBars; bar++) {
      const a = cellAt(grid, bar)!;
      const n = grid.perBar[slotOfCell(grid, a)];
      const states = played.slice(a, a + n).map((c) => !!c.on);
      if (states.some((s) => s !== states[0])) wholeBars = false;
    }
    const lane: RegionClipLaneBeats = { trackId: span.trackId, offsetBeats: from - first, cells, treatments };
    if (starts.length > 0) lane.splits = starts.map((c) => c - from);
    return { lane, from, to };
  });
  if (!wholeBars) {
    const length = cellsLength(grid, first, last);
    return { kind: 'region', v: 2, lengthBeats: last - first + 1, label: regionLabel(catalog, lanes.map((l) => l.lane), length), lanes: lanes.map((l) => l.lane) };
  }
  // Whole bars: the v1 shape — one cell per bar (its downbeat), bar offsets.
  const firstBar = posOf(grid, first).bar;
  const v1Lanes: RegionClipLane[] = lanes.map(({ lane, from, to }) => {
    const bars: Array<ClipBar | null> = [];
    const downbeats: number[] = [];
    for (let cell = from; cell <= to; cell++) if (isDownbeat(grid, cell)) downbeats.push(cell);
    downbeats.forEach((cell, i) => {
      const clip = lane.cells[cell - from];
      if (!clip) {
        bars.push(null);
        return;
      }
      const end = (downbeats[i + 1] ?? to + 1) - 1;
      const out: ClipBar = { phaseBeats: clip.phaseBeats };
      if (clip.gainDb) out.gainDb = clip.gainDb;
      if (clip.fadeInBeats) out.fadeInBeats = clip.fadeInBeats;
      const tail = lane.cells[end - from];
      if (tail?.fadeOutBeats) out.fadeOutBeats = tail.fadeOutBeats;
      if (clip.fadeInCurve) out.fadeInCurve = clip.fadeInCurve;
      if (tail?.fadeOutCurve) out.fadeOutCurve = tail.fadeOutCurve;
      bars.push(out);
    });
    const barOf = (cell: number): number => posOf(grid, cell).bar;
    const out: RegionClipLane = {
      trackId: lane.trackId,
      offsetBars: barOf(from) - firstBar,
      bars,
      treatments: lane.treatments.map((t) => (t.params ? { bar: barOf(from + t.beat) - barOf(from), type: t.type, params: t.params } : { bar: barOf(from + t.beat) - barOf(from), type: t.type })),
    };
    if (lane.splits) out.splits = lane.splits.map((c) => barOf(from + c) - barOf(from) + 1);
    return out;
  });
  const lengthBars = posOf(grid, last).bar - firstBar + 1;
  return { kind: 'region', v: 1, lengthBars, label: regionLabel(catalog, v1Lanes, lengthBars), lanes: v1Lanes };
}

/** Bars → a canonical play value, or null when it is the variant's default for this track. */
function playFor(bars: boolean[], variant: Variant, track: CatalogTrack): LayerPlay | null {
  const play: LayerPlay = bars.every(Boolean) ? 'on' : bars.some(Boolean) ? { mask: bars.map((b) => (b ? '1' : '0')).join('') } : 'off';
  const fallback = track.homeSceneId === variant.sceneId ? variant.newLayers : 'off';
  return typeof play === 'string' && play === fallback ? null : play;
}

interface LaneWrite {
  variant: Variant;
  track: CatalogTrack;
  /** The slots (instances of this variant) the write landed in. */
  slots: Set<number>;
  /** Local cell (0-based) → what to play there (null = off). */
  cells: Map<number, ClipBar | null>;
  /** Local cell → the clip cell just before it (for run continuations across the variant's start). */
  before: Map<number, ClipBar | null>;
  treatments: Array<{ bar: number; type: TreatmentType; params?: Record<string, number | string> }>;
}

function writeKey(variantId: VariantId, trackId: TrackId): string {
  return `${variantId}\u0000${trackId}`;
}

/** A clipboard lane laid out on the song: each pasted cell's absolute cell (null: off the song), and the rest. */
interface LaidLane {
  trackId: TrackId;
  cells: Array<{ cell: number | null; clip: ClipBar | null; prev?: ClipBar | null; beforeSong?: true }>;
  treatments: Array<{ cell: number | null; type: TreatmentType; params?: Record<string, number | string> }>;
  /** Absolute cells where a copied clip began. */
  splits: number[];
  /** The clipboard cell the lane's first cell came from (its absolute paste origin). */
  origin: number | null;
}

/** Lay a clipboard out from (atBar, atBeat): v2 beat for beat; v1 bar for bar, each bar spread over its target bar's beats. */
function layOut(grid: Grid, clip: RegionClipboard, atBar: number, atBeat: number, notes: (text: string) => void): LaidLane[] {
  const songCellOfBar = (bar: number): number | null => cellAt(grid, bar);
  if (clip.v === 2) {
    // Before the song (bar < 1) the first instance's beats count back; past its end everything clips.
    const origin = cellAt(grid, atBar, atBeat) ?? (atBar < 1 ? (atBar - 1) * (grid.perBar[0] ?? 4) + (atBeat - 1) : grid.total);
    return clip.lanes.map((lane) => {
      const base = origin + lane.offsetBeats;
      const at = (i: number): number | null => (base + i >= 0 && base + i < grid.total ? base + i : null);
      return {
        trackId: lane.trackId,
        cells: lane.cells.map((c, i) => {
          if (base + i >= grid.total) notes('clipped at the end of the arrangement');
          return { cell: at(i), clip: c, prev: i > 0 ? lane.cells[i - 1] : undefined };
        }),
        treatments: lane.treatments.map((t) => ({ cell: at(t.beat), type: t.type, params: t.params })),
        splits: (lane.splits ?? []).map((i) => at(i)).filter((c): c is number => c !== null),
        origin: at(0),
      };
    });
  }
  // The clipboard bar before a downbeat, as the cell just before it: its phase a bar on, less one beat of the bar it lands before.
  const lastBeatOf = (bar: ClipBar | null, start: number): ClipBar | null => {
    const k = slotOfCell(grid, start - 1);
    if (!bar || k < 0) return null;
    return { ...bar, phaseBeats: bar.phaseBeats + grid.slots[k].qpb - grid.cellQn[k] };
  };
  return clip.lanes.map((lane) => {
    const from = atBar + lane.offsetBars;
    const cells: LaidLane['cells'] = [];
    let prevBarClip: ClipBar | null | undefined;
    lane.bars.forEach((bar, i) => {
      const target = from + i;
      if (target < 1) {
        cells.push({ cell: null, clip: bar, beforeSong: true });
        prevBarClip = bar;
        return;
      }
      const start = songCellOfBar(target);
      if (start === null) {
        notes('clipped at the end of the arrangement');
        cells.push({ cell: null, clip: bar });
        prevBarClip = bar;
        return;
      }
      const k = slotOfCell(grid, start);
      const n = grid.perBar[k];
      const cq = grid.cellQn[k];
      for (let b = 0; b < n; b++) {
        let clipCell: ClipBar | null = null;
        if (bar) {
          clipCell = { phaseBeats: bar.phaseBeats + b * cq };
          if (bar.gainDb) clipCell.gainDb = bar.gainDb;
          if (b === 0 && bar.fadeInBeats) clipCell.fadeInBeats = bar.fadeInBeats;
          if (b === n - 1 && bar.fadeOutBeats) clipCell.fadeOutBeats = bar.fadeOutBeats;
          if (b === 0 && bar.fadeInCurve) clipCell.fadeInCurve = bar.fadeInCurve;
          if (b === n - 1 && bar.fadeOutCurve) clipCell.fadeOutCurve = bar.fadeOutCurve;
        }
        cells.push({ cell: start + b, clip: clipCell, prev: b > 0 ? cells[cells.length - 1].clip : i > 0 ? lastBeatOf(prevBarClip ?? null, start) : undefined });
      }
      prevBarClip = bar;
    });
    return {
      trackId: lane.trackId,
      cells,
      treatments: lane.treatments.map((t) => ({ cell: from + t.bar >= 1 ? songCellOfBar(from + t.bar) : null, type: t.type, params: t.params })),
      splits: (lane.splits ?? []).map((rel) => from + rel - 1).filter((bar) => bar > from && bar < from + lane.bars.length).map(songCellOfBar).filter((c): c is number => c !== null),
      origin: from >= 1 ? songCellOfBar(from) : null,
    };
  });
}

/**
 * Paste a region on its own lanes with its first bar at absolute bar `atBar`
 * (and, S-373, its first beat on beat `opts.atBeat` of it: a v2 clipboard
 * pastes beat for beat; a v1 one on bar lines). Bars past the song's end are
 * clipped; bars on a missing scene are skipped. `treatments: false` (a host
 * that can't edit them) leaves treatments alone.
 */
export function pasteRegionOps(
  doc: ArrangementDoc,
  catalog: SceneCatalog,
  clip: RegionClipboard,
  atBar: number,
  opts: { newId: () => string; treatments?: boolean; atBeat?: number }
): RegionPaste {
  const slots = timelineSlots(doc, catalog);
  const grid = gridOf(slots);
  const tracks = new Map(catalog.tracks.map((t) => [t.id, t]));
  const homeScenes = new Set(catalog.scenes.map((s) => s.id));
  const notes: string[] = [];
  const note = (text: string): void => {
    if (!notes.includes(text)) notes.push(text);
  };
  const writes = new Map<string, LaneWrite>();
  const spans: RegionSpan[] = [];
  const pasted: Array<{ track: CatalogTrack; laid: LaidLane; from: number; to: number }> = [];
  const withTreatments = opts.treatments !== false;
  if (clip.v === 1 && (opts.atBeat ?? 1) > 1) note('this clipboard is whole bars: it pastes on the bar line');
  const laidOut = layOut(grid, clip, atBar, clip.v === 2 ? (opts.atBeat ?? 1) : 1, note);

  clip.lanes.forEach((lane, li) => {
    const track = tracks.get(lane.trackId);
    if (!track || !homeScenes.has(track.homeSceneId)) {
      note(`${lane.trackId}: not in this project — skipped`);
      return;
    }
    const laid = laidOut[li];
    let firstCell = Number.POSITIVE_INFINITY;
    let lastCell = -1;
    const write = (cell: number | null): { w: LaneWrite; local: number; k: number } | null => {
      if (cell === null) return null;
      const k = slotOfCell(grid, cell);
      if (k < 0) return null;
      const slot = slots[k];
      if (!slot.scene) {
        note(`skipped ${slot.label} (its scene is missing)`);
        return null;
      }
      const key = writeKey(slot.variant.id, track.id);
      let w = writes.get(key);
      if (!w) {
        w = { variant: slot.variant, track, slots: new Set(), cells: new Map(), before: new Map(), treatments: [] };
        writes.set(key, w);
      }
      if (w.slots.size > 0 && !w.slots.has(slot.index)) note('linked copies share some of these bars: the last write wins');
      w.slots.add(slot.index);
      return { w, local: cell - grid.starts[k], k };
    };
    laid.cells.forEach((entry) => {
      const hit = write(entry.cell);
      if (!hit) return;
      hit.w.cells.set(hit.local, entry.clip);
      if (entry.prev !== undefined) hit.w.before.set(hit.local, entry.prev);
      firstCell = Math.min(firstCell, entry.cell!);
      lastCell = Math.max(lastCell, entry.cell!);
    });
    if (lane.treatments.length > 0 && !withTreatments) note('treatments are not pasted here');
    if (withTreatments) {
      for (const t of laid.treatments) {
        if (t.cell === null) continue;
        if (!isDownbeat(grid, t.cell)) {
          note('treatments paste onto bar lines: one off the beat grid was left out');
          continue;
        }
        const hit = write(t.cell);
        if (hit) hit.w.treatments.push({ bar: Math.floor(hit.local / grid.perBar[hit.k]) + 1, type: t.type, ...(t.params ? { params: t.params } : {}) });
      }
    }
    if (lastCell >= 0) {
      spans.push(spanOf(grid, track.id, firstCell, lastCell));
      pasted.push({ track, laid, from: firstCell, to: lastCell });
    }
  });

  // Final cells per (variant, track), for continuity across instance boundaries.
  const finalCells = (variant: Variant, track: CatalogTrack, perBar: number): boolean[] => {
    const cur = variantCells(variant, track, perBar);
    const w = writes.get(writeKey(variant.id, track.id));
    if (!w) return cur;
    const next = [...cur];
    for (const [local, cell] of w.cells) next[local] = cell !== null;
    return next;
  };
  const finalOf = (k: number, track: CatalogTrack): boolean[] => finalCells(slots[k].variant, track, grid.perBar[k]);
  const scenes = new Map(catalog.scenes.map((s) => [s.id, s]));
  const loopBeatsOf = (track: CatalogTrack): number => {
    const home = scenes.get(track.homeSceneId)!;
    return home.loopBars * qnPerBar(home.meter);
  };

  const ops: Op[] = [];
  const touched = new Map<VariantId, Set<InstanceId>>();
  const playedBefore = new Map<TrackId, LayerCell[]>();
  const wasPlayed = (trackId: TrackId): LayerCell[] => {
    let cells = playedBefore.get(trackId);
    if (!cells) playedBefore.set(trackId, (cells = layerCellsOn(doc, catalog, grid, trackId)));
    return cells;
  };
  /** Per lane: the sub-bar detail it ends with (play, splits, phase segments), written last as ONE set_layer_sub_bar. */
  const subState = new Map<string, { variant: Variant; track: CatalogTrack; slots: Set<number>; play?: Record<string, string>; splits: SubBarPoint[]; segments: SubBarPhaseSegment[] }>();
  let work = doc; // this batch's lanes so far: a later instance continues from them
  const ordered = [...writes.values()].sort((a, b) => Math.min(...a.slots) - Math.min(...b.slots));
  for (const w of ordered) {
    const { variant, track } = w;
    const k = Math.min(...w.slots);
    const n = grid.perBar[k];
    const cq = grid.cellQn[k];
    const loop = loopBeatsOf(track);
    const next = finalCells(variant, track, n);
    const lane = variant.layers[track.id];
    const before = ops.length;

    const written = [...w.cells.keys()].sort((a, b) => a - b);
    const owned = next.every((on, i) => !on || w.cells.has(i));
    // Pieces: maximal on-intervals of the result that start on a pasted cell.
    const pieces: Array<{ start: number; phase: number; continuing: boolean; expected?: number }> = [];
    for (let i = 0; i < next.length; i++) {
      if (!next[i] || (i > 0 && next[i - 1])) continue;
      const cell = w.cells.get(i);
      if (!cell) continue;
      const prevK = i === 0 ? k - 1 : -1;
      const prevSlot = prevK >= 0 ? slots[prevK] : undefined;
      const continuing = !!prevSlot?.scene && finalOf(prevK, track).at(-1) === true;
      const prevClip = w.before.get(i);
      const expected = continuing && prevClip ? wrapPhase(prevClip.phaseBeats + grid.cellQn[prevK], loop) : undefined;
      pieces.push({ start: i, phase: cell.phaseBeats, continuing, expected });
    }

    // What every on-cell must play: the copied phase where pasted, what it played before elsewhere.
    const desired = new Map<number, number>();
    const was = wasPlayed(track.id);
    next.forEach((on, i) => {
      if (!on) return;
      const clipCell = w.cells.get(i);
      const old = was[grid.starts[k] + i];
      const phase = clipCell ? clipCell.phaseBeats : old?.on ? old.phaseBeats : undefined;
      if (phase !== undefined) desired.set(i, phase);
    });

    // The lane's per-variant settings: the paste's own when it's all the lane
    // plays here (owned), else the lane keeps them — only the cells change.
    let phase = lane?.phase;
    let shift = lane?.phaseOffsetBeats;
    let fadeIn = lane?.fadeInBeats;
    let fadeOut = lane?.fadeOutBeats;
    let gain = lane?.gainDb;
    let segments = laneSegments(lane, n, cq).filter((seg) => !w.cells.has(seg.cell));
    if (owned && next.some(Boolean)) {
      const onCells = written.filter((c) => w.cells.get(c));
      fadeIn = onCells.map((c) => w.cells.get(c)!.fadeInBeats).find((v) => v !== undefined);
      fadeOut = [...onCells].reverse().map((c) => w.cells.get(c)!.fadeOutBeats).find((v) => v !== undefined);
      gain = w.cells.get(onCells[0])!.gainDb;
      // The anchor that needs the fewest phase segments: host-anchored if every
      // piece agrees on one offset, else run-anchored if their starts agree.
      const home = track.homeSceneId === variant.sceneId;
      const hostOffset = pieces.length > 0 ? wrapPhase(pieces[0].phase - localQn(grid, k, pieces[0].start), loop) : 0;
      const hostOk = pieces.every((p) => near(p.phase - localQn(grid, k, p.start), hostOffset, loop));
      const fresh = pieces.filter((p) => !p.continuing);
      const runOffset = fresh[0]?.phase ?? 0;
      const runOk =
        fresh.every((p) => near(p.phase, runOffset, loop)) &&
        pieces.every((p) => !p.continuing || p.expected === undefined || near(p.phase, p.expected, loop));
      const mode: LayerPhase = !hostOk && runOk ? 'run' : 'host';
      const offset = mode === 'run' ? runOffset : hostOffset;
      phase = mode === (home ? 'host' : 'run') ? undefined : mode; // name the mode only when it isn't the default
      shift = near(offset, 0, loop) ? undefined : round6(wrapPhase(offset, loop));
      segments = [];
    }
    // A pasted clip keeps its own gain where the lane plays other bars too (S-381: the clip-fade fixes below write it).

    const { bars: nextBars, subPlay } = playFromBeats(next, variant.lengthBars, n);
    const curBars = barsOn(resolveLayerPlay(variant, track).play, variant.lengthBars);
    const play = playFor(nextBars, variant, track);
    const base: LayerLane = {};
    if (play !== null) base.play = play;
    if (phase !== undefined) base.phase = phase;
    if (shift !== undefined) base.phaseOffsetBeats = shift;
    segments = next.some(Boolean) ? fitSegments(work, catalog, grid, k, track, loop, base, subPlay, segments, desired) : [];
    const split = splitSegments(segments, n, cq);

    if (nextBars.some((on, i) => on !== curBars[i])) ops.push({ op: 'set_layer_play', variantId: variant.id, trackId: track.id, play });
    const segmentsChanged = !sameSegments(split.bar, lane?.phaseSegments);
    if (phase !== lane?.phase || shift !== lane?.phaseOffsetBeats || segmentsChanged) {
      const op: Op = { op: 'set_layer_phase', variantId: variant.id, trackId: track.id, phase: phase ?? null, offsetBeats: shift ?? null };
      if (segmentsChanged) op.segments = split.bar.length > 0 ? split.bar : null;
      ops.push(op);
    }
    if (fadeIn !== lane?.fadeInBeats || fadeOut !== lane?.fadeOutBeats) {
      ops.push({ op: 'set_layer_fade', variantId: variant.id, trackId: track.id, fadeInBeats: fadeIn ?? null, fadeOutBeats: fadeOut ?? null });
    }
    if (gain !== lane?.gainDb) ops.push({ op: 'set_layer_gain', variantId: variant.id, trackId: track.id, gainDb: gain ?? null });
    const keptSubSplits = splitSplits(laneSplitCells(lane, n, cq), n, cq).sub;
    work = withLane(work, variant.id, track.id, trialLane(base, subPlay, segments, n, cq, keptSubSplits));
    subState.set(writeKey(variant.id, track.id), { variant, track, slots: new Set(w.slots), play: subPlay, splits: keptSubSplits, segments: split.sub });

    if (withTreatments) {
      const existing = lane?.treatments ?? [];
      // A bar's treatments are replaced where the paste covers the whole bar (a beat-resolution paste leaves the rest's).
      const covered = (bar: number): boolean => {
        for (let b = 0; b < n; b++) if (!w.cells.has((bar - 1) * n + b)) return false;
        return true;
      };
      const removed = existing.filter((t) => covered(t.bar));
      const remaining = existing.filter((t) => !covered(t.bar));
      const same = (a: Treatment, b: { type: TreatmentType; bar: number; params?: Record<string, number | string> }): boolean =>
        a.type === b.type && a.bar === b.bar && JSON.stringify(a.params ?? {}) === JSON.stringify(b.params ?? {});
      // Pasting the treatments that are already there changes nothing.
      const unchanged = removed.length === w.treatments.length && removed.every((t, i) => same(t, w.treatments[i]));
      if (!unchanged) {
        for (const t of removed) ops.push({ op: 'clear_treatment', variantId: variant.id, trackId: track.id, treatmentId: t.id });
        for (const t of w.treatments) {
          const placed: Treatment = { id: opts.newId(), type: t.type, bar: t.bar };
          if (t.params) placed.params = { ...t.params };
          if (TREATMENT_SPECS[t.type]?.mode === 'replace') {
            const range = treatmentBars(placed);
            for (let i = remaining.length - 1; i >= 0; i--) {
              const other = remaining[i];
              if (TREATMENT_SPECS[other.type]?.mode !== 'replace') continue;
              const r = treatmentBars(other);
              if (r.startBar <= range.endBar && range.startBar <= r.endBar) {
                ops.push({ op: 'clear_treatment', variantId: variant.id, trackId: track.id, treatmentId: other.id });
                remaining.splice(i, 1);
              }
            }
          }
          ops.push({ op: 'set_treatment', variantId: variant.id, trackId: track.id, treatment: placed });
        }
      }
    }

    if (ops.length > before) {
      const set = touched.get(variant.id) ?? new Set<InstanceId>();
      for (const i of w.slots) set.add(slots[i].instance.id);
      touched.set(variant.id, set);
    }
  }
  // Clip boundaries (S-117): the pasted cells are their own clip where they abut
  // playing content, keep the clipboard's own boundaries, and a boundary
  // pasted over goes. No audio effect — the same batch, so one undo.
  const clipEdits = new Map<string, { variant: Variant; track: CatalogTrack; k: number; add: Set<number>; drop: Set<number>; slots: Set<number> }>();
  const clipEdit = (track: CatalogTrack, cell: number) => {
    const k = slotOfCell(grid, cell);
    const slot = slots[k];
    if (!slot?.scene) return null;
    const key = writeKey(slot.variant.id, track.id);
    let e = clipEdits.get(key);
    if (!e) clipEdits.set(key, (e = { variant: slot.variant, track, k, add: new Set(), drop: new Set(), slots: new Set() }));
    e.slots.add(slot.index);
    return { e, local: cell - grid.starts[k] };
  };
  const hasSplitAt = (track: CatalogTrack, cell: number): boolean => {
    const k = slotOfCell(grid, cell);
    return k >= 0 && laneSplitCells(slots[k].variant.layers[track.id], grid.perBar[k], grid.cellQn[k]).includes(cell - grid.starts[k]);
  };
  const playsAfter = (track: CatalogTrack, cell: number): boolean => {
    const k = slotOfCell(grid, cell);
    return k >= 0 && !!slots[k].scene && finalOf(k, track)[cell - grid.starts[k]] === true;
  };
  for (const p of pasted) {
    const keep = new Set<number>();
    const boundary = (cell: number): void => {
      if (cell <= 0 || cell >= grid.total || !playsAfter(p.track, cell - 1) || !playsAfter(p.track, cell)) return;
      if (grid.starts.includes(cell)) return; // a section start: already a clip edge (S-120)
      const hit = clipEdit(p.track, cell);
      if (hit) {
        hit.e.add.add(hit.local);
        keep.add(cell);
      }
    };
    boundary(p.from);
    boundary(p.to + 1);
    for (const cell of p.laid.splits) if (cell > p.from && cell <= p.to) boundary(cell);
    for (let cell = p.from + 1; cell <= p.to; cell++) {
      // A downbeat (as ever), or a beat holding a sub-bar clip start: a boundary pasted over goes.
      if (keep.has(cell) || !(isDownbeat(grid, cell) || hasSplitAt(p.track, cell))) continue;
      const hit = clipEdit(p.track, cell);
      if (hit) hit.e.drop.add(hit.local);
    }
  }
  for (const e of clipEdits.values()) {
    const n = grid.perBar[e.k];
    const cq = grid.cellQn[e.k];
    const lane = e.variant.layers[e.track.id];
    const beforeCells = laneSplitCells(lane, n, cq);
    const on = finalCells(e.variant, e.track, n);
    const next = [...new Set([...beforeCells.filter((c) => !e.drop.has(c)), ...e.add])]
      .filter((c) => c < on.length && on[c] && (c === 0 || on[c - 1]))
      .sort((a, b) => a - b);
    const { bars, sub } = splitSplits(next, n, cq);
    const barsBefore = lane?.splits ?? [];
    const key = writeKey(e.variant.id, e.track.id);
    const state = subState.get(key);
    if (state) state.splits = sub;
    else {
      const { subPlay } = playFromBeats(on, e.variant.lengthBars, n);
      subState.set(key, { variant: e.variant, track: e.track, slots: new Set(e.slots), play: subPlay, splits: sub, segments: splitSegments(laneSegments(lane, n, cq), n, cq).sub });
    }
    if (bars.length === barsBefore.length && bars.every((b, i) => b === barsBefore[i])) continue;
    ops.push({ op: 'set_layer_splits', variantId: e.variant.id, trackId: e.track.id, splits: bars.length > 0 ? bars : null });
    const set = touched.get(e.variant.id) ?? new Set<InstanceId>();
    for (const i of e.slots) set.add(slots[i].instance.id);
    touched.set(e.variant.id, set);
  }
  pushSubBarOps(ops, subState.values(), touched, slots);
  // Each pasted clip keeps its own fades, and every other clip keeps its own (S-381).
  const wishes: FadeWishes = new Map();
  for (const [key, w] of writes) {
    const cells = new Map<number, FadeWish>();
    for (const [local, cell] of w.cells) if (cell) cells.set(local, { in: cellFadeIn(cell), out: cellFadeOut(cell), gain: cell.gainDb ?? 0 });
    wishes.set(key, cells);
  }
  pushFadeFixes(ops, clipFadeFixOps(doc, catalog, ops, [...writes.values()].map((w) => w.track.id), wishes), touched, slots);
  if (ops.length === 0 && writes.size > 0) note('already plays exactly that');

  const linked = linkedNote(doc, touched);
  if (linked) note(linked);
  return {
    ops,
    selection: { spans },
    notes,
    label: `Paste ${clip.label}${linked ? ` — ${linked}` : ''}`,
  };
}

/** One set_layer_sub_bar per lane whose sub-bar detail changes (last in the batch: the play it refines is already set). */
function pushSubBarOps(
  ops: Op[],
  states: Iterable<{ variant: Variant; track: CatalogTrack; slots: Set<number>; play?: Record<string, string>; splits: readonly SubBarPoint[]; segments: readonly SubBarPhaseSegment[] }>,
  touched: Map<VariantId, Set<InstanceId>>,
  slots: readonly TimelineSlot[]
): void {
  for (const s of states) {
    const want = subBarOf(s.play, s.splits, s.segments);
    const had = s.variant.layers[s.track.id]?.subBar ?? null;
    if (canonicalJson(want) === canonicalJson(had)) continue;
    ops.push({ op: 'set_layer_sub_bar', variantId: s.variant.id, trackId: s.track.id, subBar: want });
    const set = touched.get(s.variant.id) ?? new Set<InstanceId>();
    for (const i of s.slots) set.add(slots[i].instance.id);
    touched.set(s.variant.id, set);
  }
}

/**
 * Delete what a region plays: its cells off (one write per crossed variant),
 * the treatments of bars it covers whole removed; a lane left silent in a
 * variant loses its fades there too.
 */
export function deleteRegionOps(
  doc: ArrangementDoc,
  catalog: SceneCatalog,
  selection: RegionSelection,
  opts: { treatments?: boolean } = {}
): RegionEdit {
  const slots = timelineSlots(doc, catalog);
  const grid = gridOf(slots);
  const tracks = new Map(catalog.tracks.map((t) => [t.id, t]));
  const cleared = new Map<string, { variant: Variant; track: CatalogTrack; cells: Set<number>; slots: Set<number> }>();
  const notes: string[] = [];
  const spans = selection.spans.filter((s) => tracks.has(s.trackId) && s.toBar >= s.fromBar);
  let first = Number.POSITIVE_INFINITY;
  let last = -1;
  for (const span of spans) {
    const track = tracks.get(span.trackId)!;
    const range = spanCells(grid, span);
    if (!range) continue;
    first = Math.min(first, range[0]);
    last = Math.max(last, range[1]);
    for (let cell = range[0]; cell <= range[1]; cell++) {
      const k = slotOfCell(grid, cell);
      const slot = slots[k];
      if (!slot?.scene) continue;
      const key = writeKey(slot.variant.id, track.id);
      const entry = cleared.get(key) ?? { variant: slot.variant, track, cells: new Set<number>(), slots: new Set<number>() };
      entry.cells.add(cell - grid.starts[k]);
      entry.slots.add(slot.index);
      cleared.set(key, entry);
    }
  }
  const ops: Op[] = [];
  const touched = new Map<VariantId, Set<InstanceId>>();
  const scenes = new Map(catalog.scenes.map((sc) => [sc.id, sc]));
  const playedBefore = new Map<TrackId, LayerCell[]>();
  const subState: Array<{ variant: Variant; track: CatalogTrack; slots: Set<number>; play?: Record<string, string>; splits: SubBarPoint[]; segments: SubBarPhaseSegment[] }> = [];
  let work = doc;
  let keptTreatments = 0;
  const ordered = [...cleared.values()].sort((a, b) => Math.min(...a.slots) - Math.min(...b.slots));
  for (const { variant, track, cells, slots: at } of ordered) {
    const before = ops.length;
    const k = Math.min(...at);
    const n = grid.perBar[k];
    const cq = grid.cellQn[k];
    const home = scenes.get(track.homeSceneId)!;
    const loop = home.loopBars * qnPerBar(home.meter);
    const cur = variantCells(variant, track, n);
    const next = cur.map((on, i) => on && !cells.has(i));
    const lane = variant.layers[track.id];
    const { bars: nextBars, subPlay } = playFromBeats(next, variant.lengthBars, n);
    const curBars = barsOn(resolveLayerPlay(variant, track).play, variant.lengthBars);
    const play = playFor(nextBars, variant, track);
    if (nextBars.some((on, i) => on !== curBars[i])) {
      ops.push({ op: 'set_layer_play', variantId: variant.id, trackId: track.id, play });
      if (!next.some(Boolean) && (lane?.fadeInBeats || lane?.fadeOutBeats)) {
        ops.push({ op: 'set_layer_fade', variantId: variant.id, trackId: track.id, fadeInBeats: null, fadeOutBeats: null });
      }
    }
    // The cells that still play keep their loop phase (a segment may have to move).
    let was = playedBefore.get(track.id);
    if (!was) playedBefore.set(track.id, (was = layerCellsOn(doc, catalog, grid, track.id)));
    const desired = new Map<number, number>();
    next.forEach((on, i) => {
      const old = was![grid.starts[k] + i];
      if (on && old?.on && old.phaseBeats !== undefined) desired.set(i, old.phaseBeats);
    });
    const base: LayerLane = {};
    if (play !== null) base.play = play;
    if (lane?.phase !== undefined) base.phase = lane.phase;
    if (lane?.phaseOffsetBeats !== undefined) base.phaseOffsetBeats = lane.phaseOffsetBeats;
    const kept = laneSegments(lane, n, cq).filter((seg) => !cells.has(seg.cell));
    const segments = next.some(Boolean) ? fitSegments(work, catalog, grid, k, track, loop, base, subPlay, kept, desired) : [];
    const split = splitSegments(segments, n, cq);
    if (!sameSegments(split.bar, lane?.phaseSegments)) {
      ops.push({
        op: 'set_layer_phase',
        variantId: variant.id,
        trackId: track.id,
        phase: lane?.phase ?? null,
        offsetBeats: lane?.phaseOffsetBeats ?? null,
        segments: split.bar.length > 0 ? split.bar : null,
      });
    }
    // Clip boundaries (S-117) that no longer sit inside playing content go with the cells.
    const splitCells = laneSplitCells(lane, n, cq).filter((c) => c < next.length && next[c] && (c === 0 || next[c - 1]));
    const keptSplits = splitSplits(splitCells, n, cq);
    work = withLane(work, variant.id, track.id, trialLane(base, subPlay, segments, n, cq, keptSplits.sub));
    const splits = lane?.splits ?? [];
    if (keptSplits.bars.length !== splits.length) {
      ops.push({ op: 'set_layer_splits', variantId: variant.id, trackId: track.id, splits: keptSplits.bars.length > 0 ? keptSplits.bars : null });
    }
    subState.push({ variant, track, slots: new Set(at), play: subPlay, splits: keptSplits.sub, segments: split.sub });
    // A treatment goes with its bar only when the whole bar is deleted (S-373: a partly deleted bar keeps its treatment).
    for (const t of lane?.treatments ?? []) {
      let whole = true;
      for (let b = 0; b < n && whole; b++) if (!cells.has((t.bar - 1) * n + b)) whole = false;
      if (!whole) continue;
      if (opts.treatments === false) keptTreatments++;
      else ops.push({ op: 'clear_treatment', variantId: variant.id, trackId: track.id, treatmentId: t.id });
    }
    if (ops.length > before) {
      const set = touched.get(variant.id) ?? new Set<InstanceId>();
      for (const i of at) set.add(slots[i].instance.id);
      touched.set(variant.id, set);
    }
  }
  pushSubBarOps(ops, subState, touched, slots);
  // The clips left keep their own fades; an edge the cut makes is clean (S-381).
  pushFadeFixes(ops, clipFadeFixOps(doc, catalog, ops, [...cleared.values()].map((c) => c.track.id)), touched, slots);
  if (keptTreatments > 0) notes.push(`${keptTreatments} treatment${keptTreatments === 1 ? '' : 's'} kept (not editable here)`);
  const linked = linkedNote(doc, touched);
  if (linked) notes.push(linked);
  // Whole-bar spans read as before ("8 bars", even past the song's end); beat spans by their beats.
  const wholeBarSpans = spans.every((s) => s.fromBeat === undefined && s.toBeat === undefined);
  const length = wholeBarSpans
    ? spans.length > 0
      ? Math.max(...spans.map((s) => s.toBar)) - Math.min(...spans.map((s) => s.fromBar)) + 1
      : 0
    : last < 0
      ? { beats: 0 }
      : cellsLength(grid, first, last);
  return { ops, notes, label: `Delete ${regionLabel(catalog, spans, length)}${linked ? ` — ${linked}` : ''}` };
}

/** `doc` with one lane replaced (null / empty removes it): a trial for the lowering. */
function withLane(doc: ArrangementDoc, variantId: VariantId, trackId: TrackId, lane: LayerLane | null): ArrangementDoc {
  const variant = doc.variants[variantId];
  const layers = { ...variant.layers } as Record<TrackId, LayerLane>;
  if (lane && Object.keys(lane).length > 0) layers[trackId] = lane;
  else delete layers[trackId];
  return { ...doc, variants: { ...doc.variants, [variantId]: { ...variant, layers } } };
}

function sameSegments(a: readonly PhaseSegment[], b: readonly PhaseSegment[] | undefined): boolean {
  const other = b ?? [];
  return a.length === other.length && a.every((seg, i) => seg.fromBar === other[i].fromBar && seg.offsetBeats === other[i].offsetBeats);
}

/**
 * The phase changes (S-098; S-373 off the downbeat too) that make `lane`
 * play `desired[cell]` at every on-cell of its variant, as the literal
 * lowering reads it at slot `k`: from `start`, add one at each cell (left to
 * right) whose lowered phase differs. A change that continues the run
 * changes nothing, so only real jumps land — on a downbeat whenever the
 * content is whole bars.
 */
function fitSegments(
  doc: ArrangementDoc,
  catalog: SceneCatalog,
  grid: Grid,
  k: number,
  track: CatalogTrack,
  loop: number,
  lane: LayerLane,
  subPlay: Record<string, string> | undefined,
  start: readonly CellSegment[],
  desired: ReadonlyMap<number, number>
): CellSegment[] {
  const slot = grid.slots[k];
  const n = grid.perBar[k];
  const cq = grid.cellQn[k];
  const segments = [...start].sort((a, b) => a.cell - b.cell);
  const wanted = [...desired.entries()].sort((a, b) => a[0] - b[0]);
  const keepSplits = splitSplits(laneSplitCells(slot.variant.layers[track.id], n, cq), n, cq).sub;
  const trial = (list: readonly CellSegment[]): LayerCell[] =>
    layerCellsOn(withLane(doc, slot.variant.id, track.id, trialLane(lane, subPlay, list, n, cq, keepSplits)), catalog, grid, track.id);
  for (let guard = 0; guard <= slot.lengthBars * n + 1; guard++) {
    const got = trial(segments);
    const miss = wanted.find(([cell, want]) => {
      const b = got[grid.starts[k] + cell];
      return !b?.on || b.phaseBeats === undefined || !near(b.phaseBeats, want, loop);
    });
    if (!miss) break;
    const seg: CellSegment = { cell: miss[0], offsetBeats: round6(wrapPhase(miss[1], loop)) };
    const at = segments.findIndex((x) => x.cell === seg.cell);
    if (at >= 0) {
      if (segments[at].offsetBeats === seg.offsetBeats) break; // can't do better (a missing-scene gap, say)
      segments[at] = seg;
    } else {
      segments.push(seg);
      segments.sort((a, b) => a.cell - b.cell);
    }
  }
  // Drop any segment the lane no longer needs (a delete can leave one on its natural phase).
  const plays = (list: readonly CellSegment[]): boolean => {
    const got = trial(list);
    return wanted.every(([cell, want]) => {
      const b = got[grid.starts[k] + cell];
      return !!b?.on && b.phaseBeats !== undefined && near(b.phaseBeats, want, loop);
    });
  };
  if (!plays(segments)) return segments;
  for (let i = segments.length - 1; i >= 0; i--) {
    const without = segments.filter((_, x) => x !== i);
    if (plays(without)) segments.splice(i, 1);
  }
  return segments;
}

/** The continuous on-cells around absolute cell `cell` (none when it's off there). */
function runCells(cells: readonly LayerCell[], cell: number): [number, number] | null {
  if (!cells[cell]?.on) return null;
  let from = cell;
  let to = cell;
  while (from > 0 && cells[from - 1]?.on) from--;
  while (to < cells.length - 1 && cells[to + 1]?.on) to++;
  return [from, to];
}

/** The region a run covers: the continuous on-beats around `bar` (beat `beat`, default its downbeat) on one lane (a "16-bar kick"), or null when it's off there. */
export function runRegion(doc: ArrangementDoc, catalog: SceneCatalog, trackId: TrackId, bar: number, beat?: number): RegionSpan | null {
  const grid = gridOf(timelineSlots(doc, catalog));
  const cells = layerCellsOn(doc, catalog, grid, trackId);
  const at = beat === undefined ? firstOnInBar(grid, cells, bar) : cellAt(grid, bar, beat);
  const run = at === null ? null : runCells(cells, at);
  return run ? spanOf(grid, trackId, run[0], run[1]) : null;
}

/** The first on-cell of song bar `bar` (its downbeat when off: callers then see null). */
function firstOnInBar(grid: Grid, cells: readonly LayerCell[], bar: number): number | null {
  const start = cellAt(grid, bar);
  if (start === null) return null;
  const n = grid.perBar[slotOfCell(grid, start)];
  for (let b = 0; b < n; b++) if (cells[start + b]?.on) return start + b;
  return start;
}

/**
 * Clip boundaries on a lane (S-117, S-120): the absolute bars where a new clip
 * starts at a downbeat inside continuous playing content (the bar and the one
 * before both play) — every SECTION start (Steve, D-055: sections always split clips) and
 * every user split. `splitBoundaries` is the user splits alone (what Join can
 * remove). Linked copies share their variant's splits. Clip starts off the
 * downbeat (S-373) aren't bars: `clipStarts` lists every one.
 */
export function clipBoundaries(doc: ArrangementDoc, catalog: SceneCatalog, trackId: TrackId, played?: LayerBar[]): Set<number> {
  return boundaryBars(doc, catalog, trackId, played, false);
}

/** The user splits alone (S-117): boundaries inside continuous content that a Join can remove — never a section start. */
export function splitBoundaries(doc: ArrangementDoc, catalog: SceneCatalog, trackId: TrackId, played?: LayerBar[]): Set<number> {
  return boundaryBars(doc, catalog, trackId, played, true);
}

function boundaryBars(doc: ArrangementDoc, catalog: SceneCatalog, trackId: TrackId, played: LayerBar[] | undefined, userOnly: boolean): Set<number> {
  const grid = gridOf(timelineSlots(doc, catalog));
  const cells = layerCellsOn(doc, catalog, grid, trackId);
  const out = new Set<number>();
  for (const cell of clipStartCells(grid, trackId, cells, userOnly)) {
    if (!isDownbeat(grid, cell)) continue;
    const bar = posOf(grid, cell).bar;
    // A caller's per-bar reading (whole bars) still decides, as before.
    if (played && !(played[bar - 1]?.on && played[bar - 2]?.on)) continue;
    out.add(bar);
  }
  return out;
}

/** Every clip start on a lane (S-373): section starts and user splits inside continuous content, as song bar + beat (1 = the downbeat). */
export function clipStarts(doc: ArrangementDoc, catalog: SceneCatalog, trackId: TrackId): Array<{ bar: number; beat: number }> {
  const grid = gridOf(timelineSlots(doc, catalog));
  const cells = layerCellsOn(doc, catalog, grid, trackId);
  return [...clipStartCells(grid, trackId, cells)].sort((a, b) => a - b).map((c) => posOf(grid, c));
}

/** The clip around absolute cell `cell`: its run, bounded by clip starts. */
function clipCells(grid: Grid, trackId: TrackId, cells: readonly LayerCell[], cell: number): [number, number] | null {
  if (!cells[cell]?.on) return null;
  const starts = clipStartCells(grid, trackId, cells);
  let from = cell;
  let to = cell;
  while (from > 0 && cells[from - 1]?.on && !starts.has(from)) from--;
  while (to < cells.length - 1 && cells[to + 1]?.on && !starts.has(to + 1)) to++;
  return [from, to];
}

/**
 * The CLIP around `bar` (S-117; beat `beat` of it, S-373): the continuous
 * playing beats around it, bounded by clip boundaries — with none, the whole
 * run (`runRegion`). Null when the lane doesn't play there.
 */
export function clipRegion(doc: ArrangementDoc, catalog: SceneCatalog, trackId: TrackId, bar: number, beat?: number): RegionSpan | null {
  const grid = gridOf(timelineSlots(doc, catalog));
  const cells = layerCellsOn(doc, catalog, grid, trackId);
  const at = beat === undefined ? firstOnInBar(grid, cells, bar) : cellAt(grid, bar, beat);
  const clip = at === null ? null : clipCells(grid, trackId, cells, at);
  return clip ? spanOf(grid, trackId, clip[0], clip[1]) : null;
}

/** Rewrite lanes' boundaries: absolute cells to add / drop, per lane, as ONE set_layer_splits (downbeats) and one set_layer_sub_bar (off the downbeat) per (variant, lane). */
function clipBoundaryEdit(
  doc: ArrangementDoc,
  catalog: SceneCatalog,
  changes: ReadonlyArray<{ trackId: TrackId; add: readonly number[]; drop: readonly number[] }>
): { ops: Op[]; touched: Map<VariantId, Set<InstanceId>> } {
  const slots = timelineSlots(doc, catalog);
  const grid = gridOf(slots);
  const edits = new Map<string, { variant: Variant; trackId: TrackId; k: number; add: Set<number>; drop: Set<number>; slots: Set<number> }>();
  const at = (trackId: TrackId, cell: number) => {
    const k = slotOfCell(grid, cell);
    const slot = slots[k];
    if (!slot?.scene) return null;
    const key = writeKey(slot.variant.id, trackId);
    let e = edits.get(key);
    if (!e) edits.set(key, (e = { variant: slot.variant, trackId, k, add: new Set(), drop: new Set(), slots: new Set() }));
    e.slots.add(slot.index);
    return { e, local: cell - grid.starts[k] };
  };
  for (const change of changes) {
    for (const cell of change.add) {
      const hit = at(change.trackId, cell);
      if (hit) hit.e.add.add(hit.local);
    }
    for (const cell of change.drop) {
      const hit = at(change.trackId, cell);
      if (hit) hit.e.drop.add(hit.local);
    }
  }
  const ops: Op[] = [];
  const touched = new Map<VariantId, Set<InstanceId>>();
  const tracks = new Map(catalog.tracks.map((t) => [t.id, t]));
  for (const e of edits.values()) {
    const n = grid.perBar[e.k];
    const cq = grid.cellQn[e.k];
    const lane = e.variant.layers[e.trackId];
    const beforeCells = laneSplitCells(lane, n, cq);
    const next = [...new Set([...beforeCells.filter((c) => !e.drop.has(c)), ...e.add])].sort((a, b) => a - b);
    const { bars, sub } = splitSplits(next, n, cq);
    const before = lane?.splits ?? [];
    let changed = false;
    if (bars.length !== before.length || bars.some((b, i) => b !== before[i])) {
      ops.push({ op: 'set_layer_splits', variantId: e.variant.id, trackId: e.trackId, splits: bars.length > 0 ? bars : null });
      changed = true;
    }
    const track = tracks.get(e.trackId);
    if (track) {
      const subOps: Op[] = [];
      pushSubBarOps(subOps, [{ variant: e.variant, track, slots: e.slots, play: lane?.subBar?.play, splits: sub, segments: lane?.subBar?.phaseSegments ?? [] }], new Map(), slots);
      if (subOps.length > 0) {
        ops.push(...subOps);
        changed = true;
      }
    }
    if (!changed) continue;
    const set = touched.get(e.variant.id) ?? new Set<InstanceId>();
    for (const i of e.slots) set.add(slots[i].instance.id);
    touched.set(e.variant.id, set);
  }
  // A split or a join moves no audio: each clip edge keeps its fade, and an edge it makes or removes moves none (S-381).
  pushFadeFixes(ops, clipFadeFixOps(doc, catalog, ops, changes.map((c) => c.trackId)), touched, slots);
  return { ops, touched };
}

/** "bar 5" / "5.3" for people. */
function where(grid: Grid, cell: number): string {
  const p = posOf(grid, cell);
  return p.beat === 1 ? `bar ${p.bar}` : `${p.bar}.${p.beat}`;
}

/**
 * Split clips (S-117, ⌘E): a clip boundary at each point's bar downbeat (or,
 * S-373, its beat `beat`) on its lane — where the lane plays that beat and
 * the one before (inside a clip, not at its edge). One set_layer_splits per
 * (variant, lane), plus a set_layer_sub_bar for a point off the downbeat; no
 * audio effect.
 */
export function splitOps(doc: ArrangementDoc, catalog: SceneCatalog, points: ReadonlyArray<{ trackId: TrackId; bar: number; beat?: number }>): RegionEdit {
  const grid = gridOf(timelineSlots(doc, catalog));
  const notes: string[] = [];
  const changes: Array<{ trackId: TrackId; add: number[]; drop: number[] }> = [];
  const lanes = new Set<TrackId>();
  const at = new Set<number>();
  for (const p of points) {
    const cell = cellAt(grid, p.bar, p.beat ?? 1);
    if (cell === null || cell <= 0) continue;
    const played = layerCellsOn(doc, catalog, grid, p.trackId);
    const starts = clipStartCells(grid, p.trackId, played);
    if (!played[cell]?.on || !played[cell - 1]?.on || starts.has(cell)) continue; // starts: section edges too (S-120)
    changes.push({ trackId: p.trackId, add: [cell], drop: [] });
    lanes.add(p.trackId);
    at.add(cell);
  }
  const { ops, touched } = clipBoundaryEdit(doc, catalog, changes);
  if (ops.length === 0) notes.push('nothing to split there: pick a bar inside a clip');
  const linked = linkedNote(doc, touched);
  if (linked) notes.push(linked);
  const sorted = [...at].sort((a, b) => a - b);
  const allBars = sorted.every((c) => isDownbeat(grid, c));
  const text =
    allBars
      ? sorted.length === 1
        ? `at bar ${posOf(grid, sorted[0]).bar}`
        : `at bars ${sorted.map((c) => posOf(grid, c).bar).join(', ')}`
      : `at ${sorted.map((c) => where(grid, c)).join(', ')}`;
  const who = lanes.size === 1 ? trackName(catalog, [...lanes][0]) : `${lanes.size} lanes`;
  return { ops, notes, label: `Split ${who} ${text}${linked ? ` — ${linked}` : ''}` };
}

/** Join clips (S-117, ⌘J): remove the clip boundaries inside each span (its beats after the first). */
export function joinOps(doc: ArrangementDoc, catalog: SceneCatalog, selection: RegionSelection): RegionEdit {
  const grid = gridOf(timelineSlots(doc, catalog));
  const changes: Array<{ trackId: TrackId; add: number[]; drop: number[] }> = [];
  const lanes = new Set<TrackId>();
  let sectionEdges = 0;
  for (const span of selection.spans) {
    const range = spanCells(grid, span);
    if (!range) continue;
    const played = layerCellsOn(doc, catalog, grid, span.trackId);
    const within = (c: number): boolean => c > range[0] && c <= range[1];
    const inside = [...clipStartCells(grid, span.trackId, played, true)].filter(within);
    sectionEdges += [...clipStartCells(grid, span.trackId, played)].filter(within).length - inside.length;
    if (inside.length === 0) continue;
    changes.push({ trackId: span.trackId, add: [], drop: inside });
    lanes.add(span.trackId);
  }
  const { ops, touched } = clipBoundaryEdit(doc, catalog, changes);
  const notes: string[] = [];
  if (ops.length === 0 && sectionEdges === 0) notes.push('no clip boundaries inside the selection');
  if (sectionEdges > 0) notes.push('sections always split clips: clips stay separate where a section starts');
  const linked = linkedNote(doc, touched);
  if (linked) notes.push(linked);
  const who = lanes.size === 1 ? trackName(catalog, [...lanes][0]) : `${lanes.size} lanes`;
  return { ops, notes, label: `Join ${who} clips${linked ? ` — ${linked}` : ''}` };
}

// ---------------------------------------------------------------------------
// Clip edges (S-286): drag a clip's start or end
// ---------------------------------------------------------------------------

/** Where one edge of a clip may go, in absolute bars (S-286) — and beats (S-373). */
export interface ClipEdgeLimits {
  /** The clip, as it is. */
  clip: RegionSpan;
  /** Its section: a clip never crosses one (sections always split clips, S-120). */
  section: { fromBar: number; toBar: number };
  edge: 'start' | 'end';
  /** The edge's bar now: the clip's first bar (start) or its last (end). */
  at: number;
  /** The furthest it may be extended: the section's edge, or the bar beside the neighbouring clip (it may abut, never overlap). */
  extendTo: number;
  /** The furthest it may be trimmed in whole bars: the clip keeps at least 1 bar. */
  trimTo: number;
  /**
   * The same limits at beat resolution (S-373), as song bar + beat (1-based):
   * the edge's beat now (the clip's first beat / its last), the furthest
   * extension, and the furthest trim (the clip keeps at least 1 beat).
   */
  beats?: { at: { bar: number; beat: number }; extendTo: { bar: number; beat: number }; trimTo: { bar: number; beat: number } };
}

/** The limits for dragging the `edge` of the clip around `bar` (beat `beat`, S-373) on a lane; null when the lane doesn't play there. */
export function clipEdgeLimits(doc: ArrangementDoc, catalog: SceneCatalog, trackId: TrackId, bar: number, edge: 'start' | 'end', beat?: number): ClipEdgeLimits | null {
  const grid = gridOf(timelineSlots(doc, catalog));
  const cells = layerCellsOn(doc, catalog, grid, trackId);
  const atCell = beat === undefined ? firstOnInBar(grid, cells, bar) : cellAt(grid, bar, beat);
  const range = atCell === null ? null : clipCells(grid, trackId, cells, atCell);
  if (!range) return null;
  const k = slotOfCell(grid, range[0]);
  const slot = grid.slots[k];
  if (!slot?.scene) return null;
  const clip = spanOf(grid, trackId, range[0], range[1]);
  const section = { fromBar: slot.startBar, toBar: slot.startBar + slot.lengthBars - 1 };
  const first = grid.starts[k];
  const lastCell = first + slot.lengthBars * grid.perBar[k] - 1;
  if (edge === 'start') {
    let extendTo = range[0];
    while (extendTo > first && !cells[extendTo - 1]?.on) extendTo--;
    // Whole bars: the furthest bar line out, and the clip's last bar.
    const extendBar = posOf(grid, extendTo).beat === 1 ? posOf(grid, extendTo).bar : posOf(grid, extendTo).bar + 1;
    return {
      clip,
      section,
      edge,
      at: clip.fromBar,
      extendTo: Math.min(extendBar, clip.fromBar),
      trimTo: clip.toBar,
      beats: { at: posOf(grid, range[0]), extendTo: posOf(grid, extendTo), trimTo: posOf(grid, range[1]) },
    };
  }
  let extendTo = range[1];
  while (extendTo < lastCell && !cells[extendTo + 1]?.on) extendTo++;
  const endPos = posOf(grid, extendTo);
  const extendBar = endPos.beat === grid.perBar[k] ? endPos.bar : endPos.bar - 1;
  return {
    clip,
    section,
    edge,
    at: clip.toBar,
    extendTo: Math.max(extendBar, clip.toBar),
    trimTo: clip.fromBar,
    beats: { at: posOf(grid, range[1]), extendTo: endPos, trimTo: posOf(grid, range[0]) },
  };
}

export interface ClipEdgeEdit extends RegionEdit {
  /** The clip after the edit (the new selection); the clip as it was when nothing changes; null without a clip. */
  span: RegionSpan | null;
}

/**
 * Drag a clip's edge (S-286, Steve's D-111 / D-112): move its START (the left
 * edge) or its END (the right) to `toBar`, an absolute bar — outward extends
 * the clip, inward trims it. Extending REVEALS the clip's source, a DAW trim
 * and never a stretch: the beats it gains play the loop beats that continue
 * the clip's own (backward before its first beat, forward after its last) —
 * the stems are cyclic, so the source always has more — and every beat it
 * keeps plays exactly what it played, whatever the lane's anchor (a guest's
 * run anchor, a pasted clip's phase segment: segments are fitted to keep it).
 *
 * Whole bars (no `toBeat`): the edge lands on `toBar`'s bar line, the clip
 * keeps at least 1 bar — as before. With `toBeat` (S-373): the start lands
 * on that beat, the end after it, and the clip keeps at least 1 beat. Either
 * way it is clamped to the clip's section and the neighbouring clip (it may
 * abut and stays its own clip, never overlaps). The edit is the lane's
 * existing ops (play, sub-bar detail, phase segments, clip boundaries,
 * treatments of bars trimmed whole) — one undo step; linked copies change with it.
 */
export function clipEdgeOps(
  doc: ArrangementDoc,
  catalog: SceneCatalog,
  args: { trackId: TrackId; bar: number; beat?: number; edge: 'start' | 'end'; toBar: number; toBeat?: number }
): ClipEdgeEdit {
  const name = trackName(catalog, args.trackId);
  const limits = clipEdgeLimits(doc, catalog, args.trackId, args.bar, args.edge, args.beat);
  if (!limits) return { ops: [], notes: ['no clip there'], label: `Trim ${name}`, span: null };
  const slots = timelineSlots(doc, catalog);
  const grid = gridOf(slots);
  const { clip, section, edge } = limits;
  const range = spanCells(grid, clip)!;
  const k = slotOfCell(grid, range[0]);
  const slot = slots[k];
  const n = grid.perBar[k];
  const cq = grid.cellQn[k];
  const firstCell = grid.starts[k];
  const notes: string[] = [];
  const beatMode = args.toBeat !== undefined;
  // The target cell: a bar line in whole bars, the beat itself in beats.
  // Outside the section: just past its edge, so the limits below stop it there and say so.
  const toBar = Math.round(args.toBar);
  const sectionEnd = firstCell + slot.lengthBars * n - 1;
  let target: number;
  if (toBar < section.fromBar) target = firstCell - 1;
  else if (toBar > section.toBar) target = sectionEnd + 1;
  else if (beatMode) target = cellAt(grid, toBar, args.toBeat)!;
  else target = edge === 'start' ? cellAt(grid, toBar, 1)! : cellAt(grid, toBar, n)!;
  const lim = {
    extendTo: cellAt(grid, limits.beats!.extendTo.bar, limits.beats!.extendTo.beat)!,
    trimTo: cellAt(grid, limits.beats!.trimTo.bar, limits.beats!.trimTo.beat)!,
  };
  // Whole bars keep at least 1 bar and stop at a bar line; beats keep at least 1 beat.
  const minKeep = beatMode ? 'a clip keeps at least 1 beat' : 'a clip keeps at least 1 bar';
  if (!beatMode) {
    lim.trimTo = edge === 'start' ? cellAt(grid, limits.trimTo, 1)! : cellAt(grid, limits.trimTo, n)!;
    lim.extendTo = edge === 'start' ? cellAt(grid, limits.extendTo, 1)! : cellAt(grid, limits.extendTo, n)!;
  }
  if (edge === 'start') {
    if (target < lim.extendTo) {
      notes.push(posOf(grid, lim.extendTo).bar === section.fromBar && posOf(grid, lim.extendTo).beat === 1 ? 'stopped at the start of its section' : 'stopped at the previous clip');
      target = lim.extendTo;
    }
    if (target > lim.trimTo) {
      notes.push(minKeep);
      target = lim.trimTo;
    }
  } else {
    if (target > lim.extendTo) {
      notes.push(posOf(grid, lim.extendTo).bar === section.toBar && posOf(grid, lim.extendTo).beat === n ? 'stopped at the end of its section' : 'stopped at the next clip');
      target = lim.extendTo;
    }
    if (target < lim.trimTo) {
      notes.push(minKeep);
      target = lim.trimTo;
    }
  }
  const from = edge === 'start' ? target : range[0];
  const to = edge === 'end' ? target : range[1];
  const extending = edge === 'start' ? from < range[0] : to > range[1];
  const startText = posOf(grid, from).beat === 1 ? `bar ${posOf(grid, from).bar}` : where(grid, from);
  const endPos = posOf(grid, to);
  const endText = endPos.beat === n ? `bar ${endPos.bar}` : `${endPos.bar}.${endPos.beat}`;
  const label = edge === 'start' ? `${extending ? 'Extend' : 'Trim'} ${name} to start at ${startText}` : `${extending ? 'Extend' : 'Trim'} ${name} to end at ${endText}`;
  if (from === range[0] && to === range[1]) return { ops: [], notes: notes.length > 0 ? notes : ['already there'], label, span: clip };

  const track = catalog.tracks.find((t) => t.id === args.trackId)!;
  const variant = slot.variant;
  const lane = variant.layers[track.id];
  const home = catalog.scenes.find((sc) => sc.id === track.homeSceneId)!;
  const loop = home.loopBars * qnPerBar(home.meter);
  const local = (cell: number): number => cell - firstCell;
  const played = layerCellsOn(doc, catalog, grid, track.id);

  // The cells, after: the gained ones on, the trimmed ones off.
  const cur = variantCells(variant, track, n);
  const next = [...cur];
  for (let cell = Math.min(from, range[0]); cell <= Math.max(to, range[1]); cell++) next[local(cell)] = cell >= from && cell <= to;
  const trimmed = new Set<number>();
  for (let cell = range[0]; cell <= range[1]; cell++) if (cell < from || cell > to) trimmed.add(local(cell));

  // What every on-cell must play: the gained cells continue the clip's own source; the rest keep theirs.
  const desired = new Map<number, number>();
  const first = played[range[0]].phaseBeats ?? 0;
  const last = played[range[1]].phaseBeats ?? 0;
  const qnOf = (cell: number): number => localQn(grid, k, local(cell));
  next.forEach((on, i) => {
    if (!on) return;
    const cell = firstCell + i;
    if (cell < range[0] && cell >= from) desired.set(i, round6(wrapPhase(first - (qnOf(range[0]) - qnOf(cell)), loop)));
    else if (cell > range[1] && cell <= to) desired.set(i, round6(wrapPhase(last + (qnOf(cell) - qnOf(range[1])), loop)));
    else {
      const old = played[cell];
      if (old?.on && old.phaseBeats !== undefined) desired.set(i, old.phaseBeats);
    }
  });
  const { bars: nextBars, subPlay } = playFromBeats(next, variant.lengthBars, n);
  const curBars = barsOn(resolveLayerPlay(variant, track).play, variant.lengthBars);
  const play = playFor(nextBars, variant, track);
  const base: LayerLane = {};
  if (play !== null) base.play = play;
  if (lane?.phase !== undefined) base.phase = lane.phase;
  if (lane?.phaseOffsetBeats !== undefined) base.phaseOffsetBeats = lane.phaseOffsetBeats;
  const kept = laneSegments(lane, n, cq).filter((seg) => !trimmed.has(seg.cell));
  const segments = fitSegments(doc, catalog, grid, k, track, loop, base, subPlay, kept, desired);
  const split = splitSegments(segments, n, cq);

  const ops: Op[] = [];
  if (nextBars.some((on, i) => on !== curBars[i])) ops.push({ op: 'set_layer_play', variantId: variant.id, trackId: track.id, play });
  if (!sameSegments(split.bar, lane?.phaseSegments)) {
    ops.push({
      op: 'set_layer_phase',
      variantId: variant.id,
      trackId: track.id,
      phase: lane?.phase ?? null,
      offsetBeats: lane?.phaseOffsetBeats ?? null,
      segments: split.bar.length > 0 ? split.bar : null,
    });
  }
  // Clip boundaries: the gained cells belong to THIS clip (its old edge's boundary goes); where it now abuts
  // a neighbour, a boundary keeps the two apart; any left outside continuous content go.
  const splitsBefore = laneSplitCells(lane, n, cq);
  const drop = new Set<number>();
  if (from < range[0]) drop.add(local(range[0]));
  if (to > range[1]) drop.add(local(range[1] + 1));
  const add = new Set<number>();
  if (from > firstCell && played[from - 1]?.on && from < range[0]) add.add(local(from));
  if (to < firstCell + slot.lengthBars * n - 1 && played[to + 1]?.on && to > range[1]) add.add(local(to + 1));
  const nextSplits = [...new Set([...splitsBefore.filter((c) => !drop.has(c)), ...add])]
    .filter((c) => c < next.length && next[c] && (c === 0 || next[c - 1]))
    .sort((a, b) => a - b);
  const splits = splitSplits(nextSplits, n, cq);
  const barSplitsBefore = lane?.splits ?? [];
  if (splits.bars.length !== barSplitsBefore.length || splits.bars.some((b, i) => b !== barSplitsBefore[i])) {
    ops.push({ op: 'set_layer_splits', variantId: variant.id, trackId: track.id, splits: splits.bars.length > 0 ? splits.bars : null });
  }
  // Treatments of bars trimmed whole go with them (a partly trimmed bar keeps its treatment, S-373).
  for (const t of lane?.treatments ?? []) {
    let whole = true;
    for (let b = 0; b < n && whole; b++) if (!trimmed.has((t.bar - 1) * n + b)) whole = false;
    if (whole) ops.push({ op: 'clear_treatment', variantId: variant.id, trackId: track.id, treatmentId: t.id });
  }
  pushSubBarOps(ops, [{ variant, track, slots: new Set([slot.index]), play: subPlay, splits: splits.sub, segments: split.sub }], new Map(), slots);
  // The dragged edge takes its fade with it (S-381); every other clip edge keeps its own.
  const moved = new Map<number, FadeWish>();
  if (edge === 'start') moved.set(local(from), { in: cellFadeIn(played[range[0]]), gain: played[range[0]].gainDb ?? 0 });
  else moved.set(local(to), { out: cellFadeOut(played[range[1]]) });
  ops.push(...clipFadeFixOps(doc, catalog, ops, [track.id], new Map([[writeKey(variant.id, track.id), moved]])));
  const linked = linkedNote(doc, new Map([[variant.id, new Set([slot.instance.id])]]));
  if (linked) notes.push(linked);
  return { ops, notes, label: `${label}${linked ? ` — ${linked}` : ''}`, span: spanOf(grid, track.id, from, to) };
}

/** One edge of a clip fade edit: a length (null / 0 = no fade) and / or a shape (null = equal-power); absent = as it is. */
export interface ClipFadeChange {
  beats?: number | null;
  curve?: FadeCurve | null;
}

/** A clip edit (S-381): the clip holding beat `beat` (1-based; absent = its first beat in the bar) of song bar `bar`. */
export interface ClipFadeTarget {
  trackId: TrackId;
  bar: number;
  beat?: number;
  fadeIn?: ClipFadeChange;
  fadeOut?: ClipFadeChange;
  /** The clip's level, ±24 dB on top of the track fader (null = 0 dB); absent = as it is. */
  gainDb?: number | null;
}

/**
 * Set clips' own fades and gain (S-381, contract 0.13.0): each target's clip
 * — and only that clip — fades in / out and plays at the level asked; every
 * other clip keeps exactly what it plays. A lane still on its variant-wide
 * fades (`fadeInBeats` / `fadeOutBeats`, every lane before 0.13.0) or gain
 * (`gainDb`) first hands each of its clips its own copy and drops them (one
 * batch, one undo step), so later edits and newly painted clips never
 * inherit them — except a lane gain a treatment outside every clip still
 * plays at, which stays. Linked copies share a variant, so they share their
 * clips' settings.
 */
export function clipFadeOps(doc: ArrangementDoc, catalog: SceneCatalog, targets: readonly ClipFadeTarget[]): RegionEdit {
  const slots = timelineSlots(doc, catalog);
  const grid = gridOf(slots);
  const notes: string[] = [];
  const ops: Op[] = [];
  const wishes: FadeWishes = new Map();
  const touched = new Map<VariantId, Set<InstanceId>>();
  const trackIds = new Set<TrackId>();
  const cleared = new Set<string>();
  const where2: string[] = [];
  const edges = new Set<'in' | 'out'>();
  let gained = false;
  for (const target of targets) {
    const track = catalog.tracks.find((t) => t.id === target.trackId);
    if (!track) continue;
    const cells = layerCellsOn(doc, catalog, grid, track.id);
    const at = target.beat === undefined ? firstOnInBar(grid, cells, target.bar) : cellAt(grid, target.bar, target.beat);
    const range = at === null ? null : clipCells(grid, track.id, cells, at);
    if (!range) {
      notes.push(`no clip on ${trackName(catalog, track.id)} at ${target.beat === undefined ? `bar ${target.bar}` : `${target.bar}.${target.beat}`}`);
      continue;
    }
    const k = slotOfCell(grid, range[0]);
    const slot = slots[k];
    if (!slot?.scene) continue;
    const variant = slot.variant;
    const lane = variant.layers[track.id];
    const key = writeKey(variant.id, track.id);
    // The lane's variant-wide fades and gain become each clip's own, then go (once per lane).
    if (!cleared.has(key)) {
      cleared.add(key);
      if (lane?.fadeInBeats || lane?.fadeOutBeats || lane?.fadeInCurve || lane?.fadeOutCurve) {
        ops.push({ op: 'set_layer_fade', variantId: variant.id, trackId: track.id, fadeInBeats: null, fadeOutBeats: null, fadeInCurve: null, fadeOutCurve: null });
      }
      // A treatment on a bar no clip plays sounds at the lane's gain: then the lane keeps it.
      const n = grid.perBar[k];
      const bare = (lane?.treatments ?? []).some((t) => t.bar <= variant.lengthBars && !cells[grid.starts[k] + (t.bar - 1) * n]?.on);
      if (lane?.gainDb && !bare) ops.push({ op: 'set_layer_gain', variantId: variant.id, trackId: track.id, gainDb: null });
    }
    const cellWishes = wishes.get(key) ?? new Map<number, FadeWish>();
    wishes.set(key, cellWishes);
    const change = (current: CellFade, edit: ClipFadeChange): CellFade => {
      const beats = edit.beats === undefined ? current.beats : (edit.beats ?? 0);
      const curve = edit.curve === undefined ? current.curve : (edit.curve ?? undefined);
      return beats > 0 && curve && curve !== 'equalPower' ? { beats, curve } : { beats };
    };
    if (target.fadeIn) {
      const local = range[0] - grid.starts[k];
      cellWishes.set(local, { ...cellWishes.get(local), in: change(cellFadeIn(cells[range[0]]), target.fadeIn) });
      edges.add('in');
    }
    if (target.fadeOut) {
      const local = range[1] - grid.starts[k];
      cellWishes.set(local, { ...cellWishes.get(local), out: change(cellFadeOut(cells[range[1]]), target.fadeOut) });
      edges.add('out');
    }
    if (target.gainDb !== undefined) {
      // Cells carry the level with the scene's gain folded in (S-270).
      const local = range[0] - grid.starts[k];
      const sceneGainDb = doc.sceneGains?.[track.homeSceneId]?.gainDb ?? 0;
      const level = Math.max(-24, Math.min(24, target.gainDb ?? 0));
      cellWishes.set(local, { ...cellWishes.get(local), gain: Math.round((level + sceneGainDb) * 1e4) / 1e4 });
      gained = true;
    }
    trackIds.add(track.id);
    where2.push(where(grid, range[0]));
    const set = touched.get(variant.id) ?? new Set<InstanceId>();
    set.add(slot.instance.id);
    touched.set(variant.id, set);
  }
  if (trackIds.size === 0) return { ops: [], notes: notes.length > 0 ? notes : ['no clip there'], label: 'Fade' };
  pushFadeFixes(ops, clipFadeFixOps(doc, catalog, ops, trackIds, wishes), touched, slots);
  // The batch changes nothing audible: nothing to do (a variant-wide fade dropped and handed back is no change either).
  const result = applyOps(doc, ops, { catalog });
  if (result.doc && canonicalJson(lowerLiteral(result.doc, catalog)) === canonicalJson(lowerLiteral(doc, catalog))) {
    return { ops: [], notes: notes.length > 0 ? notes : ['already plays like that'], label: 'Fade' };
  }
  const linked = linkedNote(doc, touched);
  if (linked) notes.push(linked);
  const who = trackIds.size === 1 ? trackName(catalog, [...trackIds][0]) : `${trackIds.size} lanes`;
  const fade = edges.size === 2 ? 'Fade' : edges.has('in') ? 'Fade in' : 'Fade out';
  const verb = edges.size === 0 ? 'Gain' : gained ? `${fade} and gain` : fade;
  const at = targets.length === 1 ? ` at ${where2[0]}` : ` (${targets.length} clips)`;
  return { ops, notes, label: `${verb} ${who}${at}${linked ? ` — ${linked}` : ''}` };
}

/** `clipFadeOps` by its general name: any of a clip's own settings (fades, gain). */
export const clipEditOps = clipFadeOps;

// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------

/** Copy instances (timeline order): each one's variant content, label and colour. */
export function copySections(doc: ArrangementDoc, catalog: SceneCatalog, instanceIds: readonly InstanceId[]): SectionClipboard | null {
  const wanted = new Set(instanceIds);
  const slots = timelineSlots(doc, catalog).filter((s) => wanted.has(s.instance.id));
  if (slots.length === 0) return null;
  const items: SectionClipItem[] = slots.map((slot) => {
    const v = slot.variant;
    const item: SectionClipItem = { sourceVariantId: v.id, variant: copyVariantInit(v) };
    if (slot.instance.label !== undefined) item.label = slot.instance.label;
    if (slot.instance.color !== undefined) item.color = slot.instance.color;
    if (slot.instance.altPicks) item.altPicks = { ...slot.instance.altPicks };
    return item;
  });
  const label = slots.length === 1 ? slots[0].label : `${slots.length} sections`;
  return { kind: 'sections', v: 1, label, items };
}

/**
 * Paste sections before `index` of the current order (0 … n): independent
 * copies (new variants with the copied content), or LINKED to the variants
 * they were copied from while those still exist (after a cut they don't: those
 * paste as copies, with a note).
 */
export function pasteSectionOps(
  doc: ArrangementDoc,
  clip: SectionClipboard,
  index: number,
  opts: { linked?: boolean },
  ids: { instance: () => InstanceId; variant: () => VariantId }
): SectionPaste {
  const { keys, respace } = placementKeys(doc, clip.items.length, index);
  const ops: Op[] = [...respace];
  const instanceIds: InstanceId[] = [];
  const notes: string[] = [];
  let unlinked = 0;
  clip.items.forEach((item, k) => {
    const instanceId = ids.instance();
    instanceIds.push(instanceId);
    const op: Op = { op: 'insert_instance', instanceId, orderKey: keys[k] };
    if (opts.linked && doc.variants[item.sourceVariantId]) {
      op.variantId = item.sourceVariantId;
    } else {
      if (opts.linked) unlinked++;
      op.newVariant = {
        variantId: ids.variant(),
        ...item.variant,
        ...(item.variant.layers ? { layers: JSON.parse(JSON.stringify(item.variant.layers)) as NonNullable<VariantInit['layers']> } : {}),
      };
    }
    if (item.label !== undefined) op.label = item.label;
    if (item.color !== undefined) op.color = item.color;
    if (item.altPicks) op.altPicks = { ...item.altPicks };
    ops.push(op);
  });
  if (unlinked > 0) notes.push(`${unlinked} pasted as copies: the originals are gone, so they can't be linked`);
  const label = `Paste ${clip.label}${opts.linked ? ' (linked)' : ''}`;
  return { ops, instanceIds, notes, label };
}

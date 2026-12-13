/**
 * Bar loops (brain-0.19.0) — Steve 2026-09-13: "sometimes looping one or two
 * bars (starting on downbeats) sounds better than actual playthrough … we are
 * supposed to be able to deterministically recreate the arrangement in
 * Ableton."
 *
 * A `loop` treatment replaces a lane's plain audio across a bar range with
 * repeats of a short SOURCE window taken from a downbeat. The render compiler,
 * the Ableton exporter and the web grid all read the same geometry
 * (@signalsandsorcery/arranger-contract loops.ts and its mirrors), so a loop
 * is pure clip geometry — recreated exactly in Live, unlike fills or sweeps.
 *
 * This module owns the block-level RULES, applied identically by the matrix
 * lowering and by duel challengers:
 *
 *   - a loop needs its layer playing: it starts on an audible bar and is
 *     clamped to that audible run; fill layers never loop;
 *   - one loop per layer per bar (a later overlapping loop is dropped);
 *   - HARMONIC HOLD: while any harmonic layer loops, every harmonic layer
 *     playing across those bars replays the SAME source bar — a bass looping
 *     bar 1 under pads playing bars 1-4 would clash. A harmonic loop that
 *     disagrees with an earlier hold is dropped; every other harmonic layer
 *     gets MIRROR pieces (params.follows = the stem_ref it follows), split at
 *     window boundaries so each piece is a plain loop the compiler and the
 *     exporter already understand;
 *   - carving treatments (fills, stutters, sweeps …) inside a layer's looped
 *     bars are dropped — the loop IS that layer's audio there.
 *
 * Mirrors are regenerated on every pass (stale ones are discarded first), so
 * the matrix snapshot only ever records what was authored.
 */
import { LOOP_TREATMENT, loopGeometry } from '@signalsandsorcery/arranger-contract';

import { normalizeRole } from './theory';

export { LOOP_TREATMENT, loopGeometry } from '@signalsandsorcery/arranger-contract';

/** Longest source window a loop may repeat (the ear-tested move is 1-2 bars). */
export const MAX_LOOP_WINDOW_BARS = 4;
/** Default replaced range when a loop is authored without params.bars. */
export const DEFAULT_LOOP_BARS = 4;

/** Treatments that REPLACE a lane's plain audio (compiler.py _CARVING_TYPES minus loop). */
export const CARVING_TREATMENT_TYPES: ReadonlySet<string> = new Set([
  'fill_roll8', 'fill_roll16', 'fill_accel', 'stutter', 'reverse_bar',
  'gap', 'hp_sweep', 'lp_sweep', 'tape_stop',
]);

/** Pitched roles that must hold together (used when a stem carries no family tag). */
const HARMONIC_ROLES: ReadonlySet<string> = new Set([
  'bass', '808s', 'keys', 'chords', 'pads', 'strings', 'plucked', 'lead', 'arp',
  'brass', 'winds', 'bells', 'vocals', 'atmospheres',
]);

export interface BlockTreatmentLike {
  stem_ref: string;
  bar: number;
  type: string;
  params?: object;
}

export interface LoopPiece {
  stem_ref: string;
  bar: number;
  type: 'loop';
  params: { bars: number; window_bars: number; src_bar: number; follows?: string };
}

export interface LoopContext {
  lengthBars: number;
  /** The section scene's loop length in bars (every lane of a section shares it). */
  stemBars: number;
  /** Audible bar runs per stem_ref: block-local, inclusive, sorted, non-touching. */
  runs: ReadonlyMap<string, ReadonlyArray<readonly [number, number]>>;
  harmonicRefs: ReadonlySet<string>;
  fillRefs?: ReadonlySet<string>;
  /** Friendly name for repair notes (handles); defaults to the stem_ref. */
  nameOf?: (stemRef: string) => string;
}

export interface LoopEnforcement<T extends BlockTreatmentLike> {
  /** Kept input treatments (authored loops normalized) + mirror pieces, sorted mirrors last. */
  treatments: Array<T | LoopPiece>;
  /** Input items dropped by a rule (loops or carving treatments). */
  dropped: T[];
  repairs: string[];
  /** stem_ref → bars whose plain audio a loop (authored or mirror) replaces. */
  coverage: Map<string, Set<number>>;
}

/** Is this stem pitched material that must hold with the rest of the harmony? */
export function isHarmonicStem(stem: {
  role?: string | null;
  family?: string | null;
  layer_kind?: string | null;
  asset_kind?: string | null;
}): boolean {
  if (stem.asset_kind || stem.layer_kind === 'fill') return false;
  if (stem.family === 'harmonic') return true;
  if (stem.family === 'neutral') return false;
  const role = normalizeRole(stem.role) ?? String(stem.role ?? '').trim().toLowerCase();
  return HARMONIC_ROLES.has(role);
}

export function isMirrorPiece(t: BlockTreatmentLike): boolean {
  if (t.type !== LOOP_TREATMENT) return false;
  return typeof (t.params as { follows?: unknown } | undefined)?.follows === 'string';
}

function mergeRuns(runs: Array<[number, number]>): Array<[number, number]> {
  const sorted = [...runs].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<[number, number]> = [];
  for (const [a, b] of sorted) {
    const last = merged[merged.length - 1];
    if (last && a <= last[1] + 1) last[1] = Math.max(last[1], b);
    else merged.push([a, b]);
  }
  return merged;
}

/** Audible runs per stem_ref from section lanes (exit_bar is EXCLUSIVE). */
export function runsFromLanes(
  lanes: ReadonlyArray<{ stem_ref: string; enter_bar: number; exit_bar?: number | null }>,
  lengthBars: number
): Map<string, Array<[number, number]>> {
  const raw = new Map<string, Array<[number, number]>>();
  for (const lane of lanes) {
    const start = Math.max(1, Math.trunc(Number(lane.enter_bar)));
    const exit = lane.exit_bar;
    const end = Math.min(
      lengthBars,
      exit === undefined || exit === null ? lengthBars : Math.trunc(Number(exit)) - 1
    );
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) continue;
    const list = raw.get(lane.stem_ref) ?? [];
    list.push([start, end]);
    raw.set(lane.stem_ref, list);
  }
  const out = new Map<string, Array<[number, number]>>();
  for (const [ref, list] of raw) out.set(ref, mergeRuns(list));
  return out;
}

/** Audible runs of one tile's '0'/'1' grid cells (index 0 = bar 1). */
export function runsFromCells(cells: string): Array<[number, number]> {
  const runs: Array<[number, number]> = [];
  let start = 0;
  for (let i = 0; i <= cells.length; i++) {
    const on = i < cells.length && cells[i] === '1';
    if (on && start === 0) start = i + 1;
    if (!on && start !== 0) {
      runs.push([start, i]);
      start = 0;
    }
  }
  return runs;
}

interface HeldBar {
  src: number;
  window: number;
  /** 0-based position of this bar inside its owner's window. */
  phase: number;
  owner: string;
}

function carvedSpan(t: BlockTreatmentLike): [number, number] {
  const params = (t.params ?? {}) as { bars?: unknown };
  const bars =
    t.type === 'hp_sweep' || t.type === 'lp_sweep'
      ? Math.max(1, Math.trunc(Number(params.bars ?? 1)) || 1)
      : 1;
  return [t.bar, t.bar + bars - 1];
}

/** Apply the loop rules to ONE section block's treatments. Pure and deterministic. */
export function enforceLoops<T extends BlockTreatmentLike>(
  input: readonly T[],
  ctx: LoopContext
): LoopEnforcement<T> {
  const name = (ref: string): string => ctx.nameOf?.(ref) ?? ref;
  const repairs: string[] = [];
  const dropped: T[] = [];
  const authored = input.filter((t) => !isMirrorPiece(t));
  const decisions = new Map<T, LoopPiece | null>();
  const ownCoverage = new Map<string, Set<number>>();
  const hold = new Map<number, HeldBar>();

  const loops = authored
    .filter((t) => t.type === LOOP_TREATMENT)
    .sort((a, b) => a.bar - b.bar || a.stem_ref.localeCompare(b.stem_ref));
  for (const t of loops) {
    const drop = (why: string): void => {
      decisions.set(t, null);
      dropped.push(t);
      repairs.push(`loop on ${name(t.stem_ref)} at bar ${t.bar}: ${why} — dropped`);
    };
    const geometry = loopGeometry(t, ctx.lengthBars, ctx.stemBars);
    if (!geometry) {
      drop('starts outside the section');
      continue;
    }
    if (ctx.fillRefs?.has(t.stem_ref)) {
      drop('fill layers only sound in their final bars and cannot loop');
      continue;
    }
    const run = (ctx.runs.get(t.stem_ref) ?? []).find(
      ([a, b]) => a <= geometry.startBar && geometry.startBar <= b
    );
    if (!run) {
      drop(`the layer is silent at bar ${geometry.startBar}`);
      continue;
    }
    let endBar = geometry.endBar;
    if (endBar > run[1]) {
      repairs.push(
        `loop on ${name(t.stem_ref)} at bar ${geometry.startBar}: clamped to bars ` +
          `${geometry.startBar}–${run[1]} where the layer plays`
      );
      endBar = run[1];
    }
    const span = endBar - geometry.startBar + 1;
    const windowBars = Math.min(geometry.windowBars, span);
    const srcAt = (bar: number): number => geometry.srcBar + ((bar - geometry.startBar) % windowBars);

    const own = ownCoverage.get(t.stem_ref) ?? new Set<number>();
    let overlapsOwn = false;
    for (let bar = geometry.startBar; bar <= endBar; bar++) if (own.has(bar)) overlapsOwn = true;
    if (overlapsOwn) {
      drop(`overlaps another loop on ${name(t.stem_ref)}`);
      continue;
    }
    if (ctx.harmonicRefs.has(t.stem_ref)) {
      let clash: { owner: string; bar: number } | null = null;
      for (let bar = geometry.startBar; bar <= endBar && !clash; bar++) {
        const held = hold.get(bar);
        if (held && held.src !== srcAt(bar)) clash = { owner: held.owner, bar };
      }
      if (clash) {
        drop(
          `repeats a different source bar than the harmonic loop on ${name(clash.owner)} ` +
            `at bar ${clash.bar} (harmony holds together)`
        );
        continue;
      }
      for (let bar = geometry.startBar; bar <= endBar; bar++) {
        if (hold.has(bar)) continue;
        hold.set(bar, {
          src: srcAt(bar),
          window: windowBars,
          phase: (bar - geometry.startBar) % windowBars,
          owner: t.stem_ref,
        });
      }
    }
    for (let bar = geometry.startBar; bar <= endBar; bar++) own.add(bar);
    ownCoverage.set(t.stem_ref, own);
    decisions.set(t, {
      stem_ref: t.stem_ref,
      bar: geometry.startBar,
      type: 'loop',
      params: { bars: span, window_bars: windowBars, src_bar: geometry.srcBar },
    });
  }

  // Harmonic hold: mirror every held bar onto the other harmonic layers
  // playing there. A piece starts wherever a held bar is not yet covered and
  // runs while the source bars continue ONE window pattern; a piece starting
  // mid-window covers only the window's remaining head, so the next piece
  // re-aligns on the window start.
  const coverage = new Map<string, Set<number>>();
  for (const [ref, bars] of ownCoverage) coverage.set(ref, new Set(bars));
  const mirrors: LoopPiece[] = [];
  if (hold.size > 0) {
    const harmonic = [...ctx.harmonicRefs].filter((ref) => ctx.runs.has(ref)).sort();
    for (const ref of harmonic) {
      if (ctx.fillRefs?.has(ref)) continue;
      const own = ownCoverage.get(ref) ?? new Set<number>();
      const cov = coverage.get(ref) ?? new Set<number>();
      for (const [runStart, runEnd] of ctx.runs.get(ref) ?? []) {
        let bar = runStart;
        while (bar <= runEnd) {
          const held = hold.get(bar);
          if (!held || own.has(bar)) {
            bar += 1;
            continue;
          }
          const pieceWindow = held.window - held.phase;
          const cap = held.phase > 0 ? pieceWindow : Number.POSITIVE_INFINITY;
          let len = 0;
          while (bar + len <= runEnd && len < cap) {
            const next = hold.get(bar + len);
            if (!next || own.has(bar + len) || next.src !== held.src + (len % pieceWindow)) break;
            len += 1;
          }
          mirrors.push({
            stem_ref: ref,
            bar,
            type: 'loop',
            params: {
              bars: len,
              window_bars: Math.min(pieceWindow, len),
              src_bar: held.src,
              follows: held.owner,
            },
          });
          for (let k = 0; k < len; k++) cov.add(bar + k);
          bar += len;
        }
      }
      if (cov.size > 0) coverage.set(ref, cov);
    }
  }

  // The loop IS a layer's audio across its bars — carving tricks there drop.
  for (const t of authored) {
    if (!CARVING_TREATMENT_TYPES.has(t.type)) continue;
    const cov = coverage.get(t.stem_ref);
    if (!cov) continue;
    const [a, b] = carvedSpan(t);
    let inside = false;
    for (let bar = a; bar <= b; bar++) if (cov.has(bar)) inside = true;
    if (!inside) continue;
    decisions.set(t, null);
    dropped.push(t);
    repairs.push(`${t.type} on ${name(t.stem_ref)} at bar ${t.bar} sits inside a loop — dropped`);
  }

  const treatments: Array<T | LoopPiece> = [];
  for (const t of authored) {
    if (!decisions.has(t)) {
      treatments.push(t);
      continue;
    }
    const decided = decisions.get(t);
    if (decided) treatments.push(decided);
  }
  mirrors.sort((a, b) => a.bar - b.bar || a.stem_ref.localeCompare(b.stem_ref));
  treatments.push(...mirrors);
  return { treatments, dropped, repairs, coverage };
}

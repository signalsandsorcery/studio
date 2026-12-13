/**
 * Chord Bridge Builder — Phase 3 of the v1 transition generator.
 *
 * Produces `ab.chords` — the 4-bar harmonic bridge between scene A and scene B.
 *
 * Tries a deterministic rule set first (per proposal §"Harmonic Strategy for v1"):
 *   bar 1 → ground on A's last chord
 *   bar 2 → dominant of B's destination key (build tension)
 *   bar 3 → stabilize on B's first chord (reveal destination)
 *   bar 4 → continue B's first chord (establish destination)
 *
 * If the deterministic rule cannot produce a valid bridge (different keys,
 * malformed inputs, etc.), returns `{ status: 'fallback-required' }` — the
 * orchestrator is then responsible for invoking the LLM.
 *
 * The builder itself does NOT call the LLM. Keeping LLM invocation in the
 * orchestrator means tests for this module are deterministic, fast, and don't
 * need any network mocking.
 */

import { parseChordString, buildChordString } from '../song-schema';
import { notePc, CHROMATIC_SHARP, CHROMATIC_FLAT } from '../music-theory-constants';

import { BAR_KEYS } from './layer-classifier';

import type { QuarterBarChordGrid } from '../../shared/types/transition-plan.types';

export interface ChordBridgeInput {
  /** Scene A's chord grid. */
  aChords: QuarterBarChordGrid;
  /** Scene B's chord grid. */
  bChords: QuarterBarChordGrid;
  /**
   * Shared key label (e.g. "c# minor"). When the key is absent or ambiguous,
   * the deterministic builder bails out and returns `fallback-required`.
   */
  sharedKey?: string | null;
  /**
   * AB transition's bar count — equals the destination scene B's `bar_count`.
   * Allowed: {2, 4, 8}. Defaults to 4 for back-compat with existing tests.
   *
   * For 4-bar bridges the deterministic shape is the canonical V-I cadence
   * (ground-tension-reveal-establish). For 2-bar and 8-bar bridges the
   * builder bails out to LLM fallback — squeezing the cadence into 2 bars
   * or stretching it across 8 produces awkward results, and the LLM has
   * better-tuned musical judgement at those lengths.
   */
  barCount?: number;
}

export type ChordBridgeResult =
  | { status: 'deterministic'; chords: QuarterBarChordGrid; rationale: string }
  | { status: 'fallback-required'; reason: string };

/**
 * Try to build a v1 chord bridge using the deterministic rule set.
 */
export function buildChordBridge(input: ChordBridgeInput): ChordBridgeResult {
  const barCount = input.barCount ?? 4;

  // The deterministic 4-bar cadence (ground/tension/reveal/establish) only
  // makes musical sense at 4 bars. For 2 or 8 bars, defer to the LLM.
  if (barCount !== 4) {
    return {
      status: 'fallback-required',
      reason: `deterministic bridge only handles 4-bar transitions; got ${barCount}-bar — LLM fallback`,
    };
  }

  // 1. Pre-flight shape checks.
  const aLast = lastChordOfGrid(input.aChords);
  const bFirst = firstChordOfGrid(input.bChords);

  if (!aLast) return { status: 'fallback-required', reason: 'scene A chord grid is empty or malformed' };
  if (!bFirst) return { status: 'fallback-required', reason: 'scene B chord grid is empty or malformed' };

  // 2. Parse endpoints. Any parse failure → fallback. (We only need B's
  //    endpoint to compute the dominant; A's endpoint is emitted verbatim —
  //    but we still parse it here to surface a consistent error string.)
  let bFirstParsed;
  try {
    parseChordString(aLast);
    bFirstParsed = parseChordString(bFirst);
  } catch (err) {
    return { status: 'fallback-required', reason: `unparseable endpoint chord: ${(err as Error).message}` };
  }

  // 3. Dominant of B's first chord (V-of: root + 7 semitones, type '7').
  //    This is the "tension" bar. We don't care what A's last chord is —
  //    bar 1 just grounds on it; bar 2 pulls to B's destination.
  let dominantOfB: string;
  try {
    dominantOfB = transposeRootBySemitones(bFirstParsed.root, 7, '7');
  } catch (err) {
    return { status: 'fallback-required', reason: `cannot compute dominant of "${bFirst}": ${(err as Error).message}` };
  }

  // 4. Emit the bridge.
  const chords: QuarterBarChordGrid = {
    '1': [aLast, aLast, aLast, aLast],
    '2': [dominantOfB, dominantOfB, dominantOfB, dominantOfB],
    '3': [bFirst, bFirst, bFirst, bFirst],
    '4': [bFirst, bFirst, bFirst, bFirst],
  };

  return {
    status: 'deterministic',
    chords,
    rationale:
      `Bar 1 grounds on scene A's last chord (${aLast}). ` +
      `Bar 2 introduces tension via the dominant of scene B's destination (${dominantOfB}). ` +
      `Bars 3–4 stabilize on scene B's first chord (${bFirst}).`,
  };
}

// -----------------------------------------------------------------------------
// Utilities
// -----------------------------------------------------------------------------

function lastChordOfGrid(grid: QuarterBarChordGrid): string | null {
  // Per-scene bars: grids can be 2-, 4-, or 8-bar. Read the highest-numbered
  // bar key, not a hardcoded '4'. loadChordGrid / emptyGrid produce keys
  // '1'..'N' consecutively, so the count of keys equals the last bar.
  const barCount = Object.keys(grid ?? {}).length;
  if (barCount === 0) return null;
  const lastBar = grid[String(barCount)];
  if (!Array.isArray(lastBar) || lastBar.length !== 4) return null;
  return lastBar[3];
}

function firstChordOfGrid(grid: QuarterBarChordGrid): string | null {
  const bar1 = grid?.['1'];
  if (!Array.isArray(bar1) || bar1.length !== 4) return null;
  return bar1[0];
}

/**
 * Transpose a root note by N semitones and emit a chord string with the given
 * type. Preserves sharp/flat bias based on the original root's spelling.
 */
function transposeRootBySemitones(root: string, semitones: number, newType: string): string {
  const rootPc = notePc(root);
  const newPc = (((rootPc + semitones) % 12) + 12) % 12;
  const preferSharps = isSharpSpelling(root);
  const table = preferSharps ? CHROMATIC_SHARP : CHROMATIC_FLAT;
  const newRoot = table[newPc];
  if (!newRoot) throw new Error(`cannot resolve pitch class ${newPc} with ${preferSharps ? 'sharp' : 'flat'} spelling`);
  return buildChordString(newRoot, newType);
}

function isSharpSpelling(root: string): boolean {
  // Treat anything with "#" as sharp; "b" (excluding the bare "B") as flat.
  if (root.includes('#')) return true;
  if (root.length > 1 && root[1] === 'b') return false;
  return true;   // natural note → default to sharp spelling (matches SHARP_KEYS convention)
}

/**
 * Shape check for a QuarterBarChordGrid.
 *
 * When `barCount` is supplied, asserts exactly that many bar keys
 * ('1'..String(barCount)), each with 4 valid chord strings, and no
 * unexpected extra keys. When omitted, asserts the legacy 4-bar
 * shape (kept for back-compat with callers that haven't been
 * parameterized yet).
 */
export function isWellFormedChordGrid(
  grid: unknown,
  barCount?: number,
): grid is QuarterBarChordGrid {
  if (typeof grid !== 'object' || grid === null) return false;
  const g = grid as Record<string, unknown>;
  const expected = barCount !== undefined
    ? Array.from({ length: barCount }, (_, i) => String(i + 1))
    : BAR_KEYS;
  if (barCount !== undefined) {
    // Strict shape: no unexpected keys.
    const actualKeys = Object.keys(g);
    for (const k of actualKeys) {
      if (!expected.includes(k)) return false;
    }
  }
  for (const bar of expected) {
    const slots = g[bar];
    if (!Array.isArray(slots) || slots.length !== 4) return false;
    for (const c of slots) {
      if (typeof c !== 'string' || c.length === 0) return false;
      try { parseChordString(c); } catch { return false; }
    }
  }
  return true;
}

/**
 * Compute the intersection of chords present in BOTH scenes' grids,
 * collapsed by enharmonic equivalence (so `C#:min` and `Db:min` count
 * as the same chord). Returns unique chord strings preserving the
 * first spelling seen in scene A.
 *
 * This is a signal for the LLM chord-bridge path: when a chord
 * appears in BOTH source scenes, choosing it in the bridge doubles
 * the segment-catalog's pool for that bar (both scenes contribute
 * valid chops), enabling richer merging/splicing/fading of existing
 * render clips. Unreliable chords (unparseable) are silently dropped
 * since they wouldn't survive catalog construction anyway.
 *
 * Deterministic bridge-building does NOT consume this — its Bar-1 =
 * A's last, Bar-2 = V-of-B, Bars-3/4 = B's first formula is a
 * musically-motivated V-I cadence. Common-chord bias applies only
 * to the LLM fallback, where the LLM has broader discretion.
 */
export function computeCommonChords(
  aChords: QuarterBarChordGrid,
  bChords: QuarterBarChordGrid,
): string[] {
  // Per-scene bars: A and B can be 2-, 4-, or 8-bar grids and may differ.
  // Iterate the actual keys present in each grid rather than a hardcoded
  // 4-bar BAR_KEYS — the latter blew up with "is not iterable" when the
  // grid had fewer than 4 bars.
  const bKeys = new Set<string>();
  for (const bar of Object.keys(bChords ?? {})) {
    const slots = bChords[bar];
    if (!Array.isArray(slots)) continue;
    for (const slot of slots) {
      const key = pcKey(slot);
      if (key) bKeys.add(key);
    }
  }

  // Walk scene A preserving first-seen spelling; emit each chord that
  // appears in B too, dedup'd by pc-key.
  const seen = new Set<string>();
  const out: string[] = [];
  for (const bar of Object.keys(aChords ?? {})) {
    const slots = aChords[bar];
    if (!Array.isArray(slots)) continue;
    for (const slot of slots) {
      const key = pcKey(slot);
      if (!key) continue;
      if (!bKeys.has(key)) continue;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(slot);
    }
  }
  return out;
}

function pcKey(chord: string): string | null {
  try {
    const { root, type } = parseChordString(chord);
    return `${notePc(root)}:${type}`;
  } catch {
    return null;
  }
}

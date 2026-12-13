/**
 * Chord-grid primitives — the single home for the stored chord-progression
 * entry shape and the run-length collapse used everywhere a per-beat chord
 * array is turned into human/LLM-readable segments.
 *
 * THE GRID: `chord_progressions.chords` (and its `loop_sections` /
 * `transitions` mirrors) is a DENSE array with one entry per SLOT — a slot
 * is one DENOMINATOR beat of the scene's time signature (Migration 078), so
 * a bar has `slotsPerBar = numerator` slots. `position` is the absolute slot
 * index, entry `i` has `position === i`, and the array length is
 * `bars * slotsPerBar`. In 4/4 (every pre-078 row) a slot IS a quarter-note
 * beat and the length is `bars * 4`, byte-identical to the historical grid.
 * Harmonic changes may occur at ANY integer slot (bar alignment is not
 * required); a chord held for a 4/4 bar is simply four identical adjacent
 * entries.
 *
 * Historically four call sites re-implemented the per-beat → segment collapse
 * independently (chord-timing, sibling-scene-context, generation-context-
 * builder, musical-context-tools). They agreed only because bar-aligned data
 * makes every grouping algorithm trivially equivalent; sub-bar data is where
 * off-by-ones diverge. This module is the one grouping implementation —
 * callers keep their own label RENDERING (symbol spellings differ on purpose:
 * 'Am' for Lyria-safe prompts vs 'Amin'-style raw labels) but share the
 * segmentation.
 *
 * Everything here is pure: no I/O, inputs never mutated.
 */

/** A stored chord-progression entry as persisted in `chord_progressions.chords`. */
export interface StoredChordEntry {
  root: string;
  quality: string;
  /**
   * Absolute SLOT index (0 = first slot of bar 1; one slot per DENOMINATOR
   * beat of the scene's meter). The array is stored one entry per slot, so a
   * 16-bar 4/4 scene has 64 entries with positions 0..63 (slot = quarter-note
   * beat in 4/4). Never scale this by a beats-per-chord factor (the historic
   * "16 jamaicans" stretch bug) — it is already a slot index. The ONLY legal
   * scaling is the expansion-time `qnPerSlot` unit conversion in
   * `expandStoredChordsToTiming` (and the renderer chordTiming memo), which
   * converts slots → quarter notes UNIFORMLY — a unit change, NOT the
   * forbidden structural stretch (every entry scales by the same constant;
   * relative durations are untouched, and it is ×1 in 4/4).
   */
  position: number;
}

/** A collapsed run of identical adjacent chord entries, spanning [startQn, endQn). */
export interface StoredChordSegment {
  root: string;
  quality: string;
  /** First beat of the segment (inclusive), absolute quarter-notes. */
  startQn: number;
  /** End beat of the segment (exclusive). */
  endQn: number;
}

/**
 * Collapse a stored per-beat chord array into contiguous same-chord segments.
 *
 * Entries are sorted by `position` first (defensive — writers emit in order).
 * Only ADJACENT entries with the identical root+quality AND contiguous
 * positions (prev segment ends where this entry starts) merge, so genuine
 * repeats ("C - G - C") and any gaps in legacy sparse rows survive untouched.
 * Each input entry spans exactly one beat: [position, position + 1).
 */
export function collapseStoredChords(
  chords: ReadonlyArray<StoredChordEntry> | null | undefined,
): StoredChordSegment[] {
  if (!chords || chords.length === 0) return [];
  const ordered = [...chords].sort((a, b) => a.position - b.position);
  const out: StoredChordSegment[] = [];
  for (const c of ordered) {
    const prev = out[out.length - 1];
    if (prev && prev.root === c.root && prev.quality === c.quality && prev.endQn === c.position) {
      prev.endQn = c.position + 1;
    } else {
      out.push({ root: c.root, quality: c.quality, startQn: c.position, endQn: c.position + 1 });
    }
  }
  return out;
}

/** A run of consecutive identical slot values over a beat-indexed range. */
export interface SlotRun<T> {
  value: T;
  /** First beat of the run (inclusive). */
  startQn: number;
  /** End beat of the run (exclusive). */
  endQn: number;
}

/**
 * Group a beat-indexed slot sequence into runs of strictly-equal (`===`)
 * values across `[0, length)`.
 *
 * This is the index-based twin of `collapseStoredChords` for callers whose
 * per-beat data is positional rather than `{position}`-tagged (e.g. the
 * renderer's `ChordSymbol[]` model, where the array index IS the beat).
 * `slotAt` may return `undefined` past the end of a short array — those
 * beats form runs like any other value, faithfully preserving how the
 * legacy scan treated them.
 */
export function collapseSlotRuns<T>(
  length: number,
  slotAt: (beatIndex: number) => T,
): Array<SlotRun<T>> {
  const out: Array<SlotRun<T>> = [];
  for (let beat = 0; beat < length; beat++) {
    const value = slotAt(beat);
    const prev = out[out.length - 1];
    if (prev && prev.value === value && prev.endQn === beat) {
      prev.endQn = beat + 1;
    } else {
      out.push({ value, startQn: beat, endQn: beat + 1 });
    }
  }
  return out;
}

/**
 * Normalize a renderer chord slot to its ChordSymbol string. The renderer
 * model carries either "Root:quality" strings (manual edits / model load) or
 * raw `{root, quality}` objects (contract writes surfaced before string
 * conversion). Returns '' for empty/unknown slots so callers can filter.
 */
export function chordSlotToString(slot: unknown): string {
  if (typeof slot === 'string') return slot;
  if (slot && typeof slot === 'object' && 'root' in slot) {
    const obj = slot as { root: string; quality?: string };
    return `${obj.root}:${obj.quality || 'maj'}`;
  }
  return '';
}

/**
 * Check the dense-grid invariant: entry `i` exists, has `position === i`, a
 * non-empty string root, and a string quality (`''` is legal — it means
 * major in some writers' spelling). When `bars` is provided, the array length
 * must equal `bars * slotsPerBar` (`slotsPerBar` = the scene meter's
 * numerator; default 4 = the 4/4 grid every existing caller checks).
 */
export function isDenseChordGrid(
  chords: ReadonlyArray<StoredChordEntry> | null | undefined,
  bars?: number,
  slotsPerBar: number = 4,
): boolean {
  if (!chords || chords.length === 0) return false;
  if (bars !== undefined && chords.length !== bars * slotsPerBar) return false;
  for (let i = 0; i < chords.length; i++) {
    const c = chords[i];
    if (!c || c.position !== i) return false;
    if (typeof c.root !== 'string' || c.root.length === 0) return false;
    if (typeof c.quality !== 'string') return false;
  }
  return true;
}

/**
 * Throwing form of {@link isDenseChordGrid} for write seams whose input is
 * fully under the caller's control (freshly expanded arrays). Read paths and
 * legacy-tolerant writers should prefer the boolean check + a warning —
 * pre-existing sparse rows must keep loading.
 */
export function assertDenseChordGrid(
  chords: ReadonlyArray<StoredChordEntry>,
  bars: number,
  context: string,
  slotsPerBar: number = 4,
): void {
  if (!isDenseChordGrid(chords, bars, slotsPerBar)) {
    throw new Error(
      `[${context}] chord progression violates the dense slot-grid invariant ` +
      `(expected ${bars * slotsPerBar} entries with position === index for ${bars} bars × ${slotsPerBar} slots, got ${chords.length})`,
    );
  }
}

import type { PluginChordTiming } from '../../shared/types/plugin-sdk.types';
import type { StoredChordEntry } from '../../shared/utils/chord-grid';

// The stored-entry shape and the generic collapse now live in the shared
// chord-grid module (src/shared/utils/chord-grid.ts) so every consumer —
// main, renderer, tools — agrees on segmentation. Re-exported here so the
// existing main-process import sites keep working unchanged.
export type { StoredChordEntry } from '../../shared/utils/chord-grid';

/**
 * Map a DB chord quality to compact chord-symbol notation
 * (e.g. 'min' → 'm', 'min7' → 'm7', 'maj' → ''). Kept deliberately terse: the
 * spelling 'Emin' trips Lyria's language filter, whereas 'Em' does not.
 */
const DB_QUALITY_TO_SYMBOL: Record<string, string> = {
  minor: 'm', min: 'm', min7: 'm7', minor7: 'm7',
  major: '', maj: '', major7: 'maj7', maj7: 'maj7',
  dom7: '7', '7': '7', dim: 'dim', aug: 'aug',
  sus2: 'sus2', sus4: 'sus4', m7: 'm7',
};

/**
 * Expand a stored chord-progression array into per-slot timing entries.
 *
 * The array is persisted ONE ENTRY PER SLOT (a slot = one DENOMINATOR beat
 * of the scene's meter; a quarter-note beat in 4/4) — `position` is the
 * absolute slot index, matching how the contract grid renders it
 * (`chords[bar * slotsPerBar]`) and how
 * `GenerationContextBuilder.buildChordTiming` reads it. Each entry therefore
 * spans exactly one slot = `qnPerSlot` quarter notes; feed the result through
 * `collapseChordTiming()` to merge the repeated per-slot entries back into
 * compact per-chord segments for an LLM prompt.
 *
 * `qnPerSlot` (= 4 / meter denominator; 1 for every /4 meter, 0.5 for /8) is
 * the ONE slots→quarter-notes conversion boundary on the main-process side —
 * pass `parseTimeSignature(sceneMeter).qnPerSlot` when the caller knows the
 * scene's meter, or omit it for the legacy 4/4 identity (×1).
 *
 * ⚠️ `position` must NOT be multiplied by a beats-per-chord factor. It is
 * already a slot index. Multiplying it (the pre-fix bug in `getMusicalContext`
 * and `transition-designer-service`) stretched a 16-bar contract to 64 bars, so
 * MIDI generation only ever saw the FIRST QUARTER of the progression — each
 * chord ballooned to four bars — while the contract UI displayed the whole
 * thing. That divergence is the "16 jamaicans" / "minor-major" drift: the
 * displayed chords never matched the generated MIDI.
 * The `qnPerSlot` scale below is NOT that bug: it is a UNIFORM unit
 * conversion (slots → quarter notes) applied to every entry by the same
 * constant at expansion time — relative durations are untouched, chord count
 * is untouched, and it degenerates to ×1 in 4/4. The forbidden operation is
 * a STRUCTURAL stretch (per-chord duration multiplication); this is a unit
 * change.
 *
 * Pure function; input is not mutated.
 */
export function expandStoredChordsToTiming(
  chords: ReadonlyArray<StoredChordEntry>,
  qnPerSlot: number = 1,
): PluginChordTiming[] {
  return chords.map((chord) => {
    const q = chord.quality ? (DB_QUALITY_TO_SYMBOL[chord.quality] ?? chord.quality) : '';
    return {
      symbol: `${chord.root}${q}`,
      startQn: chord.position * qnPerSlot,
      endQn: (chord.position + 1) * qnPerSlot,
    };
  });
}

/**
 * Run-length-collapse consecutive chord-timing entries that share the same
 * symbol into a single entry spanning the merged [startQn, endQn) range.
 *
 * Why: LLM-composed progressions persist one chord PER BAR, so a chord held
 * for four bars is stored as four identical adjacent entries. Rendered
 * verbatim into an LLM prompt that becomes, for a 16-bar scene:
 *   "Fm (beat 0-4), Fm (beat 4-8), Fm (beat 8-12), Fm (beat 12-16), Gb ..."
 * — ~1200 chars, mostly redundant, and harder for the model to read than the
 * actual harmonic shape. Collapsing yields:
 *   "Fm (beats 0-16), Gb (beats 16-32), ..."
 * — identical information, ~8x smaller.
 *
 * Lossless: only ADJACENT entries with an identical symbol AND contiguous
 * timing (prev.endQn === next.startQn) are merged, so distinct chords and any
 * gaps survive untouched. Callers that bucket notes by [startQn, endQn) ranges
 * are unaffected — the merged range covers exactly the same beats.
 *
 * Pure function; the input array and its entries are not mutated.
 */
export function collapseChordTiming(
  chords: readonly PluginChordTiming[],
): PluginChordTiming[] {
  const out: PluginChordTiming[] = [];
  for (const chord of chords) {
    const prev = out[out.length - 1];
    if (prev && prev.symbol === chord.symbol && prev.endQn === chord.startQn) {
      // Extend the running entry to cover this contiguous same-symbol chord.
      prev.endQn = chord.endQn;
    } else {
      out.push({ ...chord });
    }
  }
  return out;
}

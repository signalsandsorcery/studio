/**
 * Progression grammar — the bar-grouped chord-progression notation shared by
 * the contract extractor (Roman-numeral tokens) and the transition extractor
 * (concrete "ROOT:quality" tokens).
 *
 * GRAMMAR (see docs/per-beat-chord-resolution-proposal.md §5.1):
 *
 *   progression = bar-cell ( " | " bar-cell )*        cell count == bars
 *   bar-cell    = token                               token holds the whole bar
 *               | slot slot slot slot                 exactly 4 beat slots
 *   slot        = token | "."                         "." = hold previous chord
 *
 *   Example: "i | i | VI . . V7 | i | iv . v7 . | VI | V7 | i . . V7"
 *
 * Legacy compatibility: a plain hyphen-joined answer ("i-VI-V7-i") contains no
 * "|" and parses as one single-token cell per bar — the pre-grammar behavior,
 * accepted forever regardless of any prompt flag.
 *
 * This module owns STRUCTURE only (cells, slots, holds, slot-count repair,
 * beat expansion). Token VOCABULARY validation stays with the callers — the
 * extractor validates Roman numerals against the key's chord tables, the
 * transition path validates concrete roots — so the grammar is token-agnostic.
 *
 * Everything here is pure.
 */

/**
 * Default slots per bar (the 4/4 case). The grammar itself is slot-count
 * agnostic: `normalizeCellSlots` / `expandCellsToBeats` take an optional
 * `slotsPerBar` (= the scene meter's numerator, one slot per DENOMINATOR
 * beat) and default to this constant, so every existing caller keeps the
 * historical 4-slot behavior byte-for-byte.
 */
export const GRAMMAR_BEATS_PER_BAR = 4;

/** Hold spellings the parser accepts ("." canonical; "/" and "%" are chart-notation habits). */
const HOLD_TOKENS = new Set(['.', '/', '%']);

/** True when the slot token means "keep the previous chord sounding". */
export function isHoldToken(token: string): boolean {
  return HOLD_TOKENS.has(token);
}

/**
 * Parse a raw progression string into bar-cells of raw slot tokens.
 *
 * - Pipe grammar: split on "|", each cell split on whitespace (stray hyphens
 *   inside a cell are tolerated as separators — qualities never contain "-").
 * - Legacy grammar (no "|"): split on hyphens; every token is its own
 *   single-slot cell (one chord per bar).
 * - Parenthetical annotations like "(pop major)" are stripped first, matching
 *   the historical extractor behavior.
 * - Hold synonyms are normalized to ".".
 *
 * Returns [] when nothing parseable remains. Slot-COUNT repair is a separate
 * step ({@link normalizeCellSlots}) so callers can count what the model
 * actually emitted before repairing.
 */
export function parseProgressionCells(raw: string | null | undefined): string[][] {
  if (!raw || typeof raw !== 'string') return [];
  const cleaned = raw.trim().replace(/\s*\([^)]*\)\s*/g, ' ').trim();
  if (cleaned.length === 0) return [];

  const splitCell = (cell: string): string[] =>
    cell
      .split(/[\s-]+/)
      .map((t) => t.trim())
      .filter((t) => t.length > 0)
      .map((t) => (isHoldToken(t) ? '.' : t));

  if (cleaned.includes('|')) {
    return cleaned
      .split('|')
      .map(splitCell)
      .filter((slots) => slots.length > 0);
  }

  // A single bar-cell needs no pipe: whitespace-separated slots with no
  // hyphens ("Am . G7 .") are one subdivided bar. (Hyphen presence always
  // wins — that's the legacy list.)
  if (!cleaned.includes('-') && /\s/.test(cleaned)) {
    const slots = splitCell(cleaned);
    return slots.length > 0 ? [slots] : [];
  }

  // Legacy hyphen list — one token per bar.
  return cleaned
    .split('-')
    .map((t) => t.trim())
    .filter((t) => t.length > 0)
    .map((t) => [isHoldToken(t) ? '.' : t]);
}

/** Number of bar-cells the model emitted (the retry-trigger count). */
export function countProgressionCells(raw: string | null | undefined): number {
  return parseProgressionCells(raw).length;
}

/**
 * Repair a cell's SLOT COUNT onto the taught grammar (1 token or exactly
 * `slotsPerBar` slots). Grid-alignment repair only — never a musical
 * judgment. Precedence (P6, multi-meter plan §6):
 *   1. 0 slots → ['.']; 1 slot → unchanged (whole bar).
 *   2. exactly `slotsPerBar` → unchanged.
 *   3. more than `slotsPerBar` → first `slotsPerBar` kept.
 *   4. `slotsPerBar % count === 0` → EVEN DISTRIBUTION: each token starts a
 *      `slotsPerBar / count`-slot span, holds fill the rest. 2 tokens in a
 *      4-slot bar → "A . B ." (byte-identical to the historical table);
 *      2 tokens in 6/8 → "A . . B . ."; 3 in 12/8 → "A . . . B . . . C . . .".
 *   5. count === grouping length → tokens ANCHOR on the group starts
 *      (strong slots): 3 tokens in 7/8 [2,2,3] → "A . B . C . .".
 *   6. otherwise → sequential + trailing holds (3 tokens in a 4-slot bar →
 *      "A B C ." — the historical table, since [4] has one group).
 *
 * The default 4-slot table is BYTE-IDENTICAL to the pre-meter grammar for
 * every count (pinned by progression-grammar tests): 2 → even distribution,
 * 3 → sequential + hold, 5+ → slice.
 *
 * `grouping` (the meter's accent groups in slots, e.g. 7/8 → [2, 2, 3]) is
 * optional because 5/4 [3,2] and 5/8 [2,3] share a slot count — the caller
 * that knows the meter passes `beatGrouping(ts)`; without it rule 5 is
 * skipped.
 */
export function normalizeCellSlots(
  slots: readonly string[],
  slotsPerBar: number = GRAMMAR_BEATS_PER_BAR,
  grouping?: readonly number[],
): string[] {
  if (slots.length === 0) return ['.'];
  if (slots.length === 1) return [slots[0]];
  if (slots.length === slotsPerBar) return [...slots];
  if (slots.length > slotsPerBar) return slots.slice(0, slotsPerBar);

  // Short cell. Even distribution when the bar divides cleanly.
  if (slotsPerBar % slots.length === 0) {
    const stride = slotsPerBar / slots.length;
    const out = Array<string>(slotsPerBar).fill('.');
    slots.forEach((token, i) => {
      out[i * stride] = token;
    });
    return out;
  }

  // One token per accent group → anchor on the group starts.
  if (grouping && grouping.length === slots.length) {
    const out = Array<string>(slotsPerBar).fill('.');
    let start = 0;
    grouping.forEach((groupLen, i) => {
      if (start < slotsPerBar) out[start] = slots[i];
      start += groupLen;
    });
    return out;
  }

  // Fallback: sequential tokens + trailing holds.
  return [...slots, ...Array<string>(slotsPerBar - slots.length).fill('.')];
}

/** Render normalized cells back to the canonical grammar string (for logs/audit). */
export function formatCells(cells: readonly string[][]): string {
  return cells.map((slots) => slots.join(' ')).join(' | ');
}

/**
 * Expand bar-cells to `bars * slotsPerBar` resolved per-slot values.
 *
 * - Cells are tiled (`cells[i % cells.length]`) or trimmed to `bars` — the
 *   same length repair the per-bar path has always used. Holds are resolved
 *   AFTER tiling, sequentially left-to-right, so a tiled cell's leading "."
 *   continues its NEW predecessor.
 * - `resolveToken(token)` maps a chord token to the caller's slot value
 *   (concrete chord string, resolved Roman, …). Returning null marks the
 *   token invalid → the slot HOLDS the previous chord (harmonically neutral),
 *   never a mid-bar tonic injection.
 * - A hold/invalid before any chord has sounded (bar 1 slot 1) resolves to
 *   `firstFallback`.
 * - `slotsPerBar` (= the scene meter's numerator, one slot per DENOMINATOR
 *   beat) defaults to 4, keeping every existing caller byte-identical.
 * - `grouping` (the meter's accent groups, `beatGrouping(ts)`) enables the
 *   group-anchoring slot repair for meters whose grouping isn't implied by
 *   the slot count alone (see normalizeCellSlots).
 */
export function expandCellsToBeats<T>(
  cells: readonly string[][],
  bars: number,
  resolveToken: (token: string) => T | null,
  firstFallback: T,
  slotsPerBar: number = GRAMMAR_BEATS_PER_BAR,
  grouping?: readonly number[],
): T[] {
  const beats: T[] = [];
  if (bars <= 0) return beats;

  const safeCells: readonly string[][] = cells.length > 0 ? cells : [['.']];
  let previous: T | null = null;

  for (let bar = 0; bar < bars; bar++) {
    const slots = normalizeCellSlots(safeCells[bar % safeCells.length], slotsPerBar, grouping);
    const perBeatTokens =
      slots.length === 1
        ? [slots[0], ...Array<string>(Math.max(0, slotsPerBar - 1)).fill('.')]
        : slots;

    for (let beat = 0; beat < slotsPerBar; beat++) {
      const token = perBeatTokens[beat] ?? '.';
      let value: T | null = null;
      if (!isHoldToken(token)) {
        value = resolveToken(token);
      }
      if (value === null) {
        value = previous ?? firstFallback;
      }
      beats.push(value);
      previous = value;
    }
  }
  return beats;
}

/**
 * Meter-family prompt idioms for the Path B MIDI-generation prompt
 * (`midi-generation-prompt.ts`) — the ONE home for the per-meter musical
 * guidance sentences (P6 of the multi-time-signature program).
 *
 * ⚠️ SNAPSHOT CONTRACT: `buildMeterIdioms('4/4')` returns EXACTLY the
 * sentences the 4/4 prompt has always contained — the 4/4 constants below
 * are the single source used by BOTH the 4/4 path and every prompt build
 * (the prompt template always interpolates these idioms, so the 4/4 output
 * is byte-identical by construction and pinned by
 * `__tests__/midi-generation-prompt.snapshot.test.ts`). Never edit the
 * `*_44` constants without expecting that snapshot to fail.
 *
 * Family guidance (per the multi-time-signature plan §6 drafts):
 *   - 3/4 waltz: oom-pah-pah; NO beats-2-and-4 backbeat.
 *   - 6/8 compound: kick on the downbeat eighth, snare on the SECOND pulse
 *     (slot 4), hats flowing in threes.
 *   - 12/8 shuffle blues: kick pulses 1 & 3, snare pulses 2 & 4.
 *   - 9/8: three dotted-quarter pulses.
 *   - Odd / asymmetric meters: anchor the group starts; the grouping is
 *     STATED explicitly in the prompt; snare on the final group start.
 *   - 2/4: march.
 * Every family's timing line states the grouping (1-based beat/slot
 * numbers from `beatGrouping`/`strongSlots`) and the bar arithmetic
 * (bar = qnPerBar quarter notes; slot = 4/den qn for /8 meters).
 *
 * Pure string building, no I/O.
 */

import {
  beatGrouping,
  parseTimeSignature,
  strongSlots,
  tryParseTimeSignature,
  type ParsedTimeSignature,
  meterFamily,
} from '../../shared/utils/time-signature';

export interface MeterIdioms {
  /** Full "• KICKS (…)" role block (multi-line, no trailing newline). */
  kicks: string;
  /** Full "• SNARES (…)" role block. */
  snares: string;
  /** Full "• HATS (…)" role block. */
  hats: string;
  /** Full "• BASS" role block. */
  bass: string;
  /**
   * Clause rendered after "- Time signature: " in TIMING / FEEL. Exactly
   * "4/4." for 4/4; for other meters it names the meter and states the
   * grouping, strong beats, and bar arithmetic. Ends with a period.
   */
  timingLine: string;
  /**
   * Per-bar quarter-note count as rendered text ("4", "3", "3.5", "6") —
   * used in the BAR-LENGTH rule's "(N bars × Q qn)" parenthetical.
   */
  qnPerBarText: string;
  /**
   * Human-readable grouping statement ("grouped 2+2+3; group starts on
   * slots 1, 3 and 5") — embedded in timingLine, exposed for reuse/tests.
   * Empty string for 4/4 (no grouping is stated in the legacy text).
   */
  grouping: string;
}

/**
 * Render a quarter-note count cleanly: integers without decimals, halves as
 * ".5" (7/8 bars are 3.5 qn). All meter-derived qn values are dyadic
 * rationals (den ∈ {2,4,8,16}) so they are exact in floating point; the
 * rounding guard is defensive against upstream float noise only.
 */
export function fmtQn(value: number): string {
  const rounded = Math.round(value * 1000) / 1000;
  return String(rounded);
}

/** "1, 3 and 5" — prose list of 1-based numbers. */
function joinAnd(nums: readonly number[]): string {
  const parts = nums.map((n) => String(n));
  if (parts.length <= 1) return parts.join('');
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

/** "beats 1-2" / "beat 3" — a 1-based inclusive range with unit noun. */
function fmtRange(unit: string, from: number, to: number): string {
  return from === to ? `${unit} ${from}` : `${unit}s ${from}-${to}`;
}

/** Slot-unit noun for a denominator ("eighth note" for /8). */
function slotUnitName(den: number): string {
  switch (den) {
    case 2: return 'half note';
    case 8: return 'eighth note';
    case 16: return 'sixteenth note';
    default: return 'quarter note';
  }
}

// ---------------------------------------------------------------------------
// Role-block assemblers — ONE template per role; the 4/4 constants and every
// family variant are assembled through the same functions, so the block
// SHAPE can never drift between meters.
// ---------------------------------------------------------------------------

function kicksBlock(chartExample: string, pattern: string, velocity: string): string {
  return `• KICKS (pitch-based kick drum patterns)
  - Channel: 0 (regular melodic channel)
  - Rhythm: Use chord ROOT note at kick drum rhythms
  - Pitch follows the beat-by-beat chart: use the ROOT of whichever chord is active on each beat. ${chartExample}
  - Default pattern: ${pattern}
  - Velocity: ${velocity}
  - Duration: short and punchy (typically 0.25-0.5 qn); embellishments at any subdivision are welcome
  - CRITICAL: Generate pitches based on the chord root active on each BEAT (see the beat-by-beat chart), NOT fixed GM drum notes`;
}

function snaresBlock(pattern: string, velocity: string): string {
  return `• SNARES (pitch-based snare drum patterns)
  - Channel: 0 (regular melodic channel)
  - Rhythm: Use chord ROOT note at snare drum rhythms
  - Pitch follows the beat-by-beat chart: Same as kicks - match the root of the chord active on each beat
  - Default pattern: ${pattern}
  - Velocity: ${velocity}
  - Duration: short and sharp (typically 0.25-0.5 qn); ghost notes and flams at any subdivision are fine
  - CRITICAL: Generate pitches based on the chord root active on each BEAT (see the beat-by-beat chart), NOT fixed GM drum notes`;
}

function hatsBlock(patterns: string): string {
  return `• HATS (pitch-based hi-hat patterns)
  - Channel: 0 (regular melodic channel)
  - Rhythm: Use chord ROOT note at hi-hat rhythms
  - Pitch follows the beat-by-beat chart: Same as kicks - match the root of the chord active on each beat
  - Rhythmic patterns: ${patterns}
  - IMPORTANT: Generate a CONTINUOUS pattern across ALL bars - do not stop early
  - Velocity: 70-100 for dynamics, varied for groove (accents, ghost notes)
  - Duration: very short (0.125-0.333 qn depending on subdivision)
  - CRITICAL: Generate pitches based on the chord root active on each BEAT (see the beat-by-beat chart), NOT fixed GM drum notes`;
}

function bassBlock(strongBeats: string): string {
  return `• BASS
  - Channel: 0
  - Range: MIDI 28–55 (≈ E1–G3). This is the proper bass register.
  - Roots on strong beats by default ${strongBeats}; use 5th/octave approaches; simple passing tones are OK.
  - Simplicity over busyness; consistent rhythm that serves the groove.
  - Respect chord progression if provided (favor chord tones on strong beats). When the chart shows a mid-bar chord change, land the new chord's root exactly on the beat it changes.
  - Rhythmic options: dotted rhythms (e.g., dotted 8th + 16th = 0.75 + 0.25 qn), triplet feels, syncopated anticipations.`;
}

// ---------------------------------------------------------------------------
// 4/4 idiom sentences — the EXACT legacy text (snapshot-pinned). Single
// source: the 4/4 branch of buildMeterIdioms interpolates these into the
// shared block templates above.
// ---------------------------------------------------------------------------

export const KICKS_CHART_EXAMPLE_44 =
  'If a bar reads "C | C | G | G", play C roots on beats 1-2 and G roots on beats 3-4 of that bar';
export const KICKS_PATTERN_44 = '4-on-the-floor (beats 1, 2, 3, 4) OR beats 1 & 3 only';
export const KICKS_VELOCITY_44 = '127 on beats 1-4, lower (70-90) for ghost notes off the beat';
export const SNARES_PATTERN_44 = 'ALWAYS beats 2 and 4 (backbeat)';
export const SNARES_VELOCITY_44 = '127 on beats 2 & 4';
export const HATS_PATTERNS_44 =
  'straight 8ths (0.5 qn), 16ths (0.25 qn), triplet 8ths (1/3 qn ≈ 0.333), triplet 16ths (1/6 qn ≈ 0.167), or mixed patterns with ghost notes and open/closed variation';
export const BASS_STRONG_BEATS_44 = '(1 and 3 in 4/4)';
export const TIMING_LINE_44 = '4/4.';

/**
 * The chart-reading example for a meter: split the bar's C→G chord change at
 * the last group start (or the final slot for single-group meters) so the
 * example demonstrates the meter's own harmonic seam. (4/4 keeps its
 * historical mid-bar example via the constant above, not this generator.)
 */
function chartExample(p: ParsedTimeSignature, strong: number[]): string {
  const splitSlot = strong.length > 1 ? strong[strong.length - 1] : p.slotsPerBar - 1;
  const cells = Array.from({ length: p.slotsPerBar }, (_, i) => (i < splitSlot ? 'C' : 'G')).join(' | ');
  const unit = p.den <= 4 ? 'beat' : 'slot';
  const cPart = splitSlot === 1 ? `a C root on ${unit} 1` : `C roots on ${fmtRange(unit, 1, splitSlot)}`;
  const gFrom = splitSlot + 1;
  const gPart =
    gFrom === p.slotsPerBar
      ? `a G root on ${unit} ${gFrom}`
      : `G roots on ${fmtRange(unit, gFrom, p.slotsPerBar)}`;
  const slotNote =
    p.den > 4 ? ` — each slot is one ${slotUnitName(p.den)} (${fmtQn(p.qnPerSlot)} qn)` : '';
  return `If a bar reads "${cells}", play ${cPart} and ${gPart} of that bar${slotNote}`;
}

/** 1-based strong beats/slots ("1 and 4"). */
function strongList(strong: number[]): string {
  return joinAnd(strong.map((s) => s + 1));
}

/** Quarter-note offsets of the strong slots into the bar ("0 and 1.5"). */
function strongQnOffsets(p: ParsedTimeSignature, strong: number[]): string {
  return joinAnd0(strong.map((s) => fmtQn(s * p.qnPerSlot)));
}

/** joinAnd over pre-formatted strings. */
function joinAnd0(parts: readonly string[]): string {
  if (parts.length <= 1) return parts.join('');
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

/**
 * Build the meter-idiom sentences for a time signature, keyed by meter
 * FAMILY (simple duple/triple/quadruple/odd, compound duple/triple/
 * quadruple, asymmetric) with the specific meter's grouping and strong
 * beats interpolated. Unparseable input falls back to 4/4 (defensive —
 * callers validate upstream).
 */
export function buildMeterIdioms(ts: string): MeterIdioms {
  const p = tryParseTimeSignature(ts) ?? parseTimeSignature('4/4');
  const meter = tryParseTimeSignature(ts) ? ts : '4/4';
  const qnPerBarText = fmtQn(p.quarterNotesPerBar);

  if (meter === '4/4') {
    return {
      kicks: kicksBlock(KICKS_CHART_EXAMPLE_44, KICKS_PATTERN_44, KICKS_VELOCITY_44),
      snares: snaresBlock(SNARES_PATTERN_44, SNARES_VELOCITY_44),
      hats: hatsBlock(HATS_PATTERNS_44),
      bass: bassBlock(BASS_STRONG_BEATS_44),
      timingLine: TIMING_LINE_44,
      qnPerBarText,
      grouping: '',
    };
  }

  const family = meterFamily(meter);
  const groups = beatGrouping(meter);
  const strong = strongSlots(meter);
  const groupsText = groups.join('+');
  const strongBeatsText = strongList(strong);
  const lastStrong = strong[strong.length - 1] + 1;
  const lastStrongQn = fmtQn((lastStrong - 1) * p.qnPerSlot);
  const qnOffsets = strongQnOffsets(p, strong);
  const slotUnit = slotUnitName(p.den);
  const chart = chartExample(p, strong);
  const barArithmetic =
    p.den === 4
      ? `Each bar spans ${qnPerBarText} quarter notes.`
      : `Each bar spans ${qnPerBarText} quarter notes; one slot = one ${slotUnit} = ${fmtQn(p.qnPerSlot)} qn.`;
  const groupingStatement =
    p.den === 4
      ? `grouped ${groupsText}; strong beats: ${strongBeatsText}`
      : `grouped ${groupsText}; group starts on slots ${strongBeatsText} (${qnOffsets} qn into the bar)`;

  switch (family) {
    case 'simple-duple':
      return {
        kicks: kicksBlock(
          chart,
          'march pulse — a kick on every beat (1 and 2) OR beat 1 only',
          '127 on beats 1-2, lower (70-90) for ghost notes off the beat',
        ),
        snares: snaresBlock(
          `beat 2 (the march backbeat — the second of the bar's 2 beats)`,
          '127 on beat 2',
        ),
        hats: hatsBlock(HATS_PATTERNS_44),
        bass: bassBlock(`(beat 1 of each 2-beat bar in ${meter})`),
        timingLine: `${meter} (simple duple / march time — 2 ${slotUnit} beats per bar; beat 1 is the anchor). ${barArithmetic}`,
        qnPerBarText,
        grouping: groupingStatement,
      };

    case 'simple-triple':
      return {
        kicks: kicksBlock(
          chart,
          `waltz "oom" — kick on beat 1 of each 3-beat bar (add beat 3 sparingly as a pickup). NEVER 4-on-the-floor — the bar has only 3 beats`,
          '127 on beat 1, lower (70-90) on beats 2-3 and ghost notes',
        ),
        snares: snaresBlock(
          `the waltz "pah-pah" — beats 2 and 3 (light afterbeats). There is NO beats-2-and-4 backbeat in ${meter} — never place one`,
          '100-115 on beats 2 & 3 (softer than a 4/4 backbeat)',
        ),
        hats: hatsBlock(HATS_PATTERNS_44),
        bass: bassBlock(`(beat 1 — the waltz "oom" — with occasional beat-3 pickups in ${meter})`),
        timingLine: `${meter} (waltz time — 3 ${slotUnit} beats per bar in one group of 3; beat 1 is the only strong beat). ${barArithmetic}`,
        qnPerBarText,
        grouping: groupingStatement,
      };

    case 'simple-quadruple':
      // Non-4/4 simple quadruple (e.g. 4/2): keep the familiar quadruple
      // idioms but name the real meter and beat unit.
      return {
        kicks: kicksBlock(
          chart,
          `4-on-the-floor (beats 1, 2, 3, 4 — each beat is a ${slotUnit} in ${meter}) OR beats 1 & 3 only`,
          KICKS_VELOCITY_44,
        ),
        snares: snaresBlock(`ALWAYS beats 2 and 4 (backbeat)`, SNARES_VELOCITY_44),
        hats: hatsBlock(HATS_PATTERNS_44),
        bass: bassBlock(`(beats 1 and 3 in ${meter})`),
        timingLine: `${meter} (simple quadruple — 4 ${slotUnit} beats per bar; strong beats 1 and 3). ${barArithmetic}`,
        qnPerBarText,
        grouping: groupingStatement,
      };

    case 'simple-odd':
      return {
        kicks: kicksBlock(
          chart,
          `anchor the group starts — kicks on beats ${strongBeatsText} (the ${groupsText} grouping of ${meter}). Keep the grouping audible — do NOT play an even 4-on-the-floor`,
          `127 on the group-start beats (${strongBeatsText}), lower (70-90) elsewhere`,
        ),
        snares: snaresBlock(
          `the final group start — beat ${lastStrong} (the backbeat analogue of the ${groupsText} grouping); ghost hits elsewhere are fine`,
          `127 on beat ${lastStrong}`,
        ),
        hats: hatsBlock(
          `straight 8ths (0.5 qn) or quarters (1.0 qn) accenting the group starts (beats ${strongBeatsText}) so the ${groupsText} grouping stays audible; 16ths (0.25 qn) for fills`,
        ),
        bass: bassBlock(`(the group-start beats ${strongBeatsText} in ${meter})`),
        timingLine: `${meter} (${p.num} ${slotUnit} beats per bar, ${groupingStatement}). ${barArithmetic}`,
        qnPerBarText,
        grouping: groupingStatement,
      };

    case 'compound-duple':
      return {
        kicks: kicksBlock(
          chart,
          `compound "boom" — kick on slot 1 (the downbeat, 0 qn), optionally also slot ${strong[1] + 1} (the second pulse, ${fmtQn(strong[1] * p.qnPerSlot)} qn). NOT 4-on-the-floor — the bar has TWO dotted pulses, not four beats`,
          `127 on the pulse-start slots (${strongBeatsText}), lower (70-90) on in-between ${slotUnit}s`,
        ),
        snares: snaresBlock(
          `the compound backbeat — the SECOND pulse (slot ${strong[1] + 1} of ${p.slotsPerBar}, ${fmtQn(strong[1] * p.qnPerSlot)} qn into the bar). NOT beats 2 and 4 — this meter has two pulses per bar`,
          `127 on the second pulse (slot ${strong[1] + 1})`,
        ),
        hats: hatsBlock(
          `flowing ${slotUnit}s in threes — one per slot (${fmtQn(p.qnPerSlot)} qn), accenting the pulse starts (slots ${strongBeatsText}); halve the slot (${fmtQn(p.qnPerSlot / 2)} qn) for rolls`,
        ),
        bass: bassBlock(`(the pulse starts — slots ${strongBeatsText}, i.e. ${qnOffsets} qn into each bar)`),
        timingLine: `${meter} (compound duple — ${p.slotsPerBar} ${slotUnit} slots per bar in TWO dotted pulses, ${groupingStatement}). ${barArithmetic}`,
        qnPerBarText,
        grouping: groupingStatement,
      };

    case 'compound-triple':
      return {
        kicks: kicksBlock(
          chart,
          `pulse starts — kick on slot 1 (0 qn); add slots ${joinAnd(strong.slice(1).map((s) => s + 1))} for a driving three-pulse feel`,
          `127 on the pulse-start slots (${strongBeatsText}), lower (70-90) on in-between ${slotUnit}s`,
        ),
        snares: snaresBlock(
          `the second or third pulse — slot ${strong[1] + 1} (${fmtQn(strong[1] * p.qnPerSlot)} qn) or slot ${lastStrong} (${lastStrongQn} qn). NOT beats 2 and 4 — this meter has three pulses per bar`,
          `127 on the chosen pulse start`,
        ),
        hats: hatsBlock(
          `${slotUnit}s in threes — one per slot (${fmtQn(p.qnPerSlot)} qn), accenting the pulse starts (slots ${strongBeatsText})`,
        ),
        bass: bassBlock(`(the pulse-start slots ${strongBeatsText} in ${meter})`),
        timingLine: `${meter} (compound triple — ${p.slotsPerBar} ${slotUnit} slots per bar in THREE dotted pulses, ${groupingStatement}). ${barArithmetic}`,
        qnPerBarText,
        grouping: groupingStatement,
      };

    case 'compound-quadruple':
      return {
        kicks: kicksBlock(
          chart,
          `shuffle pulses — kicks on pulses 1 and 3 (slots ${strong[0] + 1} and ${strong[2] + 1}; ${fmtQn(strong[0] * p.qnPerSlot)} and ${fmtQn(strong[2] * p.qnPerSlot)} qn) — the swung analogue of beats 1 & 3`,
          `127 on the pulse starts, lower (70-90) on in-between ${slotUnit}s`,
        ),
        snares: snaresBlock(
          `the shuffle backbeat — pulses 2 and 4 (slots ${strong[1] + 1} and ${strong[3] + 1}; ${fmtQn(strong[1] * p.qnPerSlot)} and ${fmtQn(strong[3] * p.qnPerSlot)} qn) — the swung analogue of beats 2 & 4`,
          `127 on pulses 2 & 4 (slots ${strong[1] + 1} and ${strong[3] + 1})`,
        ),
        hats: hatsBlock(
          `rolling ${slotUnit}s — one per slot (${fmtQn(p.qnPerSlot)} qn) in four groups of 3, accenting each pulse start (slots ${strongBeatsText}) for the shuffle feel`,
        ),
        bass: bassBlock(`(the pulse starts — slots ${strongBeatsText} — the shuffle's "beats 1-4" in ${meter})`),
        timingLine: `${meter} (compound quadruple / shuffle — ${p.slotsPerBar} ${slotUnit} slots per bar in FOUR dotted pulses, ${groupingStatement} — feels like a swung 4/4). ${barArithmetic}`,
        qnPerBarText,
        grouping: groupingStatement,
      };

    case 'asymmetric':
    default:
      return {
        kicks: kicksBlock(
          chart,
          `anchor the group starts — kicks on slots ${strongBeatsText} (the ${groupsText} grouping; ${qnOffsets} qn into the bar). Keep the asymmetry — do NOT even the groups out`,
          `127 on the group-start slots (${strongBeatsText}), lower (70-90) elsewhere`,
        ),
        snares: snaresBlock(
          `the final group start — slot ${lastStrong} (${lastStrongQn} qn into the bar), the meter's backbeat analogue; ghost the other group starts sparingly`,
          `127 on slot ${lastStrong}`,
        ),
        hats: hatsBlock(
          `one hit per slot (${fmtQn(p.qnPerSlot)} qn each) accenting the group starts (slots ${strongBeatsText}) so the ${groupsText} grouping stays audible; halve the slot for fills`,
        ),
        bass: bassBlock(`(the group-start slots ${strongBeatsText} — the ${groupsText} grouping of ${meter})`),
        timingLine: `${meter} (asymmetric — ${p.num} ${slotUnit} slots per bar, ${groupingStatement}). ${barArithmetic}`,
        qnPerBarText,
        grouping: groupingStatement,
      };
  }
}

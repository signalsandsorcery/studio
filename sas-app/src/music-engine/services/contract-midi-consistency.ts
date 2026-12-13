/**
 * Contract ↔ MIDI consistency checker.
 *
 * Detects the class of bug seen in the "raggay / 16 jamaicans" scene: the
 * chord progression the CONTRACT displays no longer matches the harmony the
 * generated MIDI actually plays.
 *
 * Framing (per the observed failure): MIDI generation is trustworthy — it
 * follows whatever progression it was handed and sounds correct. What drifts
 * is the *displayed/stored* contract. In raggay the harmonic tracks (keys,
 * bass, plucked) all played a coherent G · C · G · D progression (each chord
 * held four bars), while the stored contract had been rewritten to sixteen
 * distinct per-bar chords (G-C-G-D-G-C-Am7-D7-Em7-Bm7-C-G-C-G-Am7-D7). Every
 * track agreed with every other track and disagreed with the contract.
 *
 * This is a CONTENT check, deliberately distinct from the length invariant
 * (`chords.length === bars * 4`). Raggay satisfied the length invariant — both
 * the contract and the MIDI were 16 bars — so length checks cannot catch it.
 * Only comparing what the contract *says* against what the MIDI *plays*,
 * bar by bar, surfaces the drift.
 *
 * Pure function, no I/O. Callers pre-load the progression + harmonic MIDI and
 * pass them in (same discipline as EntityResolver). Intended wiring points:
 * a post-generation validation step, a scene health-check tool, or a test
 * regression guard (its first consumer).
 */

import {
  CHORD_TYPES,
  CHROMATIC_SHARP,
  chordPitchClasses,
  type ChordDef,
} from '../music-theory-constants';

/** A single MIDI note, reduced to the two fields this check needs. */
export interface ConsistencyMidiNote {
  /** MIDI note number 0-127. */
  pitch: number;
  /** Start time in beats from the clip's start. */
  startTime: number;
}

/** One harmonic (pitch-bearing) track's MIDI for the scene. */
export interface HarmonicTrackMidi {
  trackName: string;
  role?: string;
  notes: ConsistencyMidiNote[];
}

/** A bar where the MIDI content does not match the contract's chord. */
export interface BarMismatch {
  /** 1-based bar number, as shown in the contract grid. */
  bar: number;
  /** The chord the contract displays for this bar ("Root:quality"), or null if the contract has none. */
  contractChord: string | null;
  /** Pitch-class names of the contract chord's tones (e.g. ['C','E','G']). */
  contractTones: string[];
  /** Distinct pitch-class names the MIDI plays in this bar. */
  midiPitchClasses: string[];
  /**
   * Fraction of MIDI note-instances in this bar whose pitch class is a tone of
   * the contract chord. 0 = nothing the MIDI plays belongs to the displayed
   * chord; 1 = every note belongs to it.
   */
  chordToneFraction: number;
  /** Human-readable one-liner for logs / health reports. */
  detail: string;
}

export interface ConsistencyResult {
  /** True when no bar was flagged. */
  consistent: boolean;
  /** Scene length in bars that was checked. */
  bars: number;
  /** Bars that actually contained harmonic notes (the only ones we can judge). */
  judgedBars: number;
  mismatches: BarMismatch[];
}

export interface ConsistencyOptions {
  /** Beats per bar. Default 4. */
  beatsPerBar?: number;
  /**
   * A bar is flagged when the fraction of its MIDI note-instances that are
   * contract-chord tones falls below this. Default 0.5 — i.e. flag a bar only
   * when the majority of what's played is foreign to the displayed chord, so
   * ordinary passing/neighbor tones never trip it.
   */
  minChordToneFraction?: number;
}

/**
 * Stored qualities are not spelled identically to CHORD_TYPES `symbol`s
 * (the DB/LLM emit `m7`, `min`, `maj`; CHORD_TYPES uses `min7`, `min`, `maj`).
 * Normalize the common forms to a canonical CHORD_TYPES lookup. Anything
 * unrecognized falls back to a major triad, matching the generator's own
 * lenient parse (see midi-loop-generator `parseChord`).
 */
const QUALITY_ALIASES: Record<string, ChordDef> = {
  '': CHORD_TYPES.MAJ,
  maj: CHORD_TYPES.MAJ,
  major: CHORD_TYPES.MAJ,
  M: CHORD_TYPES.MAJ,
  min: CHORD_TYPES.MIN,
  minor: CHORD_TYPES.MIN,
  m: CHORD_TYPES.MIN,
  dim: CHORD_TYPES.DIM,
  aug: CHORD_TYPES.AUG,
  maj7: CHORD_TYPES.MAJ7,
  M7: CHORD_TYPES.MAJ7,
  min7: CHORD_TYPES.MIN7,
  m7: CHORD_TYPES.MIN7,
  '7': CHORD_TYPES.DOM7,
  dom7: CHORD_TYPES.DOM7,
  m7b5: CHORD_TYPES.HALF_DIM7,
  dim7: CHORD_TYPES.DIM7,
  maj9: CHORD_TYPES.MAJ9,
  min9: CHORD_TYPES.MIN9,
  m9: CHORD_TYPES.MIN9,
  '9': CHORD_TYPES.DOM9,
  sus2: CHORD_TYPES.SUS2,
  sus4: CHORD_TYPES.SUS4,
  '6': CHORD_TYPES.MAJ6,
  m6: CHORD_TYPES.MIN6,
  add9: CHORD_TYPES.ADD9,
  'm(add9)': CHORD_TYPES.MIN_ADD9,
};

/** Parse a `"Root:quality"` chord string into its pitch-class set (0-11). */
function chordTonePcs(chord: string): Set<number> | null {
  if (!chord) return null;
  const [rootStr, qualityRaw = 'maj'] = chord.split(':');
  const chordDef = QUALITY_ALIASES[qualityRaw] ?? QUALITY_ALIASES[qualityRaw.toLowerCase()] ?? CHORD_TYPES.MAJ;
  try {
    return chordPitchClasses(rootStr, chordDef);
  } catch {
    // Unknown root spelling — treat as unjudgeable rather than throwing.
    return null;
  }
}

/** Normalize a per-beat chord slot (string, or `{root,quality}` object) to `"Root:quality"`. */
function normalizeChordSlot(slot: unknown): string | null {
  if (typeof slot === 'string') return slot.length > 0 ? slot : null;
  if (slot && typeof slot === 'object' && 'root' in slot) {
    const obj = slot as { root: string; quality?: string };
    return `${obj.root}:${obj.quality || 'maj'}`;
  }
  return null;
}

const pcName = (pc: number): string => CHROMATIC_SHARP[((pc % 12) + 12) % 12];

/**
 * Check that the per-bar chords a contract displays match the harmony the
 * generated MIDI plays.
 *
 * @param chords     Per-beat chord array exactly as the contract stores/renders
 *                   it — `chords[beat]` is the chord active on that beat, and
 *                   the harmony may change at ANY integer beat (sub-bar
 *                   harmonic rhythm). Notes are judged against the chord on
 *                   their own beat. Accepts `string[]` or the
 *                   `{root,quality,position}[]` DB shape.
 * @param bars       Scene length in bars (the grid's row count).
 * @param tracks     Harmonic (pitch-bearing) tracks only — drums/fx must be
 *                   filtered out by the caller; their pitches are meaningless
 *                   against a chord.
 */
export function checkContractMidiConsistency(
  chords: ReadonlyArray<unknown>,
  bars: number,
  tracks: ReadonlyArray<HarmonicTrackMidi>,
  options: ConsistencyOptions = {},
): ConsistencyResult {
  const beatsPerBar = options.beatsPerBar ?? 4;
  const minFraction = options.minChordToneFraction ?? 0.5;

  const mismatches: BarMismatch[] = [];
  let judgedBars = 0;

  // Chord active at each beat. The stored grid is one entry per beat and may
  // change at ANY integer beat (sub-bar harmonic rhythm), so each note is
  // judged against the chord active on ITS OWN beat — the old downbeat-only
  // sample silently ignored mid-bar changes. Legacy sparse rows (one entry at
  // positions 0, 4, 8...) carry forward WITHIN their bar, reproducing the old
  // verdicts exactly; the carry resets at each barline so a short/stale
  // contract's uncovered tail bars still flag as "no chord" (the guard this
  // checker exists for).
  const totalBeats = bars * beatsPerBar;
  const chordAtBeat: Array<string | null> = [];
  let carried: string | null = null;
  for (let beat = 0; beat < totalBeats; beat++) {
    if (beat % beatsPerBar === 0) carried = null;
    carried = normalizeChordSlot(chords[beat]) ?? carried;
    chordAtBeat.push(carried);
  }

  for (let bar = 0; bar < bars; bar++) {
    // Gather every harmonic note that starts within this bar, tagged with the
    // beat it starts on.
    const barStart = bar * beatsPerBar;
    const barEnd = barStart + beatsPerBar;
    const barNotes: Array<{ pitch: number; beat: number }> = [];
    for (const track of tracks) {
      for (const note of track.notes) {
        if (note.startTime >= barStart && note.startTime < barEnd) {
          const beat = Math.min(barEnd - 1, Math.max(barStart, Math.floor(note.startTime)));
          barNotes.push({ pitch: note.pitch, beat });
        }
      }
    }

    // No harmony in this bar → nothing to compare against; skip silently.
    if (barNotes.length === 0) continue;
    judgedBars++;

    const distinctPcs = [...new Set(barNotes.map((n) => ((n.pitch % 12) + 12) % 12))].sort((a, b) => a - b);
    const midiPitchClasses = distinctPcs.map(pcName);

    // The distinct chords sounding in this bar, in beat order.
    const barChords: string[] = [];
    for (let beat = barStart; beat < barEnd; beat++) {
      const c = chordAtBeat[beat];
      if (c && barChords[barChords.length - 1] !== c) barChords.push(c);
    }

    // Contract has no chord anywhere in a bar the MIDI clearly plays in →
    // drift (short/stale contract). Flag with fraction 0.
    if (barChords.length === 0) {
      mismatches.push({
        bar: bar + 1,
        contractChord: null,
        contractTones: [],
        midiPitchClasses,
        chordToneFraction: 0,
        detail: `bar ${bar + 1}: contract has no chord but MIDI plays ${midiPitchClasses.join(',')}`,
      });
      continue;
    }

    // Per-note: does the note's pitch class belong to the chord active on the
    // note's own beat?
    const tonesByChord = new Map<string, Set<number>>();
    for (const c of barChords) {
      const t = chordTonePcs(c);
      if (t) tonesByChord.set(c, t);
    }
    const allToneNames = [...new Set([...tonesByChord.values()].flatMap((t) => [...t]))]
      .sort((a, b) => a - b)
      .map(pcName);
    const contractChordLabel = barChords.join(' / ');

    const chordToneInstances = barNotes.filter((n) => {
      const c = chordAtBeat[n.beat];
      const tones = c ? tonesByChord.get(c) : undefined;
      return tones ? tones.has(((n.pitch % 12) + 12) % 12) : false;
    }).length;
    const fraction = chordToneInstances / barNotes.length;

    if (fraction < minFraction) {
      mismatches.push({
        bar: bar + 1,
        contractChord: contractChordLabel,
        contractTones: allToneNames,
        midiPitchClasses,
        chordToneFraction: Number(fraction.toFixed(3)),
        detail:
          `bar ${bar + 1}: contract shows ${contractChordLabel} (${allToneNames.join(',')}) ` +
          `but MIDI plays ${midiPitchClasses.join(',')} ` +
          `(${Math.round(fraction * 100)}% chord tones)`,
      });
    }
  }

  return {
    consistent: mismatches.length === 0,
    bars,
    judgedBars,
    mismatches,
  };
}

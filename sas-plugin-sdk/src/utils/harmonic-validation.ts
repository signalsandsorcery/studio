/**
 * Pure per-bar chord and scale harmonic validation utilities (SAS-047).
 *
 * Parses standard chord symbols (including colon-separated qualities like
 * `"A:min7"` and slash bass notes like `"C/E"`) and common key/mode names,
 * reports chord-tone/in-scale ratios and out-of-scale violations, and offers
 * non-destructive snapping for out-of-scale notes only.
 */
import type { PluginMidiNote } from '../types/plugin-sdk.types';

const NOTE_BASE_PC: Readonly<Record<string, number>> = {
  C: 0,
  D: 2,
  E: 4,
  F: 5,
  G: 7,
  A: 9,
  B: 11,
};

const SCALE_INTERVALS: Readonly<Record<string, readonly number[]>> = {
  major: [0, 2, 4, 5, 7, 9, 11],
  ionian: [0, 2, 4, 5, 7, 9, 11],
  minor: [0, 2, 3, 5, 7, 8, 10],
  aeolian: [0, 2, 3, 5, 7, 8, 10],
  'natural minor': [0, 2, 3, 5, 7, 8, 10],
  'harmonic minor': [0, 2, 3, 5, 7, 8, 11],
  'melodic minor': [0, 2, 3, 5, 7, 9, 11],
  dorian: [0, 2, 3, 5, 7, 9, 10],
  phrygian: [0, 1, 3, 5, 7, 8, 10],
  lydian: [0, 2, 4, 6, 7, 9, 11],
  mixolydian: [0, 2, 4, 5, 7, 9, 10],
  locrian: [0, 1, 3, 5, 6, 8, 10],
};

function mod12(n: number): number {
  return ((n % 12) + 12) % 12;
}

function parseRootPitchClass(token: string): number | null {
  const match = /^([A-Ga-g])([#b]?)$/.exec(token.trim());
  if (!match) return null;
  const base = NOTE_BASE_PC[match[1].toUpperCase()];
  if (base === undefined) return null;
  const accidental = match[2] === '#' ? 1 : match[2] === 'b' ? -1 : 0;
  return mod12(base + accidental);
}

/**
 * Parse a chord symbol into sorted unique pitch classes (0 = C .. 11 = B).
 * Supports forms like `"Am7"`, `"A:min7"`, `"C#maj7"`, `"Bb"`, `"F#dim"`, `"G7sus4"`, and `"C/E"`.
 * Returns `null` if the chord cannot be parsed.
 */
export function parseChordPitchClasses(chord: string): number[] | null {
  const trimmed = chord.trim();
  if (!trimmed) return null;

  const [mainPart, bassPart] = trimmed.split('/', 2);
  const match = /^([A-Ga-g][#b]?):?(.*)$/.exec(mainPart.trim());
  if (!match) return null;

  const root = parseRootPitchClass(match[1]);
  if (root === null) return null;

  const rawQuality = match[2].trim();
  const q = rawQuality.toLowerCase();

  let intervals: number[];
  if (q === '' || q === 'maj' || q === 'major' || q === 'm' && rawQuality === 'M') {
    intervals = [0, 4, 7];
  } else if (q === 'min' || q === 'minor' || q === 'm' || q === '-') {
    intervals = [0, 3, 7];
  } else if (q.startsWith('dim') || q.startsWith('o') || q.startsWith('°')) {
    intervals = q.includes('7') ? [0, 3, 6, 9] : [0, 3, 6];
  } else if (q.startsWith('aug') || q.startsWith('+')) {
    intervals = q.includes('7') ? [0, 4, 8, 10] : [0, 4, 8];
  } else if (q.includes('sus4')) {
    intervals = [0, 5, 7];
  } else if (q.includes('sus2')) {
    intervals = [0, 2, 7];
  } else if (q.startsWith('min') || q.startsWith('m') && !q.startsWith('maj')) {
    intervals = [0, 3, 7];
  } else {
    intervals = [0, 4, 7];
  }

  // Seventh extensions (dominant 9/11/13 chords imply the b7 unless marked `add`)
  const hasExtended =
    !q.includes('add') && (q.includes('9') || q.includes('11') || q.includes('13'));
  if (q.includes('maj7') || q.includes('maj9') || q.includes('maj11') || q.includes('maj13') || q.includes('ma7') || q.includes('Δ7')) {
    intervals.push(11);
  } else if ((q.includes('7') || hasExtended) && !intervals.includes(9) && !intervals.includes(10)) {
    intervals.push(10);
  }

  // Sixth / ninth / eleventh / thirteenth tensions (preserving the 3rd!)
  if (q.includes('6') && !q.includes('13')) intervals.push(9);
  if (q.includes('9')) intervals.push(2);
  if (q.includes('11')) intervals.push(5);
  if (q.includes('13')) intervals.push(9);

  // Altered fifths
  if (q.includes('b5') || q.includes('♭5')) {
    intervals = intervals.map((i) => (i === 7 ? 6 : i));
  }
  if (q.includes('#5') || q.includes('♯5')) {
    intervals = intervals.map((i) => (i === 7 ? 8 : i));
  }

  const pcs = new Set<number>(intervals.map((i) => mod12(root + i)));
  if (bassPart !== undefined) {
    const bass = parseRootPitchClass(bassPart);
    if (bass !== null) pcs.add(bass);
  }

  return [...pcs].sort((a, b) => a - b);
}

/**
 * Parse a key/scale string into sorted unique pitch classes (0 = C .. 11 = B).
 * Supports `"A minor"`, `"C major"`, `"F# dorian"`, `"Eb harmonic minor"`, `"G"`, and `"Em"`.
 * Returns `null` if the key cannot be parsed.
 */
export function parseKeyScalePitchClasses(key: string): number[] | null {
  const trimmed = key.trim();
  if (!trimmed) return null;

  const compact = /^([A-Ga-g][#b]?)(m|min|minor|maj|major)?$/i.exec(trimmed);
  let rootToken: string;
  let modeToken: string;
  if (compact) {
    rootToken = compact[1];
    const suffix = (compact[2] ?? '').toLowerCase();
    modeToken = suffix === 'm' || suffix === 'min' || suffix === 'minor' ? 'minor' : 'major';
  } else {
    const spaced = /^([A-Ga-g][#b]?)\s+(.+)$/.exec(trimmed);
    if (!spaced) return null;
    rootToken = spaced[1];
    modeToken = spaced[2].trim().toLowerCase().replace(/\s+/g, ' ');
    if (modeToken === 'min') modeToken = 'minor';
    if (modeToken === 'maj') modeToken = 'major';
  }

  const root = parseRootPitchClass(rootToken);
  const intervals = SCALE_INTERVALS[modeToken];
  if (root === null || !intervals) return null;

  return [...new Set(intervals.map((i) => mod12(root + i)))].sort((a, b) => a - b);
}

export interface HarmonicValidationOptions {
  /** Chord progression cycled one chord per bar. */
  chords?: readonly string[];
  /** Key/scale context (e.g. `"A minor"`, `"F# dorian"`). */
  key?: string;
  /** Quarter-note beats per bar (defaults to `4`). */
  beatsPerBar?: number;
}

export interface HarmonicNoteViolation {
  index: number;
  pitch: number;
  startBeat: number;
  barIndex: number;
  activeChord: string | null;
  nearestPitch: number;
}

export interface HarmonicValidationReport {
  totalNotes: number;
  chordToneCount: number;
  inScaleCount: number;
  outOfScaleCount: number;
  chordToneRatio: number;
  inScaleRatio: number;
  violations: HarmonicNoteViolation[];
}

function findNearestAllowedPitch(pitch: number, allowed: ReadonlySet<number>): number {
  const rounded = Math.max(0, Math.min(127, Math.round(pitch)));
  if (allowed.has(mod12(rounded))) return rounded;

  for (let delta = 1; delta <= 12; delta += 1) {
    const up = rounded + delta;
    const down = rounded - delta;
    if (up <= 127 && allowed.has(mod12(up))) return up;
    if (down >= 0 && allowed.has(mod12(down))) return down;
  }
  return rounded;
}

/**
 * Validate MIDI notes against per-bar chords and/or a key scale.
 * Gracefully reports zero violations when neither `chords` nor `key` parses.
 */
export function validateNotesAgainstHarmony(
  notes: readonly PluginMidiNote[],
  options: HarmonicValidationOptions,
): HarmonicValidationReport {
  const beatsPerBar =
    typeof options.beatsPerBar === 'number' && Number.isFinite(options.beatsPerBar) && options.beatsPerBar > 0
      ? options.beatsPerBar
      : 4;
  const scalePcs = options.key ? parseKeyScalePitchClasses(options.key) : null;
  const chords = options.chords ?? [];
  const parsedChords = chords.map((symbol) => ({ symbol, pcs: parseChordPitchClasses(symbol) }));

  let chordToneCount = 0;
  let inScaleCount = 0;
  const violations: HarmonicNoteViolation[] = [];

  for (let index = 0; index < notes.length; index += 1) {
    const note = notes[index];
    const barIndex = Math.max(0, Math.floor(note.startBeat / beatsPerBar));
    const active = parsedChords.length > 0 ? parsedChords[barIndex % parsedChords.length] : null;
    const pc = mod12(Math.round(note.pitch));

    const allowed = new Set<number>();
    if (scalePcs) for (const s of scalePcs) allowed.add(s);
    if (active?.pcs) for (const c of active.pcs) allowed.add(c);

    const isChordTone = active?.pcs ? active.pcs.includes(pc) : false;
    if (isChordTone) chordToneCount += 1;

    if (allowed.size === 0 || allowed.has(pc)) {
      inScaleCount += 1;
    } else {
      violations.push({
        index,
        pitch: note.pitch,
        startBeat: note.startBeat,
        barIndex,
        activeChord: active?.symbol ?? null,
        nearestPitch: findNearestAllowedPitch(note.pitch, allowed),
      });
    }
  }

  const totalNotes = notes.length;
  return {
    totalNotes,
    chordToneCount,
    inScaleCount,
    outOfScaleCount: violations.length,
    chordToneRatio: totalNotes === 0 ? 1 : chordToneCount / totalNotes,
    inScaleRatio: totalNotes === 0 ? 1 : inScaleCount / totalNotes,
    violations,
  };
}

/**
 * Return a copy of `notes` with only out-of-scale pitches snapped to their
 * nearest allowed pitch in the active bar's chord/scale context (clamped to `[0, 127]`).
 */
export function snapOutOfScaleNotes<T extends PluginMidiNote>(
  notes: readonly T[],
  options: HarmonicValidationOptions,
): T[] {
  const report = validateNotesAgainstHarmony(notes, options);
  if (report.violations.length === 0) return [...notes];

  const snappedByIndex = new Map<number, number>();
  for (const v of report.violations) {
    snappedByIndex.set(v.index, v.nearestPitch);
  }
  return notes.map((note, idx) => {
    const snapped = snappedByIndex.get(idx);
    return snapped === undefined ? note : { ...note, pitch: snapped };
  });
}

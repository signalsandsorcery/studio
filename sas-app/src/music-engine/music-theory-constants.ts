// music.ts
export const CHROMATIC_SHARP = ['C','C#','D','D#','E','F','F#','G','G#','A','A#','B'] as const;
export const CHROMATIC_FLAT  = ['C','Db','D','Eb','E','F','Gb','G','Ab','A','Bb','B'] as const;

type PitchClass = 0|1|2|3|4|5|6|7|8|9|10|11;

const NOTE_TO_PC: Record<string, PitchClass> = {
    C:0, 'B#':0,
    'C#':1, Db:1,
    D:2,
    'D#':3, Eb:3,
    E:4, Fb:4,
    F:5, 'E#':5,
    'F#':6, Gb:6,
    G:7,
    'G#':8, Ab:8,
    A:9,
    'A#':10, Bb:10,
    B:11, Cb:11,
};

export const INTERVALS = {
    P1:0, m2:1, M2:2, m3:3, M3:4, P4:5, TT:6, P5:7, m6:8, M6:9, m7:10, M7:11, P8:12
} as const;

export type ChordDef = { symbol: string; intervals: number[]; name: string; };

export const CHORD_TYPES: Record<string, ChordDef> = {
    // Triads
    MAJ: { symbol: 'maj', intervals: [0,4,7], name: 'Major' },
    MIN: { symbol: 'min', intervals: [0,3,7], name: 'Minor' },
    DIM: { symbol: 'dim', intervals: [0,3,6], name: 'Diminished' },
    AUG: { symbol: 'aug', intervals: [0,4,8], name: 'Augmented' },

    // Sevenths
    MAJ7: { symbol: 'maj7', intervals: [0,4,7,11], name: 'Major 7th' },
    MIN7: { symbol: 'min7', intervals: [0,3,7,10], name: 'Minor 7th' },
    DOM7: { symbol: '7',    intervals: [0,4,7,10], name: 'Dominant 7th' },
    HALF_DIM7: { symbol: 'm7b5', intervals: [0,3,6,10], name: 'Half-diminished 7th' },
    DIM7: { symbol: 'dim7', intervals: [0,3,6,9], name: 'Diminished 7th' },

    // Extensions (treat as pitch-class superset)
    MAJ9: { symbol: 'maj9', intervals: [0,4,7,11,14], name: 'Major 9th' },
    MIN9: { symbol: 'min9', intervals: [0,3,7,10,14], name: 'Minor 9th' },
    DOM9: { symbol: '9',    intervals: [0,4,7,10,14], name: 'Dominant 9th' },

    // Suspended
    SUS2: { symbol: 'sus2', intervals: [0,2,7], name: 'Suspended 2nd' },
    SUS4: { symbol: 'sus4', intervals: [0,5,7], name: 'Suspended 4th' },

    // Sixths
    MAJ6: { symbol: '6',    intervals: [0,4,7,9], name: 'Major 6th' },
    MIN6: { symbol: 'm6',   intervals: [0,3,7,9], name: 'Minor 6th' },

    // Add chords
    ADD9:      { symbol: 'add9',     intervals: [0,4,7,14], name: 'Add 9' },
    MIN_ADD9:  { symbol: 'm(add9)',  intervals: [0,3,7,14], name: 'Minor add 9' },
};

export const SCALE_TYPES = {
    MAJOR:          { intervals: [0,2,4,5,7,9,11] },
    DORIAN:         { intervals: [0,2,3,5,7,9,10] },
    PHRYGIAN:       { intervals: [0,1,3,5,7,8,10] },
    LYDIAN:         { intervals: [0,2,4,6,7,9,11] },
    MIXOLYDIAN:     { intervals: [0,2,4,5,7,9,10] },
    AEOLIAN:        { intervals: [0,2,3,5,7,8,10] },
    LOCRIAN:        { intervals: [0,1,3,5,6,8,10] },
    NATURAL_MINOR:  { intervals: [0,2,3,5,7,8,10] },
    HARMONIC_MINOR: { intervals: [0,2,3,5,7,8,11] },
    MELODIC_MINOR:  { intervals: [0,2,3,5,7,9,11] },
} as const;

type ScaleName = keyof typeof SCALE_TYPES;

const SHARP_KEYS = new Set(['C','G','D','A','E','B','F#','C#','Am','Em','Bm','F#m','C#m','G#m','D#m','A#m']);
function pickSpelling(pc: PitchClass, preferSharps: boolean): string {
    return preferSharps ? CHROMATIC_SHARP[pc] : CHROMATIC_FLAT[pc];
}

export function notePc(note: string): PitchClass {
    const pc = NOTE_TO_PC[note];
    if (pc === undefined) throw new Error(`Unknown note: ${note}`);
    return pc;
}

/**
 * Case-insensitive pitch-class lookup returning `undefined` for unknown notes.
 * Shared across Electron and Web Studio so enharmonic spellings (B#, E#, Fb, Cb)
 * behave identically without duplicating note-to-semitone tables.
 */
export function tryNotePc(note: string): PitchClass | undefined {
    if (typeof note !== 'string') return undefined;
    const trimmed = note.trim();
    if (!trimmed) return undefined;
    const normalized = trimmed.charAt(0).toUpperCase() + trimmed.slice(1).toLowerCase();
    return NOTE_TO_PC[normalized];
}

/**
 * Convert a MIDI note number to frequency in Hz (A4 = 69 = 440 Hz).
 */
export function midiToFreq(midi: number): number {
    return 440 * Math.pow(2, (midi - 69) / 12);
}

export function buildScale(rootNote: string, scale: ScaleName): { pcs: Set<number>, notes: string[] } {
    const preferSharps = SHARP_KEYS.has(rootNote);
    const rootPc = notePc(rootNote);
    const ints = SCALE_TYPES[scale].intervals;
    const pcs = new Set<number>();
    const names: string[] = [];
    for (const iv of ints) {
        const pc = (rootPc + iv) % 12 as PitchClass;
        pcs.add(pc);
        names.push(pickSpelling(pc, preferSharps));
    }
    return { pcs, notes: names };
}

export function chordPitchClasses(rootNote: string, chord: ChordDef): Set<number> {
    const rootPc = notePc(rootNote);
    const pcs = new Set<number>();
    for (const iv of chord.intervals) {
        pcs.add((rootPc + (iv % 12)) % 12);
    }
    return pcs;
}

/** Validate that a chord’s pitch classes are all in the scale’s pitch classes.
 *  For extensions (9/11/13), we reduce mod 12 so they match scale degrees.
 */
export function chordFitsScale(rootNote: string, chord: ChordDef, scaleRoot: string, scale: ScaleName): boolean {
    const { pcs: scalePcs } = buildScale(scaleRoot, scale);
    const chordPcs = chordPitchClasses(rootNote, chord);
    for (const pc of chordPcs) {
        if (!scalePcs.has(pc)) return false;
    }
    return true;
}

/** Build all diatonic triads or sevenths for a scale */
export function diatonicChords(scaleRoot: string, scale: ScaleName, seventh = false): Array<{degree: number, root: string, chord: ChordDef}> {
    const preferSharps = SHARP_KEYS.has(scaleRoot);
    const { notes } = buildScale(scaleRoot, scale);
    // scale degrees as pitch classes in order:
    const scalePcsOrdered = notes.map(notePc);

    const triadQualities = [CHORD_TYPES.MAJ, CHORD_TYPES.MIN, CHORD_TYPES.MIN, CHORD_TYPES.MAJ, CHORD_TYPES.MAJ, CHORD_TYPES.MIN, CHORD_TYPES.DIM];
    const seventhQualities= [CHORD_TYPES.MAJ7, CHORD_TYPES.MIN7, CHORD_TYPES.MIN7, CHORD_TYPES.MAJ7, CHORD_TYPES.DOM7, CHORD_TYPES.MIN7, CHORD_TYPES.HALF_DIM7];

    return scalePcsOrdered.map((degPc, i) => {
        const rootName = pickSpelling(degPc as PitchClass, preferSharps);
        const chord = (seventh ? seventhQualities : triadQualities)[i];
        return { degree: i+1, root: rootName, chord };
    });
}

/**
 * Chord Progression Generator
 * Generates musically coherent chord progressions based on music theory
 * Now uses the main harmonic rules engine for consistency
 */

import { generateProgressionRomans } from './offline-progression-engine';

export interface ChordProgression {
  chords: string[];  // Array of chord symbols (e.g., ["C:maj", "G:maj", "Am:min", "F:maj"])
  key: { tonic: string; mode: string };
  bars: number;
  style?: string;
}

// Common chord progressions in different keys
// Exported for use by contract-description-extractor
export const PROGRESSIONS = {
  // ============================================================================
  // ORIGINAL STYLES
  // ============================================================================
  pop: {
    major: [
      ['I', 'V', 'vi', 'IV'],     // Most common pop progression
      ['I', 'vi', 'IV', 'V'],      // 50s progression
      ['I', 'IV', 'I', 'V'],       // Simple folk
      ['I', 'iii', 'IV', 'V'],     // Ascending
      ['I', 'V', 'IV', 'V'],       // Rock
    ],
    minor: [
      ['i', 'vii', 'vi', 'vii'],   // Natural minor (Am-G-F-G)
      ['i', 'iv', 'vii', 'iii'],   // Andalusian (Am-Dm-G-C)
      ['i', 'iv', 'i', 'v'],       // Minor blues feel (Am-Dm-Am-Em)
      ['i', 'vi', 'iii', 'vii'],   // Epic progression (Am-F-C-G)
    ]
  },
  jazz: {
    major: [
      ['IIm7', 'V7', 'IMaj7', 'IMaj7'],        // ii-V-I
      ['IMaj7', 'VIm7', 'IIm7', 'V7'],         // Turnaround
      ['IMaj7', 'I7', 'IVMaj7', 'IVm7'],       // Backdoor
      ['IIIm7', 'VI7', 'IIm7', 'V7'],          // iii-VI-ii-V
    ],
    minor: [
      ['IIm7b5', 'V7', 'Im7', 'Im7'],          // Minor ii-V-i
      ['Im7', 'IVm7', 'VII7', 'IIIMaj7'],      // Modal interchange
      ['Im7', 'IIm7b5', 'V7', 'Im7'],          // Extended minor
    ]
  },
  blues: {
    major: [
      ['I7', 'I7', 'I7', 'I7'],
      ['IV7', 'IV7', 'I7', 'I7'],
      ['V7', 'IV7', 'I7', 'V7'],
    ],
    minor: [
      ['Im7', 'Im7', 'Im7', 'Im7'],
      ['IVm7', 'IVm7', 'Im7', 'Im7'],
      ['V7', 'IVm7', 'Im7', 'V7'],
    ]
  },
  electronic: {
    major: [
      ['I', 'I', 'I', 'I'],           // Drone/static
      ['I', 'VI', 'I', 'VI'],         // Two chord
      ['I', 'V', 'I', 'V'],           // Binary
      ['I', 'IV', 'VI', 'V'],         // EDM progression
    ],
    minor: [
      ['i', 'i', 'i', 'i'],           // Dark drone (Am-Am-Am-Am)
      ['i', 'vi', 'i', 'vi'],         // Atmospheric (Am-F-Am-F)
      ['i', 'vii', 'i', 'vii'],       // Epic/trance (Am-G-Am-G)
      ['i', 'iii', 'vii', 'vi'],      // Melodic techno (Am-C-G-F)
    ]
  },
  minimal: {
    major: [
      ['I', 'I', 'I', 'I'],           // Pure drone
      ['I', 'bVII', 'I', 'bVII'],     // Mixolydian feel (house/acid)
      ['I', 'IV', 'I', 'IV'],         // Simple two-chord
    ],
    minor: [
      ['i', 'i', 'i', 'i'],           // Pure drone
      ['i', 'iv', 'i', 'iv'],         // Trip-hop/dub staple
      ['i', 'vii', 'i', 'vii'],       // Techno/acid (bVII in natural minor)
      ['i', 'vi', 'i', 'vi'],         // Dark techno/ambient
      ['i', 'vii', 'vi', 'vii'],      // Descending minor (trip-hop)
      ['i', 'vi', 'vii', 'i'],        // Rising then resolving
    ]
  },

  // ============================================================================
  // CLASSICAL/ORCHESTRAL (3 styles)
  // ============================================================================
  classical: {
    major: [
      ['I', 'IV', 'V', 'I'],           // Authentic cadence
      ['I', 'vi', 'IV', 'V'],          // Common classical
      ['I', 'V', 'vi', 'IV'],          // Romantic era
      ['I', 'ii', 'V', 'I'],           // ii-V-I classical
    ],
    minor: [
      ['i', 'iv', 'V', 'i'],           // Minor authentic cadence
      ['i', 'iv', 'v', 'i'],           // Natural minor cadence
      ['i', 'VI', 'III', 'VII'],       // Descending thirds
    ]
  },
  impressionist: {
    major: [
      ['IMaj7', 'bVIIMaj7', 'IVMaj7', 'IMaj7'],     // Parallel maj7 movement
      ['IMaj7', 'bIIIMaj7', 'bVIMaj7', 'IMaj7'],   // Chromatic mediant
      ['I', 'bII', 'I', 'bVII'],                     // Neapolitan color
    ],
    minor: [
      ['Im9', 'IVm9', 'bVIIMaj7', 'Im9'],           // Minor 9th atmosphere
      ['Im7', 'bIIMaj7', 'bVIIMaj7', 'Im7'],        // Phrygian color
    ]
  },
  modal: {
    major: [
      ['I', 'bVII', 'IV', 'I'],        // Mixolydian
      ['I', 'II', 'I', 'II'],          // Lydian (major II)
      ['I', 'IV', 'bVII', 'IV'],       // Mixolydian variant
    ],
    minor: [
      ['i', 'IV', 'i', 'IV'],          // Dorian (major IV in minor)
      ['i', 'bII', 'i', 'bII'],        // Phrygian
      ['i', 'bVII', 'bVI', 'bII'],     // Phrygian dominant
    ]
  },

  // ============================================================================
  // ETHNIC/WORLD MUSIC (7 styles)
  // ============================================================================
  flamenco: {
    major: [
      ['I', 'bVII', 'bVI', 'V'],       // Andalusian cadence (major)
      ['I', 'bII', 'I', 'bII'],        // Phrygian oscillation
    ],
    minor: [
      ['i', 'bVII', 'bVI', 'V'],       // Andalusian cadence
      ['i', 'bII', 'bVII', 'i'],       // Phrygian resolution
      ['V', 'bVI', 'bVII', 'i'],       // Reverse Andalusian
      ['i', 'bII', 'V', 'i'],          // Phrygian dominant
    ]
  },
  bossanova: {
    major: [
      ['IMaj7', 'IIm7', 'IIIm7', 'VI7'],            // Classic bossa
      ['IMaj7', 'bVIIMaj7', 'VIm7', 'V7'],          // Chromatic bossa
    ],
    minor: [
      ['Im9', 'IVm9', 'Im9', 'V7'],                 // Minor bossa
      ['Im7', 'bVIIMaj7', 'bVIMaj7', 'V7'],         // Minor chromatic
    ]
  },
  reggae: {
    major: [
      ['I', 'IV', 'I', 'V'],           // One drop
      ['I', 'IV', 'I', 'IV'],          // Two chord reggae
      ['I', 'bVII', 'IV', 'I'],        // Roots reggae
    ],
    minor: [
      ['i', 'iv', 'i', 'v'],           // Minor reggae
      ['i', 'bVII', 'bVI', 'v'],       // Dub reggae
      ['i', 'iv', 'bVII', 'bVI'],      // Roots minor
    ]
  },
  afrobeat: {
    major: [
      ['I7', 'IV7', 'I7', 'IV7'],      // Fela-style vamp
      ['I7', 'IV7', 'V7', 'IV7'],      // Afrobeat turnaround
      ['I', 'IV', 'I', 'IV'],          // Simple highlife
    ],
    minor: [
      ['i7', 'iv7', 'i7', 'iv7'],      // Minor afrobeat vamp
      ['i7', 'IV7', 'i7', 'IV7'],      // Dorian afrobeat
    ]
  },
  arabic: {
    major: [
      ['I', 'bII', 'I', 'bII'],        // Maqam Hijaz oscillation
    ],
    minor: [
      ['i', 'bII', 'V', 'i'],          // Hijaz cadence
      ['i', 'bIIMaj7', 'V7', 'i'],     // Extended Hijaz
      ['i', 'bII', 'bVII', 'i'],       // Phrygian Arabic
      ['i', 'iv', 'bII', 'V'],         // Maqam Nahawand
    ]
  },
  celtic: {
    major: [
      ['I', 'V', 'vi', 'IV'],          // Celtic pop
      ['I', 'bVII', 'IV', 'I'],        // Mixolydian Celtic
      ['I', 'IV', 'V', 'IV'],          // Jig pattern
    ],
    minor: [
      ['i', 'bVII', 'i', 'bVII'],      // Dorian drone
      ['i', 'iv', 'bVII', 'i'],        // Celtic minor
      ['i', 'bVII', 'bVI', 'bVII'],    // Aeolian descent
    ]
  },
  balkan: {
    major: [
      ['I', 'IV', 'V', 'I'],           // Simple Balkan
    ],
    minor: [
      ['i', 'bII', 'V', 'i'],          // Freygish/Klezmer
      ['i', 'IV', 'V', 'i'],           // Harmonic minor
      ['i', 'bVII', 'bVI', 'V'],       // Balkan cadence
      ['i', 'bII', 'bVII', 'V'],       // Double Phrygian
    ]
  },

  // ============================================================================
  // ELECTRONIC SUB-GENRES (8 styles)
  // ============================================================================
  dnb: {
    major: [
      ['I', 'vi', 'IV', 'V'],          // Liquid DnB
    ],
    minor: [
      ['i', 'bVI', 'bVII', 'i'],       // Jump-up DnB
      ['i', 'bVII', 'i', 'bVII'],      // Neurofunk pulse
      ['i', 'iv', 'bVI', 'bVII'],      // Liquid minor
      ['i', 'bVI', 'i', 'bVI'],        // Dark DnB
    ]
  },
  dubstep: {
    major: [
      ['I', 'bVII', 'I', 'bVII'],      // Melodic dubstep
    ],
    minor: [
      ['i', 'i', 'i', 'i'],            // Riddim drone
      ['i', 'bVI', 'bVII', 'i'],       // Brostep
      ['i', 'bVII', 'bVI', 'bVII'],    // Heavy dubstep
      ['i', 'iv', 'i', 'iv'],          // Melodic bass
    ]
  },
  synthwave: {
    major: [
      ['I', 'V', 'vi', 'IV'],          // Retrowave
      ['I', 'vi', 'IV', 'V'],          // Outrun
      ['I', 'bVII', 'IV', 'I'],        // Darksynth major
    ],
    minor: [
      ['i', 'bVI', 'bIII', 'bVII'],    // Synthwave minor
      ['i', 'bVII', 'bVI', 'V'],       // Dark synthwave
      ['i', 'iv', 'bVII', 'bVI'],      // Retro minor
      ['i', 'bVI', 'bVII', 'i'],       // Outrun minor
    ]
  },
  lofi: {
    major: [
      ['IMaj7', 'IVMaj7', 'IIm7', 'V7'],            // Lofi jazz
      ['IMaj7', 'VIm7', 'IIm7', 'V7'],              // Study beats
      ['IMaj7', 'IIIm7', 'VIm7', 'IVMaj7'],         // Chill progression
    ],
    minor: [
      ['Im9', 'IVm7', 'bVIIMaj7', 'bVIMaj7'],       // Lofi minor
      ['Im7', 'IVm7', 'Im7', 'IVm7'],               // Simple lofi
    ]
  },
  psytrance: {
    major: [
      ['I', 'bVII', 'I', 'bVII'],      // Goa major
    ],
    minor: [
      ['i', 'i', 'i', 'i'],            // Psytrance drone
      ['i', 'bVII', 'i', 'bVII'],      // Goa trance
      ['i', 'bII', 'i', 'bII'],        // Darkpsy
      ['i', 'iv', 'bVII', 'iv'],       // Progressive psy
    ]
  },
  deephouse: {
    major: [
      ['IMaj7', 'IVMaj7', 'IMaj7', 'IVMaj7'],       // Deep house vamp
      ['IMaj7', 'VIm7', 'IIm7', 'V7'],              // Soulful house
    ],
    minor: [
      ['Im7', 'IVm7', 'Im7', 'V7'],                 // Deep house minor
      ['Im9', 'IVm7', 'bVIIMaj7', 'Im9'],           // Deep minor vamp
      ['i', 'iv', 'i', 'iv'],                       // Minimal deep
    ]
  },
  industrial: {
    major: [
      ['I', 'bII', 'I', 'bII'],        // Industrial grind
    ],
    minor: [
      ['i', 'i', 'i', 'i'],            // Industrial drone
      ['i', 'bII', 'i', 'bII'],        // EBM pulse
      ['i', 'bVII', 'bVI', 'bII'],     // Darkwave
      ['i', 'v', 'bVI', 'bVII'],       // Aggrotech
    ]
  },
  proghouse: {
    major: [
      ['I', 'V', 'vi', 'IV'],          // Progressive house
      ['I', 'bVII', 'IV', 'I'],        // Melodic house
    ],
    minor: [
      ['i', 'bVII', 'bVI', 'bVII'],    // Prog minor
      ['i', 'bVI', 'bVII', 'i'],       // Melodic techno
      ['i', 'iv', 'bVII', 'bVI'],      // Deep prog
    ]
  },

  // ============================================================================
  // OTHER WESTERN GENRES (9 styles)
  // ============================================================================
  funk: {
    major: [
      ['I7', 'I7', 'I7', 'I7'],        // One chord funk
      ['I7', 'IV7', 'I7', 'IV7'],      // Two chord funk
      ['I9', 'IV9', 'I9', 'V9'],       // 9th chord funk
      ['I7', 'bVII7', 'I7', 'bVII7'],  // Mixolydian funk
    ],
    minor: [
      ['i7', 'iv7', 'i7', 'iv7'],      // Minor funk vamp
      ['i9', 'IV7', 'i9', 'IV7'],      // Dorian funk
    ]
  },
  soul: {
    major: [
      ['IMaj7', 'IVMaj7', 'IIm7', 'V7'],            // Classic soul
      ['IMaj7', 'VIm7', 'IIm7', 'V7'],              // Motown
      ['IMaj7', 'I7', 'IVMaj7', 'IVm7'],            // Neo-soul backdoor
    ],
    minor: [
      ['Im7', 'IVm7', 'Im7', 'V7'],                 // Minor soul
      ['Im9', 'IV7', 'Im9', 'V7'],                  // Neo-soul minor
    ]
  },
  gospel: {
    major: [
      ['I', 'IV', 'I', 'V'],                        // Traditional gospel
      ['IMaj7', 'IIm7', 'IIIm7', 'IVMaj7'],         // Modern gospel
      ['I', 'vi', 'IV', 'V'],                       // Worship
      ['I7', 'IV7', 'I7', 'V7'],                    // Gospel blues
    ],
    minor: [
      ['i', 'iv', 'V', 'i'],                        // Minor gospel
      ['Im7', 'iv7', 'bVIIMaj7', 'V7'],             // Contemporary minor
    ]
  },
  country: {
    major: [
      ['I', 'IV', 'V', 'I'],           // Classic country
      ['I', 'V', 'I', 'IV'],           // Nashville
      ['I', 'IV', 'I', 'V'],           // Country shuffle
      ['I', 'vi', 'IV', 'V'],          // Country ballad
    ],
    minor: [
      ['i', 'iv', 'V', 'i'],           // Minor country
      ['i', 'bVII', 'IV', 'i'],        // Outlaw country
    ]
  },
  folk: {
    major: [
      ['I', 'IV', 'I', 'V'],           // Simple folk
      ['I', 'V', 'vi', 'IV'],          // Modern folk
      ['I', 'bVII', 'IV', 'I'],        // Modal folk
      ['I', 'ii', 'IV', 'V'],          // Singer-songwriter
    ],
    minor: [
      ['i', 'bVII', 'bVI', 'bVII'],    // Folk minor
      ['i', 'iv', 'bVII', 'i'],        // Traditional minor
      ['i', 'bVI', 'bVII', 'i'],       // Indie folk minor
    ]
  },
  metal: {
    major: [
      ['I', 'V', 'vi', 'IV'],          // Power metal
      ['I', 'bVII', 'bVI', 'bVII'],    // Heavy metal major
    ],
    minor: [
      ['i', 'bII', 'V', 'i'],          // Phrygian metal
      ['i', 'bVI', 'bVII', 'i'],       // Power chord progression
      ['i', 'bVII', 'bVI', 'V'],       // Descending metal
      ['i', 'bII', 'bVII', 'i'],       // Thrash metal
      ['i', 'IV', 'i', 'IV'],          // Dorian metal
    ]
  },
  punk: {
    major: [
      ['I', 'IV', 'V', 'I'],           // Classic punk
      ['I', 'V', 'IV', 'I'],           // Pop punk
      ['I', 'bVII', 'IV', 'I'],        // Street punk
      ['I', 'V', 'vi', 'IV'],          // Emo punk
    ],
    minor: [
      ['i', 'bVI', 'bVII', 'i'],       // Minor punk
      ['i', 'bVII', 'i', 'bVII'],      // Hardcore pulse
    ]
  },
  grunge: {
    major: [
      ['I', 'bVII', 'IV', 'I'],        // Seattle sound
      ['I', 'IV', 'bVII', 'IV'],       // Alternative rock
    ],
    minor: [
      ['i', 'IV', 'i', 'IV'],          // Dorian grunge
      ['i', 'bVI', 'bVII', 'i'],       // Dark grunge
      ['i', 'bVII', 'bVI', 'IV'],      // 90s alternative
      ['i', 'v', 'bVII', 'IV'],        // Nirvana style
    ]
  },
  disco: {
    major: [
      ['I', 'vi', 'ii', 'V'],          // Classic disco
      ['IMaj7', 'IVMaj7', 'IIm7', 'V7'],            // Disco jazz
      ['I', 'vi', 'IV', 'V'],          // Nu-disco
      ['I7', 'IV7', 'I7', 'IV7'],      // Boogie disco
    ],
    minor: [
      ['Im7', 'iv7', 'bVIIMaj7', 'Im7'],            // Disco minor
      ['i', 'bVI', 'bVII', 'i'],                    // Italo disco
    ]
  },
};

// Roman numeral to scale degree mapping
// Major scale degrees (semitones from tonic): W-W-H-W-W-W-H
// Accept both uppercase and lowercase for flexibility
const MAJOR_ROMAN_TO_DEGREE: { [key: string]: number } = {
  'I': 0, 'II': 2, 'III': 4, 'IV': 5, 'V': 7, 'VI': 9, 'VII': 11,
  'i': 0, 'ii': 2, 'iii': 4, 'iv': 5, 'v': 7, 'vi': 9, 'vii': 11,
  // Borrowed/Modal chords
  'bVII': 10, 'bvii': 10,  // Flat 7th (e.g., Bb in C major) - used in mixolydian/minimal
  'bVI': 8, 'bvi': 8,      // Flat 6th (e.g., Ab in C major)
  'bII': 1, 'bii': 1,      // Neapolitan (e.g., Db in C) - flamenco, arabic, metal
  'bIII': 3, 'biii': 3,    // Flat 3rd (e.g., Eb in C) - synthwave, impressionist
  '#IV': 6, '#iv': 6,      // Lydian raised 4th (e.g., F# in C)
};

// Natural minor scale degrees (semitones from tonic): W-H-W-W-H-W-W
// Accept both uppercase and lowercase for flexibility
const MINOR_ROMAN_TO_DEGREE: { [key: string]: number } = {
  'I': 0, 'II': 2, 'III': 3, 'IV': 5, 'V': 7, 'VI': 8, 'VII': 10,
  'i': 0, 'ii': 2, 'iii': 3, 'iv': 5, 'v': 7, 'vi': 8, 'vii': 10,
  // Borrowed/Modal chords (same semitone offsets, applied to minor tonic)
  'bII': 1, 'bii': 1,      // Neapolitan/Phrygian
  'bVII': 10, 'bvii': 10,  // Same as VII in natural minor
  'bVI': 8, 'bvi': 8,      // Same as VI in natural minor
  'bIII': 3, 'biii': 3,    // Same as III in natural minor
};

// Chord qualities for major mode.
// Exported so the contract extractor can derive the allowed Roman-numeral
// vocabulary from the SAME source romanToChord resolves against (no drift).
export const MAJOR_CHORD_QUALITIES: { [key: string]: string } = {
  // Major scale triads
  'I': 'maj', 'II': 'min', 'III': 'min', 'IV': 'maj', 'V': 'maj', 'VI': 'min', 'VII': 'dim',
  'i': 'maj', 'ii': 'min', 'iii': 'min', 'iv': 'maj', 'v': 'maj', 'vi': 'min', 'vii': 'dim',

  // 7th chords - Major scale
  'IMaj7': 'maj7', 'IIm7': 'm7', 'IIIm7': 'm7', 'IVMaj7': 'maj7',
  'V7': '7', 'VIm7': 'm7', 'VIIm7b5': 'm7b5',

  // Extended/Altered - dominant 7ths
  'I7': '7', 'IV7': '7', 'VI7': '7', 'bVII7': '7',

  // 9th chords (funk, soul)
  'I9': '9', 'IV9': '9', 'V9': '9',

  // Minor 9th chords (lofi, bossanova)
  'Im9': 'm9', 'IIm9': 'm9', 'IVm9': 'm9',

  // Borrowed chords (from parallel minor / mixolydian)
  'bVII': 'maj', 'bvii': 'maj',      // Flat 7th chord (e.g., Bb in C major) - major quality
  'bVIIMaj7': 'maj7',                // Flat 7th with maj7
  'bVI': 'maj', 'bvi': 'maj',        // Flat 6th chord (e.g., Ab in C major) - major quality
  'bVIMaj7': 'maj7',                 // Flat 6th with maj7

  // Neapolitan and modal borrowings
  'bII': 'maj', 'bii': 'maj',        // Neapolitan (e.g., Db major in C)
  'bIIMaj7': 'maj7',                 // Neapolitan with maj7
  'bIII': 'maj', 'biii': 'maj',      // Flat 3rd major
  'bIIIMaj7': 'maj7',                // Flat 3rd with maj7

  // Lydian
  '#IVm7b5': 'm7b5',                 // Raised 4th (Lydian)
};

// Chord qualities for minor mode.
// Exported alongside MAJOR_CHORD_QUALITIES — see note there.
export const MINOR_CHORD_QUALITIES: { [key: string]: string } = {
  // Natural minor scale triads
  // i - ii° - III - iv - v - VI - VII
  'I': 'min', 'II': 'dim', 'III': 'maj', 'IV': 'min', 'V': 'min', 'VI': 'maj', 'VII': 'maj',
  'i': 'min', 'ii': 'dim', 'iii': 'maj', 'iv': 'min', 'v': 'min', 'vi': 'maj', 'vii': 'maj',

  // 7th chords - Minor scale
  'Im7': 'm7', 'IIm7b5': 'm7b5', 'IIIMaj7': 'maj7', 'IVm7': 'm7',
  'Vm7': 'm7', 'VIMaj7': 'maj7', 'VII7': '7',

  // Extended/Altered
  'V7': '7',  // Dominant 7th often used in minor

  // Minor 7th on diatonic degrees (lowercase roman for afrobeat, funk in minor)
  'i7': 'm7', 'iv7': 'm7', 'v7': 'm7',

  // Minor 9th chords (lofi, bossanova, deephouse)
  'Im9': 'm9', 'IVm9': 'm9',

  // Dominant 7ths on non-dominant degrees (blues, afrobeat)
  'I7': '7', 'IV7': '7',

  // Borrowed/Modal - bII (Neapolitan/Phrygian)
  'bII': 'maj', 'bii': 'maj',
  'bIIMaj7': 'maj7',

  // bVII in minor (same as VII but explicit)
  'bVII': 'maj', 'bVIIMaj7': 'maj7',

  // bVI in minor (same as VI but explicit)
  'bVI': 'maj', 'bVIMaj7': 'maj7',

  // bIII in minor (same as III but explicit)
  'bIII': 'maj', 'bIIIMaj7': 'maj7',
};

/**
 * Case-insensitive views of the quality tables.
 *
 * The tables list each EXTENDED chord (7ths/9ths/maj7) under a SINGLE casing —
 * e.g. `Im9`, `Vm7`, `IIm7b5`, `VIMaj7` — but the contract prompt advertises
 * minor-quality tokens to the LLM in conventional lowercase (`im9`, `vm7`,
 * `iim7b5`) via `conventionalCaseRoman` in contract-description-extractor.ts.
 * Without a case-insensitive fallback those lowercase tokens miss the
 * case-sensitive lookup in `romanToChord` and silently degrade to `:maj` — so a
 * composed "F minor" `im9` came out `F:maj`. `romanToChord` tries an EXACT match
 * first, so the three case-MEANINGFUL dominant/minor-7th pairs (`I7`/`i7`,
 * `IV7`/`iv7`, `V7`/`v7`) are unaffected: both casings exist as exact keys, so
 * they never consult these CI maps (whose collided slots are therefore never
 * read). Aligns the resolver's case-handling with the validator
 * (`KNOWN_ROMANS_BY_MODE`) and the prompt vocabulary, which already lowercase.
 */
function toCaseInsensitive(table: { [key: string]: string }): { [key: string]: string } {
  const ci: { [key: string]: string } = {};
  for (const [token, quality] of Object.entries(table)) {
    ci[token.toLowerCase()] = quality;
  }
  return ci;
}
const MAJOR_CHORD_QUALITIES_CI = toCaseInsensitive(MAJOR_CHORD_QUALITIES);
const MINOR_CHORD_QUALITIES_CI = toCaseInsensitive(MINOR_CHORD_QUALITIES);

// Note names
const NOTES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const FLAT_NOTES = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];

/**
 * Convert a Roman numeral in a key to an actual chord
 * Exported for use by contract-prompt-service
 */
export function romanToChord(roman: string, tonic: string, mode: string, preferFlats: boolean = false): string {
  // Extract the base roman numeral using pattern matching
  // Order matters: match longer patterns first (e.g., bVII before VII, #IV before IV)
  // Matches: #IV, bVII, bVI, bIII, bII, VII, VI, V, IV, III, II, I (uppercase or lowercase)
  const romanMatch = roman.match(/^(#IV|#iv|bVII|bVI|bIII|bII|bvii|bvi|biii|bii|VII|VI|V|IV|III|II|I|vii|vi|v|iv|iii|ii|i)/);
  if (!romanMatch) {
    console.warn(`Cannot extract roman numeral from: ${roman}`);
    return `${tonic}:maj`; // Fallback
  }

  const baseRoman = romanMatch[1];

  // Get the scale degree based on mode
  const degreeMap = mode === 'minor' ? MINOR_ROMAN_TO_DEGREE : MAJOR_ROMAN_TO_DEGREE;
  const degree = degreeMap[baseRoman];
  if (degree === undefined) {
    console.warn(`Unknown roman numeral: ${roman} (base: ${baseRoman}) in ${mode} mode`);
    return `${tonic}:maj`; // Fallback
  }

  // Calculate the root note
  const tonicIndex = NOTES.indexOf(tonic) !== -1 ? NOTES.indexOf(tonic) : FLAT_NOTES.indexOf(tonic);
  if (tonicIndex === -1) {
    console.warn(`Unknown tonic: ${tonic}`);
    return `${tonic}:maj`; // Fallback
  }

  const rootIndex = (tonicIndex + degree) % 12;
  const noteArray = preferFlats ? FLAT_NOTES : NOTES;
  const rootNote = noteArray[rootIndex];

  // Get the chord quality based on mode. EXACT (case-sensitive) match first so
  // the dominant-vs-minor-7th pairs stay distinct (`V7`→7 vs `v7`→m7, `I7` vs
  // `i7`, `IV7` vs `iv7`); fall back to a case-INSENSITIVE match so the
  // lowercase extended tokens the prompt advertises (`im9`, `vm7`, `ivm9`,
  // `iim7b5`) resolve to their minor quality instead of degrading to `:maj`.
  const qualityMap = mode === 'minor' ? MINOR_CHORD_QUALITIES : MAJOR_CHORD_QUALITIES;
  const qualityMapCI = mode === 'minor' ? MINOR_CHORD_QUALITIES_CI : MAJOR_CHORD_QUALITIES_CI;
  const quality = qualityMap[roman] ?? qualityMapCI[roman.toLowerCase()] ?? 'maj';

  return `${rootNote}:${quality}`;
}

/**
 * Detect the style of music based on the prompt
 */
function detectStyle(prompt: string): string {
  const lowerPrompt = prompt.toLowerCase();

  // ============================================================================
  // CLASSICAL/ORCHESTRAL
  // ============================================================================
  if (lowerPrompt.includes('classical') || lowerPrompt.includes('orchestral') ||
      lowerPrompt.includes('baroque') || lowerPrompt.includes('romantic') ||
      lowerPrompt.includes('symphony') || lowerPrompt.includes('sonata')) {
    return 'classical';
  }
  if (lowerPrompt.includes('impressionist') || lowerPrompt.includes('debussy') ||
      lowerPrompt.includes('ravel') || lowerPrompt.includes('dreamy') ||
      lowerPrompt.includes('ethereal')) {
    return 'impressionist';
  }
  if (lowerPrompt.includes('modal') || lowerPrompt.includes('dorian') ||
      lowerPrompt.includes('phrygian') || lowerPrompt.includes('lydian') ||
      lowerPrompt.includes('mixolydian')) {
    return 'modal';
  }

  // ============================================================================
  // ETHNIC/WORLD MUSIC
  // ============================================================================
  if (lowerPrompt.includes('flamenco') || lowerPrompt.includes('spanish') ||
      lowerPrompt.includes('andalusian') || lowerPrompt.includes('gypsy')) {
    return 'flamenco';
  }
  if (lowerPrompt.includes('bossa nova') || lowerPrompt.includes('bossanova') ||
      lowerPrompt.includes('brazilian') || lowerPrompt.includes('jobim') ||
      lowerPrompt.includes('samba')) {
    return 'bossanova';
  }
  if (lowerPrompt.includes('reggae') || lowerPrompt.includes('ska') ||
      lowerPrompt.includes('rocksteady') || lowerPrompt.includes('dub reggae') ||
      lowerPrompt.includes('roots')) {
    return 'reggae';
  }
  if (lowerPrompt.includes('afrobeat') || lowerPrompt.includes('afro') ||
      lowerPrompt.includes('highlife') || lowerPrompt.includes('fela') ||
      lowerPrompt.includes('afro-cuban')) {
    return 'afrobeat';
  }
  if (lowerPrompt.includes('arabic') || lowerPrompt.includes('middle eastern') ||
      lowerPrompt.includes('oriental') || lowerPrompt.includes('turkish') ||
      lowerPrompt.includes('maqam')) {
    return 'arabic';
  }
  if (lowerPrompt.includes('celtic') || lowerPrompt.includes('irish') ||
      lowerPrompt.includes('scottish') || lowerPrompt.includes('gaelic') ||
      lowerPrompt.includes('jig') || lowerPrompt.includes('reel')) {
    return 'celtic';
  }
  if (lowerPrompt.includes('balkan') || lowerPrompt.includes('klezmer') ||
      lowerPrompt.includes('eastern european') || lowerPrompt.includes('romani') ||
      lowerPrompt.includes('gypsy jazz')) {
    return 'balkan';
  }

  // ============================================================================
  // ELECTRONIC SUB-GENRES (check before generic 'electronic')
  // ============================================================================
  if (lowerPrompt.includes('drum and bass') || lowerPrompt.includes('dnb') ||
      lowerPrompt.includes('jungle') || lowerPrompt.includes('liquid') ||
      lowerPrompt.includes('neurofunk')) {
    return 'dnb';
  }
  if (lowerPrompt.includes('dubstep') || lowerPrompt.includes('brostep') ||
      lowerPrompt.includes('riddim') || lowerPrompt.includes('bass music')) {
    return 'dubstep';
  }
  if (lowerPrompt.includes('synthwave') || lowerPrompt.includes('retrowave') ||
      lowerPrompt.includes('outrun') || lowerPrompt.includes('80s') ||
      lowerPrompt.includes('vaporwave') || lowerPrompt.includes('darksynth')) {
    return 'synthwave';
  }
  if (lowerPrompt.includes('lofi') || lowerPrompt.includes('lo-fi') ||
      lowerPrompt.includes('chillhop') || lowerPrompt.includes('study beats') ||
      lowerPrompt.includes('jazzhop')) {
    return 'lofi';
  }
  if (lowerPrompt.includes('psytrance') || lowerPrompt.includes('goa') ||
      lowerPrompt.includes('psychedelic') || lowerPrompt.includes('darkpsy')) {
    return 'psytrance';
  }
  if (lowerPrompt.includes('deep house') || lowerPrompt.includes('deephouse') ||
      lowerPrompt.includes('soulful house') || lowerPrompt.includes('garage')) {
    return 'deephouse';
  }
  if (lowerPrompt.includes('industrial') || lowerPrompt.includes('ebm') ||
      lowerPrompt.includes('darkwave') || lowerPrompt.includes('aggrotech')) {
    return 'industrial';
  }
  if (lowerPrompt.includes('progressive house') || lowerPrompt.includes('prog house') ||
      lowerPrompt.includes('melodic house') || lowerPrompt.includes('melodic techno')) {
    return 'proghouse';
  }

  // ============================================================================
  // OTHER WESTERN GENRES
  // ============================================================================
  if (lowerPrompt.includes('funk') || lowerPrompt.includes('funky') ||
      lowerPrompt.includes('groove') || lowerPrompt.includes('p-funk') ||
      lowerPrompt.includes('slap bass')) {
    return 'funk';
  }
  if (lowerPrompt.includes('soul') || lowerPrompt.includes('r&b') ||
      lowerPrompt.includes('rnb') || lowerPrompt.includes('motown') ||
      lowerPrompt.includes('neo-soul')) {
    return 'soul';
  }
  if (lowerPrompt.includes('gospel') || lowerPrompt.includes('spiritual') ||
      lowerPrompt.includes('church') || lowerPrompt.includes('praise') ||
      lowerPrompt.includes('worship')) {
    return 'gospel';
  }
  if (lowerPrompt.includes('country') || lowerPrompt.includes('bluegrass') ||
      lowerPrompt.includes('americana') || lowerPrompt.includes('nashville') ||
      lowerPrompt.includes('western')) {
    return 'country';
  }
  if (lowerPrompt.includes('folk') || lowerPrompt.includes('acoustic') ||
      lowerPrompt.includes('singer songwriter') || lowerPrompt.includes('indie folk')) {
    return 'folk';
  }
  if (lowerPrompt.includes('metal') || lowerPrompt.includes('heavy metal') ||
      lowerPrompt.includes('thrash') || lowerPrompt.includes('death metal') ||
      lowerPrompt.includes('doom') || lowerPrompt.includes('power metal')) {
    return 'metal';
  }
  if (lowerPrompt.includes('punk') || lowerPrompt.includes('punk rock') ||
      lowerPrompt.includes('hardcore') || lowerPrompt.includes('pop punk')) {
    return 'punk';
  }
  if (lowerPrompt.includes('grunge') || lowerPrompt.includes('seattle') ||
      lowerPrompt.includes('alternative rock') || lowerPrompt.includes('90s rock')) {
    return 'grunge';
  }
  if (lowerPrompt.includes('disco') || lowerPrompt.includes('nu-disco') ||
      lowerPrompt.includes('boogie') || lowerPrompt.includes('italo disco')) {
    return 'disco';
  }

  // ============================================================================
  // ORIGINAL STYLES
  // ============================================================================
  if (lowerPrompt.includes('jazz') || lowerPrompt.includes('swing') || lowerPrompt.includes('bebop')) {
    return 'jazz';
  }
  if (lowerPrompt.includes('blues') || lowerPrompt.includes('shuffle')) {
    return 'blues';
  }
  // Minimal genres - use sparse chord progressions (1-2 chords)
  if (lowerPrompt.includes('trip-hop') || lowerPrompt.includes('trip hop') ||
      lowerPrompt.includes('triphop') || lowerPrompt.includes('dub') ||
      lowerPrompt.includes('acid') || lowerPrompt.includes('ambient') ||
      lowerPrompt.includes('drone') || lowerPrompt.includes('minimal')) {
    return 'minimal';
  }
  if (lowerPrompt.includes('electronic') || lowerPrompt.includes('edm') ||
      lowerPrompt.includes('techno') || lowerPrompt.includes('house') ||
      lowerPrompt.includes('trance')) {
    return 'electronic';
  }

  return 'pop'; // Default
}

/**
 * Detect the key from the prompt or use a random key
 */
function detectKey(prompt: string): { tonic: string; mode: string } {
  const lowerPrompt = prompt.toLowerCase();

  // Check for explicit key mentions
  const keyMatch = lowerPrompt.match(/in\s+([a-g][#b]?)\s*(major|minor|maj|min)?/i);
  if (keyMatch) {
    const tonic = keyMatch[1].charAt(0).toUpperCase() + keyMatch[1].slice(1);
    const mode = keyMatch[2] && keyMatch[2].toLowerCase().includes('min') ? 'minor' : 'major';
    return { tonic, mode };
  }

  // If no explicit key, choose a random one
  // All possible keys with proper enharmonic spelling
  const allKeys = [
    // Major keys (using common enharmonic spellings)
    { tonic: 'C', mode: 'major' },
    { tonic: 'G', mode: 'major' },
    { tonic: 'D', mode: 'major' },
    { tonic: 'A', mode: 'major' },
    { tonic: 'E', mode: 'major' },
    { tonic: 'B', mode: 'major' },
    { tonic: 'F#', mode: 'major' },
    { tonic: 'F', mode: 'major' },
    { tonic: 'Bb', mode: 'major' },
    { tonic: 'Eb', mode: 'major' },
    { tonic: 'Ab', mode: 'major' },
    { tonic: 'Db', mode: 'major' },
    // Minor keys
    { tonic: 'A', mode: 'minor' },
    { tonic: 'E', mode: 'minor' },
    { tonic: 'B', mode: 'minor' },
    { tonic: 'F#', mode: 'minor' },
    { tonic: 'C#', mode: 'minor' },
    { tonic: 'G#', mode: 'minor' },
    { tonic: 'D#', mode: 'minor' },
    { tonic: 'D', mode: 'minor' },
    { tonic: 'G', mode: 'minor' },
    { tonic: 'C', mode: 'minor' },
    { tonic: 'F', mode: 'minor' },
    { tonic: 'Bb', mode: 'minor' },
  ];

  // Check for mood indicators to filter keys
  let filteredKeys = allKeys;

  if (lowerPrompt.includes('sad') || lowerPrompt.includes('dark') ||
      lowerPrompt.includes('melancholy') || lowerPrompt.includes('minor')) {
    // Filter for minor keys
    filteredKeys = allKeys.filter(k => k.mode === 'minor');
  } else if (lowerPrompt.includes('happy') || lowerPrompt.includes('bright') ||
             lowerPrompt.includes('uplifting') || lowerPrompt.includes('major')) {
    // Filter for major keys
    filteredKeys = allKeys.filter(k => k.mode === 'major');
  }

  // Select a random key from the filtered list
  const randomKey = filteredKeys[Math.floor(Math.random() * filteredKeys.length)];
  return randomKey;
}

/**
 * Generate a chord progression with explicit key
 * This bypasses text parsing for reliability
 */
export function generateChordProgressionWithKey(
  tonic: string,
  mode: 'major' | 'minor',
  bars: number = 4,
  beatsPerBar: number = 4,
  style: string = 'pop'
): ChordProgression {
  const key = { tonic, mode };

  // Determine if we should use flats (for keys like F, Bb, Eb, etc.)
  const preferFlats = ['F', 'Bb', 'Eb', 'Ab', 'Db', 'Gb'].includes(key.tonic);

  // Compose a fresh, in-key progression of EXACTLY `bars` chords (one per bar)
  // via the functional-harmony engine. This replaces the legacy "pick one
  // template from a tiny pool and tile it to length" step, which made every
  // blank scene and 🎲 shuffle land on the same handful of transposed shapes.
  const romans = generateProgressionRomans({ mode: key.mode, style, bars });

  // Expand each bar's chord across the beats in the bar.
  const chords: string[] = [];
  for (const roman of romans) {
    const chord = romanToChord(roman, key.tonic, key.mode, preferFlats);
    for (let beat = 0; beat < beatsPerBar; beat++) {
      chords.push(chord);
    }
  }

  return {
    key,
    chords,
    bars
  };
}

/**
 * Generate a chord progression based on a prompt
 */
export function generateChordProgression(
  prompt: string,
  bars: number = 4,
  beatsPerBar: number = 4
): ChordProgression {
  // Detect style and key from prompt
  const style = detectStyle(prompt);
  const key = detectKey(prompt);

  // Determine if we should use flats (for keys like F, Bb, Eb, etc.)
  const preferFlats = ['F', 'Bb', 'Eb', 'Ab', 'Db', 'Gb'].includes(key.tonic);

  // Compose a fresh, in-key progression of EXACTLY `bars` chords (one per bar)
  // via the functional-harmony engine (see generateChordProgressionWithKey).
  const mode = key.mode === 'minor' ? 'minor' : 'major';
  const romans = generateProgressionRomans({ mode, style, bars });

  // Expand each bar's chord across the beats in the bar.
  const chords: string[] = [];
  for (const roman of romans) {
    const chord = romanToChord(roman, key.tonic, key.mode, preferFlats);
    for (let beat = 0; beat < beatsPerBar; beat++) {
      chords.push(chord);
    }
  }

  return {
    chords,
    key,
    bars,
    style
  };
}

/**
 * Generate a transition chord progression that bridges Scene A's key to Scene B's key.
 *
 * Strategy:
 * - Same key: Use A's style but resolve to B's first chord on the final bar.
 * - Different keys: bars 1-2 = A's chords, bar 3 = pivot chord, bar 4 = B's tonic.
 *
 * @param sceneAKey - Scene A's key/mode
 * @param sceneBKey - Scene B's key/mode
 * @param sceneAChords - Scene A's chord progression (root:quality pairs)
 * @param sceneBChords - Scene B's chord progression (root:quality pairs)
 * @param bars - Number of transition bars (default 4)
 * @param beatsPerBar - Beats per bar (default 4)
 * @param style - Musical style hint (default 'pop')
 */
export function generateTransitionChordProgression(
  sceneAKey: { tonic: string; mode: string },
  sceneBKey: { tonic: string; mode: string },
  sceneAChords: Array<{ root: string; quality: string }>,
  sceneBChords: Array<{ root: string; quality: string }>,
  bars: number = 4,
  beatsPerBar: number = 4,
  style: string = 'pop'
): ChordProgression {
  const totalBeats = bars * beatsPerBar;
  const sameKey = sceneAKey.tonic === sceneBKey.tonic && sceneAKey.mode === sceneBKey.mode;

  // Determine if we should use flats
  const preferFlats = ['F', 'Bb', 'Eb', 'Ab', 'Db', 'Gb'].includes(sceneAKey.tonic) ||
    ['F', 'Bb', 'Eb', 'Ab', 'Db', 'Gb'].includes(sceneBKey.tonic);

  if (sameKey) {
    // Same key: generate a normal progression in A's key but resolve to B's first chord
    const progression = generateChordProgressionWithKey(
      sceneAKey.tonic,
      sceneAKey.mode as 'major' | 'minor',
      bars,
      beatsPerBar,
      style
    );

    // Replace the last bar's chord with B's first chord for smooth resolution
    if (sceneBChords.length > 0) {
      const bFirstChord = `${sceneBChords[0].root}:${sceneBChords[0].quality}`;
      const lastBarStart = (bars - 1) * beatsPerBar;
      for (let i = lastBarStart; i < totalBeats && i < progression.chords.length; i++) {
        progression.chords[i] = bFirstChord;
      }
    }

    return progression;
  }

  // Different keys: build a bridging progression
  const chords: string[] = [];

  // Get A's chords for the first half
  const aChordSymbols = sceneAChords.map((c) => `${c.root}:${c.quality}`);
  // Get B's first chord
  const bFirstChord = sceneBChords.length > 0
    ? `${sceneBChords[0].root}:${sceneBChords[0].quality}`
    : `${sceneBKey.tonic}:${sceneBKey.mode === 'minor' ? 'min' : 'maj'}`;

  // Calculate pivot chord: dominant of B's key (V chord)
  const NOTES_SHARP = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  const NOTES_FLAT = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];
  const noteArray = preferFlats ? NOTES_FLAT : NOTES_SHARP;

  const bTonicIdx = NOTES_SHARP.indexOf(sceneBKey.tonic) !== -1
    ? NOTES_SHARP.indexOf(sceneBKey.tonic)
    : NOTES_FLAT.indexOf(sceneBKey.tonic);
  const dominantIdx = (bTonicIdx + 7) % 12; // V = perfect 5th above
  const dominantNote = noteArray[dominantIdx];
  const pivotChord = `${dominantNote}:7`; // Dominant 7th for strong pull

  // Build the progression bar by bar
  const halfBars = Math.floor(bars / 2);

  for (let bar = 0; bar < bars; bar++) {
    let chordForBar: string;

    if (bar < halfBars) {
      // First half: use Scene A chords (cycle through available)
      if (aChordSymbols.length > 0) {
        chordForBar = aChordSymbols[bar % aChordSymbols.length];
      } else {
        chordForBar = `${sceneAKey.tonic}:${sceneAKey.mode === 'minor' ? 'min' : 'maj'}`;
      }
    } else if (bar === bars - 1) {
      // Last bar: B's tonic chord
      chordForBar = bFirstChord;
    } else {
      // Middle bars: pivot chord (dominant of B)
      chordForBar = pivotChord;
    }

    // Fill all beats in this bar
    for (let beat = 0; beat < beatsPerBar; beat++) {
      chords.push(chordForBar);
    }
  }

  // Trim to exact beat count
  const trimmedChords = chords.slice(0, totalBeats);

  return {
    key: sceneAKey, // Use A's key as the stated key (transition starts there)
    chords: trimmedChords,
    bars,
    style,
  };
}

/**
 * Generate a complementary chord progression for a new track
 * This ensures the new track harmonizes with existing tracks
 */
export function generateComplementaryProgression(
  existingProgression: ChordProgression,
  _role: string
): ChordProgression {
  // For now, return the same progression
  // In the future, this could generate variations or inversions
  return {
    ...existingProgression,
    chords: [...existingProgression.chords]
  };
}

/**
 * Convert chord progression to a format suitable for the validation system
 */
export function formatChordsForValidation(progression: ChordProgression): string[] {
  return progression.chords;
}
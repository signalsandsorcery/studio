# Music Engine Module

A comprehensive music theory and song structure management system for the Signals & Sorcery assistant.

## Features

- **SQLite Database**: Embedded database with versioning and migrations
- **Song Structure Management**: Schema definitions for songs and sections
- **Music Theory Constants**: Complete library of notes, scales, chords, intervals, and progressions
- **Harmonic Rules Engine**: Chord transposition, progression analysis, key detection, and harmonization
- **Validation**: Input validation utilities for music data

## Architecture

```
src/music-engine/
├── constants/                 # Music theory constant definitions
├── dev-tools/                 # Development utilities
├── migrations/                # Database migration files
├── models/                    # Data models
├── repositories/              # Database access layer
├── services/                  # Business logic services
├── types/                     # TypeScript type definitions
├── __tests__/                 # Unit tests
├── database.ts                # SQLite database management
├── errors.ts                  # Custom error types
├── harmonic-rules-engine.ts   # Music theory analysis functions
├── ipc-handlers.ts            # Electron IPC communication
├── music-theory-constants.ts  # Music theory definitions
├── song-schema.ts             # TypeScript types and Zod validation
├── validation.ts              # Input validation utilities
└── index.ts                   # Main exports
```

## Usage Examples

### From the Renderer Process

```typescript
// Analyze chord progression
const analysis = await window.musicEngine.analyzeProgression(
  ["C", "Am", "F", "G"],
  "C"
);
console.log("Roman numerals:", analysis.analysis); // ["I", "vi", "IV", "V"]

// Transpose a chord
const transposed = await window.musicEngine.transposeChord("C", 2);
console.log("Transposed:", transposed.chord); // "D"

// Detect key from chords
const keyResult = await window.musicEngine.detectKey(["C", "Am", "F", "G"]);
console.log("Detected key:", keyResult.key); // "C"

// Get diatonic chords for a key
const chords = await window.musicEngine.getDiatonicChords("G");
console.log("Chords in G major:", chords);

// Get scale notes
const notes = await window.musicEngine.getScaleNotes("C", "major");
console.log("Scale notes:", notes);

// Suggest chord substitutions
const subs = await window.musicEngine.suggestSubstitutions("Am", "C");
console.log("Substitutions:", subs);
```

### From the Main Process

```typescript
import {
  transposeChord,
  analyzeProgression,
  getDiatonicChords
} from '../music-engine';

// Use harmonic rules
const chords = getDiatonicChords("G");
console.log("Chords in G major:", chords);

const transposed = transposeChord("C", 5);
console.log("Transposed:", transposed); // "F"
```

## Database Location

The SQLite database is stored at:
- macOS: `~/Library/Application Support/signals-and-sorcery/sas-music-engine.db`
- Windows: `%APPDATA%/signals-and-sorcery/sas-music-engine.db`
- Linux: `~/.config/signals-and-sorcery/sas-music-engine.db`

## Music Theory Constants

### Available Scales
- Major modes (Ionian, Dorian, Phrygian, Lydian, Mixolydian, Aeolian, Locrian)
- Minor scales (Natural, Harmonic, Melodic)
- Pentatonic scales
- Blues scales
- Chromatic, Whole Tone, Diminished

### Chord Types
- Triads (Major, Minor, Diminished, Augmented)
- 7th chords (maj7, m7, 7, m7b5, dim7)
- Extended chords (9th, 11th, 13th)
- Suspended chords (sus2, sus4)
- Add chords

### Key Signatures
All major and minor keys with proper enharmonic spelling.

## API Reference

See `src/main/music-engine-api.ts` for the complete TypeScript API definition.

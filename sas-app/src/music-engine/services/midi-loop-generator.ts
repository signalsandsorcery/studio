/**
 * MIDI Loop Generator
 * Generates MIDI patterns for 8-bar loops based on chord progressions
 */

export interface MidiNote {
  pitch: number;       // MIDI note number (0-127)
  velocity: number;    // Velocity (0-127)
  startTime: number;   // Start time in beats
  duration: number;    // Duration in beats
  channel: number;     // MIDI channel (1-16)
}

export interface LoopGenerationParams {
  prompt: string;
  chords: string[];    // Array of chord symbols
  bars: number;
  beatsPerBar: number;
  tempo: number;
  trackRole?: 'bass' | 'chords' | 'melody' | 'drums' | 'pad' | 'arp';
  seed?: number;       // For reproducibility
}

// Chord to MIDI note mappings
const NOTE_TO_MIDI: { [key: string]: number } = {
  'C': 60, 'C#': 61, 'Db': 61, 'D': 62, 'D#': 63, 'Eb': 63,
  'E': 64, 'F': 65, 'F#': 66, 'Gb': 66, 'G': 67, 'G#': 68,
  'Ab': 68, 'A': 69, 'A#': 70, 'Bb': 70, 'B': 71
};

// Chord quality intervals (semitones from root)
const CHORD_INTERVALS: { [key: string]: number[] } = {
  'maj': [0, 4, 7],
  'min': [0, 3, 7],
  'maj7': [0, 4, 7, 11],
  'm7': [0, 3, 7, 10],
  '7': [0, 4, 7, 10],
  'dim': [0, 3, 6],
  'aug': [0, 4, 8],
  'm7b5': [0, 3, 6, 10],
  'sus2': [0, 2, 7],
  'sus4': [0, 5, 7],
  '6': [0, 4, 7, 9],
  'm6': [0, 3, 7, 9],
  '9': [0, 4, 7, 10, 14],
  'm9': [0, 3, 7, 10, 14],
};

/**
 * Detect track role from prompt
 */
function detectTrackRole(prompt: string): LoopGenerationParams['trackRole'] {
  const lower = prompt.toLowerCase();

  if (lower.includes('bass') || lower.includes('sub') || lower.includes('low')) {
    return 'bass';
  }
  if (lower.includes('chord') || lower.includes('comp') || lower.includes('rhythm')) {
    return 'chords';
  }
  if (lower.includes('lead') || lower.includes('melody') || lower.includes('solo')) {
    return 'melody';
  }
  if (lower.includes('drum') || lower.includes('beat') || lower.includes('perc')) {
    return 'drums';
  }
  if (lower.includes('pad') || lower.includes('ambient') || lower.includes('atmosphere')) {
    return 'pad';
  }
  if (lower.includes('arp') || lower.includes('sequence')) {
    return 'arp';
  }

  return 'melody'; // Default
}

/**
 * Parse a chord symbol into root note and quality
 */
function parseChord(chord: string): { root: number; intervals: number[] } {
  const [rootStr, quality = 'maj'] = chord.split(':');

  // Get root MIDI note
  const rootMidi = NOTE_TO_MIDI[rootStr] || NOTE_TO_MIDI['C'];

  // Get intervals for the quality
  const intervals = CHORD_INTERVALS[quality] || CHORD_INTERVALS['maj'];

  return { root: rootMidi, intervals };
}

/**
 * Generate bass line pattern
 */
function generateBassPattern(params: LoopGenerationParams): MidiNote[] {
  const notes: MidiNote[] = [];
  const beatsPerBar = params.beatsPerBar || 4;

  // Simple root note pattern with some variation
  let beatIndex = 0;

  for (let bar = 0; bar < params.bars; bar++) {
    for (let beat = 0; beat < beatsPerBar; beat++) {
      const chordIndex = Math.floor(beatIndex / beatsPerBar) % params.chords.length;
      const chord = parseChord(params.chords[chordIndex]);

      // Bass plays root notes, sometimes with octave jumps
      const octaveShift = (beat === 2 ? 12 : 0); // Jump up on beat 3
      const pitch = chord.root - 24 + octaveShift; // Bass range

      // Vary rhythm
      let duration = 0.5;
      let velocity = 90;

      if (beat === 0) {
        duration = 1.0; // Longer on downbeat
        velocity = 100;
      } else if (beat === 2) {
        duration = 0.75;
        velocity = 85;
      }

      notes.push({
        pitch,
        velocity,
        startTime: beatIndex,
        duration,
        channel: 1
      });

      beatIndex += 1;
    }
  }

  return notes;
}

/**
 * Generate chord pattern
 */
function generateChordPattern(params: LoopGenerationParams): MidiNote[] {
  const notes: MidiNote[] = [];
  const beatsPerBar = params.beatsPerBar || 4;

  let beatIndex = 0;

  for (let bar = 0; bar < params.bars; bar++) {
    for (let beat = 0; beat < beatsPerBar; beat++) {
      const chordIndex = Math.floor(beatIndex / beatsPerBar) % params.chords.length;
      const chord = parseChord(params.chords[chordIndex]);

      // Play chord on beats 1 and 3 (or variations)
      if (beat === 0 || beat === 2) {
        // Add chord notes
        for (let i = 0; i < chord.intervals.length; i++) {
          const pitch = chord.root + chord.intervals[i];

          notes.push({
            pitch,
            velocity: 70 + Math.random() * 20, // Some velocity variation
            startTime: beatIndex + (i * 0.01), // Slight strum effect
            duration: 1.5,
            channel: 1
          });
        }
      }

      beatIndex += 1;
    }
  }

  return notes;
}

/**
 * Generate melody pattern
 */
function generateMelodyPattern(params: LoopGenerationParams): MidiNote[] {
  const notes: MidiNote[] = [];
  const beatsPerBar = params.beatsPerBar || 4;

  // Use seed for consistent randomness
  const random = params.seed ? seedRandom(params.seed) : Math.random;

  let beatIndex = 0;

  for (let bar = 0; bar < params.bars; bar++) {
    for (let beat = 0; beat < beatsPerBar; beat++) {
      const chordIndex = Math.floor(beatIndex / beatsPerBar) % params.chords.length;
      const chord = parseChord(params.chords[chordIndex]);

      // Sometimes skip beats for rhythm variation
      if (random() > 0.3) {
        // Pick a note from the chord
        const noteIndex = Math.floor(random() * chord.intervals.length);
        const pitch = chord.root + chord.intervals[noteIndex] + 12; // Up an octave

        // Vary note lengths
        const durations = [0.25, 0.5, 0.75, 1.0];
        const duration = durations[Math.floor(random() * durations.length)];

        notes.push({
          pitch,
          velocity: 60 + Math.floor(random() * 30),
          startTime: beatIndex + (random() * 0.1), // Slight timing variation
          duration,
          channel: 1
        });
      }

      beatIndex += 1;
    }
  }

  return notes;
}

/**
 * Generate arpeggio pattern
 */
function generateArpPattern(params: LoopGenerationParams): MidiNote[] {
  const notes: MidiNote[] = [];
  const beatsPerBar = params.beatsPerBar || 4;
  const notesPerBeat = 4; // 16th notes

  let noteIndex = 0;

  for (let bar = 0; bar < params.bars; bar++) {
    for (let beat = 0; beat < beatsPerBar; beat++) {
      const chordIndex = Math.floor((bar * beatsPerBar + beat) / beatsPerBar) % params.chords.length;
      const chord = parseChord(params.chords[chordIndex]);

      // Arpeggio through chord notes
      for (let sub = 0; sub < notesPerBeat; sub++) {
        const chordNoteIndex = noteIndex % chord.intervals.length;
        const pitch = chord.root + chord.intervals[chordNoteIndex] + 12;

        notes.push({
          pitch,
          velocity: 70 + (sub === 0 ? 20 : 0), // Accent on beat
          startTime: beat + bar * beatsPerBar + (sub / notesPerBeat),
          duration: 0.2,
          channel: 1
        });

        noteIndex++;
      }
    }
  }

  return notes;
}

/**
 * Generate pad pattern (long sustained notes)
 */
function generatePadPattern(params: LoopGenerationParams): MidiNote[] {
  const notes: MidiNote[] = [];
  const beatsPerBar = params.beatsPerBar || 4;

  for (let bar = 0; bar < params.bars; bar++) {
    const chordIndex = bar % params.chords.length;
    const chord = parseChord(params.chords[chordIndex]);

    // Play full chord, sustained for the whole bar
    for (let i = 0; i < chord.intervals.length; i++) {
      const pitch = chord.root + chord.intervals[i];

      notes.push({
        pitch,
        velocity: 50 + i * 5, // Slightly different velocities
        startTime: bar * beatsPerBar,
        duration: beatsPerBar - 0.1, // Almost full bar
        channel: 1
      });
    }
  }

  return notes;
}

/**
 * Generate drum pattern (basic)
 */
function generateDrumPattern(params: LoopGenerationParams): MidiNote[] {
  const notes: MidiNote[] = [];
  const beatsPerBar = params.beatsPerBar || 4;

  // Basic drum mapping (GM standard)
  const KICK = 36;
  const SNARE = 38;
  const HIHAT = 42;

  for (let bar = 0; bar < params.bars; bar++) {
    for (let beat = 0; beat < beatsPerBar; beat++) {
      const beatTime = bar * beatsPerBar + beat;

      // Kick on 1 and 3
      if (beat === 0 || beat === 2) {
        notes.push({
          pitch: KICK,
          velocity: 100,
          startTime: beatTime,
          duration: 0.5,
          channel: 10 // Drum channel
        });
      }

      // Snare on 2 and 4
      if (beat === 1 || beat === 3) {
        notes.push({
          pitch: SNARE,
          velocity: 90,
          startTime: beatTime,
          duration: 0.25,
          channel: 10
        });
      }

      // Hi-hats on 8th notes
      for (let eighth = 0; eighth < 2; eighth++) {
        notes.push({
          pitch: HIHAT,
          velocity: 60 + (eighth === 0 ? 10 : 0),
          startTime: beatTime + (eighth * 0.5),
          duration: 0.1,
          channel: 10
        });
      }
    }
  }

  return notes;
}

/**
 * Simple seeded random for reproducibility
 */
function seedRandom(seed: number): () => number {
  let x = seed;
  return () => {
    x = Math.sin(x * 10000) * 10000;
    return x - Math.floor(x);
  };
}

/**
 * Main function to generate MIDI loop
 */
export function generateMidiLoop(params: LoopGenerationParams): MidiNote[] {
  // Detect or use specified track role
  const role = params.trackRole || detectTrackRole(params.prompt);

  console.log(`[MidiLoopGenerator] Generating ${role} pattern for:`, params.prompt);
  console.log(`[MidiLoopGenerator] Chords:`, params.chords);

  // Generate pattern based on role
  switch (role) {
    case 'bass':
      return generateBassPattern(params);
    case 'chords':
      return generateChordPattern(params);
    case 'melody':
      return generateMelodyPattern(params);
    case 'drums':
      return generateDrumPattern(params);
    case 'pad':
      return generatePadPattern(params);
    case 'arp':
      return generateArpPattern(params);
    default:
      return generateMelodyPattern(params);
  }
}

/**
 * Convert chord progression format for generator
 */
export function formatChordsForMidi(chords: Array<{ root: string; quality: string }>): string[] {
  return chords.map(chord => `${chord.root}:${chord.quality}`);
}
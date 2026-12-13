/**
 * Contract ↔ MIDI consistency checker tests.
 *
 * The regression this guards is the "raggay / 16 jamaicans" bug: MIDI
 * generation followed a coherent progression (G · C · G · D, each chord held
 * four bars) and sounded correct, but the stored/displayed contract had drifted
 * to sixteen distinct per-bar chords. Playing the displayed chords on a guitar
 * clashed with the track. The checker's job is to catch that drift by comparing
 * what the contract displays against what the MIDI actually plays, bar by bar.
 *
 * Pure logic, no engine / DB — mirrors the style of
 * generation-context-builder.test.ts.
 */

import { describe, it, expect } from '@jest/globals';
import {
  checkContractMidiConsistency,
  type HarmonicTrackMidi,
  type ConsistencyMidiNote,
} from '../contract-midi-consistency';

// ── Test helpers ─────────────────────────────────────────────────────────────

const NOTE_PC: Record<string, number> = {
  C: 0, 'C#': 1, Db: 1, D: 2, 'D#': 3, Eb: 3, E: 4, F: 5, 'F#': 6, Gb: 6,
  G: 7, 'G#': 8, Ab: 8, A: 9, 'A#': 10, Bb: 10, B: 11,
};

/** Triad (or m7) pitch set for a `"Root:quality"` chord, in octave 4-ish. */
function chordPitches(chord: string): number[] {
  const [root, quality = 'maj'] = chord.split(':');
  const r = 60 + NOTE_PC[root];
  switch (quality) {
    case 'min':
    case 'm':
      return [r, r + 3, r + 7];
    case 'm7':
    case 'min7':
      return [r, r + 3, r + 7, r + 10];
    case '7':
      return [r, r + 4, r + 7, r + 10];
    case 'maj7':
      return [r, r + 4, r + 7, r + 11];
    default:
      return [r, r + 4, r + 7];
  }
}

/** Expand a per-bar chord list into the per-beat array the contract stores. */
function perBeatChords(perBar: string[], beatsPerBar = 4): string[] {
  const out: string[] = [];
  for (const chord of perBar) {
    for (let b = 0; b < beatsPerBar; b++) out.push(chord);
  }
  return out;
}

/** Build one harmonic track whose MIDI plays `perBarChords[bar]` in each bar. */
function trackPlaying(
  trackName: string,
  perBarChords: string[],
  beatsPerBar = 4,
): HarmonicTrackMidi {
  const notes: ConsistencyMidiNote[] = [];
  perBarChords.forEach((chord, bar) => {
    // Play the chord on beat 1 of the bar (start time in beats).
    for (const pitch of chordPitches(chord)) {
      notes.push({ pitch, startTime: bar * beatsPerBar });
    }
  });
  return { trackName, role: 'keys', notes };
}

// The actual "16 jamaicans" contract, per bar (G major, 16 bars):
// I-IV-I-V-I-IV-iim7-V7-vim7-iiim7-IV-I-IV-I-iim7-V7
const RAGGAY_CONTRACT_PER_BAR = [
  'G:maj', 'C:maj', 'G:maj', 'D:maj',
  'G:maj', 'C:maj', 'A:m7', 'D:7',
  'E:m7', 'B:m7', 'C:maj', 'G:maj',
  'C:maj', 'G:maj', 'A:m7', 'D:7',
];

// What the MIDI actually plays (measured from keys/bass/plucked): G · C · G · D,
// each chord held four bars.
const RAGGAY_MIDI_PER_BAR = [
  'G:maj', 'G:maj', 'G:maj', 'G:maj',
  'C:maj', 'C:maj', 'C:maj', 'C:maj',
  'G:maj', 'G:maj', 'G:maj', 'G:maj',
  'D:maj', 'D:maj', 'D:maj', 'D:maj',
];

// ── Tests ────────────────────────────────────────────────────────────────────

describe('checkContractMidiConsistency', () => {
  describe('matching contract and MIDI', () => {
    it('reports consistent when the MIDI plays exactly the displayed chords (4 bars)', () => {
      const perBar = ['G:maj', 'C:maj', 'G:maj', 'D:maj'];
      const result = checkContractMidiConsistency(
        perBeatChords(perBar),
        4,
        [trackPlaying('keys', perBar)],
      );
      expect(result.consistent).toBe(true);
      expect(result.mismatches).toHaveLength(0);
      expect(result.judgedBars).toBe(4);
    });

    it('accepts a subset voicing (triad played against a seventh chord in the contract)', () => {
      // Contract says Am7; MIDI plays a plain A-minor triad — all chord tones.
      const result = checkContractMidiConsistency(
        perBeatChords(['A:m7']),
        1,
        [trackPlaying('keys', ['A:min'])],
      );
      expect(result.consistent).toBe(true);
    });

    it('tolerates a minority of passing/non-chord tones (no false positive)', () => {
      // C major bar: C, E, G chord tones plus one passing D → 3/4 chord tones.
      const notes: ConsistencyMidiNote[] = [
        { pitch: 60, startTime: 0 }, // C
        { pitch: 64, startTime: 1 }, // E
        { pitch: 67, startTime: 2 }, // G
        { pitch: 62, startTime: 3 }, // D (passing)
      ];
      const result = checkContractMidiConsistency(
        perBeatChords(['C:maj']),
        1,
        [{ trackName: 'keys', notes }],
      );
      expect(result.consistent).toBe(true);
    });
  });

  describe('the raggay / "16 jamaicans" regression', () => {
    const result = checkContractMidiConsistency(
      perBeatChords(RAGGAY_CONTRACT_PER_BAR),
      16,
      [
        trackPlaying('keys', RAGGAY_MIDI_PER_BAR),
        trackPlaying('bass', RAGGAY_MIDI_PER_BAR),
        trackPlaying('plucked', RAGGAY_MIDI_PER_BAR),
      ],
    );

    it('flags the scene as inconsistent', () => {
      expect(result.consistent).toBe(false);
      expect(result.judgedBars).toBe(16);
    });

    it('flags exactly the bars where the displayed chord clashes with the MIDI', () => {
      // Bars (1-based) where the MIDI plays a majority of notes foreign to the
      // displayed chord. Bars 7/9/10/16 are NOT flagged because the MIDI triad
      // is a subset of the displayed seventh chord (e.g. C major ⊂ Am7).
      const flagged = result.mismatches.map((m) => m.bar).sort((a, b) => a - b);
      expect(flagged).toEqual([2, 4, 5, 8, 11, 13, 14, 15]);
    });

    it('does not flag the bars that genuinely agree', () => {
      const flagged = new Set(result.mismatches.map((m) => m.bar));
      for (const agreeingBar of [1, 3, 6, 12]) {
        expect(flagged.has(agreeingBar)).toBe(false);
      }
    });

    it('reports the clash detail so a health check / log is actionable', () => {
      const bar2 = result.mismatches.find((m) => m.bar === 2);
      expect(bar2).toBeDefined();
      expect(bar2!.contractChord).toBe('C:maj');
      // Bar 2's MIDI actually plays a G major triad.
      expect(bar2!.midiPitchClasses.sort()).toEqual(['B', 'D', 'G']);
      expect(bar2!.chordToneFraction).toBeLessThan(0.5);
    });
  });

  describe('short / stale contract (fewer chords than the scene has bars)', () => {
    it('flags bars the contract does not cover but the MIDI plays in', () => {
      // Contract only covers 4 bars; the scene + MIDI are 8 bars.
      const contract = perBeatChords(['G:maj', 'C:maj', 'G:maj', 'D:maj']); // 16 beats
      const midiPerBar = ['G:maj', 'C:maj', 'G:maj', 'D:maj', 'G:maj', 'C:maj', 'G:maj', 'D:maj'];
      const result = checkContractMidiConsistency(contract, 8, [trackPlaying('keys', midiPerBar)]);
      expect(result.consistent).toBe(false);
      const flagged = result.mismatches.map((m) => m.bar).sort((a, b) => a - b);
      expect(flagged).toEqual([5, 6, 7, 8]);
      // Those bars have no contract chord.
      expect(result.mismatches.every((m) => m.contractChord === null)).toBe(true);
    });
  });

  describe('bars with no harmony are not judged', () => {
    it('skips empty / drums-only bars instead of flagging them', () => {
      // 4-bar contract, but the harmonic track only plays in bars 1 and 3.
      const contract = perBeatChords(['G:maj', 'C:maj', 'G:maj', 'D:maj']);
      const notes: ConsistencyMidiNote[] = [
        ...chordPitches('G:maj').map((pitch) => ({ pitch, startTime: 0 })),  // bar 1
        ...chordPitches('G:maj').map((pitch) => ({ pitch, startTime: 8 })),  // bar 3
      ];
      const result = checkContractMidiConsistency(contract, 4, [{ trackName: 'keys', notes }]);
      expect(result.judgedBars).toBe(2);
      // bar 3 contract=G, MIDI=G → consistent; bar 1 likewise. Bars 2 & 4 unjudged.
      expect(result.consistent).toBe(true);
    });

    it('returns consistent (vacuously) when there is no harmonic MIDI at all', () => {
      const result = checkContractMidiConsistency(perBeatChords(['G:maj']), 1, []);
      expect(result.consistent).toBe(true);
      expect(result.judgedBars).toBe(0);
    });
  });

  describe('bar length variations', () => {
    it.each([2, 4, 8, 16])('stays consistent for a matching %i-bar scene', (bars) => {
      const perBar = Array.from({ length: bars }, (_, i) => (i % 2 === 0 ? 'G:maj' : 'C:maj'));
      const result = checkContractMidiConsistency(perBeatChords(perBar), bars, [trackPlaying('keys', perBar)]);
      expect(result.consistent).toBe(true);
      expect(result.judgedBars).toBe(bars);
    });
  });
});

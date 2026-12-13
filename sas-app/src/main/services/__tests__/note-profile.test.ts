/**
 * MIDI-aware timbre selection — note-profile extraction and probe-weight
 * mapping (preset-retrieval-service). The contract under test:
 *
 *  - computeNoteProfile derives register/polyphony/articulation/density from
 *    timed notes (beats), tolerating malformed input.
 *  - probeWeightsForNoteProfile returns a FULL 5-probe map only on confident
 *    evidence; ambiguity returns undefined (register-only fallback applies).
 *  - resolveProbeWeights honors the SAS_MIDI_AWARE_TIMBRE kill switch and
 *    falls back to probeWeightsForPitches whenever notes can't decide.
 */

import {
  computeNoteProfile,
  probeWeightsForNoteProfile,
  probeWeightsForPitches,
  resolveProbeWeights,
  midiAwareTimbreEnabled,
  CHORDAL_MIN_VOICES,
  STACCATO_MAX_GATE_BEATS,
  SUSTAINED_MIN_GATE_BEATS,
  type TimbreNote,
} from '../preset-retrieval-service';

const ALL_PROBES = [
  'bass-riff-v1',
  'low-sustain-v1',
  'mid-phrase-v1',
  'pad-chord-v1',
  'staccato-v1',
];

function note(pitch: number, startBeat: number, durationBeats: number): TimbreNote {
  return { pitch, startBeat, durationBeats };
}

/** Held chord stack: `voices` notes at the same onset. */
function chord(pitches: number[], startBeat: number, durationBeats: number): TimbreNote[] {
  return pitches.map((p) => note(p, startBeat, durationBeats));
}

describe('computeNoteProfile', () => {
  it('returns null for an empty part', () => {
    expect(computeNoteProfile([])).toBeNull();
  });

  it('drops malformed notes and returns null when none survive', () => {
    expect(
      computeNoteProfile([
        note(NaN, 0, 1),
        note(60, NaN, 1),
        note(60, 0, 0), // zero-length
      ]),
    ).toBeNull();
  });

  it('profiles a single sustained note', () => {
    const profile = computeNoteProfile([note(36, 0, 4)]);
    expect(profile).toEqual({
      loPitch: 36,
      hiPitch: 36,
      maxPolyphony: 1,
      medianGateBeats: 4,
      onsetsPerBar: 1,
    });
  });

  it('counts a chord stack as polyphony but a single onset', () => {
    const profile = computeNoteProfile(chord([48, 52, 55, 59], 0, 4));
    expect(profile?.maxPolyphony).toBe(4);
    expect(profile?.onsetsPerBar).toBe(1);
  });

  it('does NOT count back-to-back legato notes as polyphony', () => {
    // Each note ends exactly where the next begins.
    const profile = computeNoteProfile([note(60, 0, 1), note(62, 1, 1), note(64, 2, 1)]);
    expect(profile?.maxPolyphony).toBe(1);
  });

  it('counts genuinely overlapping voices', () => {
    const profile = computeNoteProfile([note(60, 0, 2), note(64, 1, 2)]);
    expect(profile?.maxPolyphony).toBe(2);
  });

  it('computes the median gate for odd and even counts', () => {
    const odd = computeNoteProfile([note(60, 0, 0.25), note(62, 1, 0.5), note(64, 2, 2)]);
    expect(odd?.medianGateBeats).toBe(0.5);
    const even = computeNoteProfile([note(60, 0, 0.5), note(62, 1, 1.5)]);
    expect(even?.medianGateBeats).toBe(1);
  });

  it('normalizes onset density to a 4/4 bar', () => {
    // 8 straight eighth-notes filling one bar (span 4 beats) → 8 onsets/bar.
    const notes = Array.from({ length: 8 }, (_, i) => note(60, i * 0.5, 0.5));
    const profile = computeNoteProfile(notes);
    expect(profile?.onsetsPerBar).toBe(8);
  });
});

describe('probeWeightsForNoteProfile', () => {
  it('always returns a full 5-probe map when it decides (missing keys would default to 1 in rank)', () => {
    const sustainedChords = computeNoteProfile(chord([60, 64, 67], 0, 4));
    const weights = probeWeightsForNoteProfile(sustainedChords!);
    expect(Object.keys(weights!).sort()).toEqual([...ALL_PROBES].sort());
  });

  it('sustained chords → pad-chord primary', () => {
    const profile = computeNoteProfile([
      ...chord([60, 64, 67], 0, 2),
      ...chord([57, 60, 65], 2, 2),
    ]);
    const weights = probeWeightsForNoteProfile(profile!);
    expect(weights?.['pad-chord-v1']).toBe(1);
    expect(weights?.['staccato-v1']).toBeLessThan(1);
  });

  it('staccato line → staccato primary regardless of register', () => {
    const lowStabs = computeNoteProfile([note(40, 0, 0.2), note(43, 1, 0.2), note(40, 2, 0.2)]);
    const midStabs = computeNoteProfile([note(72, 0, 0.2), note(74, 1, 0.2), note(76, 2, 0.2)]);
    expect(probeWeightsForNoteProfile(lowStabs!)?.['staccato-v1']).toBe(1);
    expect(probeWeightsForNoteProfile(midStabs!)?.['staccato-v1']).toBe(1);
  });

  it('busy low mono riff → bass-riff primary', () => {
    // Syncopated 8ths around C1–C2, medium gates, 8 onsets in one bar.
    const notes = Array.from({ length: 8 }, (_, i) => note(26 + (i % 3) * 2, i * 0.5, 0.4));
    const weights = probeWeightsForNoteProfile(computeNoteProfile(notes)!);
    expect(weights?.['bass-riff-v1']).toBe(1);
  });

  it('held low mono note → low-sustain primary', () => {
    const weights = probeWeightsForNoteProfile(computeNoteProfile([note(36, 0, 4)])!);
    expect(weights?.['low-sustain-v1']).toBe(1);
    expect(weights?.['bass-riff-v1']).toBeLessThan(1);
  });

  it('mid mono phrase → mid-phrase primary', () => {
    const notes = [note(60, 0, 0.5), note(64, 1, 0.5), note(67, 2, 0.5), note(65, 3, 0.5)];
    const weights = probeWeightsForNoteProfile(computeNoteProfile(notes)!);
    expect(weights?.['mid-phrase-v1']).toBe(1);
  });

  it('ambiguous evidence → undefined (dyads, wide register, sparse low mono)', () => {
    // Two-voice counterline: neither mono nor chordal.
    const dyad = computeNoteProfile([note(60, 0, 2), note(64, 0, 2)]);
    expect(probeWeightsForNoteProfile(dyad!)).toBeUndefined();
    // Wide-register mono with medium gates.
    const wide = computeNoteProfile([note(30, 0, 0.5), note(72, 1, 0.5)]);
    expect(probeWeightsForNoteProfile(wide!)).toBeUndefined();
    // Sparse low mono, medium gates — register bias only.
    const sparseLow = computeNoteProfile([note(36, 0, 0.5), note(38, 3, 0.5)]);
    expect(probeWeightsForNoteProfile(sparseLow!)).toBeUndefined();
  });

  it('threshold constants describe the boundaries the mapping uses', () => {
    expect(CHORDAL_MIN_VOICES).toBeGreaterThan(2);
    expect(STACCATO_MAX_GATE_BEATS).toBeLessThan(SUSTAINED_MIN_GATE_BEATS);
  });
});

describe('resolveProbeWeights', () => {
  const flagBefore = process.env.SAS_MIDI_AWARE_TIMBRE;

  afterEach(() => {
    if (flagBefore === undefined) {
      delete process.env.SAS_MIDI_AWARE_TIMBRE;
    } else {
      process.env.SAS_MIDI_AWARE_TIMBRE = flagBefore;
    }
  });

  const sustainedChordNotes = chord([60, 64, 67], 0, 4);
  const chordPitches = sustainedChordNotes.map((n) => n.pitch);

  it('is ON by default', () => {
    delete process.env.SAS_MIDI_AWARE_TIMBRE;
    expect(midiAwareTimbreEnabled()).toBe(true);
  });

  it('uses note-profile weights when evidence is confident', () => {
    delete process.env.SAS_MIDI_AWARE_TIMBRE;
    const weights = resolveProbeWeights(chordPitches, sustainedChordNotes);
    expect(weights?.['pad-chord-v1']).toBe(1);
    expect(weights?.['staccato-v1']).toBeLessThan(1);
  });

  it('SAS_MIDI_AWARE_TIMBRE=0 pins the pitch-only behavior for A/B', () => {
    process.env.SAS_MIDI_AWARE_TIMBRE = '0';
    expect(midiAwareTimbreEnabled()).toBe(false);
    expect(resolveProbeWeights(chordPitches, sustainedChordNotes)).toEqual(
      probeWeightsForPitches(chordPitches),
    );
  });

  it('falls back to pitch weighting when notes are ambiguous', () => {
    delete process.env.SAS_MIDI_AWARE_TIMBRE;
    // Low-register dyad: note profile abstains, register bias still applies.
    const dyad = [note(36, 0, 2), note(43, 0, 2)];
    expect(resolveProbeWeights([36, 43], dyad)).toEqual(probeWeightsForPitches([36, 43]));
  });

  it('falls back to pitch weighting when notes are absent or empty', () => {
    delete process.env.SAS_MIDI_AWARE_TIMBRE;
    expect(resolveProbeWeights([60, 64], undefined)).toEqual(probeWeightsForPitches([60, 64]));
    expect(resolveProbeWeights([60, 64], [])).toEqual(probeWeightsForPitches([60, 64]));
    expect(resolveProbeWeights([], [])).toBeUndefined();
  });
});

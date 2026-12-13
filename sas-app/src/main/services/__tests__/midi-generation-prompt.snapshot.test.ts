/**
 * 4/4 REGRESSION NET — snapshot pins for the MIDI-generation prompts.
 *
 * Recorded BEFORE the multi-time-signature work touches any prompt path.
 * These snapshots must NOT be updated while that feature lands: the 4/4
 * prompt text is contractually frozen (existing projects must generate from
 * byte-identical prompts). If a meter change legitimately needs new 4/4
 * text, that is a separate, deliberate decision — not `jest -u`.
 */
import {
  buildMidiGenerationSystemPrompt,
  buildMidiGenerationUserPrompt,
  type MidiGenerationPromptRequest,
} from '../midi-generation-prompt';

const MINIMAL_REQUEST: MidiGenerationPromptRequest = {
  description: 'a driving techno kick pattern',
  bars: 4,
};

function fullRequest(): MidiGenerationPromptRequest {
  // 8 bars × 4 beats, with a mid-bar change in bar 3 (A A E E) — exercises
  // the beat-by-beat chart rendering including sub-bar harmony.
  const chordsPerBeat: string[] = [];
  const barCells: string[][] = [
    ['F#m', 'F#m', 'F#m', 'F#m'],
    ['D', 'D', 'D', 'D'],
    ['A', 'A', 'E', 'E'],
    ['F#m', 'F#m', 'F#m', 'F#m'],
    ['D', 'D', 'D', 'D'],
    ['A', 'A', 'A', 'A'],
    ['E', 'E', 'E', 'E'],
    ['F#m', 'F#m', 'E', 'E'],
  ];
  for (const bar of barCells) chordsPerBeat.push(...bar);

  return {
    description: 'warm analog bassline that locks with the kick',
    bars: 8,
    key: 'F#',
    mode: 'minor',
    style: 'melodic techno',
    context: 'verse section, leave space for the lead',
    genre: 'techno',
    chordProgressionForLog: {
      chordsPerBeat,
      key: 'F#',
      mode: 'minor',
      genre: 'techno',
    },
    concurrentTracks: [
      {
        role: 'kicks',
        category: 'Drums',
        trackId: 't-kicks-1',
        noteCount: 32,
        name: 'Main Kick',
        notesByChord: [
          {
            chord: 'F#m',
            startQn: 0,
            endQn: 4,
            notes: [
              { start_qn: 0, dur_qn: 0.5, pitch: 42, vel: 127, chan: 0 },
              { start_qn: 1, dur_qn: 0.5, pitch: 42, vel: 127, chan: 0 },
              { start_qn: 2, dur_qn: 0.5, pitch: 42, vel: 127, chan: 0 },
              { start_qn: 3, dur_qn: 0.5, pitch: 42, vel: 127, chan: 0 },
            ],
          },
        ],
      },
      {
        role: 'keys',
        category: 'Harmonic',
        trackId: 't-keys-1',
        noteCount: 14,
        name: 'Rhodes',
        pinned: true,
        notesByChord: [
          {
            chord: 'F#m',
            startQn: 0,
            endQn: 4,
            notes: [
              { start_qn: 0, dur_qn: 2, pitch: 66, vel: 84, chan: 0 },
              { start_qn: 0, dur_qn: 2, pitch: 69, vel: 78, chan: 0 },
              { start_qn: 2.5, dur_qn: 1.5, pitch: 73, vel: 74, chan: 0 },
            ],
          },
          {
            chord: 'D',
            startQn: 4,
            endQn: 8,
            notes: [
              { start_qn: 4, dur_qn: 3, pitch: 62, vel: 80, chan: 0 },
              { start_qn: 4, dur_qn: 3, pitch: 66, vel: 76, chan: 0 },
            ],
          },
        ],
      },
    ],
  };
}

describe('buildMidiGenerationSystemPrompt (4/4 pin)', () => {
  it('minimal request', () => {
    expect(buildMidiGenerationSystemPrompt(MINIMAL_REQUEST)).toMatchSnapshot();
  });

  it('full request: chords + concurrent + pinned reference + genre', () => {
    expect(buildMidiGenerationSystemPrompt(fullRequest())).toMatchSnapshot();
  });

  it('states the 4/4 timeline and bar arithmetic for 4 bars', () => {
    const prompt = buildMidiGenerationSystemPrompt(MINIMAL_REQUEST);
    // Inline assertions double-lock the load-bearing arithmetic so a bad
    // snapshot update cannot slip through silently.
    expect(prompt).toContain('- Bars: 4 (4/4). Quarter-note timeline from 0 to 15.');
    expect(prompt).toContain('- Time signature: 4/4.');
    expect(prompt).toContain('"time_signature": "4/4"');
    expect(prompt).toContain('- Total clip length: 16 quarter notes (4 bars × 4 qn)');
    expect(prompt).toContain('ALWAYS beats 2 and 4 (backbeat)');
    expect(prompt).toContain('4-on-the-floor (beats 1, 2, 3, 4)');
  });
});

describe('buildMidiGenerationUserPrompt (4/4 pin)', () => {
  it('minimal', () => {
    expect(buildMidiGenerationUserPrompt(MINIMAL_REQUEST)).toMatchSnapshot();
  });

  it('with style and context', () => {
    expect(buildMidiGenerationUserPrompt(fullRequest())).toMatchSnapshot();
  });
});

describe('buildMidiGenerationSystemPrompt — BAND GROOVE digest', () => {
  const DIGEST_44 = [
    "BAND GROOVE (derived from the scene's current tracks):",
    '- Shared accents (tracks hit within the same 16th): beat 1 every bar; the push into bar 3.',
    '- Shared rest: bar 3, beat 4 for 1 beat — nobody plays.',
    'Land your accents on these shared hits — stabs together — and respect the shared rest. Elsewhere keep your own rhythm and interlock rather than double.',
  ].join('\n');

  it('renders the digest between CONCURRENT TRACKS and IMPORTANT (4/4)', () => {
    const prompt = buildMidiGenerationSystemPrompt({
      ...fullRequest(),
      grooveDigest: DIGEST_44,
    });
    expect(prompt).toContain(`=== BAND GROOVE ===\n${DIGEST_44}`);
    const concurrentAt = prompt.indexOf('=== CONCURRENT TRACKS ===');
    const grooveAt = prompt.indexOf('=== BAND GROOVE ===');
    const importantAt = prompt.indexOf('=== IMPORTANT ===');
    expect(concurrentAt).toBeGreaterThan(-1);
    expect(grooveAt).toBeGreaterThan(concurrentAt);
    expect(importantAt).toBeGreaterThan(grooveAt);
    expect(prompt).toMatchSnapshot();
  });

  it('renders the digest for a 7/8 request', () => {
    const prompt = buildMidiGenerationSystemPrompt({
      ...fullRequest(),
      timeSignature: '7/8',
      grooveDigest: [
        "BAND GROOVE (derived from the scene's current tracks):",
        '- Shared accents (tracks hit within the same 16th): the strong 1st eighth every bar; the strong 3rd eighth every bar.',
        'Land your accents on these shared hits — stabs together. Elsewhere keep your own rhythm and interlock rather than double.',
      ].join('\n'),
    });
    expect(prompt).toContain('=== BAND GROOVE ===');
    expect(prompt).toContain('the strong 3rd eighth every bar');
    expect(prompt).toMatchSnapshot();
  });

  it('absent digest reproduces the legacy bytes exactly (no BAND GROOVE block)', () => {
    const withUndefined = buildMidiGenerationSystemPrompt({
      ...fullRequest(),
      grooveDigest: undefined,
    });
    expect(withUndefined).toBe(buildMidiGenerationSystemPrompt(fullRequest()));
    expect(withUndefined).not.toContain('BAND GROOVE');
  });
});

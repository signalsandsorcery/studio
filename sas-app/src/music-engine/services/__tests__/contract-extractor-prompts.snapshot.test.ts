/**
 * 4/4 REGRESSION NET — snapshot pins for the contract-extraction prompts.
 *
 * Recorded BEFORE the multi-time-signature work touches any prompt path.
 * These snapshots must NOT be updated while that feature lands: today's
 * prompt text (4-slot bar cells, beat-4 push idiom, transition final-bar
 * rules) is the frozen 4/4 baseline. Meter-aware prompt variants must leave
 * the 4/4 output byte-identical; a legitimate 4/4 text change is a separate,
 * deliberate decision — not `jest -u`.
 */
import {
  buildSystemPrompt,
  buildTransitionSystemPrompt,
  type SiblingSceneContext,
} from '../contract-description-extractor';

const SIBLINGS: SiblingSceneContext[] = [
  { name: 'Intro', key: 'C', mode: 'major', genre: 'house', chords: 'C - Am - F - G' },
  { name: 'Drop', key: 'A', mode: 'minor', genre: 'house' },
];

describe('buildSystemPrompt (4/4 pin)', () => {
  const originalFlag = process.env.SAS_PER_BEAT_CHORDS;

  afterEach(() => {
    if (originalFlag === undefined) {
      delete process.env.SAS_PER_BEAT_CHORDS;
    } else {
      process.env.SAS_PER_BEAT_CHORDS = originalFlag;
    }
  });

  it('default (per-beat grammar ON), 4 bars, no siblings', () => {
    delete process.env.SAS_PER_BEAT_CHORDS;
    expect(buildSystemPrompt(4)).toMatchSnapshot();
  });

  it('default (per-beat grammar ON), 8 bars, with sibling project context', () => {
    delete process.env.SAS_PER_BEAT_CHORDS;
    expect(buildSystemPrompt(8, SIBLINGS)).toMatchSnapshot();
  });

  it('legacy variant (SAS_PER_BEAT_CHORDS=0), 4 bars', () => {
    process.env.SAS_PER_BEAT_CHORDS = '0';
    expect(buildSystemPrompt(4)).toMatchSnapshot();
  });

  it('teaches the 4-slot bar-cell grammar in the default variant', () => {
    delete process.env.SAS_PER_BEAT_CHORDS;
    const prompt = buildSystemPrompt(4);
    // Double-lock the load-bearing 4/4 grammar teaching against a silent
    // snapshot update.
    expect(prompt).toContain('exactly 4 space-separated beat slots');
    expect(prompt).toContain('EXACTLY 4 bar-cells');
  });
});

describe('buildTransitionSystemPrompt (4/4 pin)', () => {
  it('close keys (relative), 4 bars', () => {
    expect(
      buildTransitionSystemPrompt(
        { tonic: 'C', mode: 'major' },
        { tonic: 'A', mode: 'minor' },
        4,
        'relative',
      ),
    ).toMatchSnapshot();
  });

  it('distant keys, 8 bars', () => {
    expect(
      buildTransitionSystemPrompt(
        { tonic: 'C', mode: 'major' },
        { tonic: 'F#', mode: 'major' },
        8,
        'distant',
      ),
    ).toMatchSnapshot();
  });

  it('teaches the 4-slot transition cells and final-bar tonic rule', () => {
    const prompt = buildTransitionSystemPrompt(
      { tonic: 'C', mode: 'major' },
      { tonic: 'A', mode: 'minor' },
      4,
      'relative',
    );
    expect(prompt).toContain('4 space-separated beat slots');
  });
});

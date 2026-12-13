/**
 * Non-4/4 contract-extractor prompt variants (Migration 078, P6) —
 * snapshot pins for the meter-parameterized grammar teaching and the
 * transition prompt's meter-aware slot/cadence text. Recorded once, then
 * FROZEN — a separate file from contract-extractor-prompts.snapshot.test.ts
 * so the pinned 4/4 .snap stays byte-untouched.
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

// The extractor pulls the LLM client chain at import; the prompt builders
// themselves are pure. Same isolation as the sibling snapshot suite.
jest.mock('../../../main/services/gateway-client', () => ({
  geminiChatCompletion: jest.fn(),
}));

import {
  buildSystemPrompt,
  buildTransitionSystemPrompt,
} from '../contract-description-extractor';

const ENV_KEY = 'SAS_PER_BEAT_CHORDS';
let savedEnv: string | undefined;

beforeEach(() => {
  savedEnv = process.env[ENV_KEY];
  delete process.env[ENV_KEY]; // per-beat grammar ON (the default)
});

afterEach(() => {
  if (savedEnv === undefined) delete process.env[ENV_KEY];
  else process.env[ENV_KEY] = savedEnv;
});

describe('buildSystemPrompt (meter variants)', () => {
  it('3/4 — three-slot cells, final-slot push phrasing', () => {
    const p = buildSystemPrompt(4, undefined, '3/4');
    expect(p).toContain('exactly 3 space-separated beat slots');
    expect(p).toContain('The scene is in 3/4: a bar has 3 beat slots (grouped 3).');
    expect(p).toContain('"VI . V7" (VI on beats 1-2, V7 on beat 3)');
    expect(p).toContain('a new chord on the final slot of a phrase-ending bar (e.g. "IV . V")');
    expect(p).toContain('A final-slot push into the dominant');
    expect(p).not.toContain('beat-4 push');
    expect(p).toMatchSnapshot();
  });

  it('6/8 — six-slot cells grouped 3+3', () => {
    const p = buildSystemPrompt(4, undefined, '6/8');
    expect(p).toContain('exactly 6 space-separated beat slots');
    expect(p).toContain('The scene is in 6/8: a bar has 6 beat slots (grouped 3+3).');
    expect(p).toContain('"VI . . . . V7" (VI on beats 1-5, V7 on beat 6)');
    expect(p).toContain('("IIm7 . . V7 . .")');
    expect(p).toContain('full 6-chords-in-a-bar cells sparingly');
    expect(p).toMatchSnapshot();
  });

  it('4/4 + askTimeSignature — adds the time_signature field + section, keeps the 4/4 grammar text', () => {
    const p = buildSystemPrompt(4, undefined, '4/4', true);
    expect(p).toContain('"time_signature": "N/D named by the description (see TIME SIGNATURE)",');
    expect(p).toContain('TIME SIGNATURE:');
    expect(p).toContain('choosing from: 2/4, 3/4, 4/4, 5/4, 6/4, 7/4, 5/8, 6/8, 7/8, 9/8, 12/8');
    expect(p).toContain('waltz→3/4, shuffle blues→12/8');
    // Grammar teaching is still the (pinned) 4/4 shape.
    expect(p).toContain('exactly 4 space-separated beat slots');
    expect(p).toContain('A beat-4 push into the dominant');
    expect(p).toMatchSnapshot();
  });
});

describe('buildTransitionSystemPrompt (meter variants)', () => {
  const fromKey = { tonic: 'C', mode: 'major' as const };
  const toKey = { tonic: 'A', mode: 'minor' as const };

  it('6/8 — six-slot bars, final-pulse (3-slot) enforcement window', () => {
    const p = buildTransitionSystemPrompt(fromKey, toKey, 4, 'relative', '6/8');
    expect(p).toContain('write 6 space-separated beat slots');
    expect(p).toContain('"G:7 . . D:7 . ." (G:7 on beats 1-3, D:7 on beats 4-6)');
    // finalCadenceSlotCount('6/8') = 3 → the last pulse group.
    expect(p).toContain('at minimum beats 4-6 (they will be enforced)');
    expect(p).toContain('push the dominant onto the final slot');
    expect(p).toContain('The transition is in 6/8 — a bar has 6 beat slots.');
    expect(p).toMatchSnapshot();
  });

  it('7/8 — asymmetric bars, final-group (3-slot) enforcement window', () => {
    const p = buildTransitionSystemPrompt(fromKey, toKey, 4, 'distant', '7/8');
    expect(p).toContain('write 7 space-separated beat slots');
    // finalCadenceSlotCount('7/8') = 3 (grouping [2,2,3] → last group).
    expect(p).toContain('at minimum beats 5-7 (they will be enforced)');
    expect(p).toMatchSnapshot();
  });

  it('3/4 — whole-final-bar enforcement (k = slotsPerBar)', () => {
    const p = buildTransitionSystemPrompt(fromKey, toKey, 4, 'relative', '3/4');
    // finalCadenceSlotCount('3/4') = 3 = slotsPerBar → the whole bar.
    expect(p).toContain('at minimum the whole final bar (they will be enforced)');
  });
});

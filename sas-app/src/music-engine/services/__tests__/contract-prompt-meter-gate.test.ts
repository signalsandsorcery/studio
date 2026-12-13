/**
 * promptMentionsTimeSignature — the meterAuthority regex GATE (Migration 078
 * scaffolding; the twin of promptMentionsBarCount). P6 wires it to the LLM
 * time_signature extraction; here we pin the detection shapes only.
 */

import { describe, it, expect, jest } from '@jest/globals';

// Same isolation the sibling contract-prompt-service.test.ts uses — the
// extractor pulls the LLM client chain, irrelevant to the pure regex gate.
jest.mock('../contract-description-extractor', () => ({
  extractFromDescription: jest.fn(),
  getRandomKey: jest.fn(() => ({ tonic: 'C', mode: 'major' as const })),
  getRandomProgression: jest.fn(() => ['I', 'V', 'vi', 'IV']),
}));

import { promptMentionsTimeSignature } from '../contract-prompt-service';

describe('promptMentionsTimeSignature', () => {
  it.each([
    'a waltz in 3/4',
    'something in 7/8 please',
    'compose 12/8 shuffle blues',
    'meter 6 / 8 with brushes',
    'in 5/4 time',
    'give me 4/4 but heavier',
    'in 6-8 time',
    'a jig in 9-8 time signature',
    'odd stuff in 7-8 meter',
  ])('detects an explicit meter in %j', (prompt) => {
    expect(promptMentionsTimeSignature(prompt)).toBe(true);
  });

  it.each([
    'slow dark jazz',
    '8 bars of disco',
    'a 2-bar loop with funky bass',
    'play it 3 or 4 times',
    'use 6-8 chords over the verse', // hyphen range WITHOUT the time suffix
    'crank it to 110 bpm',
    'i want 16 bars',
  ])('stays silent for %j', (prompt) => {
    expect(promptMentionsTimeSignature(prompt)).toBe(false);
  });

  it('is shape-loose by design: unsupported pairs still trip the GATE (policy is the consumer\'s job)', () => {
    // Mirrors promptMentionsBarCount matching "12 bars" — validity against
    // ALLOWED_TIME_SIGNATURES is checked where the value is applied.
    expect(promptMentionsTimeSignature('in 13/16 madness')).toBe(true);
  });
});

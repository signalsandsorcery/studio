/**
 * meterAuthority consumption matrix (Migration 078, P6 — item 8 of the
 * multi-meter plan): the LLM field is the VALUE, the regex gate is the
 * PERMISSION.
 *
 *   prompt authority + gate true  → extracted meter wins (effectiveTimeSignature)
 *   prompt authority + gate false → extracted meter IGNORED (genre words
 *                                   alone — "a waltz" — never flip the meter)
 *   caller authority              → prompt meters ignored; extraction not
 *                                   even requested
 *
 * Mocks the extractor module the way contract-prompt-service.test.ts does.
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';

jest.mock('../contract-description-extractor', () => ({
  extractFromDescription: jest.fn(),
  getRandomKey: jest.fn(() => ({ tonic: 'C', mode: 'major' as const })),
  getRandomProgression: jest.fn(() => ['I', 'V', 'vi', 'IV']),
}));

import { extractFromDescription } from '../contract-description-extractor';
import { generateContractFromPrompt } from '../contract-prompt-service';

const mockExtract = extractFromDescription as jest.MockedFunction<typeof extractFromDescription>;

function extraction(overrides: Record<string, unknown> = {}): Awaited<ReturnType<typeof extractFromDescription>> {
  return {
    key: { tonic: 'C', mode: 'major' },
    progression: ['I', 'IV', 'V', 'I'],
    bpm: 120,
    genre: 'waltz',
    bars: null,
    timeSignature: null,
    extracted: {
      key: 'C major', progression: 'I | IV | V | I', bpm: '120', genre: 'waltz',
      bars: null, time_signature: null, reasoning: null, rawJson: null,
    },
    fallbacks: { key: false, progression: false, bpm: false },
    ...overrides,
  } as Awaited<ReturnType<typeof extractFromDescription>>;
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('meterAuthority matrix', () => {
  it("prompt authority + gate TRUE ('in 3/4' in text) → extracted meter wins; grid sized 3 slots/bar", async () => {
    mockExtract.mockResolvedValueOnce(extraction({ timeSignature: '3/4' }));
    const result = await generateContractFromPrompt('a waltz in 3/4', 4, undefined, {
      timeSignature: '4/4',
    });
    expect(result.success).toBe(true);
    expect(result.effectiveTimeSignature).toBe('3/4');
    // 4 bars × 3 slots — the grid is expanded in the EFFECTIVE meter.
    expect(result.chords).toHaveLength(12);
    // Extraction was REQUESTED (gate passed) with the caller's meter.
    expect(mockExtract).toHaveBeenCalledWith('a waltz in 3/4', 4, undefined, {
      meter: '4/4',
      extractTimeSignature: true,
    });
  });

  it('prompt authority + gate FALSE (genre word only) → extracted meter ignored, caller meter stands', async () => {
    // Even if the model volunteered 3/4, "a waltz" contains no explicit N/D
    // → the gate fails → the value must NOT flip the meter.
    mockExtract.mockResolvedValueOnce(extraction({ timeSignature: '3/4' }));
    const result = await generateContractFromPrompt('a waltz', 4, undefined, {
      timeSignature: '4/4',
    });
    expect(result.effectiveTimeSignature).toBe('4/4');
    expect(result.chords).toHaveLength(16);
    // Gate false + caller on 4/4 → the LEGACY 3-arg call shape (extraction
    // not requested).
    expect(mockExtract).toHaveBeenCalledWith('a waltz', 4, undefined);
  });

  it("caller authority → prompt meter ignored even with an explicit '7/8' in the text", async () => {
    mockExtract.mockResolvedValueOnce(extraction({ timeSignature: '7/8' }));
    const result = await generateContractFromPrompt('groove in 7/8', 4, undefined, {
      meterAuthority: 'caller',
      timeSignature: '6/8',
    });
    expect(result.effectiveTimeSignature).toBe('6/8');
    // 4 bars × 6 slots (the CALLER's meter sizes the grid).
    expect(result.chords).toHaveLength(24);
    // Extraction requested with the caller's meter for grammar teaching, but
    // WITHOUT the time-signature ask.
    expect(mockExtract).toHaveBeenCalledWith('groove in 7/8', 4, undefined, {
      meter: '6/8',
      extractTimeSignature: false,
    });
  });

  it('gate true but extractor returned null (invalid after retry) → caller meter stands', async () => {
    mockExtract.mockResolvedValueOnce(extraction({ timeSignature: null }));
    const result = await generateContractFromPrompt('in 13/16 madness', 4, undefined, {
      timeSignature: '4/4',
    });
    expect(result.effectiveTimeSignature).toBe('4/4');
    expect(result.chords).toHaveLength(16);
  });

  it('no options at all → byte-compatible legacy call shape + 4/4 grid', async () => {
    mockExtract.mockResolvedValueOnce(extraction());
    const result = await generateContractFromPrompt('slow dark jazz', 4);
    expect(result.effectiveTimeSignature).toBe('4/4');
    expect(result.chords).toHaveLength(16);
    expect(mockExtract).toHaveBeenCalledWith('slow dark jazz', 4, undefined);
  });
});

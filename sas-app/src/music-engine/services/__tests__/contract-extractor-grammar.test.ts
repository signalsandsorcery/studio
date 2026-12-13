/**
 * Bar-grouped progression grammar — extractor + transition behavior.
 *
 * Covers what the legacy extractor suite doesn't: the SAS_PER_BEAT_CHORDS
 * prompt kill-switch (flag OFF must reproduce the one-chord-per-bar prompt),
 * per-slot validation/repair of pipe-grammar answers, the transition
 * final-bar anchor with subdivided cells, and the dense per-beat expansion of
 * a subdivided contract through generateTransitionContract.
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

const mockGeminiChatCompletion = jest.fn<any>(); // eslint-disable-line @typescript-eslint/no-explicit-any

jest.mock('../../../main/services/gateway-client', () => ({
  geminiChatCompletion: (...args: unknown[]) => mockGeminiChatCompletion(...args),
}));

import {
  buildSystemPrompt,
  validateProgressionResult,
  countOutOfKeyTokens,
  extractTransitionProgression,
  perBeatChordPromptEnabled,
} from '../contract-description-extractor';
import { generateTransitionContract } from '../contract-prompt-service';

const ENV_KEY = 'SAS_PER_BEAT_CHORDS';
let savedEnv: string | undefined;

beforeEach(() => {
  jest.clearAllMocks();
  savedEnv = process.env[ENV_KEY];
  delete process.env[ENV_KEY];
});

afterEach(() => {
  if (savedEnv === undefined) delete process.env[ENV_KEY];
  else process.env[ENV_KEY] = savedEnv;
});

function llmJson(payload: unknown): unknown {
  return {
    choices: [{ message: { content: JSON.stringify(payload) } }],
  };
}

describe('SAS_PER_BEAT_CHORDS prompt kill-switch', () => {
  it('defaults ON; =0 turns the per-beat prompt off', () => {
    expect(perBeatChordPromptEnabled()).toBe(true);
    process.env[ENV_KEY] = '0';
    expect(perBeatChordPromptEnabled()).toBe(false);
  });

  it('flag ON: prompt teaches the bar-cell grammar with pipe-formatted seeds', () => {
    const p = buildSystemPrompt(8);
    expect(p).toContain('PROGRESSION FORMAT & LENGTH');
    expect(p).toContain('EXACTLY 8 bar-cells');
    expect(p).toContain('HARMONIC RHYTHM (how often chords change)');
    expect(p).toContain('THE USER\'S WORDS ALWAYS WIN');
    expect(p).toContain('A beat-4 push into the dominant');
    // Reference seeds must be pipe-separated so they don't prime legacy output.
    const seedsLine = p.split('\n').find((l) => l.startsWith('Reference progression shapes'));
    expect(seedsLine).toBeDefined();
    expect(seedsLine).toContain(' | ');
    expect(seedsLine).not.toMatch(/[A-Za-z]-[A-Za-z]/);
  });

  it('flag OFF: prompt is the legacy one-chord-per-bar variant', () => {
    process.env[ENV_KEY] = '0';
    const p = buildSystemPrompt(8);
    expect(p).toContain('EXACTLY 8 chords: ONE CHORD PER BAR');
    expect(p).toContain('EXACTLY 8 hyphen-separated chords');
    expect(p).not.toContain('HARMONIC RHYTHM (how often chords change)');
    expect(p).not.toContain('bar-cells');
    const seedsLine = p.split('\n').find((l) => l.startsWith('Reference progression shapes'));
    expect(seedsLine).not.toContain(' | ');
  });
});

describe('validateProgressionResult — pipe grammar (always accepted, flag-independent)', () => {
  it('passes well-formed subdivided cells through', () => {
    expect(validateProgressionResult('i | VI . . V7 | i | iv . V7 .', 'minor', 4)).toEqual([
      'i',
      'VI . . V7',
      'i',
      'iv . V7 .',
    ]);
  });

  it('repairs an out-of-vocab SLOT to a hold (not a mid-bar tonic)', () => {
    expect(validateProgressionResult('i | VI . . Q99 | i | iv', 'minor', 4)).toEqual([
      'i',
      'VI . . .',
      'i',
      'iv',
    ]);
  });

  it('still repairs an out-of-vocab whole-bar TOKEN to the tonic (legacy rule)', () => {
    expect(validateProgressionResult('i-Q99-V7-i', 'minor', 4)).toEqual(['i', 'i', 'V7', 'i']);
  });

  it('repairs a 2-slot cell to half-bar form', () => {
    expect(validateProgressionResult('i | iv V7 | i | i', 'minor', 4)).toEqual([
      'i',
      'iv . V7 .',
      'i',
      'i',
    ]);
  });

  it('forces the very first slot to a sounding chord', () => {
    const out = validateProgressionResult('. | VI | V7 | i', 'minor', 4);
    expect(out?.[0]).toBe('i');
  });

  it('tiles subdivided cells to the target bar count', () => {
    const out = validateProgressionResult('i | VI . . V7', 'minor', 4);
    expect(out).toEqual(['i', 'VI . . V7', 'i', 'VI . . V7']);
  });

  it('counts out-of-key tokens over sounding slots only (holds excluded)', () => {
    expect(countOutOfKeyTokens('i | VI . . Q99 | Z9 q', 'minor')).toBe(3);
    expect(countOutOfKeyTokens('i | VI . . V7 | i', 'minor')).toBe(0);
  });
});

describe('transition grammar + final-bar anchor', () => {
  const fromKey = { tonic: 'A', mode: 'minor' as const };
  const toKey = { tonic: 'C', mode: 'major' as const };

  it('anchors a whole-bar final element to the target tonic (legacy behavior)', async () => {
    mockGeminiChatCompletion.mockResolvedValueOnce(
      llmJson({ reasoning: 'x', chords: ['A:min', 'F:maj', 'G:7', 'D:maj'] }),
    );
    const result = await extractTransitionProgression(fromKey, toKey, 4, 'near');
    expect(result.chordsPerBar).toEqual(['A:min', 'F:maj', 'G:7', 'C:maj']);
  });

  it('anchors beats 3-4 of a subdivided final bar, keeping the in-bar cadence', async () => {
    mockGeminiChatCompletion.mockResolvedValueOnce(
      llmJson({ reasoning: 'x', chords: ['A:min', 'F:maj', 'G:7 . D:7 .', 'G:7 . E:min .'] }),
    );
    const result = await extractTransitionProgression(fromKey, toKey, 4, 'near');
    expect(result.chordsPerBar[2]).toBe('G:7 . D:7 .');
    expect(result.chordsPerBar[3]).toBe('G:7 . C:maj C:maj');
  });

  it('repairs an unparseable mid-bar slot to a hold', async () => {
    mockGeminiChatCompletion.mockResolvedValueOnce(
      llmJson({ reasoning: 'x', chords: ['A:min', 'F:maj ?? G:7 .', 'G:7', 'C:maj'] }),
    );
    const result = await extractTransitionProgression(fromKey, toKey, 4, 'near');
    expect(result.chordsPerBar[1]).toBe('F:maj . G:7 .');
  });

  it('generateTransitionContract expands subdivided cells to a DENSE bars*4 grid', async () => {
    mockGeminiChatCompletion.mockResolvedValueOnce(
      llmJson({ reasoning: 'x', chords: ['A:min', 'F:maj', 'G:7 . D:7 .', 'C:maj'] }),
    );
    const result = await generateTransitionContract('A minor', 'C major', 4);
    expect(result.success).toBe(true);
    expect(result.chords).toHaveLength(16);
    // Bar 3 changes harmony mid-bar: beats 8-9 = G:7, beats 10-11 = D:7.
    expect(result.chords?.slice(8, 12)).toEqual(['G:7', 'G:7', 'D:7', 'D:7']);
    // Final bar anchored to the target tonic.
    expect(result.chords?.slice(12, 16)).toEqual(['C:maj', 'C:maj', 'C:maj', 'C:maj']);
  });
});

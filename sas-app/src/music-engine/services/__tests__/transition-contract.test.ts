/**
 * Tests for transition contract generation (transition-as-scene, Migration 073).
 *
 * Mocks ONLY the LLM boundary (geminiChatCompletion) — same boundary the
 * existing extractor tests mock.
 */

jest.mock('../../../main/services/gateway-client', () => ({
  geminiChatCompletion: jest.fn(),
}));

import { AiServiceError } from '../../../main/services/ai-refusal';
import { geminiChatCompletion } from '../../../main/services/gateway-client';
import type { ChatCompletionResponse } from '../../../shared/types/gateway-client.types';
import {
  parseTransitionChordToken,
  extractTransitionProgression,
  buildTransitionSystemPrompt,
} from '../contract-description-extractor';
import { generateTransitionContract } from '../contract-prompt-service';

const mockGemini = geminiChatCompletion as jest.MockedFunction<typeof geminiChatCompletion>;

function mockResponse(content: string): ChatCompletionResponse {
  return {
    id: 'test-id',
    object: 'chat.completion',
    created: 1700000000,
    model: 'gemini-3.1-pro-preview',
    choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop', index: 0 }],
    usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
  } as ChatCompletionResponse;
}

const chordsJson = (chords: string[]): string =>
  JSON.stringify({ reasoning: 'test bridge', chords });

beforeEach(() => {
  jest.clearAllMocks();
});

describe('parseTransitionChordToken', () => {
  it('parses canonical root:quality form', () => {
    expect(parseTransitionChordToken('C:maj7')).toEqual({ root: 'C', quality: 'maj7' });
    expect(parseTransitionChordToken('Db:7')).toEqual({ root: 'Db', quality: '7' });
    expect(parseTransitionChordToken('F#:m7')).toEqual({ root: 'F#', quality: 'm7' });
  });

  it('parses colon-less forms', () => {
    expect(parseTransitionChordToken('Am')).toEqual({ root: 'A', quality: 'min' });
    expect(parseTransitionChordToken('Cmaj7')).toEqual({ root: 'C', quality: 'maj7' });
    expect(parseTransitionChordToken('F#m7')).toEqual({ root: 'F#', quality: 'm7' });
  });

  it('normalizes quality synonyms and bare roots', () => {
    expect(parseTransitionChordToken('A:minor')).toEqual({ root: 'A', quality: 'min' });
    expect(parseTransitionChordToken('G:dom7')).toEqual({ root: 'G', quality: '7' });
    expect(parseTransitionChordToken('C')).toEqual({ root: 'C', quality: 'maj' });
  });

  it('repairs unknown qualities to maj', () => {
    expect(parseTransitionChordToken('C:weird')).toEqual({ root: 'C', quality: 'maj' });
  });

  it('returns null on an invalid root', () => {
    expect(parseTransitionChordToken('H:maj')).toBeNull();
    expect(parseTransitionChordToken('Xyz')).toBeNull();
    expect(parseTransitionChordToken('')).toBeNull();
  });
});

describe('buildTransitionSystemPrompt', () => {
  const from = { tonic: 'G', mode: 'major' as const };
  const to = { tonic: 'C', mode: 'minor' as const };

  it('names both keys and the exact bar count', () => {
    const p = buildTransitionSystemPrompt(from, to, 8, 'distant');
    expect(p).toContain('G major');
    expect(p).toContain('C minor');
    // Default (per-beat grammar) counts array elements; the legacy
    // SAS_PER_BEAT_CHORDS=0 variant says "EXACTLY 8 chords".
    expect(p).toContain('EXACTLY 8 array elements');
  });

  it('invites more chromaticism for distant keys than close ones', () => {
    const distant = buildTransitionSystemPrompt(from, to, 4, 'distant');
    const close = buildTransitionSystemPrompt(from, to, 4, 'relative');
    expect(distant.toLowerCase()).toContain('secondary dominant');
    expect(close.toLowerCase()).toContain('closely related');
  });
});

describe('extractTransitionProgression', () => {
  const from = { tonic: 'G', mode: 'major' as const };
  const to = { tonic: 'C', mode: 'minor' as const };

  it('returns exactly `bars` chords and forces the final bar to the target tonic', async () => {
    mockGemini.mockResolvedValueOnce(mockResponse(chordsJson(['G:maj', 'Eb:maj7', 'G:7', 'D:7'])));
    const result = await extractTransitionProgression(from, to, 4, 'distant');
    expect(result.chordsPerBar).toHaveLength(4);
    // Final bar forced to target tonic (C minor → "C:min") even though the LLM ended on D:7.
    expect(result.chordsPerBar[3]).toBe('C:min');
    expect(result.chordsPerBar[0]).toBe('G:maj');
  });

  it('pads a short LLM answer up to `bars`', async () => {
    mockGemini.mockResolvedValueOnce(mockResponse(chordsJson(['G:maj', 'D:7'])));
    const result = await extractTransitionProgression(from, to, 4, 'distant');
    expect(result.chordsPerBar).toHaveLength(4);
    expect(result.chordsPerBar[3]).toBe('C:min');
  });

  it('trims an over-long LLM answer down to `bars`', async () => {
    mockGemini.mockResolvedValueOnce(mockResponse(chordsJson(['G:maj', 'A:min', 'D:7', 'C:min', 'F:maj', 'E:min'])));
    const result = await extractTransitionProgression(from, to, 4, 'distant');
    expect(result.chordsPerBar).toHaveLength(4);
    expect(result.chordsPerBar[3]).toBe('C:min');
  });

  it('throws on empty LLM content', async () => {
    mockGemini.mockResolvedValueOnce(mockResponse(''));
    await expect(extractTransitionProgression(from, to, 4, 'distant')).rejects.toThrow();
  });

  it('re-throws auth errors', async () => {
    mockGemini.mockRejectedValueOnce(new AiServiceError('SIGNED_OUT', 'Not today.'));
    await expect(extractTransitionProgression(from, to, 4, 'distant')).rejects.toMatchObject({ code: 'SIGNED_OUT' });
  });
});

describe('generateTransitionContract', () => {
  it('produces bars*4 per-beat chords in the target key, landing on the target tonic', async () => {
    mockGemini.mockResolvedValueOnce(mockResponse(chordsJson(['G:maj', 'Eb:maj7', 'G:7', 'D:7'])));
    const result = await generateTransitionContract('G major', 'C minor', 4, { genre: 'techno' });

    expect(result.success).toBe(true);
    expect(result.effectiveBars).toBe(4);
    expect(result.chords).toHaveLength(16); // 4 bars × 4 beats
    expect(result.parameters?.key).toEqual({ tonic: 'C', mode: 'minor' });
    expect(result.genre).toBe('techno');
    // Final beat is the target tonic (anchored landing).
    expect(result.chords?.[15]).toBe('C:min');
    // First beat reflects the source-side chord.
    expect(result.chords?.[0]).toBe('G:maj');
  });

  it('honours the bar-count invariant for 2/8/16 bars', async () => {
    for (const bars of [2, 8, 16] as const) {
      mockGemini.mockResolvedValueOnce(
        mockResponse(chordsJson(Array.from({ length: bars }, () => 'G:maj')))
      );
      const result = await generateTransitionContract('G major', 'C minor', bars);
      expect(result.chords).toHaveLength(bars * 4);
      expect(result.chords?.[bars * 4 - 1]).toBe('C:min');
    }
  });

  it('falls back to an in-target-key progression (partial) on auth failure', async () => {
    mockGemini.mockRejectedValueOnce(new AiServiceError('SIGNED_OUT', 'Not today.'));
    const result = await generateTransitionContract('G major', 'C minor', 4);

    // success=false signals the LLM was unavailable (caller marks the scene partial)...
    expect(result).toMatchObject({ success: false, refused: 'SIGNED_OUT', error: 'Not today.' });
    // ...but the contract still lands in the target key with a valid progression.
    expect(result.chords).toHaveLength(16);
    expect(result.parameters?.key).toEqual({ tonic: 'C', mode: 'minor' });
    expect(result.chords?.[15]).toBe('C:min');
  });

  it('repairs an unparseable mid-progression chord by HOLDING the previous chord', async () => {
    mockGemini.mockResolvedValueOnce(mockResponse(chordsJson(['G:maj', 'H:maj', 'D:7', 'A:min'])));
    const result = await generateTransitionContract('G major', 'C minor', 4);
    // Bar 2 ("H:maj", invalid root) → hold of bar 1's chord (harmonically
    // neutral — the old rule injected the target tonic mid-bridge, which could
    // break the modulation's function). Beats 4-7 are bar 2. Only the FIRST
    // sounding slot falls back to the target tonic.
    expect(result.chords?.[4]).toBe('G:maj');
  });

  it('repairs an unparseable FIRST chord to the target tonic (nothing to hold)', async () => {
    mockGemini.mockResolvedValueOnce(mockResponse(chordsJson(['H:maj', 'F:min', 'G:7', 'C:min'])));
    const result = await generateTransitionContract('G major', 'C minor', 4);
    expect(result.chords?.[0]).toBe('C:min');
  });

  it('handles a self-transition (same source and target key)', async () => {
    mockGemini.mockResolvedValueOnce(mockResponse(chordsJson(['C:min', 'F:min', 'G:7', 'C:min'])));
    const result = await generateTransitionContract('C minor', 'C minor', 4);
    expect(result.success).toBe(true);
    expect(result.parameters?.key).toEqual({ tonic: 'C', mode: 'minor' });
    expect(result.chords?.[15]).toBe('C:min');
  });
});

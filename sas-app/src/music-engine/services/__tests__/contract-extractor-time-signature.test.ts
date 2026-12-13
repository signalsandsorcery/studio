/**
 * time_signature extraction field (Migration 078, P6) — parse / retry /
 * fallback, mocked at the gateway like contract-extractor-grammar.test.ts.
 *
 * Contract under test (mirrors the progression retry pattern):
 *   - The field is used ONLY when requested (`extractTimeSignature`, i.e.
 *     the promptMentionsTimeSignature gate held by the caller).
 *   - Allowed values (ALLOWED_TIME_SIGNATURES) validate straight through.
 *   - An off-list value triggers ONE retry naming the valid values; a valid
 *     retry is adopted; a still-invalid retry falls back to '4/4' — reported
 *     as `timeSignature: null` so the CALLER's meter stays authoritative,
 *     with the raw value kept in `extracted.time_signature` for audit.
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';

const mockGeminiChatCompletion = jest.fn<any>(); // eslint-disable-line @typescript-eslint/no-explicit-any

jest.mock('../../../main/services/gateway-client', () => ({
  geminiChatCompletion: (...args: unknown[]) => mockGeminiChatCompletion(...args),
}));

import { extractFromDescription } from '../contract-description-extractor';

function llmJson(payload: unknown): unknown {
  return { choices: [{ message: { content: JSON.stringify(payload) } }] };
}

const baseAnswer = {
  reasoning: 'x',
  genre: 'waltz',
  key: 'C major',
  progression: 'I | IV | V | I',
  bpm: 120,
};

beforeEach(() => {
  jest.clearAllMocks();
});

describe('extractFromDescription — time_signature field', () => {
  it('adopts an allowed value when extraction was requested', async () => {
    mockGeminiChatCompletion.mockResolvedValueOnce(
      llmJson({ ...baseAnswer, time_signature: '3/4' }),
    );
    const result = await extractFromDescription('a waltz in 3/4', 4, undefined, {
      meter: '4/4',
      extractTimeSignature: true,
    });
    expect(result.timeSignature).toBe('3/4');
    expect(result.extracted.time_signature).toBe('3/4');
    expect(mockGeminiChatCompletion).toHaveBeenCalledTimes(1);
    // The system prompt asked for the field.
    const firstCall = mockGeminiChatCompletion.mock.calls[0][0] as {
      messages: Array<{ role: string; content: string }>;
    };
    expect(firstCall.messages[0].content).toContain('TIME SIGNATURE:');
  });

  it('ignores a spontaneous time_signature when extraction was NOT requested (no retry burned)', async () => {
    mockGeminiChatCompletion.mockResolvedValueOnce(
      llmJson({ ...baseAnswer, time_signature: '3/4' }),
    );
    const result = await extractFromDescription('slow dark jazz', 4);
    expect(result.timeSignature).toBeNull();
    // Raw value still audited.
    expect(result.extracted.time_signature).toBe('3/4');
    expect(mockGeminiChatCompletion).toHaveBeenCalledTimes(1);
    // Default call shape: the prompt does NOT ask for the field.
    const firstCall = mockGeminiChatCompletion.mock.calls[0][0] as {
      messages: Array<{ role: string; content: string }>;
    };
    expect(firstCall.messages[0].content).not.toContain('TIME SIGNATURE:');
  });

  it('off-list value → ONE retry naming the valid values; valid retry adopted', async () => {
    mockGeminiChatCompletion
      .mockResolvedValueOnce(llmJson({ ...baseAnswer, time_signature: '13/16' }))
      .mockResolvedValueOnce(llmJson({ ...baseAnswer, time_signature: '7/8' }));
    const result = await extractFromDescription('odd stuff in 13/16', 4, undefined, {
      meter: '4/4',
      extractTimeSignature: true,
    });
    expect(result.timeSignature).toBe('7/8');
    expect(mockGeminiChatCompletion).toHaveBeenCalledTimes(2);
    const retryCall = mockGeminiChatCompletion.mock.calls[1][0] as {
      messages: Array<{ role: string; content: string }>;
    };
    const retryUser = retryCall.messages[retryCall.messages.length - 1].content;
    expect(retryUser).toContain('"time_signature"');
    expect(retryUser).toContain('13/16');
    expect(retryUser).toContain('2/4, 3/4, 4/4, 5/4, 6/4, 7/4, 5/8, 6/8, 7/8, 9/8, 12/8');
  });

  it('still-invalid retry → fallback: timeSignature null (caller meter wins), raw audited', async () => {
    mockGeminiChatCompletion
      .mockResolvedValueOnce(llmJson({ ...baseAnswer, time_signature: 'waltz' }))
      .mockResolvedValueOnce(llmJson({ ...baseAnswer, time_signature: '3/8' })); // parse-legal but NOT allowed
    const result = await extractFromDescription('in 3/8 time', 4, undefined, {
      meter: '4/4',
      extractTimeSignature: true,
    });
    expect(result.timeSignature).toBeNull();
    expect(result.extracted.time_signature).toBe('waltz');
    expect(mockGeminiChatCompletion).toHaveBeenCalledTimes(2);
  });

  it('a failed retry CALL never breaks the extraction (fallback + first answer kept)', async () => {
    mockGeminiChatCompletion
      .mockResolvedValueOnce(llmJson({ ...baseAnswer, time_signature: 'nope' }))
      .mockRejectedValueOnce(new Error('network sad'));
    const result = await extractFromDescription('in 9/9 time', 4, undefined, {
      meter: '4/4',
      extractTimeSignature: true,
    });
    expect(result.timeSignature).toBeNull();
    expect(result.key).toEqual({ tonic: 'C', mode: 'major' });
    expect(result.progression).toEqual(['I', 'IV', 'V', 'I']);
  });

  it('silent model (no field) → null, no retry', async () => {
    mockGeminiChatCompletion.mockResolvedValueOnce(llmJson(baseAnswer));
    const result = await extractFromDescription('give me 4/4 but heavier', 4, undefined, {
      meter: '4/4',
      extractTimeSignature: true,
    });
    expect(result.timeSignature).toBeNull();
    expect(result.extracted.time_signature).toBeNull();
    expect(mockGeminiChatCompletion).toHaveBeenCalledTimes(1);
  });
});

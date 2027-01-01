/**
 * Contract Description Extractor Tests
 *
 * Comprehensive unit tests for the isolated extraction module.
 * Tests validation functions, fallback generators, and consolidated extraction flow.
 */

import { pitchClassOf } from '../../../shared/utils/key-compare';
import {
  validateKeyResult,
  validateProgressionResult,
  validateBPMResult,
  validateGenreResult,
  validateBarsResult,
  getRandomKey,
  getRandomProgression,
  getRandomBPM,
  extractFromDescription,
  buildSystemPrompt,
  getAllowedRomanVocabulary,
  VALID_KEYS,
  VALID_PROGRESSIONS,
  MusicalParametersSchema,
  type SiblingSceneContext,
} from '../contract-description-extractor';

// Mock the gateway-client module
jest.mock('../../../main/services/gateway-client', () => ({
  geminiChatCompletion: jest.fn(),
}));

import { AiServiceError } from '../../../main/services/ai-refusal';
import { geminiChatCompletion } from '../../../main/services/gateway-client';
import type { ChatCompletionResponse } from '../../../shared/types/gateway-client.types';

const mockGeminiChatCompletion = geminiChatCompletion as jest.MockedFunction<typeof geminiChatCompletion>;

describe('contract-description-extractor', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  // ==========================================================================
  // validateKeyResult Tests
  // ==========================================================================

  describe('validateKeyResult', () => {
    it('should accept valid major key format', () => {
      expect(validateKeyResult('G major')).toEqual({ tonic: 'G', mode: 'major' });
      expect(validateKeyResult('C major')).toEqual({ tonic: 'C', mode: 'major' });
      expect(validateKeyResult('D major')).toEqual({ tonic: 'D', mode: 'major' });
    });

    it('takes a key in its other spelling, also in a whole answer', () => {
      expect(validateKeyResult('Bb minor')).toEqual({ tonic: 'Bb', mode: 'minor' });
      expect(validateKeyResult('A# minor')).toEqual({ tonic: 'Bb', mode: 'minor' });
      expect(validateKeyResult('Ab minor')).toEqual({ tonic: 'G#', mode: 'minor' });
      expect(validateKeyResult('Gb major')).toEqual({ tonic: 'F#', mode: 'major' });
      const answer = { reasoning: '', genre: 'bossa', key: 'D# minor', progression: 'i | iv', bpm: 97 };
      expect(MusicalParametersSchema.parse(answer).key).toBe('Eb minor');
      expect(MusicalParametersSchema.safeParse({ ...answer, key: 'H minor' }).success).toBe(false);
    });

    it('should accept valid minor key format', () => {
      expect(validateKeyResult('A minor')).toEqual({ tonic: 'A', mode: 'minor' });
      expect(validateKeyResult('E minor')).toEqual({ tonic: 'E', mode: 'minor' });
      expect(validateKeyResult('D minor')).toEqual({ tonic: 'D', mode: 'minor' });
    });

    it('should accept keys with sharps', () => {
      expect(validateKeyResult('F# major')).toEqual({ tonic: 'F#', mode: 'major' });
      expect(validateKeyResult('C# minor')).toEqual({ tonic: 'C#', mode: 'minor' });
    });

    it('should accept keys with flats', () => {
      expect(validateKeyResult('Bb major')).toEqual({ tonic: 'Bb', mode: 'major' });
      expect(validateKeyResult('Eb major')).toEqual({ tonic: 'Eb', mode: 'major' });
    });

    it('should be case-insensitive', () => {
      expect(validateKeyResult('g MAJOR')).toEqual({ tonic: 'G', mode: 'major' });
      expect(validateKeyResult('A MINOR')).toEqual({ tonic: 'A', mode: 'minor' });
      expect(validateKeyResult('BB MAJOR')).toEqual({ tonic: 'Bb', mode: 'major' });
    });

    it('should handle whitespace', () => {
      expect(validateKeyResult('  G major  ')).toEqual({ tonic: 'G', mode: 'major' });
      // Multiple spaces between tonic and mode is handled by regex \s+
      expect(validateKeyResult('A   minor')).toEqual({ tonic: 'A', mode: 'minor' });
    });

    it('should return null for invalid keys', () => {
      expect(validateKeyResult('H major')).toBeNull();
      expect(validateKeyResult('X minor')).toBeNull();
    });

    it('should return null for invalid modes', () => {
      expect(validateKeyResult('C dorian')).toBeNull();
      expect(validateKeyResult('G lydian')).toBeNull();
    });

    it('should return null for malformed input', () => {
      expect(validateKeyResult('C')).toBeNull();
      expect(validateKeyResult('major')).toBeNull();
      expect(validateKeyResult('Cmajor')).toBeNull();
      expect(validateKeyResult('')).toBeNull();
    });

    it('should return null for null/undefined', () => {
      expect(validateKeyResult(null)).toBeNull();
      expect(validateKeyResult(undefined as unknown as string)).toBeNull();
    });
  });

  // ==========================================================================
  // validateProgressionResult Tests
  // ==========================================================================

  describe('validateProgressionResult', () => {
    it('should accept valid pop progressions', () => {
      expect(validateProgressionResult('I-V-vi-IV')).toEqual(['I', 'V', 'vi', 'IV']);
      expect(validateProgressionResult('I-vi-IV-V')).toEqual(['I', 'vi', 'IV', 'V']);
    });

    it('should accept valid jazz progressions with 7ths', () => {
      expect(validateProgressionResult('IIm7-V7-IMaj7-IMaj7', 'major')).toEqual(['IIm7', 'V7', 'IMaj7', 'IMaj7']);
      // IIm7b5 / Im7 live in the MINOR quality table — validate in minor mode.
      expect(validateProgressionResult('IIm7b5-V7-Im7-Im7', 'minor')).toEqual(['IIm7b5', 'V7', 'Im7', 'Im7']);
    });

    it('should accept valid blues progressions', () => {
      expect(validateProgressionResult('I7-I7-I7-I7')).toEqual(['I7', 'I7', 'I7', 'I7']);
      expect(validateProgressionResult('IV7-IV7-I7-I7')).toEqual(['IV7', 'IV7', 'I7', 'I7']);
    });

    it('should accept valid minor progressions', () => {
      expect(validateProgressionResult('i-VII-VI-VII')).toEqual(['i', 'VII', 'VI', 'VII']);
      expect(validateProgressionResult('i-iv-VII-III')).toEqual(['i', 'iv', 'VII', 'III']);
    });

    it('should strip parenthetical annotations', () => {
      expect(validateProgressionResult('I-V-vi-IV (pop major)')).toEqual(['I', 'V', 'vi', 'IV']);
    });

    it('should handle whitespace', () => {
      expect(validateProgressionResult('  I-V-vi-IV  ')).toEqual(['I', 'V', 'vi', 'IV']);
    });

    it('should return null for invalid Roman numerals', () => {
      expect(validateProgressionResult('X-Y-Z')).toBeNull();
      expect(validateProgressionResult('1-2-3-4')).toBeNull();
    });

    it('accepts any in-key progression (no longer gated to a fixed catalog)', () => {
      // Previously rejected for not being a curated 4-chord template; now the LLM
      // composes freely and we validate per-token, so this returns as-is.
      expect(validateProgressionResult('I-II-III-IV')).toEqual(['I', 'II', 'III', 'IV']);
    });

    it('repairs out-of-vocab tokens to the tonic instead of rejecting the whole line', () => {
      // One bad token (ZZ) must not nuke an otherwise good progression.
      expect(validateProgressionResult('i-iv-ZZ-V', 'minor')).toEqual(['i', 'iv', 'i', 'V']);
      // ...but when NOTHING is usable, fall back (null → caller picks a random one).
      expect(validateProgressionResult('ZZ-QQ', 'minor')).toBeNull();
    });

    it('repairs progression length to the target bar count', () => {
      // Too short → padded by repeating from the start (deterministic, in-key).
      expect(validateProgressionResult('i-iv', 'minor', 8)).toEqual([
        'i', 'iv', 'i', 'iv', 'i', 'iv', 'i', 'iv',
      ]);
      // Too long → trimmed.
      expect(validateProgressionResult('i-iv-V-VI-iv-V', 'minor', 4)).toEqual(['i', 'iv', 'V', 'VI']);
      // Exact length → untouched.
      expect(validateProgressionResult('i-iv-V-i', 'minor', 4)).toEqual(['i', 'iv', 'V', 'i']);
    });

    it('should return null for null/undefined/empty', () => {
      expect(validateProgressionResult(null)).toBeNull();
      expect(validateProgressionResult('')).toBeNull();
      expect(validateProgressionResult(undefined as unknown as string)).toBeNull();
    });
  });

  // ==========================================================================
  // getAllowedRomanVocabulary Tests
  // ==========================================================================

  describe('getAllowedRomanVocabulary', () => {
    it('returns conventionally-cased diatonic degrees for major', () => {
      const vocab = getAllowedRomanVocabulary('major');
      // Diatonic triads, conventional case: I ii iii IV V vi vii
      expect(vocab).toEqual(expect.arrayContaining(['I', 'ii', 'iii', 'IV', 'V', 'vi', 'vii']));
      // Dominant 7th + a borrowed colour chord are offered for tension/colour
      expect(vocab).toEqual(expect.arrayContaining(['V7', 'bVII']));
    });

    it('returns conventionally-cased diatonic degrees for minor', () => {
      const vocab = getAllowedRomanVocabulary('minor');
      // Natural-minor triads: i III iv v VI VII
      expect(vocab).toEqual(expect.arrayContaining(['i', 'III', 'iv', 'v', 'VI', 'VII']));
      // Dominant 7th (harmonic-minor turnaround) is available for tension
      expect(vocab).toContain('V7');
    });

    it('de-duplicates case variants (no token repeats case-insensitively)', () => {
      for (const mode of ['major', 'minor'] as const) {
        const lower = getAllowedRomanVocabulary(mode).map((t) => t.toLowerCase());
        expect(new Set(lower).size).toBe(lower.length);
      }
    });

    it('only advertises tokens the validator accepts in that mode', () => {
      // Guarantees the prompt vocab, the validator, and romanToChord cannot drift.
      for (const mode of ['major', 'minor'] as const) {
        for (const token of getAllowedRomanVocabulary(mode)) {
          expect(validateProgressionResult(token, mode, 1)).toEqual([token]);
        }
      }
    });
  });

  // ==========================================================================
  // validateBPMResult Tests
  // ==========================================================================

  describe('validateBPMResult', () => {
    it('should parse valid BPM numbers', () => {
      expect(validateBPMResult('72')).toBe(72);
      expect(validateBPMResult('120')).toBe(120);
      expect(validateBPMResult('90')).toBe(90);
    });

    it('should handle whitespace', () => {
      expect(validateBPMResult('  120  ')).toBe(120);
    });

    it('should clamp to minimum 60', () => {
      expect(validateBPMResult('30')).toBe(60);
      expect(validateBPMResult('0')).toBe(60);
      expect(validateBPMResult('59')).toBe(60);
    });

    it('should clamp to maximum 180', () => {
      expect(validateBPMResult('200')).toBe(180);
      expect(validateBPMResult('181')).toBe(180);
      expect(validateBPMResult('999')).toBe(180);
    });

    it('should return null for non-numeric strings', () => {
      expect(validateBPMResult('slow')).toBeNull();
      expect(validateBPMResult('fast')).toBeNull();
      expect(validateBPMResult('abc')).toBeNull();
    });

    it('should return null for null/undefined/empty', () => {
      expect(validateBPMResult(null)).toBeNull();
      expect(validateBPMResult('')).toBeNull();
      expect(validateBPMResult(undefined as unknown as string)).toBeNull();
    });
  });

  // ==========================================================================
  // validateGenreResult Tests
  // ==========================================================================

  describe('validateGenreResult', () => {
    it('should return valid genres unchanged', () => {
      expect(validateGenreResult('blues')).toBe('blues');
      expect(validateGenreResult('hip hop')).toBe('hip hop');
      expect(validateGenreResult('UK drum and bass')).toBe('UK drum and bass');
    });

    it('should preserve original case', () => {
      expect(validateGenreResult('HipHop')).toBe('HipHop');
      expect(validateGenreResult('TRAP')).toBe('TRAP');
      expect(validateGenreResult('LoFi')).toBe('LoFi');
    });

    it('should trim whitespace', () => {
      expect(validateGenreResult('  blues  ')).toBe('blues');
    });

    it('should truncate to 125 characters', () => {
      const longGenre = 'a'.repeat(150);
      expect(validateGenreResult(longGenre)?.length).toBe(125);
    });

    it('should return null for "null" string', () => {
      expect(validateGenreResult('null')).toBeNull();
      expect(validateGenreResult('NULL')).toBeNull();
    });

    it('should return null for "none" string', () => {
      expect(validateGenreResult('none')).toBeNull();
      expect(validateGenreResult('NONE')).toBeNull();
    });

    it('should return null for empty strings', () => {
      expect(validateGenreResult('')).toBeNull();
      expect(validateGenreResult('   ')).toBeNull();
    });

    it('should return null for null/undefined', () => {
      expect(validateGenreResult(null)).toBeNull();
      expect(validateGenreResult(undefined as unknown as string)).toBeNull();
    });
  });

  // ==========================================================================
  // validateBarsResult Tests
  // ==========================================================================

  describe('validateBarsResult', () => {
    it('should accept allowed bar counts', () => {
      expect(validateBarsResult(2)).toBe(2);
      expect(validateBarsResult(4)).toBe(4);
      expect(validateBarsResult(8)).toBe(8);
      expect(validateBarsResult(16)).toBe(16);
    });

    it('should return null for out-of-set values', () => {
      // Values outside Migration 061's allowed set must not leak through.
      expect(validateBarsResult(0)).toBeNull();
      expect(validateBarsResult(1)).toBeNull();
      expect(validateBarsResult(3)).toBeNull();
      expect(validateBarsResult(5)).toBeNull();
      expect(validateBarsResult(12)).toBeNull();
      expect(validateBarsResult(32)).toBeNull();
      expect(validateBarsResult(-4)).toBeNull();
    });

    it('should return null when LLM omits bars', () => {
      expect(validateBarsResult(undefined)).toBeNull();
      expect(validateBarsResult(null)).toBeNull();
    });
  });

  // ==========================================================================
  // Random Fallback Generator Tests
  // ==========================================================================

  describe('getRandomKey', () => {
    it('should return a valid key from VALID_KEYS', () => {
      for (let i = 0; i < 20; i++) {
        const key = getRandomKey();
        expect(key).toHaveProperty('tonic');
        expect(key).toHaveProperty('mode');
        expect(['major', 'minor']).toContain(key.mode);

        // Verify it's in the valid keys list
        const found = VALID_KEYS.some(
          k => k.tonic === key.tonic && k.mode === key.mode
        );
        expect(found).toBe(true);
      }
    });

    it('should produce variation over multiple calls', () => {
      const keys = new Set<string>();
      for (let i = 0; i < 50; i++) {
        const key = getRandomKey();
        keys.add(`${key.tonic} ${key.mode}`);
      }
      // With 21 valid keys and 50 tries, we should get multiple different keys
      expect(keys.size).toBeGreaterThan(1);
    });
  });

  describe('getRandomProgression', () => {
    it('should return a valid major progression', () => {
      for (let i = 0; i < 10; i++) {
        const progression = getRandomProgression('major');
        expect(progression.length).toBeGreaterThan(0);

        // Each part should be a valid Roman numeral (including extended numerals for all styles)
        for (const part of progression) {
          expect(part).toMatch(/^(#IV|#iv|bVII|bVI|bIII|bII|bvii|bvi|biii|bii|VII|VI|V|IV|III|II|I|vii|vi|v|iv|iii|ii|i)(Maj7|m7b5|m7|m9|7|9|dim|aug)?$/i);
        }
      }
    });

    it('should return a valid minor progression', () => {
      for (let i = 0; i < 10; i++) {
        const progression = getRandomProgression('minor');
        expect(progression.length).toBeGreaterThan(0);

        // Each part should be a valid Roman numeral (including extended numerals for all styles)
        for (const part of progression) {
          expect(part).toMatch(/^(#IV|#iv|bVII|bVI|bIII|bII|bvii|bvi|biii|bii|VII|VI|V|IV|III|II|I|vii|vi|v|iv|iii|ii|i)(Maj7|m7b5|m7|m9|7|9|dim|aug)?$/i);
        }
      }
    });
  });

  describe('getRandomBPM', () => {
    it('should return a BPM in the 80-130 range', () => {
      for (let i = 0; i < 20; i++) {
        const bpm = getRandomBPM();
        expect(bpm).toBeGreaterThanOrEqual(80);
        expect(bpm).toBeLessThanOrEqual(130);
      }
    });

    it('should return an integer', () => {
      for (let i = 0; i < 10; i++) {
        const bpm = getRandomBPM();
        expect(Number.isInteger(bpm)).toBe(true);
      }
    });
  });

  // ==========================================================================
  // Zod Schema Tests
  // ==========================================================================

  describe('MusicalParametersSchema', () => {
    it('should validate a correct response', () => {
      const validResponse = {
        reasoning: 'Blues genre suggests major key with blues progressions',
        genre: 'blues',
        key: 'G major',
        progression: 'I7-I7-I7-I7',
        bpm: 72,
      };

      const result = MusicalParametersSchema.safeParse(validResponse);
      expect(result.success).toBe(true);
    });

    it('should allow empty string genre (treated as null)', () => {
      // Gemini doesn't support nullable types, so we use empty string
      // which is then converted to null in validateGenreResult
      const responseWithEmptyGenre = {
        reasoning: 'No clear genre in description',
        genre: '',
        key: 'A minor',
        progression: 'i-iv-i-iv',
        bpm: 100,
      };

      const result = MusicalParametersSchema.safeParse(responseWithEmptyGenre);
      expect(result.success).toBe(true);
    });

    it('should reject invalid key', () => {
      const invalidResponse = {
        reasoning: 'Test',
        genre: 'pop',
        key: 'H major', // Invalid
        progression: 'I-V-vi-IV',
        bpm: 120,
      };

      const result = MusicalParametersSchema.safeParse(invalidResponse);
      expect(result.success).toBe(false);
    });

    it('accepts any non-empty progression string (per-token validation happens downstream)', () => {
      // The schema no longer enforces a catalog enum — the LLM composes freely
      // and validateProgressionResult does per-token, in-key validation/repair.
      const composed = {
        reasoning: 'Test',
        genre: 'pop',
        key: 'C major',
        progression: 'I-vi-ii-V-I-IV-V-I', // 8-bar composition, not a catalog template
        bpm: 120,
      };
      expect(MusicalParametersSchema.safeParse(composed).success).toBe(true);
    });

    it('should reject an empty progression string', () => {
      const invalidResponse = {
        reasoning: 'Test',
        genre: 'pop',
        key: 'C major',
        progression: '', // empty — min(1) rejects
        bpm: 120,
      };
      expect(MusicalParametersSchema.safeParse(invalidResponse).success).toBe(false);
    });

    it('should reject BPM out of range', () => {
      const invalidResponse = {
        reasoning: 'Test',
        genre: 'pop',
        key: 'C major',
        progression: 'I-V-vi-IV',
        bpm: 200, // Invalid (max 180)
      };

      const result = MusicalParametersSchema.safeParse(invalidResponse);
      expect(result.success).toBe(false);
    });

    it('should accept response without bars (LLM may omit when prompt is silent)', () => {
      const response = {
        reasoning: 'Test',
        genre: 'pop',
        key: 'C major',
        progression: 'I-V-vi-IV',
        bpm: 120,
        // bars omitted
      };

      const result = MusicalParametersSchema.safeParse(response);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.bars).toBeUndefined();
      }
    });

    it('should accept response with explicit bars', () => {
      const response = {
        reasoning: 'Test',
        genre: 'pop',
        key: 'C major',
        progression: 'I-V-vi-IV',
        bpm: 120,
        bars: 8,
      };

      const result = MusicalParametersSchema.safeParse(response);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.bars).toBe(8);
      }
    });

    it('should accept any int for bars; downstream validator narrows to {2,4,8,16}', () => {
      // Schema is permissive so a hallucinated value (e.g. 12) doesn't reject
      // the entire extraction. validateBarsResult coerces to null downstream.
      const response = {
        reasoning: 'Test',
        genre: 'pop',
        key: 'C major',
        progression: 'I-V-vi-IV',
        bpm: 120,
        bars: 12, // out-of-set; schema accepts, validator nulls it
      };

      const result = MusicalParametersSchema.safeParse(response);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(validateBarsResult(result.data.bars)).toBeNull();
      }
    });
  });

  // ==========================================================================
  // extractFromDescription Integration Tests (with Mocked LLM)
  // ==========================================================================

  describe('extractFromDescription', () => {
    /**
     * Helper to create a mock Gemini response
     */
    function createMockResponse(content: string): ChatCompletionResponse {
      return {
        id: 'test-id',
        object: 'chat.completion',
        created: Date.now(),
        model: 'gemini-3.1-pro-preview',
        choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop', index: 0 }],
        usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
        usage_info: {
          tier: 'free',
          tier_display_name: 'Free',
          daily_used: 100,
          daily_limit: 1000,
          daily_remaining: 900,
          monthly_used: 1000,
          monthly_limit: 10000,
          monthly_remaining: 9000,
          daily_requests: 1,
          monthly_requests: 10,
        },
      };
    }

    it('should handle successful extraction with all fields', async () => {
      const mockJson = JSON.stringify({
        reasoning: 'Slow blues suggests minor key with laid-back tempo',
        genre: 'blues',
        key: 'G major',
        progression: 'I7-I7-I7-I7',
        bpm: 72,
      });

      mockGeminiChatCompletion.mockResolvedValueOnce(createMockResponse(mockJson));

      const result = await extractFromDescription('slow blues', 4);

      expect(result.key).toEqual({ tonic: 'G', mode: 'major' });
      expect(result.progression).toEqual(['I7', 'I7', 'I7', 'I7']);
      expect(result.bpm).toBe(72);
      expect(result.genre).toBe('blues');

      expect(result.fallbacks.key).toBe(false);
      expect(result.fallbacks.progression).toBe(false);
      expect(result.fallbacks.bpm).toBe(false);

      expect(result.extracted.key).toBe('G major');
      expect(result.extracted.progression).toBe('I7-I7-I7-I7');
      expect(result.extracted.bpm).toBe('72');
      expect(result.extracted.genre).toBe('blues');
      expect(result.extracted.reasoning).toBe('Slow blues suggests minor key with laid-back tempo');
      expect(result.extracted.rawJson).toBe(mockJson);
    });

    it('should verify semantic coherence (sad description -> minor key)', async () => {
      const mockJson = JSON.stringify({
        reasoning: 'Sad emotional ballad indicates minor key with slow tempo',
        genre: 'ballad',
        key: 'A minor',
        progression: 'i-VI-III-VII',
        bpm: 70,
      });

      mockGeminiChatCompletion.mockResolvedValueOnce(createMockResponse(mockJson));

      const result = await extractFromDescription('sad emotional ballad at 70bpm', 4);

      expect(result.key.mode).toBe('minor');
      expect(result.bpm).toBe(70);
      expect(result.fallbacks.key).toBe(false);
      expect(result.fallbacks.bpm).toBe(false);
    });

    it('should verify semantic coherence (EDM description -> high BPM)', async () => {
      const mockJson = JSON.stringify({
        reasoning: 'Fast energetic EDM suggests high BPM with electronic progression',
        genre: 'EDM',
        key: 'A minor',
        progression: 'i-VII-i-VII',
        bpm: 150,
      });

      mockGeminiChatCompletion.mockResolvedValueOnce(createMockResponse(mockJson));

      const result = await extractFromDescription('fast energetic EDM banger', 4);

      expect(result.bpm).toBeGreaterThanOrEqual(140);
      expect(result.genre).toBe('EDM');
    });

    it('should capture reasoning field for debugging', async () => {
      const mockJson = JSON.stringify({
        reasoning: 'Jazz fusion typically uses 7th chord progressions in flat keys',
        genre: 'jazz fusion',
        key: 'Bb major',
        progression: 'IIm7-V7-IMaj7-IMaj7',
        bpm: 110,
      });

      mockGeminiChatCompletion.mockResolvedValueOnce(createMockResponse(mockJson));

      const result = await extractFromDescription('smooth jazz fusion', 4);

      expect(result.extracted.reasoning).toBe('Jazz fusion typically uses 7th chord progressions in flat keys');
    });

    it('should use fallbacks for invalid JSON response', async () => {
      mockGeminiChatCompletion.mockResolvedValueOnce(
        createMockResponse('This is not valid JSON')
      );

      const result = await extractFromDescription('test', 4);

      expect(result.fallbacks.key).toBe(true);
      expect(result.fallbacks.progression).toBe(true);
      expect(result.fallbacks.bpm).toBe(true);

      // Should still have valid values (from fallbacks)
      expect(result.key).toHaveProperty('tonic');
      expect(result.key).toHaveProperty('mode');
      expect(result.progression.length).toBeGreaterThan(0);
      expect(result.bpm).toBeGreaterThanOrEqual(80);
      expect(result.bpm).toBeLessThanOrEqual(130);
    });

    it('should use fallbacks for Zod validation failure', async () => {
      const mockJson = JSON.stringify({
        reasoning: 'Test',
        genre: 'pop',
        key: 'H major', // Invalid key
        progression: 'I-V-vi-IV',
        bpm: 120,
      });

      mockGeminiChatCompletion.mockResolvedValueOnce(createMockResponse(mockJson));

      const result = await extractFromDescription('test', 4);

      // All fallbacks should be triggered because Zod validation fails the whole object
      expect(result.fallbacks.key).toBe(true);
      expect(result.fallbacks.progression).toBe(true);
      expect(result.fallbacks.bpm).toBe(true);
    });

    it('should use fallbacks on network error', async () => {
      mockGeminiChatCompletion.mockRejectedValueOnce(new Error('Network timeout'));

      const result = await extractFromDescription('test', 4);

      expect(result.fallbacks.key).toBe(true);
      expect(result.fallbacks.progression).toBe(true);
      expect(result.fallbacks.bpm).toBe(true);

      // Should still have valid values (from fallbacks)
      expect(result.key).toHaveProperty('tonic');
      expect(result.progression.length).toBeGreaterThan(0);
    });

    // The words are none that Studio ever wrote: only the code counts.
    it.each(['SIGNED_OUT', 'DAILY_LIMIT', 'MONTHLY_LIMIT', 'LIMIT'] as const)('hands on a refusal of the AI service instead of made-up chords (%s)', async (code) => {
      const refusal = new AiServiceError(code, 'Not today.');
      mockGeminiChatCompletion.mockRejectedValueOnce(refusal);
      await expect(extractFromDescription('smooth jazz', 4)).rejects.toBe(refusal);
    });

    it('another failure is no refusal, whatever its words are', async () => {
      mockGeminiChatCompletion.mockRejectedValueOnce(new Error('please log in, the daily quota timed out'));
      expect((await extractFromDescription('smooth jazz', 4)).fallbacks.key).toBe(true);
    });

    it('should use fallbacks for empty response', async () => {
      mockGeminiChatCompletion.mockResolvedValueOnce(createMockResponse(''));

      const result = await extractFromDescription('test', 4);

      expect(result.fallbacks.key).toBe(true);
      expect(result.fallbacks.progression).toBe(true);
      expect(result.fallbacks.bpm).toBe(true);
    });

    it('should accept empty genre without fallback', async () => {
      // Gemini returns empty string for unclear genre (not null)
      const mockJson = JSON.stringify({
        reasoning: 'Description too vague to determine genre',
        genre: '',
        key: 'D major',
        progression: 'I-IV-I-V',
        bpm: 110,
      });

      mockGeminiChatCompletion.mockResolvedValueOnce(createMockResponse(mockJson));

      const result = await extractFromDescription('test', 4);

      // validateGenreResult converts empty string to null
      expect(result.genre).toBeNull();
      // extracted.genre stores the raw LLM value (empty string)
      expect(result.extracted.genre).toBe('');
    });

    it('should store raw JSON response for audit trail', async () => {
      const mockJson = JSON.stringify({
        reasoning: 'Test reasoning',
        genre: 'rock',
        key: 'E minor',
        progression: 'i-VII-VI-VII',
        bpm: 120,
      });

      mockGeminiChatCompletion.mockResolvedValueOnce(createMockResponse(mockJson));

      const result = await extractFromDescription('test', 4);

      expect(result.extracted.rawJson).toBe(mockJson);
    });

    it('should call Gemini with correct parameters', async () => {
      const mockJson = JSON.stringify({
        reasoning: 'Test',
        genre: 'pop',
        key: 'C major',
        progression: 'I-V-vi-IV',
        bpm: 120,
      });

      mockGeminiChatCompletion.mockResolvedValueOnce(createMockResponse(mockJson));

      await extractFromDescription('upbeat pop song', 4);

      expect(mockGeminiChatCompletion).toHaveBeenCalledTimes(1);

      const callArgs = mockGeminiChatCompletion.mock.calls[0][0];
      expect(callArgs.model).toBe('gemini-3.1-pro-preview');
      expect(callArgs.temperature).toBe(1.0);
      // Gemini 3 uses internal thinking which consumes tokens - need higher limit
      expect(callArgs.max_tokens).toBe(8192);
      // Note: response_format is not used because Gemini returns empty content with it
      expect(callArgs.response_format).toBeUndefined();
      expect(callArgs.messages).toHaveLength(2);
      expect(callArgs.messages[0].role).toBe('system');
      expect(callArgs.messages[1].role).toBe('user');
      expect(callArgs.messages[1].content).toContain('upbeat pop song');
    });

    it('should leave bars null when LLM omits the field (silent prompt)', async () => {
      const mockJson = JSON.stringify({
        reasoning: 'No length mentioned',
        genre: 'pop',
        key: 'C major',
        progression: 'I-V-vi-IV',
        bpm: 120,
        // bars omitted — typical for prompts that don't mention length
      });

      mockGeminiChatCompletion.mockResolvedValueOnce(createMockResponse(mockJson));

      const result = await extractFromDescription('upbeat pop song', 4);

      expect(result.bars).toBeNull();
      expect(result.extracted.bars).toBeNull();
    });

    it('should propagate explicit bars from LLM (e.g., "8-bar progression")', async () => {
      const mockJson = JSON.stringify({
        reasoning: 'User asked for 8-bar long-form',
        genre: 'ambient',
        key: 'A minor',
        progression: 'i-VI-III-VII',
        bpm: 80,
        bars: 8,
      });

      mockGeminiChatCompletion.mockResolvedValueOnce(createMockResponse(mockJson));

      const result = await extractFromDescription('8-bar slow ambient build', 4);

      expect(result.bars).toBe(8);
      expect(result.extracted.bars).toBe(8);
    });

    it('should null out bars when LLM returns an out-of-set value', async () => {
      // Defense in depth: even if Gemini returns 12 (e.g., due to a model bug),
      // validateBarsResult coerces to null so callers fall back to their default.
      const mockJson = JSON.stringify({
        reasoning: 'Test',
        genre: 'pop',
        key: 'C major',
        progression: 'I-V-vi-IV',
        bpm: 120,
        bars: 12,
      });

      mockGeminiChatCompletion.mockResolvedValueOnce(createMockResponse(mockJson));

      const result = await extractFromDescription('test', 4);

      expect(result.bars).toBeNull();
      // Audit trail still records what the LLM returned, for debugging
      expect(result.extracted.bars).toBe(12);
    });

    it('composes a full N-length progression with no tiling (16 distinct bars)', async () => {
      const prog16 = 'i-iv-VI-III-iv-v-VI-VII-i-iv-VI-III-iv-v-V-i';
      const mockJson = JSON.stringify({
        reasoning: 'A developing 16-bar minor phrase that lands on V before looping',
        genre: 'dnb',
        key: 'F minor',
        progression: prog16,
        bpm: 160,
      });
      mockGeminiChatCompletion.mockResolvedValueOnce(createMockResponse(mockJson));

      const result = await extractFromDescription('slow dark dnb, tension before the loop', 16);

      // The composed 16-chord line is preserved verbatim (NOT a tiled 4-bar loop).
      expect(result.progression).toHaveLength(16);
      expect(result.progression).toEqual(prog16.split('-'));
      expect(result.fallbacks.progression).toBe(false);
    });

    it('threads the target bar count into the system prompt sent to the LLM', async () => {
      const mockJson = JSON.stringify({
        reasoning: 'r',
        genre: 'ambient',
        key: 'A minor',
        progression: 'i-iv-VI-VII-i-iv-v-i',
        bpm: 80,
      });
      mockGeminiChatCompletion.mockResolvedValueOnce(createMockResponse(mockJson));

      await extractFromDescription('long evolving pad', 8);

      const call = mockGeminiChatCompletion.mock.calls[0][0];
      const systemMsg = call.messages.find((m) => m.role === 'system');
      // Default (per-beat grammar) prompt counts bar-cells; the legacy
      // SAS_PER_BEAT_CHORDS=0 variant says "EXACTLY 8 chords" (covered in
      // contract-extractor-grammar.test.ts).
      expect(systemMsg!.content).toContain('EXACTLY 8 bar-cells');
      expect(systemMsg!.content).toContain('ALLOWED CHORD VOCABULARY');
    });
  });

  // ==========================================================================
  // buildSystemPrompt — sibling-scene context block
  // ==========================================================================

  describe('buildSystemPrompt', () => {
    it('returns the unchanged baseline prompt when no siblings are provided', () => {
      const baseline = buildSystemPrompt(4);
      const empty = buildSystemPrompt(4, []);
      // Both no-siblings cases must produce the exact same string —
      // existing scenes-less behavior is regression-locked.
      expect(empty).toBe(baseline);
      expect(baseline).not.toContain('PROJECT CONTEXT');
    });

    it('appends a project-context block listing each sibling scene (with chords)', () => {
      const siblings: SiblingSceneContext[] = [
        { name: 'Verse', key: 'A', mode: 'minor', genre: 'trip-hop', chords: 'Am - F - C - G' },
        { name: 'Chorus', key: 'C', mode: 'major', genre: 'trip-hop' },
        { name: 'Bridge', key: 'F', mode: 'major', genre: null },
      ];
      const prompt = buildSystemPrompt(4, siblings);
      expect(prompt).toContain('PROJECT CONTEXT');
      // key + genre + chords all render on the sibling line
      expect(prompt).toContain('"Verse" — A minor (trip-hop) — Am - F - C - G');
      expect(prompt).toContain('"Chorus" — C major (trip-hop)');
      // Genre is omitted (no parens) when null; no chords → no trailing segment
      expect(prompt).toContain('"Bridge" — F major');
      expect(prompt).not.toContain('"Bridge" — F major (');
      expect(prompt).not.toContain('"Bridge" — F major —');
      // Compatible-by-default key guidance, the no-duplicate-chords rule, and
      // the "user's prompt wins" escape hatch are all present.
      expect(prompt).toContain('harmonically compatible');
      expect(prompt).toContain('do NOT reuse a sibling');
      expect(prompt).toContain("user's description always wins");
    });

    it('makes the key COHESIVE by default when siblings exist (no key-roaming directives)', () => {
      const siblings: SiblingSceneContext[] = [
        { name: 'Verse', key: 'A', mode: 'minor', genre: 'house' },
      ];
      const withSiblings = buildSystemPrompt(8, siblings);
      const firstScene = buildSystemPrompt(8);

      // First scene (no siblings) is free to roam across all keys.
      expect(firstScene).toContain('explore the full range of valid keys');
      expect(firstScene).toContain('Surprise the user with creative variety');

      // Part of a song (siblings present): the key-roaming directives must NOT
      // appear — they previously fought the cohesion block at temperature 1.0.
      expect(withSiblings).not.toContain('explore the full range of valid keys');
      expect(withSiblings).not.toContain('Surprise the user with creative variety');
      // Variety is redirected to progression + BPM; key stays compatible.
      expect(withSiblings).toContain('distant or random key');
      expect(withSiblings).toContain('varying the PROGRESSION and BPM');
    });

    it('does not crash when a sibling has only the required fields', () => {
      const siblings: SiblingSceneContext[] = [
        { name: 'Loop', key: 'D', mode: 'minor', genre: null },
      ];
      const prompt = buildSystemPrompt(4, siblings);
      expect(prompt).toContain('"Loop" — D minor');
    });

    it('states the target bar count and demands exactly that many bar-cells', () => {
      const p4 = buildSystemPrompt(4);
      expect(p4).toContain('4 bars');
      expect(p4).toContain('EXACTLY 4 bar-cells');

      const p16 = buildSystemPrompt(16);
      expect(p16).toContain('16 bars');
      expect(p16).toContain('EXACTLY 16 bar-cells');
      expect(p16).not.toContain('EXACTLY 4 bar-cells');
    });

    it('lists the allowed in-key vocabulary and the tension/containment guidance', () => {
      const p = buildSystemPrompt(8);
      expect(p).toContain('ALLOWED CHORD VOCABULARY');
      expect(p).toContain('bVII'); // a representative borrowed colour chord
      expect(p).toContain('BUILD TENSION'); // tension-before-the-loop guidance
      expect(p).toMatch(/do NOT modulate/i); // key-containment instruction
    });
  });

  // ==========================================================================
  // extractFromDescription — sibling-scene wiring
  // ==========================================================================

  describe('extractFromDescription with siblingScenes', () => {
    function createMockResponse(content: string): ChatCompletionResponse {
      return {
        id: 'test-id',
        object: 'chat.completion',
        created: Date.now(),
        model: 'gemini-3.1-pro-preview',
        choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop', index: 0 }],
        usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
        usage_info: {
          tier: 'free',
          tier_display_name: 'Free',
          daily_used: 100,
          daily_limit: 1000,
          daily_remaining: 900,
          monthly_used: 1000,
          monthly_limit: 10000,
          monthly_remaining: 9000,
          daily_requests: 1,
          monthly_requests: 10,
        },
      };
    }

    it('passes the siblings list (with chords) into the system prompt sent to Gemini', async () => {
      const siblings: SiblingSceneContext[] = [
        { name: 'Verse', key: 'A', mode: 'minor', genre: 'trip-hop', chords: 'Am - F - C - G' },
      ];
      const mockJson = JSON.stringify({
        reasoning: 'r',
        genre: 'trip-hop',
        key: 'C major',
        progression: 'I-V-vi-IV',
        bpm: 92,
      });
      mockGeminiChatCompletion.mockResolvedValueOnce(createMockResponse(mockJson));

      await extractFromDescription('uplifting chorus', 4, siblings);

      expect(mockGeminiChatCompletion).toHaveBeenCalledTimes(1);
      const call = mockGeminiChatCompletion.mock.calls[0][0];
      const systemMsg = call.messages.find((m) => m.role === 'system');
      expect(systemMsg).toBeDefined();
      expect(systemMsg!.content).toContain('PROJECT CONTEXT');
      // the sibling line now carries the chord progression
      expect(systemMsg!.content).toContain('"Verse" — A minor (trip-hop) — Am - F - C - G');
      // compatible-by-default key guidance + the no-duplicate-chords rule
      expect(systemMsg!.content).toContain('harmonically compatible');
      expect(systemMsg!.content).toContain('do NOT reuse a sibling');
    });

    it('renders a sibling without chords (no trailing chord segment)', async () => {
      const siblings: SiblingSceneContext[] = [
        { name: 'Intro', key: 'D', mode: 'major', genre: null },
      ];
      const mockJson = JSON.stringify({
        reasoning: 'r',
        genre: 'pop',
        key: 'G major',
        progression: 'I-V-vi-IV',
        bpm: 110,
      });
      mockGeminiChatCompletion.mockResolvedValueOnce(createMockResponse(mockJson));

      await extractFromDescription('a bridge', 4, siblings);

      const call = mockGeminiChatCompletion.mock.calls[0][0];
      const systemMsg = call.messages.find((m) => m.role === 'system');
      expect(systemMsg!.content).toContain('- "Intro" — D major');
      // no genre + no chords → the line ends right after the mode
      expect(systemMsg!.content).not.toContain('"Intro" — D major —');
    });

    it('omits the project-context block when siblings is undefined', async () => {
      const mockJson = JSON.stringify({
        reasoning: 'r',
        genre: 'pop',
        key: 'C major',
        progression: 'I-V-vi-IV',
        bpm: 120,
      });
      mockGeminiChatCompletion.mockResolvedValueOnce(createMockResponse(mockJson));

      await extractFromDescription('upbeat pop song', 4);

      const call = mockGeminiChatCompletion.mock.calls[0][0];
      const systemMsg = call.messages.find((m) => m.role === 'system');
      expect(systemMsg!.content).not.toContain('PROJECT CONTEXT');
    });

    // ------------------------------------------------------------------
    // Reject-&-reprompt: when a long scene gets a short progression, ask
    // once more for the full length instead of silently tiling into a loop.
    // ------------------------------------------------------------------
    describe('reject-&-reprompt for under-delivered bar counts', () => {
      const SHORT = 'I-V-vi-IV'; // 4 tokens
      const FULL16 = 'I-V-vi-IV-ii-V-I-vi-IV-I-V-vi-ii-IV-V-I'; // 16 tokens

      const mkJson = (progression: string): string =>
        JSON.stringify({ reasoning: 'r', genre: 'pop', key: 'C major', progression, bpm: 120 });

      it('re-prompts once and adopts the full-length retry (16-bar scene)', async () => {
        mockGeminiChatCompletion
          .mockResolvedValueOnce(createMockResponse(mkJson(SHORT)))
          .mockResolvedValueOnce(createMockResponse(mkJson(FULL16)));

        const result = await extractFromDescription('epic build', 16);

        expect(mockGeminiChatCompletion).toHaveBeenCalledTimes(2);
        expect(result.progression).toHaveLength(16);
        expect(result.progression).toEqual(FULL16.split('-'));
        expect(result.extracted.progression).toBe(FULL16);
      });

      it('keeps the first answer (tiled) when the retry is also short', async () => {
        mockGeminiChatCompletion
          .mockResolvedValueOnce(createMockResponse(mkJson(SHORT)))
          .mockResolvedValueOnce(createMockResponse(mkJson('I-IV-V-I')));

        const result = await extractFromDescription('epic build', 16);

        expect(mockGeminiChatCompletion).toHaveBeenCalledTimes(2);
        // Last-resort tiling of the first answer still fills the bar count.
        expect(result.progression).toHaveLength(16);
      });

      it('does NOT re-prompt when the first answer already fills the bars', async () => {
        mockGeminiChatCompletion.mockResolvedValueOnce(createMockResponse(mkJson(FULL16)));

        const result = await extractFromDescription('epic build', 16);

        expect(mockGeminiChatCompletion).toHaveBeenCalledTimes(1);
        expect(result.progression).toHaveLength(16);
      });

      it('does NOT re-prompt for short scenes (<= 4 bars)', async () => {
        mockGeminiChatCompletion.mockResolvedValueOnce(createMockResponse(mkJson('I-V')));

        const result = await extractFromDescription('quick idea', 4);

        expect(mockGeminiChatCompletion).toHaveBeenCalledTimes(1);
        expect(result.progression).toHaveLength(4);
      });

      it('does NOT re-prompt when the first call failed (no wasted call)', async () => {
        mockGeminiChatCompletion.mockResolvedValueOnce(createMockResponse('not valid json'));

        const result = await extractFromDescription('epic build', 16);

        expect(mockGeminiChatCompletion).toHaveBeenCalledTimes(1);
        // Fell back to a random progression (resized downstream, not here).
        expect(result.fallbacks.progression).toBe(true);
        expect(result.progression.length).toBeGreaterThan(0);
      });

      // R4: chords must mostly conform to the key, else regenerate.
      it('re-prompts and adopts when the first answer has too many out-of-key chords', async () => {
        // 8 tokens, 3 truly out-of-key (foo/bar/baz) → exceeds the "few borrowed" budget.
        const OUT = JSON.stringify({ reasoning: 'r', genre: 'techno', key: 'C major', progression: 'I-IV-foo-bar-baz-V-vi-V7', bpm: 120 });
        const CLEAN = JSON.stringify({ reasoning: 'r', genre: 'techno', key: 'C major', progression: 'I-IV-V-vi-I-IV-ii-V7', bpm: 120 });
        mockGeminiChatCompletion
          .mockResolvedValueOnce(createMockResponse(OUT))
          .mockResolvedValueOnce(createMockResponse(CLEAN));

        const result = await extractFromDescription('riff techno', 8);

        expect(mockGeminiChatCompletion).toHaveBeenCalledTimes(2);
        expect(result.extracted.progression).toBe('I-IV-V-vi-I-IV-ii-V7');
        expect(result.progression).toEqual(['I', 'IV', 'V', 'vi', 'I', 'IV', 'ii', 'V7']);
      });

      it('does NOT re-prompt when only a couple of borrowed/stray chords appear', async () => {
        // 8 tokens, only 2 out-of-key → within budget, repaired in place, no retry.
        const FEW = JSON.stringify({ reasoning: 'r', genre: 'techno', key: 'C major', progression: 'I-IV-foo-bar-I-IV-V-V7', bpm: 120 });
        mockGeminiChatCompletion.mockResolvedValueOnce(createMockResponse(FEW));

        const result = await extractFromDescription('riff techno', 8);

        expect(mockGeminiChatCompletion).toHaveBeenCalledTimes(1);
        expect(result.progression).toHaveLength(8);
      });
    });
  });

  // ==========================================================================
  // Constants Validation
  // ==========================================================================

  describe('VALID_KEYS constant', () => {
    it('should have all major keys', () => {
      const majorKeys = VALID_KEYS.filter(k => k.mode === 'major');
      expect(majorKeys.length).toBe(12);
    });

    it('has a minor key on each of the twelve notes', () => {
      const minorKeys = VALID_KEYS.filter(k => k.mode === 'minor');
      expect(new Set(minorKeys.map(({ tonic }) => pitchClassOf(tonic))).size).toBe(12);
      expect(minorKeys).toHaveLength(12);
    });
  });

  describe('VALID_PROGRESSIONS constant', () => {
    const EXPECTED_STYLES = [
      // Original
      'pop', 'jazz', 'blues', 'electronic', 'minimal',
      // Classical/Orchestral
      'classical', 'impressionist', 'modal',
      // Ethnic/World
      'flamenco', 'bossanova', 'reggae', 'afrobeat', 'arabic', 'celtic', 'balkan',
      // Electronic sub-genres
      'dnb', 'dubstep', 'synthwave', 'lofi', 'psytrance', 'deephouse', 'industrial', 'proghouse',
      // Western genres
      'funk', 'soul', 'gospel', 'country', 'folk', 'metal', 'punk', 'grunge', 'disco',
    ];

    it('should have progressions for all 30 styles', () => {
      expect(Object.keys(VALID_PROGRESSIONS).sort()).toEqual(EXPECTED_STYLES.sort());
    });

    it('should have both major and minor progressions for each style', () => {
      for (const style of Object.keys(VALID_PROGRESSIONS)) {
        expect(VALID_PROGRESSIONS[style]).toHaveProperty('major');
        expect(VALID_PROGRESSIONS[style]).toHaveProperty('minor');
        expect(VALID_PROGRESSIONS[style].major.length).toBeGreaterThan(0);
        expect(VALID_PROGRESSIONS[style].minor.length).toBeGreaterThan(0);
      }
    });
  });

  // ==========================================================================
  // Minimal Progressions Tests
  // ==========================================================================

  describe('Minimal progressions validation', () => {
    it('should accept single chord progressions', () => {
      expect(validateProgressionResult('i-i-i-i')).toEqual(['i', 'i', 'i', 'i']);
      expect(validateProgressionResult('I-I-I-I')).toEqual(['I', 'I', 'I', 'I']);
    });

    it('should accept two-chord minimal progressions', () => {
      expect(validateProgressionResult('i-iv-i-iv')).toEqual(['i', 'iv', 'i', 'iv']);
      expect(validateProgressionResult('i-VII-i-VII')).toEqual(['i', 'VII', 'i', 'VII']);
      expect(validateProgressionResult('i-VI-i-VI')).toEqual(['i', 'VI', 'i', 'VI']);
    });

    it('should accept bVII progressions in major mode', () => {
      expect(validateProgressionResult('I-bVII-I-bVII')).toEqual(['I', 'bVII', 'I', 'bVII']);
    });

    it('should accept minimal minor progressions with movement', () => {
      expect(validateProgressionResult('i-VII-VI-VII')).toEqual(['i', 'VII', 'VI', 'VII']);
      expect(validateProgressionResult('i-VI-VII-i')).toEqual(['i', 'VI', 'VII', 'i']);
    });

    it('should have minimal progressions in VALID_PROGRESSIONS', () => {
      expect(VALID_PROGRESSIONS.minimal).toBeDefined();
      expect(VALID_PROGRESSIONS.minimal.major).toContain('I-I-I-I');
      expect(VALID_PROGRESSIONS.minimal.major).toContain('I-bVII-I-bVII');
      expect(VALID_PROGRESSIONS.minimal.minor).toContain('i-i-i-i');
      expect(VALID_PROGRESSIONS.minimal.minor).toContain('i-iv-i-iv');
    });
  });

  // ==========================================================================
  // New Roman Numeral Pattern Tests
  // ==========================================================================

  describe('New Roman numeral patterns validation', () => {
    it('should accept bII (Neapolitan) progressions', () => {
      expect(validateProgressionResult('i-bII-V-i')).toEqual(['i', 'bII', 'V', 'i']);
      expect(validateProgressionResult('i-bII-i-bII')).toEqual(['i', 'bII', 'i', 'bII']);
      expect(validateProgressionResult('I-bII-I-bII')).toEqual(['I', 'bII', 'I', 'bII']);
    });

    it('should accept bIII progressions', () => {
      expect(validateProgressionResult('i-bVI-bIII-bVII')).toEqual(['i', 'bVI', 'bIII', 'bVII']);
      expect(validateProgressionResult('IMaj7-bIIIMaj7-bVIMaj7-IMaj7')).toEqual(['IMaj7', 'bIIIMaj7', 'bVIMaj7', 'IMaj7']);
    });

    it('should accept 9th chord progressions', () => {
      expect(validateProgressionResult('I9-IV9-I9-V9')).toEqual(['I9', 'IV9', 'I9', 'V9']);
    });

    it('should accept m9 chord progressions', () => {
      expect(validateProgressionResult('Im9-IVm9-Im9-V7')).toEqual(['Im9', 'IVm9', 'Im9', 'V7']);
      expect(validateProgressionResult('Im9-IVm9-bVIIMaj7-Im9')).toEqual(['Im9', 'IVm9', 'bVIIMaj7', 'Im9']);
    });

    it('should accept lowercase 7th chord progressions (afrobeat, funk)', () => {
      expect(validateProgressionResult('i7-iv7-i7-iv7')).toEqual(['i7', 'iv7', 'i7', 'iv7']);
      expect(validateProgressionResult('i9-IV7-i9-IV7')).toEqual(['i9', 'IV7', 'i9', 'IV7']);
    });

    it('should accept flamenco/Andalusian cadence', () => {
      expect(validateProgressionResult('i-bVII-bVI-V')).toEqual(['i', 'bVII', 'bVI', 'V']);
      expect(validateProgressionResult('V-bVI-bVII-i')).toEqual(['V', 'bVI', 'bVII', 'i']);
    });

    it('should accept bVII7 progressions', () => {
      expect(validateProgressionResult('I7-bVII7-I7-bVII7')).toEqual(['I7', 'bVII7', 'I7', 'bVII7']);
    });

    it('should have flamenco progressions with bII', () => {
      expect(VALID_PROGRESSIONS.flamenco).toBeDefined();
      expect(VALID_PROGRESSIONS.flamenco.minor).toContain('i-bII-V-i');
      expect(VALID_PROGRESSIONS.flamenco.minor).toContain('i-bVII-bVI-V');
    });

    it('should have synthwave progressions with bIII', () => {
      expect(VALID_PROGRESSIONS.synthwave).toBeDefined();
      expect(VALID_PROGRESSIONS.synthwave.minor).toContain('i-bVI-bIII-bVII');
    });

    it('should have lofi progressions with m9', () => {
      expect(VALID_PROGRESSIONS.lofi).toBeDefined();
      expect(VALID_PROGRESSIONS.lofi.minor).toContain('Im9-IVm7-bVIIMaj7-bVIMaj7');
    });

    it('should have funk progressions with 9ths', () => {
      expect(VALID_PROGRESSIONS.funk).toBeDefined();
      expect(VALID_PROGRESSIONS.funk.major).toContain('I9-IV9-I9-V9');
    });

    it('should have impressionist progressions with chromatic mediants', () => {
      expect(VALID_PROGRESSIONS.impressionist).toBeDefined();
      expect(VALID_PROGRESSIONS.impressionist.major).toContain('IMaj7-bIIIMaj7-bVIMaj7-IMaj7');
    });
  });
});

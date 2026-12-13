/**
 * Contract Prompt Service Tests
 *
 * Tests for AI-powered musical parameter extraction from natural language prompts.
 */

import {
  validateBPM,
  validateKey,
  validateStyle,
  validateGenre,
  generateRandomKey,
  parseAndValidateLLMResponse,
  generateContractFromPrompt,
  genreToStyle,
} from '../contract-prompt-service';
import type { ContractStyle } from '../../../shared/types/contract-prompt.types';

// Mock the contract-description-extractor module
jest.mock('../contract-description-extractor', () => ({
  extractFromDescription: jest.fn(),
  getRandomKey: jest.fn(() => ({ tonic: 'C', mode: 'major' as const })),
  getRandomProgression: jest.fn(() => ['I', 'V', 'vi', 'IV']),
}));

import { extractFromDescription } from '../contract-description-extractor';
import type { ExtractionResult } from '../contract-description-extractor';

const mockExtractFromDescription = extractFromDescription as jest.MockedFunction<typeof extractFromDescription>;

describe('ContractPromptService', () => {
  describe('validateBPM', () => {
    it('should return the BPM when within valid range', () => {
      expect(validateBPM(120)).toBe(120);
      expect(validateBPM(60)).toBe(60);
      expect(validateBPM(180)).toBe(180);
    });

    it('should clamp BPM to minimum 60', () => {
      expect(validateBPM(30)).toBe(60);
      expect(validateBPM(0)).toBe(60);
      expect(validateBPM(-10)).toBe(60);
    });

    it('should clamp BPM to maximum 180', () => {
      expect(validateBPM(200)).toBe(180);
      expect(validateBPM(250)).toBe(180);
    });

    it('should round non-integer BPM values', () => {
      expect(validateBPM(120.7)).toBe(121);
      expect(validateBPM(90.3)).toBe(90);
    });

    it('should return default 120 for invalid inputs', () => {
      expect(validateBPM(NaN)).toBe(120);
      expect(validateBPM(undefined)).toBe(120);
      expect(validateBPM(null)).toBe(120);
      expect(validateBPM('fast')).toBe(120);
    });
  });

  describe('validateKey', () => {
    it('should return valid key when tonic and mode are correct', () => {
      const result = validateKey({ tonic: 'C', mode: 'major' });
      expect(result).toEqual({ tonic: 'C', mode: 'major' });
    });

    it('should return valid key for all valid tonics', () => {
      const validTonics = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B', 'Db', 'Eb', 'Gb', 'Ab', 'Bb'];
      for (const tonic of validTonics) {
        const result = validateKey({ tonic, mode: 'major' });
        expect(result).toEqual({ tonic, mode: 'major' });
      }
    });

    it('should return valid key for both major and minor modes', () => {
      expect(validateKey({ tonic: 'A', mode: 'major' })).toEqual({ tonic: 'A', mode: 'major' });
      expect(validateKey({ tonic: 'A', mode: 'minor' })).toEqual({ tonic: 'A', mode: 'minor' });
    });

    it('should return null for null input', () => {
      expect(validateKey(null)).toBeNull();
    });

    it('should return null for undefined input', () => {
      expect(validateKey(undefined)).toBeNull();
    });

    it('should return null for invalid tonic', () => {
      expect(validateKey({ tonic: 'H', mode: 'major' })).toBeNull();
      expect(validateKey({ tonic: 'Cb', mode: 'major' })).toBeNull();
    });

    it('should return null for invalid mode', () => {
      expect(validateKey({ tonic: 'C', mode: 'dorian' })).toBeNull();
      expect(validateKey({ tonic: 'C', mode: 'lydian' })).toBeNull();
    });

    it('should return null for non-object input', () => {
      expect(validateKey('C major')).toBeNull();
      expect(validateKey(123)).toBeNull();
    });
  });

  describe('validateStyle', () => {
    it('should return valid styles unchanged', () => {
      const validStyles: ContractStyle[] = ['pop', 'jazz', 'blues', 'electronic'];
      for (const style of validStyles) {
        expect(validateStyle(style)).toBe(style);
      }
    });

    it('should return pop for invalid styles', () => {
      expect(validateStyle('rock')).toBe('pop');
      expect(validateStyle('noise')).toBe('pop');
      expect(validateStyle('')).toBe('pop');
    });

    it('should return pop for non-string inputs', () => {
      expect(validateStyle(undefined)).toBe('pop');
      expect(validateStyle(null)).toBe('pop');
      expect(validateStyle(123)).toBe('pop');
    });
  });

  describe('generateRandomKey', () => {
    // Note: generateRandomKey uses getRandomKey from contract-description-extractor,
    // which is mocked in this test file. These tests verify the function interface.
    it('should return a valid musical key', () => {
      const key = generateRandomKey();
      expect(key).toHaveProperty('tonic');
      expect(key).toHaveProperty('mode');
      expect(['major', 'minor']).toContain(key.mode);
    });

    it('should return a key with expected structure', () => {
      // With the mock, we know it returns { tonic: 'C', mode: 'major' }
      const key = generateRandomKey();
      expect(key.tonic).toBe('C');
      expect(key.mode).toBe('major');
    });
  });

  describe('validateGenre', () => {
    it('should return null for null input', () => {
      expect(validateGenre(null)).toBeNull();
    });

    it('should return null for undefined input', () => {
      expect(validateGenre(undefined)).toBeNull();
    });

    it('should return null for non-string input', () => {
      expect(validateGenre(123)).toBeNull();
      expect(validateGenre({})).toBeNull();
      expect(validateGenre([])).toBeNull();
    });

    it('should return genre with original case preserved', () => {
      expect(validateGenre('HipHop')).toBe('HipHop');
      expect(validateGenre('TRAP')).toBe('TRAP');
      expect(validateGenre('LoFi')).toBe('LoFi');
      expect(validateGenre('UK Drum and Bass')).toBe('UK Drum and Bass');
    });

    it('should trim whitespace from genre', () => {
      expect(validateGenre('  HipHop  ')).toBe('HipHop');
      expect(validateGenre('\ttrap\n')).toBe('trap');
    });

    it('should truncate genre to 125 characters', () => {
      const longGenre = 'a'.repeat(150);
      expect(validateGenre(longGenre)?.length).toBe(125);
    });

    it('should return null for empty strings', () => {
      expect(validateGenre('')).toBeNull();
      expect(validateGenre('   ')).toBeNull();
    });

    it('should return null for "null" string', () => {
      expect(validateGenre('null')).toBeNull();
      expect(validateGenre('NULL')).toBeNull();
    });

    it('should return null for "none" string', () => {
      expect(validateGenre('none')).toBeNull();
      expect(validateGenre('NONE')).toBeNull();
    });
  });

  describe('genreToStyle', () => {
    it('should return direct match for valid ContractStyle strings', () => {
      expect(genreToStyle('jazz')).toBe('jazz');
      expect(genreToStyle('blues')).toBe('blues');
      expect(genreToStyle('reggae')).toBe('reggae');
      expect(genreToStyle('pop')).toBe('pop');
      expect(genreToStyle('electronic')).toBe('electronic');
    });

    it('should map common electronic subgenres to electronic', () => {
      expect(genreToStyle('techno')).toBe('electronic');
      expect(genreToStyle('house')).toBe('electronic');
      expect(genreToStyle('edm')).toBe('electronic');
      expect(genreToStyle('trance')).toBe('electronic');
    });

    it('should handle substring matching', () => {
      expect(genreToStyle('dark techno')).toBe('electronic');
      expect(genreToStyle('acid house')).toBe('electronic');
      expect(genreToStyle('UK drum and bass')).toBe('dnb');
    });

    it('should be case-insensitive', () => {
      expect(genreToStyle('Jazz')).toBe('jazz');
      expect(genreToStyle('TECHNO')).toBe('electronic');
      expect(genreToStyle('Blues')).toBe('blues');
    });

    it('should return null for null/undefined input', () => {
      expect(genreToStyle(null)).toBeNull();
      expect(genreToStyle(undefined)).toBeNull();
    });

    it('should return null for empty string', () => {
      expect(genreToStyle('')).toBeNull();
      expect(genreToStyle('  ')).toBeNull();
    });

    it('should return null for unknown genres', () => {
      expect(genreToStyle('underwater basket weaving')).toBeNull();
      expect(genreToStyle('xyzzy')).toBeNull();
    });

    it('should map drum and bass variants to dnb', () => {
      expect(genreToStyle('drum and bass')).toBe('dnb');
      expect(genreToStyle('drum & bass')).toBe('dnb');
      expect(genreToStyle('jungle')).toBe('dnb');
    });

    it('should map soul/r&b variants to soul', () => {
      expect(genreToStyle('r&b')).toBe('soul');
      expect(genreToStyle('neo soul')).toBe('soul');
    });
  });

  describe('parseAndValidateLLMResponse', () => {
    it('should parse valid JSON response correctly', () => {
      const response = JSON.stringify({
        bpm: 85,
        key: { tonic: 'E', mode: 'minor' },
        style: 'jazz',
        genre: 'bebop'
      });

      const result = parseAndValidateLLMResponse(response);

      expect(result.bpm).toBe(85);
      expect(result.key).toEqual({ tonic: 'E', mode: 'minor' });
      expect(result.style).toBe('jazz');
      expect(result.genre).toBe('bebop');
    });

    it('should handle JSON wrapped in markdown', () => {
      const response = '```json\n{"bpm": 140, "key": {"tonic": "A", "mode": "major"}, "style": "electronic", "genre": "house"}\n```';

      const result = parseAndValidateLLMResponse(response);

      expect(result.bpm).toBe(140);
      expect(result.key).toEqual({ tonic: 'A', mode: 'major' });
      expect(result.style).toBe('electronic');
      expect(result.genre).toBe('house');
    });

    it('should return null genre when not provided', () => {
      const response = JSON.stringify({
        bpm: 120,
        key: { tonic: 'C', mode: 'major' },
        style: 'pop'
      });

      const result = parseAndValidateLLMResponse(response);

      expect(result.genre).toBeNull();
    });

    it('should return null genre when LLM returns null', () => {
      const response = JSON.stringify({
        bpm: 120,
        key: { tonic: 'C', mode: 'major' },
        style: 'pop',
        genre: null
      });

      const result = parseAndValidateLLMResponse(response);

      expect(result.genre).toBeNull();
    });

    it('should preserve genre original case', () => {
      const response = JSON.stringify({
        bpm: 90,
        key: { tonic: 'D', mode: 'minor' },
        style: 'blues',
        genre: 'HipHop'
      });

      const result = parseAndValidateLLMResponse(response);

      expect(result.genre).toBe('HipHop');
    });

    it('should handle "null" string as null genre', () => {
      const response = JSON.stringify({
        bpm: 120,
        key: { tonic: 'C', mode: 'major' },
        style: 'pop',
        genre: 'null'
      });

      const result = parseAndValidateLLMResponse(response);

      expect(result.genre).toBeNull();
    });

    it('should clamp out-of-range BPM', () => {
      const response = JSON.stringify({
        bpm: 220,
        key: { tonic: 'C', mode: 'major' },
        style: 'pop'
      });

      const result = parseAndValidateLLMResponse(response);

      expect(result.bpm).toBe(180); // Clamped to max
    });

    it('should generate random key when key is null', () => {
      const response = JSON.stringify({
        bpm: 120,
        key: null,
        style: 'blues'
      });

      const result = parseAndValidateLLMResponse(response);

      expect(result.bpm).toBe(120);
      expect(result.key).toBeDefined();
      expect(result.key.tonic).toBeDefined();
      expect(result.key.mode).toBeDefined();
      expect(result.style).toBe('blues');
    });

    it('should generate random key when key tonic is invalid', () => {
      const response = JSON.stringify({
        bpm: 120,
        key: { tonic: 'X', mode: 'major' },
        style: 'pop'
      });

      const result = parseAndValidateLLMResponse(response);

      // Key should be randomly generated since 'X' is invalid
      expect(result.key.tonic).not.toBe('X');
    });

    it('should default to pop style when style is invalid', () => {
      const response = JSON.stringify({
        bpm: 120,
        key: { tonic: 'C', mode: 'major' },
        style: 'noise_music'
      });

      const result = parseAndValidateLLMResponse(response);

      expect(result.style).toBe('pop');
    });

    it('should return defaults for invalid JSON', () => {
      const response = 'This is not JSON';

      const result = parseAndValidateLLMResponse(response);

      // Should use defaults
      expect(result.bpm).toBe(120);
      expect(result.key).toBeDefined();
      expect(result.style).toBe('pop');
      expect(result.genre).toBeNull();
    });

    it('should return defaults for empty response', () => {
      const result = parseAndValidateLLMResponse('');

      expect(result.bpm).toBe(120);
      expect(result.key).toBeDefined();
      expect(result.style).toBe('pop');
      expect(result.genre).toBeNull();
    });

    it('should handle partially valid JSON', () => {
      const response = JSON.stringify({
        bpm: 'slow', // Invalid
        key: { tonic: 'D', mode: 'minor' },
        style: 'jazz'
      });

      const result = parseAndValidateLLMResponse(response);

      expect(result.bpm).toBe(120); // Default due to invalid
      expect(result.key).toEqual({ tonic: 'D', mode: 'minor' });
      expect(result.style).toBe('jazz');
    });
  });

  // ==========================================================================
  // generateContractFromPrompt Tests
  // ==========================================================================

  describe('generateContractFromPrompt', () => {
    beforeEach(() => {
      jest.clearAllMocks();
    });

    /**
     * Helper to create a mock ExtractionResult
     */
    function createMockExtractionResult(overrides: Partial<ExtractionResult> = {}): ExtractionResult {
      return {
        key: { tonic: 'G', mode: 'major' },
        progression: ['I', 'V', 'vi', 'IV'],
        bpm: 120,
        genre: 'pop',
        extracted: {
          key: 'G major',
          progression: 'I-V-vi-IV',
          bpm: '120',
          genre: 'pop',
          reasoning: 'Test reasoning',
          rawJson: '{"reasoning":"Test","genre":"pop","key":"G major","progression":"I-V-vi-IV","bpm":120}',
        },
        fallbacks: {
          key: false,
          progression: false,
          bpm: false,
        },
        ...overrides,
      };
    }

    it('should return success with parameters and chords on successful extraction', async () => {
      mockExtractFromDescription.mockResolvedValueOnce(createMockExtractionResult());

      const result = await generateContractFromPrompt('upbeat pop song');

      expect(result.success).toBe(true);
      expect(result.parameters).toBeDefined();
      expect(result.chords).toBeDefined();
      expect(result.chords?.length).toBe(16); // 4 bars x 4 beats
    });

    it('should include extracted field in parameters for audit trail', async () => {
      const mockResult = createMockExtractionResult();
      mockExtractFromDescription.mockResolvedValueOnce(mockResult);

      const result = await generateContractFromPrompt('slow blues');

      expect(result.parameters?.extracted).toBeDefined();
      expect(result.parameters?.extracted?.key).toBe('G major');
      expect(result.parameters?.extracted?.progression).toBe('I-V-vi-IV');
      expect(result.parameters?.extracted?.bpm).toBe('120');
      expect(result.parameters?.extracted?.genre).toBe('pop');
    });

    it('should pass through all extraction fields correctly', async () => {
      const mockResult = createMockExtractionResult({
        key: { tonic: 'A', mode: 'minor' },
        progression: ['i', 'VII', 'VI', 'VII'],
        bpm: 85,
        genre: 'dark ambient',
        extracted: {
          key: 'A minor',
          progression: 'i-VII-VI-VII',
          bpm: '85',
          genre: 'dark ambient',
          reasoning: 'Dark mood suggests minor key',
          rawJson: '{}',
        },
      });
      mockExtractFromDescription.mockResolvedValueOnce(mockResult);

      const result = await generateContractFromPrompt('dark ambient');

      expect(result.parameters?.key).toEqual({ tonic: 'A', mode: 'minor' });
      expect(result.parameters?.bpm).toBe(85);
      expect(result.parameters?.genre).toBe('dark ambient');
      expect(result.parameters?.progression).toEqual(['i', 'VII', 'VI', 'VII']);
      expect(result.parameters?.extracted?.key).toBe('A minor');
      expect(result.parameters?.extracted?.bpm).toBe('85');
    });

    it('should handle null genre in extraction', async () => {
      // When LLM returns empty string, extraction validates to null
      // but extracted.genre stores the raw LLM value (empty string)
      const mockResult = createMockExtractionResult({
        genre: null, // Validated result is null
        extracted: {
          key: 'C major',
          progression: 'I-V-vi-IV',
          bpm: '120',
          genre: '', // Raw LLM value was empty string
          reasoning: 'Genre unclear',
          rawJson: '{}',
        },
      });
      mockExtractFromDescription.mockResolvedValueOnce(mockResult);

      const result = await generateContractFromPrompt('some music');

      expect(result.parameters?.genre).toBeNull();
      expect(result.parameters?.extracted?.genre).toBe('');
      expect(result.genre).toBeNull();
    });

    it('should return fallback result with extracted field on extraction error', async () => {
      mockExtractFromDescription.mockRejectedValueOnce(new Error('API error'));

      const result = await generateContractFromPrompt('test prompt');

      expect(result.success).toBe(false);
      expect(result.usedDefaults).toBe(true);
      expect(result.parameters).toBeDefined();
      expect(result.parameters?.extracted).toBeDefined();
      // Fallback should have null extracted values
      expect(result.parameters?.extracted?.key).toBeNull();
      expect(result.parameters?.extracted?.progression).toBeNull();
      expect(result.parameters?.extracted?.bpm).toBeNull();
      expect(result.parameters?.extracted?.genre).toBeNull();
    });

    it('forwards siblingScenes through to extractFromDescription', async () => {
      mockExtractFromDescription.mockResolvedValueOnce(createMockExtractionResult());

      const siblings = [
        { name: 'Verse', key: 'A', mode: 'minor', genre: 'trip-hop' },
        { name: 'Chorus', key: 'C', mode: 'major', genre: 'trip-hop' },
      ];
      await generateContractFromPrompt('uplifting bridge', 4, siblings);

      expect(mockExtractFromDescription).toHaveBeenCalledTimes(1);
      // Now also threads the resolved target bar count (caller bars=4) to the LLM.
      expect(mockExtractFromDescription).toHaveBeenCalledWith('uplifting bridge', 4, siblings);
    });

    it('passes undefined siblingScenes when none provided (regression)', async () => {
      mockExtractFromDescription.mockResolvedValueOnce(createMockExtractionResult());

      await generateContractFromPrompt('upbeat pop song');

      expect(mockExtractFromDescription).toHaveBeenCalledWith('upbeat pop song', 4, undefined);
    });

    it('should return error for empty prompt', async () => {
      const result = await generateContractFromPrompt('');

      expect(result.success).toBe(false);
      expect(result.error).toBe('Prompt cannot be empty');
    });

    it('should return error for whitespace-only prompt', async () => {
      const result = await generateContractFromPrompt('   ');

      expect(result.success).toBe(false);
      expect(result.error).toBe('Prompt cannot be empty');
    });

    it('should generate correct number of chords (16 for 4 bars)', async () => {
      mockExtractFromDescription.mockResolvedValueOnce(createMockExtractionResult());

      const result = await generateContractFromPrompt('test');

      expect(result.chords).toHaveLength(16);
    });

    it('should generate chords matching the key', async () => {
      const mockResult = createMockExtractionResult({
        key: { tonic: 'G', mode: 'major' },
        progression: ['I', 'V', 'vi', 'IV'],
      });
      mockExtractFromDescription.mockResolvedValueOnce(mockResult);

      const result = await generateContractFromPrompt('test');

      // In G major, I-V-vi-IV should produce G:maj, D:maj, E:min, C:maj
      // Each chord repeated 4 times (4 beats per bar)
      expect(result.chords?.slice(0, 4)).toEqual(['G:maj', 'G:maj', 'G:maj', 'G:maj']);
      expect(result.chords?.slice(4, 8)).toEqual(['D:maj', 'D:maj', 'D:maj', 'D:maj']);
      expect(result.chords?.slice(8, 12)).toEqual(['E:min', 'E:min', 'E:min', 'E:min']);
      expect(result.chords?.slice(12, 16)).toEqual(['C:maj', 'C:maj', 'C:maj', 'C:maj']);
    });

    it('should infer style from progression when genre is null (fallback path)', async () => {
      // Jazz progression with no genre — style should come from inferStyleFromProgression
      const jazzResult = createMockExtractionResult({
        progression: ['IIm7', 'V7', 'IMaj7', 'IMaj7'],
        genre: null,
      });
      mockExtractFromDescription.mockResolvedValueOnce(jazzResult);

      const result = await generateContractFromPrompt('jazz tune');

      expect(result.parameters?.style).toBe('jazz');
    });

    it('should handle extraction with fallback values', async () => {
      const mockResult = createMockExtractionResult({
        fallbacks: {
          key: true,
          progression: true,
          bpm: false,
        },
      });
      mockExtractFromDescription.mockResolvedValueOnce(mockResult);

      const result = await generateContractFromPrompt('test');

      expect(result.success).toBe(true);
      expect(result.parameters).toBeDefined();
      // Should still have valid values even with fallbacks
      expect(result.parameters?.key).toBeDefined();
      expect(result.parameters?.progression).toBeDefined();
    });

    it('should preserve extracted values even when using fallbacks', async () => {
      const mockResult = createMockExtractionResult({
        key: { tonic: 'C', mode: 'major' }, // Random fallback
        extracted: {
          key: 'invalid_key', // Raw invalid value
          progression: null, // Failed to extract
          bpm: '120',
          genre: null,
          reasoning: 'Could not determine key',
          rawJson: '{}',
        },
        fallbacks: {
          key: true,
          progression: true,
          bpm: false,
        },
      });
      mockExtractFromDescription.mockResolvedValueOnce(mockResult);

      const result = await generateContractFromPrompt('test');

      // Extracted values should preserve raw LLM response for debugging
      expect(result.parameters?.extracted?.key).toBe('invalid_key');
      expect(result.parameters?.extracted?.progression).toBeNull();
    });

    // ========================================================================
    // effectiveBars: caller's bars argument vs. extraction.bars
    // ========================================================================

    it('should report effectiveBars equal to caller argument when extraction omits bars', async () => {
      mockExtractFromDescription.mockResolvedValueOnce(
        createMockExtractionResult({ bars: null })
      );

      const result = await generateContractFromPrompt('chill loop', 8);

      expect(result.effectiveBars).toBe(8);
      expect(result.chords?.length).toBe(32); // 8 bars × 4 beats
    });

    it('should override caller bars with extraction.bars when LLM extracts explicit length', async () => {
      mockExtractFromDescription.mockResolvedValueOnce(
        createMockExtractionResult({ bars: 8 })
      );

      // Caller passes bars=4, but the PROMPT says "8-bar" — extraction wins.
      const result = await generateContractFromPrompt('8-bar slow build', 4);

      expect(result.effectiveBars).toBe(8);
      expect(result.chords?.length).toBe(32);
    });

    it('should keep the caller bars when the prompt is silent even if the LLM returns a bar count', async () => {
      // Regression: user selected an 8-bar scene, then prompted "funky beat in
      // d minor" (no bar count). The extractor over-eagerly returned bars=4;
      // honoring it used to reset the scene to 4. The prompt is silent about
      // bars, so the caller's selection (8) must win.
      mockExtractFromDescription.mockResolvedValueOnce(
        createMockExtractionResult({ bars: 4 })
      );

      const result = await generateContractFromPrompt('funky beat in d minor', 8);

      expect(result.effectiveBars).toBe(8);
      expect(result.chords?.length).toBe(32); // 8 bars × 4 beats — chords sized to 8, not 4
    });

    it('should use caller bars when extraction.bars is undefined (older fixtures)', async () => {
      // Extraction without a bars field at all (treated as not extracted).
      const fixture = createMockExtractionResult();
      delete (fixture as { bars?: unknown }).bars;
      mockExtractFromDescription.mockResolvedValueOnce(fixture);

      const result = await generateContractFromPrompt('test', 2);

      expect(result.effectiveBars).toBe(2);
      expect(result.chords?.length).toBe(8); // 2 bars × 4 beats
    });

    it('should normalize an out-of-set caller bars argument to 4', async () => {
      // Defense in depth: caller bypasses validation and passes 12 (out-of-set).
      // The DB constraint would reject this; we coerce early so the chord
      // grid stays consistent with the future scene:setBars call.
      mockExtractFromDescription.mockResolvedValueOnce(
        createMockExtractionResult({ bars: null })
      );

      const result = await generateContractFromPrompt('test', 12);

      expect(result.effectiveBars).toBe(4);
      expect(result.chords?.length).toBe(16);
    });

    it('expands a composed 16-chord progression one-chord-per-bar with NO 4-bar tiling', async () => {
      // A genuine 16-chord line with real movement (lands on V before the loop).
      const prog16 = ['i', 'iv', 'VI', 'III', 'iv', 'v', 'VI', 'VII', 'i', 'iv', 'VI', 'III', 'iv', 'v', 'V', 'i'];
      mockExtractFromDescription.mockResolvedValueOnce(
        createMockExtractionResult({
          key: { tonic: 'F', mode: 'minor' },
          progression: prog16,
          bars: null,
        })
      );

      const result = await generateContractFromPrompt('slow dark dnb, 16 bars', 16);

      expect(result.effectiveBars).toBe(16);
      expect(result.chords).toHaveLength(64); // 16 bars × 4 beats

      // The chord at the start of each bar (every 4th beat) — 16 values.
      const perBar = Array.from({ length: 16 }, (_, bar) => result.chords![bar * 4]);
      // Genuine movement: far more than the 4 distinct chords a tiled loop yields.
      expect(new Set(perBar).size).toBeGreaterThan(4);
      // The second 4-bar block is NOT identical to the first (proves no tiling).
      expect(perBar.slice(4, 8).join('|')).not.toBe(perBar.slice(0, 4).join('|'));
    });

    it('threads an explicit prompt bar count to the extractor and grid', async () => {
      mockExtractFromDescription.mockResolvedValueOnce(createMockExtractionResult({ bars: null }));

      // Caller selected 4, but the prompt explicitly says "16 bars" — prompt wins.
      const result = await generateContractFromPrompt('evolving 16 bars', 4);

      expect(mockExtractFromDescription).toHaveBeenCalledWith('evolving 16 bars', 16, undefined);
      expect(result.effectiveBars).toBe(16);
      expect(result.chords?.length).toBe(64);
    });

    // ========================================================================
    // barsAuthority: 'caller' — stored-prompt REGENERATION (riff-daddy bug)
    //
    // When an existing scene is regenerated, the renderer re-sends the STORED
    // contract_prompt. That text can carry a stale bar count from a previous
    // length ("8 bars in f minor" on a scene later grown to 16). Under the
    // default 'prompt' authority the stale "8" would win and compose only 32
    // beat-chords, leaving bars 9-16 with no chords once length_bars became 16.
    // barsAuthority:'caller' makes the caller's bars argument authoritative and
    // ignores ANY count in the prompt text or LLM extraction.
    // ========================================================================

    it("barsAuthority:'caller' IGNORES a stale bar count in the prompt text (the riff-daddy regression)", async () => {
      mockExtractFromDescription.mockResolvedValueOnce(createMockExtractionResult({ bars: null }));

      // The exact riff-daddy prompt: text says "8 bars", scene is being
      // regenerated at 16. Caller authority must compose 16, not 8.
      const result = await generateContractFromPrompt(
        '8 bars in f minor, 3 f minor chords than a different chord on bar 4, 8, 12, 16',
        16,
        undefined,
        { barsAuthority: 'caller' },
      );

      // The extractor is asked for the caller's 16 — NOT the stale 8.
      expect(mockExtractFromDescription).toHaveBeenCalledWith(
        expect.stringContaining('8 bars'),
        16,
        undefined,
      );
      expect(result.effectiveBars).toBe(16);
      expect(result.chords?.length).toBe(64); // 16 bars × 4 beats — bars 9-16 covered
    });

    it("barsAuthority:'caller' ignores a stale count in the OTHER direction (16 → 4)", async () => {
      mockExtractFromDescription.mockResolvedValueOnce(createMockExtractionResult({ bars: null }));

      // Stored prompt said "16 bars"; scene regenerated down to 4. This is the
      // too-LONG variant of the same bug (69 such scenes existed in the DB).
      const result = await generateContractFromPrompt('lush 16 bars pad', 4, undefined, {
        barsAuthority: 'caller',
      });

      expect(mockExtractFromDescription).toHaveBeenCalledWith('lush 16 bars pad', 4, undefined);
      expect(result.effectiveBars).toBe(4);
      expect(result.chords?.length).toBe(16); // exactly 4 bars — no leftover chords
    });

    it("barsAuthority:'caller' also overrides an LLM-extracted bar count", async () => {
      // Belt-and-suspenders: even if the extractor returns bars=8, caller wins.
      mockExtractFromDescription.mockResolvedValueOnce(createMockExtractionResult({ bars: 8 }));

      const result = await generateContractFromPrompt('8-bar idea', 16, undefined, {
        barsAuthority: 'caller',
      });

      expect(result.effectiveBars).toBe(16);
      expect(result.chords?.length).toBe(64);
    });

    it("barsAuthority:'caller' with a silent prompt keeps the caller's bars (unchanged)", async () => {
      mockExtractFromDescription.mockResolvedValueOnce(createMockExtractionResult({ bars: null }));

      const result = await generateContractFromPrompt('funky beat in d minor', 8, undefined, {
        barsAuthority: 'caller',
      });

      expect(result.effectiveBars).toBe(8);
      expect(result.chords?.length).toBe(32);
    });

    it("default authority (option omitted) still lets an explicit prompt count win — fresh-prompt intent preserved", async () => {
      mockExtractFromDescription.mockResolvedValueOnce(createMockExtractionResult({ bars: null }));

      // Same stale-looking prompt, but NO barsAuthority — this is the fresh
      // "Generate a Contract" box where the typed count is current intent.
      const result = await generateContractFromPrompt('8 bars in f minor', 16);

      expect(result.effectiveBars).toBe(8); // prompt wins by default
      expect(result.chords?.length).toBe(32);
    });

    it("explicit barsAuthority:'prompt' matches the default", async () => {
      mockExtractFromDescription.mockResolvedValueOnce(createMockExtractionResult({ bars: null }));

      const result = await generateContractFromPrompt('8 bars in f minor', 16, undefined, {
        barsAuthority: 'prompt',
      });

      expect(result.effectiveBars).toBe(8);
      expect(result.chords?.length).toBe(32);
    });
  });

  // ==========================================================================
  // Fallback Result Tests (createFallbackResult coverage)
  // ==========================================================================

  describe('createFallbackResult (via generateContractFromPrompt error handling)', () => {
    beforeEach(() => {
      jest.clearAllMocks();
    });

    it('should include extracted field with null values in fallback result', async () => {
      mockExtractFromDescription.mockRejectedValueOnce(new Error('Network error'));

      const result = await generateContractFromPrompt('test');

      expect(result.success).toBe(false);
      expect(result.usedDefaults).toBe(true);
      expect(result.parameters?.extracted).toBeDefined();
      expect(result.parameters?.extracted).toEqual({
        key: null,
        progression: null,
        bpm: null,
        genre: null,
      });
    });

    it('should generate valid fallback values', async () => {
      mockExtractFromDescription.mockRejectedValueOnce(new Error('API timeout'));

      const result = await generateContractFromPrompt('test');

      expect(result.parameters?.bpm).toBe(120); // Default BPM
      expect(result.parameters?.key).toBeDefined();
      expect(result.parameters?.key.tonic).toBeDefined();
      expect(result.parameters?.key.mode).toBeDefined();
      expect(result.parameters?.progression).toBeDefined();
      expect(Array.isArray(result.parameters?.progression)).toBe(true);
    });

    it('should include error message in fallback result', async () => {
      mockExtractFromDescription.mockRejectedValueOnce(new Error('Specific error message'));

      const result = await generateContractFromPrompt('test');

      expect(result.success).toBe(false);
      expect(result.usedDefaults).toBe(true);
      expect(result.error).toContain('Specific error message');
    });

    it('should generate chords even in fallback scenario', async () => {
      mockExtractFromDescription.mockRejectedValueOnce(new Error('Error'));

      const result = await generateContractFromPrompt('test');

      expect(result.chords).toBeDefined();
      expect(result.chords?.length).toBe(16);
    });

    it('should set genre to null in fallback result', async () => {
      mockExtractFromDescription.mockRejectedValueOnce(new Error('Error'));

      const result = await generateContractFromPrompt('test');

      expect(result.genre).toBeNull();
      expect(result.parameters?.genre).toBeNull();
    });
  });

  // ==========================================================================
  // Auth Error Tests — must return failure, not fallback chords
  // ==========================================================================

  describe('auth error handling', () => {
    beforeEach(() => {
      jest.clearAllMocks();
    });

    it('should return failure when no auth token is available', async () => {
      mockExtractFromDescription.mockRejectedValueOnce(
        new Error('No authentication token available. Please log in.')
      );

      const result = await generateContractFromPrompt('techno in Eminor');

      expect(result.success).toBe(false);
      expect(result.error).toContain('Please log in');
      expect(result.parameters).toBeUndefined();
      expect(result.chords).toBeUndefined();
    });

    it('should return failure when auth token has expired', async () => {
      mockExtractFromDescription.mockRejectedValueOnce(
        new Error('Authentication expired. Please log in again.')
      );

      const result = await generateContractFromPrompt('slow blues');

      expect(result.success).toBe(false);
      expect(result.error).toContain('Please log in');
      expect(result.parameters).toBeUndefined();
      expect(result.chords).toBeUndefined();
    });

    it('should still return fallback result for non-auth errors', async () => {
      mockExtractFromDescription.mockRejectedValueOnce(new Error('Rate limit exceeded'));

      const result = await generateContractFromPrompt('test');

      expect(result.success).toBe(false);
      expect(result.usedDefaults).toBe(true);
      expect(result.parameters).toBeDefined();
      expect(result.chords).toBeDefined();
    });
  });
});

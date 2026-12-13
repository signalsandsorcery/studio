/**
 * Contract Prompt Integration Tests
 *
 * Tests the integration between extractFromDescription and generateContractFromPrompt.
 * Verifies that extracted values (BPM, genre, key, chords) are properly returned
 * in the contract result for use by the UI.
 */

import { generateContractFromPrompt } from '../contract-prompt-service';
import { extractFromDescription } from '../contract-description-extractor';

// Mock the contract-description-extractor module
jest.mock('../contract-description-extractor', () => ({
  extractFromDescription: jest.fn(),
  getRandomKey: jest.fn(() => ({ tonic: 'C', mode: 'major' as const })),
  getRandomProgression: jest.fn(() => ['I', 'IV', 'V', 'I']),
}));

const mockExtractFromDescription = extractFromDescription as jest.MockedFunction<typeof extractFromDescription>;

describe('Contract Prompt Integration', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('generateContractFromPrompt', () => {
    describe('BPM extraction', () => {
      it('should return extracted BPM in parameters.bpm', async () => {
        mockExtractFromDescription.mockResolvedValueOnce({
          key: { tonic: 'G', mode: 'major' },
          progression: ['I', 'V', 'vi', 'IV'],
          bpm: 100,
          genre: 'funk',
          extracted: {
            key: 'G major',
            progression: 'I-V-vi-IV',
            bpm: '100',
            genre: 'funk',
            reasoning: null,
            rawJson: null,
          },
          fallbacks: {
            key: false,
            progression: false,
            bpm: false,
          },
        });

        const result = await generateContractFromPrompt('1975 funk');

        expect(result.success).toBe(true);
        expect(result.parameters?.bpm).toBe(100);
      });

      it('should return fallback BPM when extraction fails', async () => {
        mockExtractFromDescription.mockResolvedValueOnce({
          key: { tonic: 'A', mode: 'minor' },
          progression: ['i', 'VII', 'VI', 'VII'],
          bpm: 95, // Random fallback in 80-130 range
          genre: null,
          extracted: {
            key: 'A minor',
            progression: 'i-VII-VI-VII',
            bpm: null, // LLM failed
            genre: null,
            reasoning: null,
            rawJson: null,
          },
          fallbacks: {
            key: false,
            progression: false,
            bpm: true, // Fallback was used
          },
        });

        const result = await generateContractFromPrompt('dark ambient');

        expect(result.success).toBe(true);
        expect(result.parameters?.bpm).toBe(95);
      });

      it('should include raw extracted BPM in parameters.extracted', async () => {
        mockExtractFromDescription.mockResolvedValueOnce({
          key: { tonic: 'E', mode: 'major' },
          progression: ['I7', 'I7', 'I7', 'I7'],
          bpm: 72,
          genre: 'blues',
          extracted: {
            key: 'E major',
            progression: 'I7-I7-I7-I7',
            bpm: '72',
            genre: 'blues',
            reasoning: null,
            rawJson: null,
          },
          fallbacks: {
            key: false,
            progression: false,
            bpm: false,
          },
        });

        const result = await generateContractFromPrompt('slow blues');

        expect(result.parameters?.extracted?.bpm).toBe('72');
      });
    });

    describe('Genre extraction', () => {
      it('should return extracted genre in parameters.genre', async () => {
        mockExtractFromDescription.mockResolvedValueOnce({
          key: { tonic: 'G', mode: 'major' },
          progression: ['I', 'V', 'vi', 'IV'],
          bpm: 100,
          genre: 'funk',
          extracted: {
            key: 'G major',
            progression: 'I-V-vi-IV',
            bpm: '100',
            genre: 'funk',
            reasoning: null,
            rawJson: null,
          },
          fallbacks: {
            key: false,
            progression: false,
            bpm: false,
          },
        });

        const result = await generateContractFromPrompt('1975 funk');

        expect(result.success).toBe(true);
        expect(result.parameters?.genre).toBe('funk');
        expect(result.genre).toBe('funk');
      });

      it('should return null genre when extraction returns none', async () => {
        mockExtractFromDescription.mockResolvedValueOnce({
          key: { tonic: 'C', mode: 'major' },
          progression: ['I', 'V', 'vi', 'IV'],
          bpm: 120,
          genre: null,
          extracted: {
            key: 'C major',
            progression: 'I-V-vi-IV',
            bpm: '120',
            genre: 'none',
            reasoning: null,
            rawJson: null,
          },
          fallbacks: {
            key: false,
            progression: false,
            bpm: false,
          },
        });

        const result = await generateContractFromPrompt('upbeat pop');

        expect(result.success).toBe(true);
        expect(result.parameters?.genre).toBeNull();
        expect(result.genre).toBeNull();
      });

      it('should include raw extracted genre in parameters.extracted', async () => {
        mockExtractFromDescription.mockResolvedValueOnce({
          key: { tonic: 'A', mode: 'minor' },
          progression: ['i', 'i', 'i', 'i'],
          bpm: 145,
          genre: 'techno',
          extracted: {
            key: 'A minor',
            progression: 'i-i-i-i',
            bpm: '145',
            genre: 'techno',
            reasoning: null,
            rawJson: null,
          },
          fallbacks: {
            key: false,
            progression: false,
            bpm: false,
          },
        });

        const result = await generateContractFromPrompt('dark techno');

        expect(result.parameters?.extracted?.genre).toBe('techno');
      });
    });

    describe('Key extraction', () => {
      it('should return extracted key in parameters.key', async () => {
        mockExtractFromDescription.mockResolvedValueOnce({
          key: { tonic: 'Bb', mode: 'major' },
          progression: ['IIm7', 'V7', 'IMaj7', 'IMaj7'],
          bpm: 95,
          genre: 'jazz',
          extracted: {
            key: 'Bb major',
            progression: 'IIm7-V7-IMaj7-IMaj7',
            bpm: '95',
            genre: 'jazz',
            reasoning: null,
            rawJson: null,
          },
          fallbacks: {
            key: false,
            progression: false,
            bpm: false,
          },
        });

        const result = await generateContractFromPrompt('smooth jazz');

        expect(result.success).toBe(true);
        expect(result.parameters?.key).toEqual({ tonic: 'Bb', mode: 'major' });
      });

      it('should include raw extracted key in parameters.extracted', async () => {
        mockExtractFromDescription.mockResolvedValueOnce({
          key: { tonic: 'D', mode: 'minor' },
          progression: ['i', 'iv', 'VII', 'III'],
          bpm: 128,
          genre: 'house',
          extracted: {
            key: 'D minor',
            progression: 'i-iv-VII-III',
            bpm: '128',
            genre: 'house',
            reasoning: null,
            rawJson: null,
          },
          fallbacks: {
            key: false,
            progression: false,
            bpm: false,
          },
        });

        const result = await generateContractFromPrompt('deep house');

        expect(result.parameters?.extracted?.key).toBe('D minor');
      });
    });

    describe('Chord generation', () => {
      it('should generate 16 chords from extracted progression', async () => {
        mockExtractFromDescription.mockResolvedValueOnce({
          key: { tonic: 'C', mode: 'major' },
          progression: ['I', 'V', 'vi', 'IV'],
          bpm: 120,
          genre: 'pop',
          extracted: {
            key: 'C major',
            progression: 'I-V-vi-IV',
            bpm: '120',
            genre: 'pop',
            reasoning: null,
            rawJson: null,
          },
          fallbacks: {
            key: false,
            progression: false,
            bpm: false,
          },
        });

        const result = await generateContractFromPrompt('pop song');

        expect(result.success).toBe(true);
        expect(result.chords).toHaveLength(16);
      });

      it('should generate chords matching the extracted key', async () => {
        mockExtractFromDescription.mockResolvedValueOnce({
          key: { tonic: 'G', mode: 'major' },
          progression: ['I', 'V', 'vi', 'IV'],
          bpm: 110,
          genre: 'pop',
          extracted: {
            key: 'G major',
            progression: 'I-V-vi-IV',
            bpm: '110',
            genre: 'pop',
            reasoning: null,
            rawJson: null,
          },
          fallbacks: {
            key: false,
            progression: false,
            bpm: false,
          },
        });

        const result = await generateContractFromPrompt('acoustic pop');

        expect(result.success).toBe(true);
        // I chord in G major = G:maj, V = D:maj, vi = E:min, IV = C:maj
        // First 4 chords (beat 1-4 of bar 1) should all be I chord
        expect(result.chords?.[0]).toBe('G:maj');
        expect(result.chords?.[1]).toBe('G:maj');
        expect(result.chords?.[2]).toBe('G:maj');
        expect(result.chords?.[3]).toBe('G:maj');
      });

      it('should include progression in parameters', async () => {
        mockExtractFromDescription.mockResolvedValueOnce({
          key: { tonic: 'E', mode: 'minor' },
          progression: ['i', 'VII', 'VI', 'VII'],
          bpm: 100,
          genre: 'rock',
          extracted: {
            key: 'E minor',
            progression: 'i-VII-VI-VII',
            bpm: '100',
            genre: 'rock',
            reasoning: null,
            rawJson: null,
          },
          fallbacks: {
            key: false,
            progression: false,
            bpm: false,
          },
        });

        const result = await generateContractFromPrompt('alternative rock');

        expect(result.parameters?.progression).toEqual(['i', 'VII', 'VI', 'VII']);
      });
    });

    describe('Extraction audit', () => {
      it('should include all raw extracted values in parameters.extracted', async () => {
        mockExtractFromDescription.mockResolvedValueOnce({
          key: { tonic: 'F', mode: 'major' },
          progression: ['I', 'vi', 'IV', 'V'],
          bpm: 88,
          genre: 'soul',
          extracted: {
            key: 'F major',
            progression: 'I-vi-IV-V',
            bpm: '88',
            genre: 'soul',
            reasoning: null,
            rawJson: null,
          },
          fallbacks: {
            key: false,
            progression: false,
            bpm: false,
          },
        });

        const result = await generateContractFromPrompt('classic soul');

        expect(result.parameters?.extracted).toEqual({
          key: 'F major',
          progression: 'I-vi-IV-V',
          bpm: '88',
          genre: 'soul',
          reasoning: null,
          rawJson: null,
        });
      });

      it('should include null values for failed extractions', async () => {
        mockExtractFromDescription.mockResolvedValueOnce({
          key: { tonic: 'C', mode: 'major' },
          progression: ['I', 'IV', 'V', 'I'],
          bpm: 100,
          genre: null,
          extracted: {
            key: null, // LLM returned garbage
            progression: null,
            bpm: 'slow', // Invalid - not a number
            genre: null,
            reasoning: null,
            rawJson: null,
          },
          fallbacks: {
            key: true,
            progression: true,
            bpm: true,
          },
        });

        const result = await generateContractFromPrompt('something');

        expect(result.success).toBe(true);
        expect(result.parameters?.extracted?.key).toBeNull();
        expect(result.parameters?.extracted?.progression).toBeNull();
        expect(result.parameters?.extracted?.bpm).toBe('slow');
        expect(result.parameters?.extracted?.genre).toBeNull();
      });
    });

    describe('Style inference', () => {
      it('should infer jazz style from 7th chord progressions', async () => {
        mockExtractFromDescription.mockResolvedValueOnce({
          key: { tonic: 'F', mode: 'major' },
          progression: ['IIm7', 'V7', 'IMaj7', 'IMaj7'],
          bpm: 90,
          genre: 'jazz',
          extracted: {
            key: 'F major',
            progression: 'IIm7-V7-IMaj7-IMaj7',
            bpm: '90',
            genre: 'jazz',
            reasoning: null,
            rawJson: null,
          },
          fallbacks: {
            key: false,
            progression: false,
            bpm: false,
          },
        });

        const result = await generateContractFromPrompt('cool jazz');

        expect(result.parameters?.style).toBe('jazz');
      });

      it('should infer blues style from dominant 7th progressions', async () => {
        mockExtractFromDescription.mockResolvedValueOnce({
          key: { tonic: 'E', mode: 'major' },
          progression: ['I7', 'I7', 'I7', 'I7'],
          bpm: 75,
          genre: 'blues',
          extracted: {
            key: 'E major',
            progression: 'I7-I7-I7-I7',
            bpm: '75',
            genre: 'blues',
            reasoning: null,
            rawJson: null,
          },
          fallbacks: {
            key: false,
            progression: false,
            bpm: false,
          },
        });

        const result = await generateContractFromPrompt('slow blues');

        // Genre 'blues' takes priority over progression-inferred style
        expect(result.parameters?.style).toBe('blues');
      });

      it('should infer electronic style from simple repetitive progressions', async () => {
        mockExtractFromDescription.mockResolvedValueOnce({
          key: { tonic: 'A', mode: 'minor' },
          progression: ['i', 'i', 'i', 'i'],
          bpm: 140,
          genre: 'techno',
          extracted: {
            key: 'A minor',
            progression: 'i-i-i-i',
            bpm: '140',
            genre: 'techno',
            reasoning: null,
            rawJson: null,
          },
          fallbacks: {
            key: false,
            progression: false,
            bpm: false,
          },
        });

        const result = await generateContractFromPrompt('hard techno');

        // Genre 'techno' maps to 'electronic' via genreToStyle, taking priority over progression inference
        expect(result.parameters?.style).toBe('electronic');
      });

      it('should default to pop style for standard progressions', async () => {
        mockExtractFromDescription.mockResolvedValueOnce({
          key: { tonic: 'G', mode: 'major' },
          progression: ['I', 'V', 'vi', 'IV'],
          bpm: 120,
          genre: 'pop',
          extracted: {
            key: 'G major',
            progression: 'I-V-vi-IV',
            bpm: '120',
            genre: 'pop',
            reasoning: null,
            rawJson: null,
          },
          fallbacks: {
            key: false,
            progression: false,
            bpm: false,
          },
        });

        const result = await generateContractFromPrompt('catchy pop');

        expect(result.parameters?.style).toBe('pop');
      });
    });

    describe('Error handling', () => {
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

      it('should return fallback result when extraction throws', async () => {
        mockExtractFromDescription.mockRejectedValueOnce(new Error('LLM timeout'));

        const result = await generateContractFromPrompt('test prompt');

        // Should return usedDefaults with fallback values
        expect(result.success).toBe(false);
        expect(result.usedDefaults).toBe(true);
        expect(result.parameters).toBeDefined();
        expect(result.chords).toBeDefined();
        expect(result.error).toContain('Used defaults due to');
      });
    });
  });
});

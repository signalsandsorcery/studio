/**
 * LLM Service Tests
 *
 * Tests the main process LLM service that proxies through gateway.
 */

import { describe, it, expect, beforeEach, jest, afterEach } from '@jest/globals';
import { AiServiceError } from '../ai-refusal';

// Mock gateway-client (Gemini only — single-provider)
const mockGeminiChatCompletion = jest.fn();
jest.mock('../gateway-client', () => ({
  geminiChatCompletion: mockGeminiChatCompletion,
}));

// Mock LLM models config — keep the real registry (resolveModelId /
// GEMINI_THINKING, 2026-09-16) and only stub the provider lookup.
jest.mock('../../config/llm-models', () => ({
  ...(jest.requireActual('../../config/llm-models') as Record<string, unknown>),
  getModelsForProvider: jest.fn().mockReturnValue({
    BEST: 'gemini-2.0-flash',
    FAST: 'gemini-2.0-flash',
    CHEAP: 'gemini-2.0-flash',
  }),
}));

// Mock LLM request logger
const mockLogGeneration = jest.fn();
jest.mock('../../tracking/llm-request-logger', () => ({
  getLLMRequestLogger: jest.fn().mockReturnValue({
    logGeneration: mockLogGeneration,
  }),
}));

import { LLMService, getLLMService } from '../llm-service';

describe('LLMService', () => {
  let service: LLMService;
  const originalEnv = { ...process.env };

  beforeEach(() => {
    jest.clearAllMocks();
    // Reset singleton
    (LLMService as unknown as { instance: null }).instance = null;
    // Default to gemini provider
    delete process.env.LLM_PROVIDER;
    service = LLMService.getInstance();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  describe('getInstance / singleton', () => {
    it('should return the same instance', () => {
      const a = LLMService.getInstance();
      const b = LLMService.getInstance();

      expect(a).toBe(b);
    });
  });

  describe('getLLMService', () => {
    it('should return singleton instance', () => {
      const svc = getLLMService();

      expect(svc).toBe(service);
    });
  });

  describe('isAvailable', () => {
    it('should return true after initialization', () => {
      expect(service.isAvailable()).toBe(true);
    });
  });

  describe('reinitialize', () => {
    it('should re-initialize the service', () => {
      service.reinitialize();

      expect(service.isAvailable()).toBe(true);
    });
  });

  describe('generate', () => {
    it('should call geminiChatCompletion for gemini provider', async () => {
      mockGeminiChatCompletion.mockResolvedValue({
        choices: [{ message: { content: 'Hello!' } }],
      } as never);

      const result = await service.generate({
        system: 'You are helpful',
        user: 'Hello',
      });

      expect(result).toBe('Hello!');
      expect(mockGeminiChatCompletion).toHaveBeenCalled();
    });

    // (Removed "should call chatCompletion for openai provider" — the app is
    // single-provider now; OpenAI/GPT support was removed. See getCurrentProvider.)

    it('should use custom model when provided', async () => {
      mockGeminiChatCompletion.mockResolvedValue({
        choices: [{ message: { content: 'Result' } }],
      } as never);

      await service.generate(
        { system: 'sys', user: 'user' },
        'custom-model'
      );

      expect(mockGeminiChatCompletion).toHaveBeenCalledWith(
        expect.objectContaining({ model: 'custom-model' })
      );
    });

    it('should throw when no content in response', async () => {
      mockGeminiChatCompletion.mockResolvedValue({
        choices: [{ message: { content: '' } }],
      } as never);

      await expect(
        service.generate({ system: 'sys', user: 'user' })
      ).rejects.toThrow('No content in LLM response');
    });

    it('should handle daily quota exceeded', async () => {
      mockGeminiChatCompletion.mockRejectedValue(
        new AiServiceError('DAILY_LIMIT', 'Enough for today.') as never
      );

      await expect(
        service.generate({ system: 'sys', user: 'user' })
      ).rejects.toMatchObject({ code: 'DAILY_LIMIT', message: 'Enough for today.' });
    });

    it('should handle monthly quota exceeded', async () => {
      mockGeminiChatCompletion.mockRejectedValue(
        new AiServiceError('MONTHLY_LIMIT', 'Enough for this month.') as never
      );

      await expect(
        service.generate({ system: 'sys', user: 'user' })
      ).rejects.toMatchObject({ code: 'MONTHLY_LIMIT', message: 'Enough for this month.' });
    });

    it('should handle authentication errors', async () => {
      mockGeminiChatCompletion.mockRejectedValue(
        new AiServiceError('SIGNED_OUT', 'Who are you?') as never
      );

      await expect(
        service.generate({ system: 'sys', user: 'user' })
      ).rejects.toThrow('Please log in to use AI features.');
    });

    it('should wrap generic errors', async () => {
      mockGeminiChatCompletion.mockRejectedValue(
        new Error('Connection reset') as never
      );

      await expect(
        service.generate({ system: 'sys', user: 'user' })
      ).rejects.toThrow('LLM generation failed: Connection reset');
    });

    it('should throw when service not available', async () => {
      // Force unavailable
      (service as unknown as { isInitialized: boolean }).isInitialized = false;

      await expect(
        service.generate({ system: 'sys', user: 'user' })
      ).rejects.toThrow('LLM service not available');
    });
  });

  describe('generateMIDI', () => {
    it('should parse valid MIDI JSON response', async () => {
      const midiData = {
        meta: { role: 'bass', key: 'C', mode: 'major', bars: 4 },
        notes: [{ start_qn: 0, dur_qn: 1, pitch: 48, vel: 100, chan: 0 }],
      };

      mockGeminiChatCompletion.mockResolvedValue({
        choices: [
          {
            message: {
              content: `// Plan: Create a simple bass line\n${JSON.stringify(midiData)}`,
            },
          },
        ],
      } as never);

      const result = await service.generateMIDI({
        description: 'A bass line',
        bars: 4,
        key: 'C',
        mode: 'major',
      });

      expect(result).toEqual(midiData);
      expect(mockLogGeneration).toHaveBeenCalledWith(
        expect.objectContaining({ success: true })
      );
    });

    it('should handle markdown code blocks in response', async () => {
      const midiData = {
        meta: { role: 'melody', key: 'D', mode: 'minor', bars: 2 },
        notes: [{ start_qn: 0, dur_qn: 0.5, pitch: 62, vel: 80, chan: 0 }],
      };

      mockGeminiChatCompletion.mockResolvedValue({
        choices: [
          {
            message: {
              content: '```json\n' + JSON.stringify(midiData) + '\n```',
            },
          },
        ],
      } as never);

      const result = await service.generateMIDI({
        description: 'A melody',
        bars: 2,
      });

      expect(result).toEqual(midiData);
    });

    it('should throw on invalid JSON response', async () => {
      mockGeminiChatCompletion.mockResolvedValue({
        choices: [{ message: { content: 'This is not JSON' } }],
      } as never);

      await expect(
        service.generateMIDI({ description: 'A bass line', bars: 4 })
      ).rejects.toThrow('LLM generated invalid JSON for MIDI data');
      expect(mockLogGeneration).toHaveBeenCalledWith(
        expect.objectContaining({ success: false })
      );
    });

    it('should throw when not available', async () => {
      (service as unknown as { isInitialized: boolean }).isInitialized = false;

      await expect(
        service.generateMIDI({ description: 'bass', bars: 4 })
      ).rejects.toThrow('Cannot generate MIDI - not logged in');
    });

    it('should include chord progression in prompt', async () => {
      const midiData = {
        meta: { role: 'chords', key: 'C', mode: 'major', bars: 4 },
        notes: [],
      };

      mockGeminiChatCompletion.mockResolvedValue({
        choices: [{ message: { content: JSON.stringify(midiData) } }],
      } as never);

      await service.generateMIDI({
        description: 'Chord voicings',
        bars: 4,
        chordProgressionForLog: {
          chordsPerBeat: ['C', 'C', 'C', 'C', 'Am', 'Am', 'Am', 'Am'],
          key: 'C',
          mode: 'major',
        },
      });

      expect(mockGeminiChatCompletion).toHaveBeenCalledWith(
        expect.objectContaining({
          messages: expect.arrayContaining([
            expect.objectContaining({
              content: expect.stringContaining('CHORD PROGRESSION'),
            }),
          ]),
        })
      );
    });

    it('should include concurrent tracks context in prompt', async () => {
      const midiData = {
        meta: { role: 'melody', key: 'C', mode: 'major', bars: 4 },
        notes: [],
      };

      mockGeminiChatCompletion.mockResolvedValue({
        choices: [{ message: { content: JSON.stringify(midiData) } }],
      } as never);

      await service.generateMIDI({
        description: 'A melody over bass',
        bars: 4,
        concurrentTracks: [
          { role: 'bass', noteCount: 16 },
        ],
      });

      expect(mockGeminiChatCompletion).toHaveBeenCalledWith(
        expect.objectContaining({
          messages: expect.arrayContaining([
            expect.objectContaining({
              content: expect.stringContaining('CONCURRENT TRACKS'),
            }),
          ]),
        })
      );
    });
  });
});

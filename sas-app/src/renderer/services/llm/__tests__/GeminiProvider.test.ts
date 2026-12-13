/**
 * Tests for GeminiProvider
 *
 * Tests cover model version detection, temperature/token configuration,
 * and error handling for the Gemini LLM provider.
 */

import { jest, describe, it, expect, beforeEach } from '@jest/globals';

// Define mock response types
interface MockApiResponse {
  success: boolean;
  data?: {
    choices: Array<{ message: { content: string | null } }>;
    usage: { total_tokens: number };
    usage_info: { daily_used: number };
  };
  error?: string;
}

interface TokenLimitErrorInfo {
  isTokenLimit: boolean;
  usageInfo: { daily_used: number; daily_limit: number };
}

// Mock the gateway-client module with proper typing
const mockGeminiChatCompletion = jest.fn<() => Promise<MockApiResponse>>();
const mockIsTokenLimitError = jest.fn<(error: string | undefined) => TokenLimitErrorInfo | null>();

jest.mock('../../api/gateway-client', () => ({
  geminiChatCompletion: mockGeminiChatCompletion,
  isTokenLimitError: mockIsTokenLimitError,
}));

// Mock the system-prompts module
jest.mock('../system-prompts', () => ({
  getSystemPrompt: jest.fn(() => 'Mocked system prompt'),
}));

// Import after mocks
import { GeminiProvider } from '../GeminiProvider';

describe('GeminiProvider', () => {
  let provider: GeminiProvider;

  beforeEach(() => {
    jest.clearAllMocks();
    mockIsTokenLimitError.mockReturnValue(null);
  });

  describe('getDefaultModel()', () => {
    it('should return gemini-3.1-pro-preview', () => {
      provider = new GeminiProvider('fake-api-key');

      expect(provider.getDefaultModel()).toBe('gemini-3.1-pro-preview');
    });

    it('should return same value regardless of constructor params', () => {
      const provider1 = new GeminiProvider('key1');
      const provider2 = new GeminiProvider('key2', 'some-model');

      expect(provider1.getDefaultModel()).toBe('gemini-3.1-pro-preview');
      expect(provider2.getDefaultModel()).toBe('gemini-3.1-pro-preview');
    });
  });

  describe('getMaxTools()', () => {
    it('should return 128 (Gemini tool limit)', () => {
      provider = new GeminiProvider('fake-api-key');

      expect(provider.getMaxTools()).toBe(128);
    });
  });

  describe('chatWithTools() model configuration', () => {
    beforeEach(() => {
      provider = new GeminiProvider('fake-api-key');
    });

    it('should use temperature 1.0 for advanced models (2.5+)', async () => {
      // Test with gemini-2.5-flash (advanced model)
      provider = new GeminiProvider('fake-api-key', 'gemini-2.5-flash');

      mockGeminiChatCompletion.mockResolvedValue({
        success: true,
        data: {
          choices: [{ message: { content: 'Response' } }],
          usage: { total_tokens: 100 },
          usage_info: { daily_used: 100 },
        },
      });

      await provider.chatWithTools(
        [{ role: 'user', content: 'Hello' }],
        []
      );

      expect(mockGeminiChatCompletion).toHaveBeenCalledWith(
        expect.objectContaining({
          temperature: 1.0,
        })
      );
    });

    it('should use max_tokens 32000 for advanced models (2.5+)', async () => {
      provider = new GeminiProvider('fake-api-key', 'gemini-2.5-pro');

      mockGeminiChatCompletion.mockResolvedValue({
        success: true,
        data: {
          choices: [{ message: { content: 'Response' } }],
          usage: { total_tokens: 100 },
          usage_info: { daily_used: 100 },
        },
      });

      await provider.chatWithTools(
        [{ role: 'user', content: 'Hello' }],
        []
      );

      expect(mockGeminiChatCompletion).toHaveBeenCalledWith(
        expect.objectContaining({
          max_tokens: 32000,
        })
      );
    });

    it('should use temperature 0.3 for standard models (non-2.5)', async () => {
      provider = new GeminiProvider('fake-api-key', 'gemini-3.1-pro-preview');

      mockGeminiChatCompletion.mockResolvedValue({
        success: true,
        data: {
          choices: [{ message: { content: 'Response' } }],
          usage: { total_tokens: 100 },
          usage_info: { daily_used: 100 },
        },
      });

      await provider.chatWithTools(
        [{ role: 'user', content: 'Hello' }],
        []
      );

      expect(mockGeminiChatCompletion).toHaveBeenCalledWith(
        expect.objectContaining({
          temperature: 0.3,
        })
      );
    });

    it('should use max_tokens 8000 for standard models (non-2.5)', async () => {
      provider = new GeminiProvider('fake-api-key', 'gemini-1.5-pro');

      mockGeminiChatCompletion.mockResolvedValue({
        success: true,
        data: {
          choices: [{ message: { content: 'Response' } }],
          usage: { total_tokens: 100 },
          usage_info: { daily_used: 100 },
        },
      });

      await provider.chatWithTools(
        [{ role: 'user', content: 'Hello' }],
        []
      );

      expect(mockGeminiChatCompletion).toHaveBeenCalledWith(
        expect.objectContaining({
          max_tokens: 8000,
        })
      );
    });

    it('should use default model when none provided in constructor', async () => {
      provider = new GeminiProvider('fake-api-key');

      mockGeminiChatCompletion.mockResolvedValue({
        success: true,
        data: {
          choices: [{ message: { content: 'Response' } }],
          usage: { total_tokens: 100 },
          usage_info: { daily_used: 100 },
        },
      });

      await provider.chatWithTools(
        [{ role: 'user', content: 'Hello' }],
        []
      );

      expect(mockGeminiChatCompletion).toHaveBeenCalledWith(
        expect.objectContaining({
          model: 'gemini-3.1-pro-preview',
        })
      );
    });
  });

  describe('chatWithTools() error handling', () => {
    beforeEach(() => {
      provider = new GeminiProvider('fake-api-key');
    });

    it('should handle token limit errors with isTokenLimitError()', async () => {
      const tokenLimitErrorInfo = {
        isTokenLimit: true,
        usageInfo: { daily_used: 1000, daily_limit: 1000 },
      };
      mockIsTokenLimitError.mockReturnValue(tokenLimitErrorInfo);

      mockGeminiChatCompletion.mockRejectedValue(
        new Error('Token limit exceeded')
      );

      await expect(
        provider.chatWithTools([{ role: 'user', content: 'Hello' }], [])
      ).rejects.toThrow('Daily token limit reached');

      expect(mockIsTokenLimitError).toHaveBeenCalled();
    });

    it('should handle authentication expired error', async () => {
      mockGeminiChatCompletion.mockRejectedValue(
        new Error('Authentication expired')
      );

      await expect(
        provider.chatWithTools([{ role: 'user', content: 'Hello' }], [])
      ).rejects.toThrow('Session expired. Please log in again.');
    });

    it('should handle no authentication error', async () => {
      mockGeminiChatCompletion.mockRejectedValue(
        new Error('No authentication token')
      );

      await expect(
        provider.chatWithTools([{ role: 'user', content: 'Hello' }], [])
      ).rejects.toThrow('Not logged in. Please log in to use AI features.');
    });

    it('should handle network errors', async () => {
      mockGeminiChatCompletion.mockRejectedValue(
        new Error('Network error: Connection refused')
      );

      await expect(
        provider.chatWithTools([{ role: 'user', content: 'Hello' }], [])
      ).rejects.toThrow('Network error. Please check your internet connection.');
    });

    it('should handle 503 service unavailable', async () => {
      mockGeminiChatCompletion.mockRejectedValue(
        new Error('503 Service Unavailable')
      );

      await expect(
        provider.chatWithTools([{ role: 'user', content: 'Hello' }], [])
      ).rejects.toThrow('Gemini service unavailable. Please try again later.');
    });

    it('should handle generic errors', async () => {
      mockGeminiChatCompletion.mockRejectedValue(
        new Error('Something unexpected happened')
      );

      await expect(
        provider.chatWithTools([{ role: 'user', content: 'Hello' }], [])
      ).rejects.toThrow('Gemini request failed: Something unexpected happened');
    });

    it('should handle response without success', async () => {
      mockGeminiChatCompletion.mockResolvedValue({
        success: false,
        error: 'Some API error',
      });

      await expect(
        provider.chatWithTools([{ role: 'user', content: 'Hello' }], [])
      ).rejects.toThrow('Some API error');
    });

    it('should handle response with success but no data', async () => {
      mockGeminiChatCompletion.mockResolvedValue({
        success: true,
        data: undefined,
      });

      await expect(
        provider.chatWithTools([{ role: 'user', content: 'Hello' }], [])
      ).rejects.toThrow('Gemini chat completion failed');
    });
  });

  describe('chatWithTools() response handling', () => {
    beforeEach(() => {
      provider = new GeminiProvider('fake-api-key');
    });

    it('should return content from successful response', async () => {
      mockGeminiChatCompletion.mockResolvedValue({
        success: true,
        data: {
          choices: [{ message: { content: 'Hello from Gemini!' } }],
          usage: { total_tokens: 50 },
          usage_info: { daily_used: 50 },
        },
      });

      const result = await provider.chatWithTools(
        [{ role: 'user', content: 'Hi' }],
        []
      );

      expect(result.content).toBe('Hello from Gemini!');
      expect(result.tool_calls).toBeUndefined();
    });

    it('should handle tools truncation when exceeding limit', async () => {
      const consoleSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

      mockGeminiChatCompletion.mockResolvedValue({
        success: true,
        data: {
          choices: [{ message: { content: 'Response' } }],
          usage: { total_tokens: 100 },
          usage_info: { daily_used: 100 },
        },
      });

      // Create 150 tools (exceeds 128 limit)
      const tools = Array.from({ length: 150 }, (_, i) => ({
        name: `tool_${i}`,
        description: `Tool ${i}`,
        inputSchema: { type: 'object' as const, properties: {} },
      }));

      await provider.chatWithTools(
        [{ role: 'user', content: 'Hello' }],
        tools
      );

      expect(consoleSpy).toHaveBeenCalledWith(
        expect.stringContaining('Truncating tools from 150 to 128')
      );

      consoleSpy.mockRestore();
    });
  });

  describe('testConnection()', () => {
    beforeEach(() => {
      provider = new GeminiProvider('fake-api-key');
    });

    it('should return true on successful connection test', async () => {
      mockGeminiChatCompletion.mockResolvedValue({
        success: true,
        data: {
          choices: [{ message: { content: 'hello' } }],
          usage: { total_tokens: 10 },
          usage_info: { daily_used: 10 },
        },
      });

      const result = await provider.testConnection();

      expect(result).toBe(true);
    });

    it('should return false on failed connection test', async () => {
      mockGeminiChatCompletion.mockRejectedValue(new Error('Connection failed'));

      const result = await provider.testConnection();

      expect(result).toBe(false);
    });

    it('should return false when response has no content', async () => {
      mockGeminiChatCompletion.mockResolvedValue({
        success: true,
        data: {
          choices: [{ message: { content: null } }],
          usage: { total_tokens: 10 },
          usage_info: { daily_used: 10 },
        },
      });

      const result = await provider.testConnection();

      expect(result).toBe(false);
    });
  });
});

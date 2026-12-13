/**
 * Gateway Client Tests
 *
 * Tests the main process gateway client that communicates with sas-gateway.
 */

import { describe, it, expect, beforeEach, jest, afterEach } from '@jest/globals';

// Mock electron
const mockWebContents = {
  send: jest.fn(),
};

const mockBrowserWindow = {
  getFocusedWindow: jest.fn().mockReturnValue({ webContents: mockWebContents }),
  getAllWindows: jest.fn().mockReturnValue([{ webContents: mockWebContents }]),
};

jest.mock('electron', () => ({
  BrowserWindow: mockBrowserWindow,
}));

// Mock undici
jest.mock('undici', () => ({
  Agent: jest.fn().mockImplementation(() => ({})),
}));

// Mock token storage
const mockGetToken = jest.fn();
jest.mock('../../auth/token-storage', () => ({
  getToken: mockGetToken,
}));

// Mock clerk-oauth (the token accessor + refresh now used by gateway-client).
// getValidAuthToken delegates to mockGetToken so existing
// `mockGetToken.mockReturnValue(...)` setups still drive the token; the proactive
// refresh logic itself lives in clerk-oauth's own unit tests.
const mockGetValidAuthToken = jest.fn();
const mockRefreshAccessToken = jest.fn();
jest.mock('../../auth/clerk-oauth', () => ({
  getValidAuthToken: mockGetValidAuthToken,
  refreshAccessToken: mockRefreshAccessToken,
}));

// Mock funnel id (electron-store backed) so tests don't touch the filesystem
const mockGetFunnelId = jest.fn();
jest.mock('../../auth/funnel-id', () => ({
  getFunnelId: mockGetFunnelId,
}));

// Mock analytics — must export every helper that gateway-client imports.
const mockTrackGatewayRequest = jest.fn();
const mockTrackAuthMeFetchSuccess = jest.fn();
const mockTrackAuthMeFetchFailed = jest.fn();
jest.mock('../analytics', () => ({
  trackGatewayRequest: mockTrackGatewayRequest,
  trackAuthMeFetchSuccess: mockTrackAuthMeFetchSuccess,
  trackAuthMeFetchFailed: mockTrackAuthMeFetchFailed,
}));

// Mock global fetch
const mockFetch = jest.fn();
global.fetch = mockFetch as unknown as typeof fetch;

// Mock the pi-ai loader shim. We mock here (not the upstream `@earendil-works/pi-ai`
// package) because Jest's CommonJS resolver can't follow pi-ai's ESM-only `exports`
// map; the loader uses a runtime dynamic-import trick that bypasses tsc's CJS
// rewrite. Tests cover the conversion logic + wiring; the loader itself is too
// thin to need its own tests.
const mockPiComplete = jest.fn();
const mockPiGetModel = jest.fn();
jest.mock('../pi-ai-loader', () => ({
  loadPiAi: jest.fn(async () => ({
    complete: mockPiComplete,
    getModel: mockPiGetModel,
  })),
  _resetPiAiCacheForTesting: jest.fn(),
}));

import { geminiChatCompletion, geminiGenerateWithTools, geminiGenerateWithToolsPI, getUserProfile, getUserUsage, _resetAuthDebounce } from '../gateway-client';
import type { ChatCompletionRequest } from '../../../shared/types/gateway-client.types';
import type { LLMToolUseRequest, LLMToolUseResponse } from '../../../shared/types/plugin-sdk.types';

describe('gateway-client', () => {
  const mockRequest: ChatCompletionRequest = {
    model: 'gpt-4',
    messages: [
      { role: 'system', content: 'You are helpful' },
      { role: 'user', content: 'Hello' },
    ],
  };

  const mockSuccessResponse = {
    id: 'chatcmpl-123',
    object: 'chat.completion',
    created: 1234567890,
    model: 'gpt-4',
    choices: [
      {
        message: { role: 'assistant' as const, content: 'Hello!' },
        finish_reason: 'stop',
        index: 0,
      },
    ],
    usage: {
      prompt_tokens: 10,
      completion_tokens: 5,
      total_tokens: 15,
    },
    usage_info: {
      tier: 'free',
      tier_display_name: 'Free',
      daily_used: 15,
      daily_limit: 1000,
      daily_remaining: 985,
      monthly_used: 100,
      monthly_limit: 10000,
      monthly_remaining: 9900,
      daily_requests: 1,
      monthly_requests: 10,
    },
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockGetToken.mockReturnValue('test-token-123');
    // getValidAuthToken delegates to the existing getToken knob; refresh defaults
    // to "unavailable" so background 401-retries fall through to a real failure.
    mockGetValidAuthToken.mockImplementation(async () => mockGetToken());
    mockRefreshAccessToken.mockRejectedValue(new Error('No refresh token available') as never);
    mockGetFunnelId.mockReturnValue(null);  // No funnel ID by default
    // Re-set browser window mocks (clearAllMocks doesn't reset mockReturnValue)
    mockBrowserWindow.getFocusedWindow.mockReturnValue({ webContents: mockWebContents });
    mockBrowserWindow.getAllWindows.mockReturnValue([{ webContents: mockWebContents }]);
    // Clear env var
    delete process.env.CLERK_AUTH_TOKEN;
    // Reset auth debounce between tests
    _resetAuthDebounce();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('geminiChatCompletion', () => {
    it('should make a successful Gemini chat completion request', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        status: 200,
        statusText: 'OK',
        json: jest.fn().mockResolvedValue(mockSuccessResponse as never),
      } as never);

      const result = await geminiChatCompletion(mockRequest);

      expect(result).toEqual(mockSuccessResponse);
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/v1/gemini/chat/completions'),
        expect.any(Object)
      );
      expect(mockTrackGatewayRequest).toHaveBeenCalledWith(true);
    });

    it('should throw when no auth token is available', async () => {
      mockGetToken.mockReturnValue(null);

      await expect(geminiChatCompletion(mockRequest)).rejects.toThrow(
        'No authentication token available. Please log in.'
      );
      // Missing token surfaces inline for THIS action; it must NOT broadcast a
      // global session-expired (that would force the login modal pre-emptively).
      expect(mockWebContents.send).not.toHaveBeenCalledWith('auth-expired');
    });

    it('should handle 401 auth expired', async () => {
      mockFetch.mockResolvedValue({
        ok: false,
        status: 401,
        statusText: 'Unauthorized',
      } as never);

      await expect(geminiChatCompletion(mockRequest)).rejects.toThrow(
        'Authentication expired. Please log in again.'
      );
    });

    it('should handle 429 rate limit', async () => {
      mockFetch.mockResolvedValue({
        ok: false,
        status: 429,
        statusText: 'Too Many Requests',
        json: jest.fn().mockResolvedValue({
          detail: {
            error: true,
            message: 'Rate limited',
            daily_used: 100,
            daily_limit: 100,
            daily_remaining: 0,
            monthly_used: 500,
            monthly_limit: 1000,
            monthly_remaining: 500,
            daily_requests: 10,
            monthly_requests: 50,
          },
        } as never),
      } as never);

      await expect(geminiChatCompletion(mockRequest)).rejects.toThrow('Rate limited');
    });

    it('should handle network error', async () => {
      mockFetch.mockRejectedValue(new Error('Connection refused') as never);

      await expect(geminiChatCompletion(mockRequest)).rejects.toThrow('Connection refused');
      expect(mockTrackGatewayRequest).toHaveBeenCalledWith(false);
    });

    it('should treat 500 with auth-related body as auth failure', async () => {
      mockFetch.mockResolvedValue({
        ok: false,
        status: 500,
        statusText: 'Internal Server Error',
        text: jest.fn().mockResolvedValue('Token verification failed: Invalid token' as never),
      } as never);

      await expect(geminiChatCompletion(mockRequest)).rejects.toThrow(
        'Authentication expired. Please log in again.'
      );
      expect(mockWebContents.send).toHaveBeenCalledWith('auth-expired');
    });

    it('should NOT treat 500 with non-auth body as auth failure', async () => {
      mockFetch.mockResolvedValue({
        ok: false,
        status: 500,
        statusText: 'Internal Server Error',
        text: jest.fn().mockResolvedValue('Database connection timeout' as never),
      } as never);

      await expect(geminiChatCompletion(mockRequest)).rejects.toThrow(
        'Request failed: 500 - Database connection timeout'
      );
      expect(mockWebContents.send).not.toHaveBeenCalledWith('auth-expired');
    });
  });

  describe('getUserProfile', () => {
    it('should fetch user profile successfully', async () => {
      const mockProfile = { id: 'user_123', email: 'test@example.com', plan: 'free' };
      mockFetch.mockResolvedValue({
        ok: true,
        status: 200,
        json: jest.fn().mockResolvedValue(mockProfile as never),
      } as never);

      const result = await getUserProfile();

      expect(result).toEqual(mockProfile);
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/v1/me'),
        expect.objectContaining({
          method: 'GET',
          headers: expect.objectContaining({
            'Authorization': 'Bearer test-token-123',
          }),
        })
      );
      // Phase C2: a successful /v1/me call closes the auth funnel.
      expect(mockTrackAuthMeFetchSuccess).toHaveBeenCalled();
      expect(mockTrackAuthMeFetchFailed).not.toHaveBeenCalled();
    });

    it('should attach X-Funnel-Id header when funnel_id is set', async () => {
      mockGetFunnelId.mockReturnValue('funnel-test-uuid');
      mockFetch.mockResolvedValue({
        ok: true,
        status: 200,
        json: jest.fn().mockResolvedValue({} as never),
      } as never);

      await getUserProfile();

      const fetchCall = mockFetch.mock.calls[0] as [string, { headers: Record<string, string> }];
      expect(fetchCall[1].headers['X-Funnel-Id']).toBe('funnel-test-uuid');
    });

    it('should throw when no auth token', async () => {
      mockGetToken.mockReturnValue(null);

      await expect(getUserProfile()).rejects.toThrow(
        'No authentication token available. Please log in.'
      );
      // Missing token → inline failure, not a global logout broadcast.
      expect(mockWebContents.send).not.toHaveBeenCalledWith('auth-expired');
      expect(mockTrackAuthMeFetchFailed).toHaveBeenCalledWith('no_token');
    });

    it('should throw on 401', async () => {
      mockFetch.mockResolvedValue({
        ok: false,
        status: 401,
        statusText: 'Unauthorized',
      } as never);

      await expect(getUserProfile()).rejects.toThrow(
        'Authentication expired. Please log in again.'
      );
      // getUserProfile is a BACKGROUND sync (startup / window-focus). A 401 here
      // must NOT force the login modal — it tries a silent refresh then fails quietly.
      expect(mockWebContents.send).not.toHaveBeenCalledWith('auth-expired');
      expect(mockTrackAuthMeFetchFailed).toHaveBeenCalledWith('http_401');
    });

    it('should throw on other HTTP errors', async () => {
      mockFetch.mockResolvedValue({
        ok: false,
        status: 500,
        statusText: 'Internal Server Error',
      } as never);

      await expect(getUserProfile()).rejects.toThrow(
        'Failed to get user profile: Internal Server Error'
      );
      expect(mockTrackAuthMeFetchFailed).toHaveBeenCalledWith('http_5xx');
    });

    it('should categorize network errors as "network"', async () => {
      mockFetch.mockRejectedValue(new Error('fetch failed: ECONNREFUSED') as never);

      await expect(getUserProfile()).rejects.toThrow();
      expect(mockTrackAuthMeFetchFailed).toHaveBeenCalledWith('network');
    });
  });

  describe('getUserUsage', () => {
    it('should fetch user usage successfully', async () => {
      const mockUsage = { daily_used: 100, daily_limit: 1000 };
      mockFetch.mockResolvedValue({
        ok: true,
        status: 200,
        json: jest.fn().mockResolvedValue(mockUsage as never),
      } as never);

      const result = await getUserUsage();

      expect(result).toEqual(mockUsage);
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/v1/me/usage'),
        expect.any(Object)
      );
    });

    it('should throw when no auth token', async () => {
      mockGetToken.mockReturnValue(null);

      await expect(getUserUsage()).rejects.toThrow(
        'No authentication token available. Please log in.'
      );
      // Missing token → inline failure, not a global logout broadcast.
      expect(mockWebContents.send).not.toHaveBeenCalledWith('auth-expired');
    });

    it('should throw on 401', async () => {
      mockFetch.mockResolvedValue({
        ok: false,
        status: 401,
        statusText: 'Unauthorized',
      } as never);

      await expect(getUserUsage()).rejects.toThrow(
        'Authentication expired. Please log in again.'
      );
      // Background usage poll — a 401 must not force the login modal.
      expect(mockWebContents.send).not.toHaveBeenCalledWith('auth-expired');
    });

    it('should throw on other HTTP errors', async () => {
      mockFetch.mockResolvedValue({
        ok: false,
        status: 503,
        statusText: 'Service Unavailable',
      } as never);

      await expect(getUserUsage()).rejects.toThrow(
        'Failed to get user usage: Service Unavailable'
      );
    });
  });

  describe('geminiGenerateWithTools', () => {
    const mockToolRequest: LLMToolUseRequest = {
      model: 'gemini-2.5-flash',
      contents: [{ role: 'user', parts: [{ text: 'Hi' }] }],
      tools: [
        {
          functionDeclarations: [
            {
              name: 'scene_get_tracks',
              description: 'List tracks',
              parameters: { type: 'object', properties: {} },
            },
          ],
        },
      ],
    };

    const mockToolUseResponse: LLMToolUseResponse = {
      candidates: [
        {
          content: {
            role: 'model',
            parts: [{ text: 'Hello!' }],
          },
          finishReason: 'STOP',
          index: 0,
        },
      ],
      usageMetadata: {
        promptTokenCount: 10,
        candidatesTokenCount: 5,
        totalTokenCount: 15,
      },
    };

    it('posts the body verbatim to the gateway native passthrough URL', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        status: 200,
        statusText: 'OK',
        json: jest.fn().mockResolvedValue(mockToolUseResponse as never),
      } as never);

      const result = await geminiGenerateWithTools(mockToolRequest);

      expect(result).toEqual(mockToolUseResponse);
      const fetchCall = mockFetch.mock.calls[0] as [string, RequestInit & { headers: Record<string, string> }];
      expect(fetchCall[0]).toContain(
        '/v1/gemini/v1beta/models/gemini-2.5-flash:generateContent'
      );
      expect(fetchCall[1].method).toBe('POST');
      expect(fetchCall[1].headers['Authorization']).toBe('Bearer test-token-123');
      expect(fetchCall[1].headers['Content-Type']).toBe('application/json');
      // Body excludes `model` (it's in the URL path) but includes contents and tools
      const bodyStr = fetchCall[1].body as string;
      const body = JSON.parse(bodyStr);
      expect(body.model).toBeUndefined();
      expect(body.contents).toEqual(mockToolRequest.contents);
      expect(body.tools).toEqual(mockToolRequest.tools);
    });

    it('url-encodes special characters in the model name', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        status: 200,
        statusText: 'OK',
        json: jest.fn().mockResolvedValue(mockToolUseResponse as never),
      } as never);

      await geminiGenerateWithTools({
        ...mockToolRequest,
        model: 'gemini-2.5-flash-preview/foo',
      });

      const fetchCall = mockFetch.mock.calls[0] as [string, RequestInit];
      // 'gemini-2.5-flash-preview/foo' encoded
      expect(fetchCall[0]).toContain('gemini-2.5-flash-preview%2Ffoo:generateContent');
    });

    it('throws when no auth token is available', async () => {
      mockGetToken.mockReturnValue(null);

      await expect(geminiGenerateWithTools(mockToolRequest)).rejects.toThrow(
        'No authentication token available. Please log in.'
      );
      // Missing token → inline failure, not a global session-expired broadcast.
      expect(mockWebContents.send).not.toHaveBeenCalledWith('auth-expired');
    });

    it('handles 401 as auth expired', async () => {
      mockFetch.mockResolvedValue({
        ok: false,
        status: 401,
        statusText: 'Unauthorized',
      } as never);

      await expect(geminiGenerateWithTools(mockToolRequest)).rejects.toThrow(
        'Authentication expired. Please log in again.'
      );
      expect(mockWebContents.send).toHaveBeenCalledWith('auth-expired');
    });

    it('handles 429 token-limit with usage info', async () => {
      mockFetch.mockResolvedValue({
        ok: false,
        status: 429,
        statusText: 'Too Many Requests',
        json: jest.fn().mockResolvedValue({
          detail: {
            error: 'token_limit_exceeded',
            message: 'Daily limit reached',
            tier: 'free',
            daily_used: 1000,
            daily_limit: 1000,
            daily_remaining: 0,
            monthly_used: 5000,
            monthly_limit: 10000,
            monthly_remaining: 5000,
            daily_requests: 50,
            monthly_requests: 200,
          },
        } as never),
      } as never);

      await expect(geminiGenerateWithTools(mockToolRequest)).rejects.toThrow(
        'Daily limit reached'
      );
      // Token-limit toast should be sent to the renderer
      expect(mockWebContents.send).toHaveBeenCalledWith(
        'token-limit-exceeded',
        expect.objectContaining({ daily_used: 1000, daily_limit: 1000 })
      );
    });

    it('passes through 5xx errors with status code in message', async () => {
      mockFetch.mockResolvedValue({
        ok: false,
        status: 503,
        statusText: 'Service Unavailable',
        text: jest.fn().mockResolvedValue('Gemini upstream error' as never),
      } as never);

      await expect(geminiGenerateWithTools(mockToolRequest)).rejects.toThrow(
        /503/
      );
    });

    it('treats 500 with auth-related body as auth failure', async () => {
      mockFetch.mockResolvedValue({
        ok: false,
        status: 500,
        statusText: 'Internal Server Error',
        text: jest.fn().mockResolvedValue('Token verification failed' as never),
      } as never);

      await expect(geminiGenerateWithTools(mockToolRequest)).rejects.toThrow(
        'Authentication expired. Please log in again.'
      );
      expect(mockWebContents.send).toHaveBeenCalledWith('auth-expired');
    });

    it('sends a request without tools (text-only generation)', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        status: 200,
        statusText: 'OK',
        json: jest.fn().mockResolvedValue(mockToolUseResponse as never),
      } as never);

      const noToolsReq: LLMToolUseRequest = {
        model: 'gemini-2.5-flash',
        contents: [{ role: 'user', parts: [{ text: 'Hi' }] }],
      };

      const result = await geminiGenerateWithTools(noToolsReq);
      expect(result).toEqual(mockToolUseResponse);
      const body = JSON.parse((mockFetch.mock.calls[0] as [string, RequestInit])[1].body as string);
      expect(body.tools).toBeUndefined();
    });
  });

  describe('geminiGenerateWithToolsPI', () => {
    /**
     * Coverage shape:
     *  - The pi-ai runtime is mocked at the loader boundary (`../pi-ai-loader`),
     *    not the upstream `@earendil-works/pi-ai` package. The loader uses a
     *    `new Function('return import(...)')` dance to bypass tsc's CommonJS
     *    rewrite and load pi-ai's ESM build at runtime; mocking the loader
     *    keeps Jest's resolver away from pi-ai entirely.
     *  - These tests verify wiring (gateway baseUrl + Bearer JWT overlay),
     *    request-shape translation, response-shape translation, and the
     *    auth/error fallbacks. End-to-end PI behavior is exercised live
     *    against the deployed gateway, not in unit tests.
     */
    const piRequest: LLMToolUseRequest = {
      model: 'gemini-2.5-flash',
      contents: [{ role: 'user', parts: [{ text: 'Hello?' }] }],
      systemInstruction: { parts: [{ text: 'Be brief.' }] },
      tools: [
        {
          functionDeclarations: [
            {
              name: 'get_time',
              description: 'Return the current time',
              parameters: { type: 'object', properties: {} },
            },
          ],
        },
      ],
    };

    function makePiAssistantMessage(parts: { text?: string; toolCall?: { name: string; args: Record<string, unknown> } }[]) {
      return {
        role: 'assistant' as const,
        api: 'google-generative-ai',
        provider: 'google',
        model: 'gemini-2.5-flash',
        content: parts.map((p) =>
          p.toolCall
            ? { type: 'toolCall' as const, id: 'tc-1', name: p.toolCall.name, arguments: p.toolCall.args }
            : { type: 'text' as const, text: p.text! }
        ),
        usage: {
          input: 11,
          output: 7,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 18,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: 'stop' as const,
        timestamp: 0,
      };
    }

    beforeEach(() => {
      mockPiComplete.mockReset();
      mockPiGetModel.mockReset();
      mockPiGetModel.mockReturnValue({
        id: 'gemini-2.5-flash',
        name: 'Gemini 2.5 Flash',
        api: 'google-generative-ai',
        provider: 'google',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        reasoning: true,
        input: ['text', 'image'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 1_048_576,
        maxTokens: 8192,
      });
    });

    it('overrides the model baseUrl to the gateway and injects a Bearer JWT', async () => {
      mockPiComplete.mockResolvedValue(makePiAssistantMessage([{ text: 'Hi.' }]) as never);

      await geminiGenerateWithToolsPI(piRequest);

      expect(mockPiComplete).toHaveBeenCalledTimes(1);
      const [model] = mockPiComplete.mock.calls[0] as [{ baseUrl: string; headers: Record<string, string> }];
      expect(model.baseUrl).toBe('https://sas-gateway.fly.dev/v1/gemini/v1beta');
      expect(model.headers.Authorization).toBe('Bearer test-token-123');
    });

    it('translates Gemini contents into a pi-ai Context with system prompt + tools', async () => {
      mockPiComplete.mockResolvedValue(makePiAssistantMessage([{ text: 'ok' }]) as never);

      await geminiGenerateWithToolsPI(piRequest);

      const [, context] = mockPiComplete.mock.calls[0] as [unknown, { systemPrompt?: string; messages: { role: string; content: unknown }[]; tools?: { name: string }[] }];
      expect(context.systemPrompt).toBe('Be brief.');
      expect(context.messages).toHaveLength(1);
      expect(context.messages[0].role).toBe('user');
      expect(context.messages[0].content).toBe('Hello?');
      expect(context.tools).toEqual([
        expect.objectContaining({ name: 'get_time', description: 'Return the current time' }),
      ]);
    });

    it('returns a Gemini-native LLMToolUseResponse for a text-only completion', async () => {
      mockPiComplete.mockResolvedValue(makePiAssistantMessage([{ text: 'Hi back.' }]) as never);

      const result = await geminiGenerateWithToolsPI(piRequest);

      expect(result.candidates).toHaveLength(1);
      expect(result.candidates[0].content.parts).toEqual([{ text: 'Hi back.' }]);
      expect(result.candidates[0].finishReason).toBe('STOP');
      expect(result.usageMetadata).toEqual({
        promptTokenCount: 11,
        candidatesTokenCount: 7,
        totalTokenCount: 18,
      });
    });

    it('translates pi-ai toolCall content back to Gemini functionCall parts', async () => {
      mockPiComplete.mockResolvedValue(
        makePiAssistantMessage([
          { toolCall: { name: 'get_time', args: { tz: 'UTC' } } },
        ]) as never
      );

      const result = await geminiGenerateWithToolsPI(piRequest);

      expect(result.candidates[0].content.parts).toEqual([
        { functionCall: { name: 'get_time', args: { tz: 'UTC' } } },
      ]);
    });

    it('throws when no auth token is available', async () => {
      mockGetToken.mockReturnValue(null);

      await expect(geminiGenerateWithToolsPI(piRequest)).rejects.toThrow(
        'No authentication token available. Please log in.'
      );
      expect(mockPiComplete).not.toHaveBeenCalled();
      // Missing token → inline failure, not a global session-expired broadcast.
      expect(mockWebContents.send).not.toHaveBeenCalledWith('auth-expired');
    });

    it('maps a pi-ai error stopReason into a thrown Error', async () => {
      mockPiComplete.mockResolvedValue({
        ...makePiAssistantMessage([]),
        stopReason: 'error',
        errorMessage: '429 Too Many Requests: quota exceeded',
      } as never);

      await expect(geminiGenerateWithToolsPI(piRequest)).rejects.toThrow(
        'Token limit exceeded'
      );
    });

    it('treats a gateway "token has expired" body as auth expired and fires auth-expired', async () => {
      // Gateway sometimes returns 500 with body `{"detail":"Token has
      // expired"}`; pi-ai surfaces the body verbatim as `errorMessage` with no
      // HTTP-status prefix, so neither '401' nor 'unauthorized' appears in the
      // string. The PI path must still recognize this as auth-expired so the
      // renderer's session-expired toast fires.
      mockPiComplete.mockResolvedValue({
        ...makePiAssistantMessage([]),
        stopReason: 'error',
        errorMessage: '{"detail":"Token has expired"}',
      } as never);

      await expect(geminiGenerateWithToolsPI(piRequest)).rejects.toThrow(
        'Authentication expired. Please log in again.'
      );
      expect(mockWebContents.send).toHaveBeenCalledWith('auth-expired');
    });
  });
});

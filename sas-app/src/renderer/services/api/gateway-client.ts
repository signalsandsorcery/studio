/**
 * API client for communicating with sas-gateway backend
 */

import {
  type GatewayUser,
  type TokenUsageInfo,
  type ChatMessage,
  type ChatCompletionRequest,
  type ChatCompletionResponse,
  type ApiResponse,
  type TokenLimitError,
  GATEWAY_ENDPOINTS
} from '../../../shared/types/gateway-client.types';

/**
 * Get the current user's profile (via IPC to main process)
 */
export async function getMe(): Promise<ApiResponse<GatewayUser>> {
  console.log(`[GatewayClient] Fetching user profile via IPC...`);
  try {
    const result = await window.electronAPI.gateway.getUser();
    console.log(`[GatewayClient] User profile result:`, result.success ? 'SUCCESS' : 'FAILED', result.data || result.error);
    return result;
  } catch (error) {
    console.error('[GatewayClient] IPC call failed:', error);
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Failed to get user profile'
    };
  }
}

/**
 * Check if user is authenticated
 */
export async function isAuthenticated(): Promise<boolean> {
  try {
    const result = await window.electronAPI.auth.hasToken();
    return result.success && result.hasToken;
  } catch (error) {
    return false;
  }
}

/**
 * Start the OAuth login flow
 */
export async function startLogin(): Promise<ApiResponse<{ token: string }>> {
  try {
    console.log('[GatewayClient] Starting OAuth login via IPC...');
    const result = await window.electronAPI.auth.clerkLogin();
    console.log('[GatewayClient] IPC login result:', result.success ? 'SUCCESS' : 'FAILED');

    if (!result.success) {
      if (result.code !== 'AUTH_SUPERSEDED' && result.code !== 'AUTH_CANCELLED' && result.code !== 'AUTH_PENDING') {
        console.error('[GatewayClient] IPC login error:', result.error);
      }
      return {
        success: false,
        error: result.error || 'Login failed',
        code: result.code,
      };
    }

    console.log('[GatewayClient] OAuth flow completed, token received');
    return {
      success: true,
      data: { token: result.token || '' },
    };
  } catch (error) {
    console.error('[GatewayClient] Login exception:', error);
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Login failed',
    };
  }
}

/**
 * Logout the current user
 */
export async function logout(): Promise<ApiResponse<void>> {
  try {
    const result = await window.electronAPI.auth.clerkLogout();

    if (!result.success) {
      return {
        success: false,
        error: result.error || 'Logout failed',
      };
    }

    return {
      success: true,
    };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Logout failed',
    };
  }
}

/**
 * Get the current user's token usage information (via IPC to main process)
 */
export async function getUsage(): Promise<ApiResponse<TokenUsageInfo>> {
  console.log(`[GatewayClient] Fetching token usage via IPC...`);
  try {
    const result = await window.electronAPI.gateway.getUsage();
    console.log(`[GatewayClient] Token usage result:`, result.success ? 'SUCCESS' : 'FAILED', result.data || result.error);
    return result;
  } catch (error) {
    console.error('[GatewayClient] IPC call failed:', error);
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Failed to get token usage'
    };
  }
}

/**
 * Make a chat completion request through the Gemini proxy (via IPC to main process)
 */
export async function geminiChatCompletion(
  request: ChatCompletionRequest
): Promise<ApiResponse<ChatCompletionResponse>> {
  // Console logging for DevTools
  console.log('[GATEWAY_PROXY] 🚀 Gemini chat completion REQUEST:', {
    model: request.model,
    messageCount: request.messages.length,
    temperature: request.temperature,
    max_tokens: request.max_tokens,
    messages: request.messages
  });

  // File logging for persistent logs
  if (window.electronAPI?.logging?.tag) {
    window.electronAPI.logging.tag('GATEWAY_PROXY',
      '🚀 Gemini chat completion REQUEST',
      {
        model: request.model,
        messageCount: request.messages.length,
        temperature: request.temperature,
        max_tokens: request.max_tokens,
        endpoint: GATEWAY_ENDPOINTS.GEMINI_CHAT_COMPLETION,
        messages: request.messages
      }
    );
  }

  const startTime = Date.now();
  // Call main process via IPC - centralized auth and gateway communication
  const result = await window.electronAPI.gateway.geminiChatCompletion(request);
  const duration = Date.now() - startTime;

  if (result.success && result.data) {
    // Console logging for DevTools
    console.log('[GATEWAY_PROXY] ✅ Gemini chat completion RESPONSE SUCCESS:', {
      model: result.data.model,
      response_text: result.data.choices[0]?.message?.content,
      tokens_used: result.data.usage.total_tokens,
      daily_used: result.data.usage_info.daily_used,
      daily_limit: result.data.usage_info.daily_limit,
      daily_remaining: result.data.usage_info.daily_remaining,
      monthly_used: result.data.usage_info.monthly_used,
      monthly_limit: result.data.usage_info.monthly_limit,
      duration_ms: duration
    });

    // File logging for persistent logs
    if (window.electronAPI?.logging?.tag) {
      window.electronAPI.logging.tag('GATEWAY_PROXY',
        '✅ Gemini chat completion RESPONSE SUCCESS',
        {
          model: result.data.model,
          tokens_used: result.data.usage.total_tokens,
          prompt_tokens: result.data.usage.prompt_tokens,
          completion_tokens: result.data.usage.completion_tokens,
          daily_used: result.data.usage_info.daily_used,
          daily_limit: result.data.usage_info.daily_limit,
          daily_remaining: result.data.usage_info.daily_remaining,
          monthly_used: result.data.usage_info.monthly_used,
          monthly_limit: result.data.usage_info.monthly_limit,
          monthly_remaining: result.data.usage_info.monthly_remaining,
          response_text: result.data.choices[0]?.message?.content,
          finish_reason: result.data.choices[0]?.finish_reason,
          duration_ms: duration
        }
      );
    }
  } else {
    // Console logging for DevTools
    console.error('[GATEWAY_PROXY] ❌ Gemini chat completion RESPONSE FAILED:', {
      error: result.error,
      duration_ms: duration
    });

    // File logging for persistent logs
    if (window.electronAPI?.logging?.tag) {
      window.electronAPI.logging.tag('GATEWAY_PROXY',
        '❌ Gemini chat completion RESPONSE FAILED',
        {
          error: result.error,
          duration_ms: duration
        }
      );
    }
  }

  return result;
}

/**
 * Helper function to check if an error is a token limit error
 */
export function isTokenLimitError(error: string | undefined): TokenLimitError | null {
  if (!error) return null;

  try {
    const parsed = JSON.parse(error);
    if (parsed.isTokenLimit && parsed.usageInfo) {
      return parsed as TokenLimitError;
    }
  } catch {
    // Not a JSON error, not a token limit error
  }

  return null;
}

// Re-export types for convenience (they're actually defined in shared/types)
export type {
  GatewayUser,
  TokenUsageInfo,
  ChatMessage,
  ChatCompletionRequest,
  ChatCompletionResponse,
  ApiResponse,
  TokenLimitError
};

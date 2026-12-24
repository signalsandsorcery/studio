/**
 * API client for communicating with sas-gateway backend
 */

import {
  type GatewayUser,
  type TokenUsageInfo,
  type ApiResponse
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

// Re-export types for convenience (they're actually defined in shared/types)
export type {
  GatewayUser,
  TokenUsageInfo,
  ApiResponse
};

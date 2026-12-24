/**
 * Gateway API client for main process (Node.js)
 * Communicates with sas-gateway backend for OpenAI proxy
 */

import { BrowserWindow } from 'electron';
import { Agent } from 'undici';
import {
  type TokenUsageInfo,
  type ChatCompletionRequest,
  type ChatCompletionResponse,
  type ProfileFetchFailureCategory,
  type EmbedTextResponse,
  GATEWAY_URL,
  GATEWAY_ENDPOINTS,
  geminiNativeGenerateContentPath,
} from '../../shared/types/gateway-client.types';
import {
  type LLMToolUseRequest,
  type LLMToolUseResponse,
} from '../../shared/types/plugin-sdk.types';
import { isMockLlmEnabled, mockChatCompletion } from './gateway-client-mock';
import { getValidAuthToken, refreshAccessToken } from '../auth/clerk-oauth';
import { getFunnelId } from '../auth/funnel-id';
import { generationSignal, pauseGeneration } from './generations';
import {
  trackAuthMeFetchFailed,
  trackAuthMeFetchSuccess,
  trackGatewayRequest,
} from './analytics';
import { loadPiAi } from './pi-ai-loader';
import { assertOnline } from './trial-offline';
import type { Model } from './pi-ai-loader';
import {
  buildFunctionNameMapping,
  piContextFromToolUseRequest,
  piOptionsFromToolUseRequest,
  toolUseResponseFromPI,
} from './gemini-3-shim';

/**
 * Build the standard auth headers for any gateway call.
 *
 * Includes Authorization: Bearer <token> and, when present, the
 * X-Funnel-Id correlation header that lets the gateway stitch this call's
 * resulting signup_event row to the funnel that originated it.
 */
function buildAuthHeaders(token: string, contentType?: string): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
  };
  if (contentType) {
    headers['Content-Type'] = contentType;
  }
  const funnelId = getFunnelId();
  if (funnelId) {
    headers['X-Funnel-Id'] = funnelId;
  }
  return headers;
}

// Debounce auth-expired notifications so concurrent failures produce only one toast
let lastAuthExpiredNotification = 0;
const AUTH_EXPIRED_DEBOUNCE_MS = 10_000;

function notifyAuthExpired(): void {
  const now = Date.now();
  if (now - lastAuthExpiredNotification < AUTH_EXPIRED_DEBOUNCE_MS) return;
  lastAuthExpiredNotification = now;
  try {
    const focusedWindow = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];
    if (focusedWindow) {
      console.log('[GATEWAY_PROXY Main] Sending auth-expired event to renderer');
      focusedWindow.webContents.send('auth-expired');
    } else {
      console.warn('[GATEWAY_PROXY Main] No browser window available to send auth-expired event');
    }
  } catch (ipcError) {
    console.error('[GATEWAY_PROXY Main] Failed to send auth-expired event via IPC:', ipcError);
  }
}

/**
 * Auth-error markers that may appear in a gateway response body or in
 * pi-ai's `errorMessage` when the upstream JWT is rejected. The gateway
 * sometimes returns 500 (bug) with the JWT validation reason in the body;
 * pi-ai surfaces the body verbatim in its assembled error message and
 * doesn't include the HTTP status, so the PI tool-use path has to match
 * on body content alone.
 */
const AUTH_EXPIRED_BODY_MARKERS = [
  'token has expired',
  'token verification failed',
  'invalid token',
] as const;

function bodyLooksAuthExpired(body: string): boolean {
  const lower = body.toLowerCase();
  return AUTH_EXPIRED_BODY_MARKERS.some((marker) => lower.includes(marker));
}

/**
 * Check if a 500 error is likely auth-related (gateway bug returning 500 instead of 401)
 */
function isAuthRelatedError(status: number, body: string): boolean {
  if (status !== 500) return false;
  return bodyLooksAuthExpired(body);
}

/** Exported for testing only */
export function _resetAuthDebounce(): void {
  lastAuthExpiredNotification = 0;
}

// Create undici agent with higher connection limits to support concurrent LLM requests
// Default Node.js fetch limits ~6-8 connections per origin, but we need more for:
// - Multiple parallel preset selections (up to 6 per preset request)
// - Concurrent generation requests
// - Phase 1 + Phase 2 preset selection happening in parallel
const httpAgent = new Agent({
  connections: 100,  // Allow up to 100 concurrent connections to gateway
  pipelining: 10     // Allow HTTP pipelining for better throughput
});

// Auth tokens are sourced via getValidAuthToken() (clerk-oauth): it handles the
// child-process CLERK_AUTH_TOKEN env path AND proactively refreshes a
// near-expiry id_token, so a short-lived session doesn't lapse mid-use.


/** Backoff schedule shared by every gateway LLM path. Length = max retries. */
const RETRY_BACKOFFS_MS = [2_000, 5_000, 10_000];

/**
 * The gateway states retryability outright, because it can't be inferred: the
 * error detail is redacted server-side (W5.2), so "Gemini hiccuped" and "this
 * request is malformed" look identical in the body.
 */
const UPSTREAM_TRANSIENT_HEADER = 'x-upstream-transient';

/**
 * The gateway's explicit verdict, or null when it didn't say — an older
 * gateway build predating the header. Callers fall back to status sniffing.
 */
function transientHeaderVerdict(headers: Headers | undefined): boolean | null {
  // Optional-called: a header read must never be the thing that fails the
  // request, and not every Response-shaped object carries a real Headers.
  const raw = headers?.get?.(UPSTREAM_TRANSIENT_HEADER);
  if (raw === null || raw === undefined) return null;
  return raw === '1';
}

/**
 * S-430: transport-level failure markers on the pi-ai (tool-use) path. pi-ai's
 * google provider never calls `onResponse`, so this path has no status and no
 * `X-Upstream-Transient` header to read: when the connection itself drops,
 * all it surfaces is the fetch layer's message. These are the shapes that mean
 * "no HTTP answer arrived", the counterpart of the REST path's verdict that a
 * non-abort `TypeError` from `fetch` is worth another attempt.
 */
const TRANSPORT_FAILURE_MARKERS = ['fetch failed', 'econnreset', 'socket hang up', 'und_err_socket'];

/**
 * True when an error is a transport-level failure (the request never got an
 * HTTP answer). Never true for an HTTP 4xx, whether observed as a status or
 * named in the message. Exported for tests.
 */
export function isTransportFailure(msg: string, status: number): boolean {
  if (status >= 400 && status < 500) return false;
  const lower = msg.toLowerCase();
  if (/\b4\d\d\b/.test(lower)) return false;
  return TRANSPORT_FAILURE_MARKERS.some((m) => lower.includes(m));
}

/** Transport retries allowed per pi-ai call (on top of the 5xx schedule's budget). */
const MAX_TRANSPORT_RETRIES = 1;

/**
 * Did a failed pi-ai message stream ANYTHING before it failed: a token, text,
 * thinking or a tool call? Then a replay could duplicate side effects, so the
 * transport retry is refused.
 */
function piMessageStreamedOutput(message: {
  content?: Array<{ type: string; text?: string; thinking?: string }>;
  usage?: { output?: number; totalTokens?: number };
}): boolean {
  if ((message.usage?.output ?? 0) > 0 || (message.usage?.totalTokens ?? 0) > 0) return true;
  return (message.content ?? []).some(
    (b) =>
      b.type === 'toolCall' ||
      (b.type === 'text' && (b.text ?? '').length > 0) ||
      (b.type === 'thinking' && (b.thinking ?? '').length > 0),
  );
}

/**
 * Make a chat completion request through the Gemini proxy
 */
export async function geminiChatCompletion(
  request: ChatCompletionRequest,
  options?: { timeout_ms?: number }
): Promise<ChatCompletionResponse> {
  // Test bypass: when MOCK_LLM_BACKEND=1, skip the gateway and return a canned response.
  if (isMockLlmEnabled()) {
    return mockChatCompletion(request);
  }
  // S-700 (dev-only, never packaged): SAS_TRIAL_OFFLINE=1 throws TrialOfflineError before any network
  assertOnline('gateway geminiChatCompletion');

  const timing = {
    requestStart: Date.now(),
    authCheck: 0,
    requestPrep: 0,
    networkStart: 0,
    networkEnd: 0,
    responseParseStart: 0,
    responseParseEnd: 0,
    total: 0
  };

  console.log('[GATEWAY_PROXY Main] Gemini chat completion request starting', {
    model: request.model,
    messageCount: request.messages.length,
    temperature: request.temperature,
    max_tokens: request.max_tokens,
    endpoint: `${GATEWAY_URL}${GATEWAY_ENDPOINTS.GEMINI_CHAT_COMPLETION}`
  });

  const token = await getValidAuthToken();
  timing.authCheck = Date.now();

  if (!token) {
    // No token at all → this specific action needs login. Surface inline; do
    // NOT broadcast a global session-expired (that would force the login modal
    // without any network attempt).
    console.error('[GATEWAY_PROXY Main] No auth token available');
    throw new Error('No authentication token available. Please log in.');
  }

  // Transient upstream faults (Google 5xx, timeouts) are routine on the Pro
  // models. This path used to have NO retry — unlike the pi-ai tool-use path
  // below — so a single blip surfaced as a hard "LLM generation failed" and
  // every panel's MIDI generation died on it. Bounded attempts with backoff,
  // so a sustained outage still surfaces rather than hanging for minutes.
  const overallStart = Date.now();
  let lastError: Error | null = null;
  const stopped = generationSignal();

  for (let attempt = 0; attempt <= RETRY_BACKOFFS_MS.length; attempt++) {
    const startTime = Date.now();
    // Tri-state: true/false once the gateway (or a status check) has ruled;
    // null means "not yet determined" so the catch block can classify throws.
    let retryable: boolean | null = null;
    // A 504 is the gateway's OWN upstream timeout (240 s of Gemini thinking
    // already spent). One more try is fair; three more turned a single click
    // into a ~16-minute hang.
    let maxRetries = RETRY_BACKOFFS_MS.length;
    try {
      const controller = new AbortController();
      const timeout = options?.timeout_ms ?? 5 * 60 * 1000; // default 5 minutes
      const timeoutId = setTimeout(() => controller.abort(), timeout);

      timing.requestPrep = Date.now();
      timing.networkStart = Date.now();

      let response: Response;
      try {
        response = await fetch(`${GATEWAY_URL}${GATEWAY_ENDPOINTS.GEMINI_CHAT_COMPLETION}`, {
          method: 'POST',
          headers: buildAuthHeaders(token, 'application/json'),
          body: JSON.stringify(request),
          signal: stopped ? AbortSignal.any([controller.signal, stopped]) : controller.signal,
          // @ts-expect-error - undici types not fully compatible with fetch types
          dispatcher: httpAgent,
        });
      } finally {
        // Cleared in `finally` so a rejected fetch doesn't leave the abort timer
        // armed for the rest of the 5-minute window.
        clearTimeout(timeoutId);
      }

      timing.networkEnd = Date.now();

      const duration = Date.now() - startTime;
      const networkDuration = timing.networkEnd - timing.networkStart;

      console.log('[GATEWAY_PROXY Main] Gemini response received', {
        status: response.status,
        statusText: response.statusText,
        duration_ms: duration,
        attempt: attempt + 1,
        timing_breakdown: {
          auth_check_ms: timing.authCheck - timing.requestStart,
          request_prep_ms: timing.requestPrep - timing.requestStart,
          network_roundtrip_ms: networkDuration
        }
      });

      if (response.status === 401) {
        console.error('[GATEWAY_PROXY Main] 401 Unauthorized - auth expired');
        notifyAuthExpired();
        throw new Error('Authentication expired. Please log in again.');
      }

      if (response.status === 429) {
        console.error('[GATEWAY_PROXY Main] 429 Token limit exceeded');
        const errorData = await response.json();
        const detail = errorData.detail;

        try {
          const focusedWindow = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];
          if (focusedWindow && detail && typeof detail === 'object' &&
              'daily_used' in detail && 'daily_limit' in detail) {
            const usageInfo: TokenUsageInfo = {
              tier: detail.tier || 'unknown',
              tier_display_name: detail.tier || 'Unknown',
              daily_used: detail.daily_used || 0,
              daily_limit: detail.daily_limit || 0,
              daily_remaining: detail.daily_remaining || 0,
              monthly_used: detail.monthly_used || 0,
              monthly_limit: detail.monthly_limit || 0,
              monthly_remaining: detail.monthly_remaining || 0,
              daily_requests: detail.daily_requests || 0,
              monthly_requests: detail.monthly_requests || 0
            };
            console.log('[GATEWAY_PROXY Main] Sending token-limit-exceeded event', usageInfo);
            focusedWindow.webContents.send('token-limit-exceeded', usageInfo);
          }
        } catch (ipcError) {
          console.error('[GATEWAY_PROXY Main] Failed to send toast notification:', ipcError);
        }

        if (detail && typeof detail === 'object' && detail.error) {
          throw new Error(detail.message || 'Token limit exceeded');
        }
        throw new Error('Token limit exceeded. Please try again later.');
      }

      if (!response.ok) {
        const errorText = await response.text();
        // Structural signal first; status sniffing only for pre-header gateways.
        retryable =
          transientHeaderVerdict(response.headers) ??
          isTransientUpstream(errorText, response.status);
        if (response.status === 504) maxRetries = Math.min(maxRetries, 1);
        console.error('[GATEWAY_PROXY Main] Gemini request failed', {
          status: response.status,
          error: errorText,
          retryable,
          attempt: attempt + 1
        });

        if (isAuthRelatedError(response.status, errorText)) {
          console.error('[GATEWAY_PROXY Main] 500 with auth-related body - treating as auth failure');
          notifyAuthExpired();
          retryable = false;
          throw new Error('Authentication expired. Please log in again.');
        }

        throw new Error(`Request failed: ${response.status} - ${errorText}`);
      }

      timing.responseParseStart = Date.now();
      const data = await response.json();
      timing.responseParseEnd = Date.now();
      timing.total = timing.responseParseEnd - timing.requestStart;

      console.log('[GATEWAY_PROXY Main] Gemini chat completion SUCCESS', {
        tokens_used: data.usage.total_tokens,
        prompt_tokens: data.usage.prompt_tokens,
        completion_tokens: data.usage.completion_tokens,
        daily_used: data.usage_info.daily_used,
        daily_limit: data.usage_info.daily_limit,
        duration_ms: duration,
        attempt: attempt + 1
      });

      // Track successful gateway request (anonymous analytics)
      trackGatewayRequest(true);

      return data;
    } catch (error: any) {
      stopped?.throwIfAborted(); // nothing failed: no other try, and no failure is counted
      if (retryable === null) {
        // Nothing ruled yet, so this is a throw rather than an error response.
        // undici rejects with TypeError on connection-level faults
        // (ECONNRESET / ENOTFOUND / socket hang up) — worth another attempt.
        // Our OWN abort is not: it already burned the full timeout budget, and
        // retrying would multiply a 5-minute wait by four.
        retryable = error?.name !== 'AbortError' && error instanceof TypeError;
      }

      if (retryable && attempt < maxRetries) {
        const wait = RETRY_BACKOFFS_MS[attempt];
        console.warn(
          `[GATEWAY_PROXY Main] transient Gemini failure (${error.message?.slice(0, 120)}); ` +
            `retrying in ${wait}ms (attempt ${attempt + 1}/${maxRetries})`
        );
        lastError = error;
        await pauseGeneration(wait);
        continue;
      }

      console.error('[GATEWAY_PROXY Main] Gemini request failed', {
        error: error.message,
        duration_ms: Date.now() - overallStart,
        attempts: attempt + 1
      });
      // Track failed gateway request (anonymous analytics)
      trackGatewayRequest(false);
      throw error;
    }
  }

  // Retries exhausted — surface the last transient failure.
  trackGatewayRequest(false);
  throw lastError ?? new Error('Upstream LLM unavailable after retries');
}

/**
 * User-profile fetch failure carrying the coarse category the renderer's
 * signup gate keys on. The granular analytics categories (http_401 /
 * http_5xx / network / …) stay as trackAuthMeFetchFailed params; this class
 * only distinguishes "signed out" from "couldn't reach the gateway".
 */
export class ProfileFetchError extends Error {
  constructor(
    message: string,
    public readonly category: ProfileFetchFailureCategory
  ) {
    super(message);
    this.name = 'ProfileFetchError';
  }
}

/**
 * Get user profile from gateway.
 *
 * This is the call that triggers the gateway-side `/v1/me` upsert, which is
 * the moment a "signup" actually completes. Phase C2 instruments this so
 * the app's auth funnel terminates here: a successful response closes the
 * loop with `auth_me_fetch_success`, any failure with `auth_me_fetch_failed`
 * carrying a categorized error type.
 *
 * Throws ProfileFetchError so the IPC layer can forward `category` to the
 * renderer's signup gate.
 */
export async function getUserProfile(): Promise<any> {
  // S-700 (dev-only, never packaged): SAS_TRIAL_OFFLINE=1 throws TrialOfflineError before any network
  assertOnline('gateway getUserProfile');
  const token = await getValidAuthToken();

  if (!token) {
    trackAuthMeFetchFailed('no_token');
    throw new ProfileFetchError('No authentication token available. Please log in.', 'no_token');
  }

  const fetchProfile = (authToken: string): Promise<Response> =>
    fetch(`${GATEWAY_URL}${GATEWAY_ENDPOINTS.USER_PROFILE}`, {
      method: 'GET',
      headers: buildAuthHeaders(authToken, 'application/json'),
      // @ts-expect-error - undici types not fully compatible with fetch types
      dispatcher: httpAgent,
    });

  try {
    let response = await fetchProfile(token);

    // 401: attempt ONE silent refresh + retry. This is a BACKGROUND sync
    // (startup / window-focus), so a failure here must NOT broadcast
    // auth-expired / force the login modal — leave the session as-is and let a
    // user-initiated cloud action surface re-login after its own network attempt.
    if (response.status === 401) {
      try {
        const refreshed = await refreshAccessToken();
        response = await fetchProfile(refreshed);
      } catch {
        // refresh unavailable/failed — fall through with the 401 response
      }
    }

    if (response.status === 401) {
      trackAuthMeFetchFailed('http_401');
      throw new ProfileFetchError('Authentication expired. Please log in again.', 'auth');
    }

    if (!response.ok) {
      trackAuthMeFetchFailed(response.status >= 500 ? 'http_5xx' : 'http_4xx');
      throw new ProfileFetchError(
        `Failed to get user profile: ${response.statusText}`,
        'unreachable'
      );
    }

    const data = await response.json();
    trackAuthMeFetchSuccess();
    return data;
  } catch (error) {
    // Already classified above — re-raise with its category intact.
    if (error instanceof ProfileFetchError) {
      throw error;
    }
    // Anything else is a network-layer failure (DNS, refused, aborted, JSON
    // parse) — the gateway was never successfully consulted.
    trackAuthMeFetchFailed('network');
    throw new ProfileFetchError(
      error instanceof Error ? error.message : 'Failed to get user profile',
      'unreachable'
    );
  }
}

/**
 * Embed query texts into the semantic-patch-search vector space (CLAP text tower
 * hosted behind the gateway). Returns L2-normalized vectors plus the model id so
 * the caller can verify it matches the installed index pack.
 *
 * Deliberately quiet on failure semantics: callers treat ANY throw as "semantic
 * retrieval unavailable" and fall back to the local random-preset path, so this
 * function does not broadcast auth-expired or retry beyond one refresh.
 */
export async function embedText(
  texts: string[],
  options: { timeoutMs?: number } = {},
): Promise<EmbedTextResponse> {
  // S-700 (dev-only, never packaged): SAS_TRIAL_OFFLINE=1 throws TrialOfflineError before any network
  assertOnline('gateway embedText');
  const token = await getValidAuthToken();
  if (!token) {
    throw new Error('No authentication token available for embed request');
  }

  // Dev-only escape hatch: point semantic-patch embedding at a local gateway
  // (the rest of the client keeps the compiled-in prod URL).
  const baseUrl = process.env.SAS_GATEWAY_URL ?? GATEWAY_URL;
  const doFetch = (authToken: string): Promise<Response> =>
    fetch(`${baseUrl}${GATEWAY_ENDPOINTS.EMBED_TEXT}`, {
      method: 'POST',
      headers: buildAuthHeaders(authToken, 'application/json'),
      body: JSON.stringify({ texts }),
      signal: AbortSignal.timeout(options.timeoutMs ?? 4_000),
      // @ts-expect-error - undici types not fully compatible with fetch types
      dispatcher: httpAgent,
    });

  let response = await doFetch(token);
  if (response.status === 401) {
    const refreshed = await refreshAccessToken();
    response = await doFetch(refreshed);
  }
  if (!response.ok) {
    throw new Error(`Embed request failed: ${response.status} ${response.statusText}`);
  }
  return (await response.json()) as EmbedTextResponse;
}

/**
 * Get user token usage from gateway
 */
export async function getUserUsage(): Promise<any> {
  // S-700 (dev-only, never packaged): SAS_TRIAL_OFFLINE=1 throws TrialOfflineError before any network
  assertOnline('gateway getUserUsage');
  const token = await getValidAuthToken();

  if (!token) {
    throw new Error('No authentication token available. Please log in.');
  }

  const fetchUsage = (authToken: string): Promise<Response> =>
    fetch(`${GATEWAY_URL}${GATEWAY_ENDPOINTS.USER_USAGE}`, {
      method: 'GET',
      headers: buildAuthHeaders(authToken, 'application/json'),
      // @ts-expect-error - undici types not fully compatible with fetch types
      dispatcher: httpAgent,
    });

  let response = await fetchUsage(token);

  // Background usage poll: silent refresh + retry on 401; never force the modal.
  if (response.status === 401) {
    try {
      const refreshed = await refreshAccessToken();
      response = await fetchUsage(refreshed);
    } catch {
      // refresh unavailable/failed — fall through
    }
  }

  if (response.status === 401) {
    throw new Error('Authentication expired. Please log in again.');
  }

  if (!response.ok) {
    throw new Error(`Failed to get user usage: ${response.statusText}`);
  }

  return await response.json();
}

/**
 * Native Gemini generateContent passthrough.
 *
 * Sends a Gemini-native generateContent body (contents, tools, systemInstruction,
 * generationConfig, etc.) to the gateway, which forwards it verbatim to Google
 * after adding the central API key. Used by `host.generateWithLLMTools` to give
 * agentic plugins (chat panel, etc.) native function-calling without each user
 * needing their own Google API key.
 *
 * Auth: Clerk JWT (handled by `buildAuthHeaders`, same as `geminiChatCompletion`).
 * Errors:
 *  - 401: re-throws as auth-expired and triggers the same UI debounce.
 *  - 429: re-throws as token-limit-exceeded and triggers the same UI toast.
 *  - 5xx / network: re-thrown with status code in the message.
 */
export async function geminiGenerateWithTools(
  request: LLMToolUseRequest,
  options?: { timeout_ms?: number }
): Promise<LLMToolUseResponse> {
  // S-700 (dev-only, never packaged): SAS_TRIAL_OFFLINE=1 throws TrialOfflineError before any network
  assertOnline('gateway geminiGenerateWithTools');
  const token = await getValidAuthToken();
  if (!token) {
    // Missing token → inline "needs login", not a global session-expired broadcast.
    console.error('[GATEWAY_PROXY Main] No auth token available (geminiGenerateWithTools)');
    throw new Error('No authentication token available. Please log in.');
  }

  const url = `${GATEWAY_URL}${geminiNativeGenerateContentPath(request.model)}`;
  const startTime = Date.now();
  const controller = new AbortController();
  const timeoutMs = options?.timeout_ms ?? 5 * 60 * 1000;
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  // Body is the Gemini-native shape minus `model` (which is in the URL path).
  const { model: _model, ...body } = request;
  void _model; // surfaced via URL — silencing the unused warning

  console.log('[GATEWAY_PROXY Main] Gemini generateContent (tool-use) request starting', {
    model: request.model,
    contentCount: request.contents.length,
    toolCount: request.tools?.reduce((acc, t) => acc + t.functionDeclarations.length, 0) ?? 0,
  });

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: buildAuthHeaders(token, 'application/json'),
      body: JSON.stringify(body),
      signal: controller.signal,
      // @ts-expect-error - undici types not fully compatible with fetch types
      dispatcher: httpAgent,
    });
    clearTimeout(timeoutId);

    const duration = Date.now() - startTime;
    console.log('[GATEWAY_PROXY Main] Gemini generateContent response', {
      status: response.status,
      duration_ms: duration,
    });

    if (response.status === 401) {
      console.error('[GATEWAY_PROXY Main] 401 Unauthorized (tool-use) — auth expired');
      notifyAuthExpired();
      throw new Error('Authentication expired. Please log in again.');
    }

    if (response.status === 429) {
      console.error('[GATEWAY_PROXY Main] 429 Token limit exceeded (tool-use)');
      const errorData = await response.json().catch(() => ({}));
      const detail = errorData?.detail;

      try {
        const focusedWindow = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];
        if (focusedWindow && detail && typeof detail === 'object' &&
            'daily_used' in detail && 'daily_limit' in detail) {
          const usageInfo: TokenUsageInfo = {
            tier: detail.tier || 'unknown',
            tier_display_name: detail.tier || 'Unknown',
            daily_used: detail.daily_used || 0,
            daily_limit: detail.daily_limit || 0,
            daily_remaining: detail.daily_remaining || 0,
            monthly_used: detail.monthly_used || 0,
            monthly_limit: detail.monthly_limit || 0,
            monthly_remaining: detail.monthly_remaining || 0,
            daily_requests: detail.daily_requests || 0,
            monthly_requests: detail.monthly_requests || 0,
          };
          focusedWindow.webContents.send('token-limit-exceeded', usageInfo);
        }
      } catch (ipcError) {
        console.error('[GATEWAY_PROXY Main] Failed to send token-limit toast:', ipcError);
      }

      if (detail && typeof detail === 'object' && detail.error) {
        throw new Error(detail.message || 'Token limit exceeded');
      }
      throw new Error('Token limit exceeded. Please try again later.');
    }

    if (!response.ok) {
      const errorText = await response.text();
      console.error('[GATEWAY_PROXY Main] Gemini generateContent failed', {
        status: response.status,
        error: errorText,
      });

      if (isAuthRelatedError(response.status, errorText)) {
        notifyAuthExpired();
        throw new Error('Authentication expired. Please log in again.');
      }

      throw new Error(`Request failed: ${response.status} - ${errorText}`);
    }

    const data: LLMToolUseResponse = await response.json();
    trackGatewayRequest(true);
    return data;
  } catch (error: any) {
    clearTimeout(timeoutId);
    if (error?.name === 'AbortError') {
      throw new Error(`Gemini generateContent timed out after ${timeoutMs}ms`);
    }
    trackGatewayRequest(false);
    throw error;
  }
}

// ----------------------------------------------------------------------------
// pi-ai-driven Gemini tool-use (uses gateway streaming passthrough).
//
// `geminiGenerateWithTools` above hits the gateway's non-streaming
// `:generateContent` endpoint with a hand-rolled fetch. The function below
// goes through the same gateway but via pi-ai's `complete()` helper, which
// uses Google's official @google/genai SDK and consumes the streaming
// `:streamGenerateContent` route. The user-facing API stays a non-streaming
// `Promise<LLMToolUseResponse>` because pi-ai's `complete()` drains the stream
// and returns the final assembled message.
//
// Why the pi-ai runtime is loaded via `./pi-ai-loader` rather than a normal
// `import { complete } from '@earendil-works/pi-ai'`: pi-ai is ESM-only and
// Electron's main process compiles to CommonJS. A static import lowers to
// `require('@earendil-works/pi-ai')` and crashes the process at launch with
// `No "exports" main defined`. The loader uses a dynamic ESM `import()` that
// tsc cannot rewrite, so the package loads at runtime in real ESM mode. This
// is a hard rule — do not reintroduce the static import.
//
// Why both paths exist (legacy fetch + PI): the legacy `geminiGenerateWithTools`
// preserves the rich 401 / 429 / token-limit-exceeded toast UX wired into the
// existing fetch path. pi-ai surfaces less of the upstream HTTP shape, so the
// toast for quota-exhaustion is best-effort here. Once the PI path proves
// stable in production, the legacy function becomes a candidate for deletion.
// ----------------------------------------------------------------------------

/**
 * The Gemini-3 shim (`piContextFromToolUseRequest` /
 * `toolUseResponseFromPI`) used to live inline here; it now lives in
 * `gemini-3-shim.ts`. When Gemini 4 lands, add `gemini-4-shim.ts` and
 * dispatch by model id from this file — DON'T inline the shim back into
 * gateway-client. See C-7 in `docs/chat-cli-architecture.md`.
 */

/**
 * pi-ai variant of `geminiGenerateWithTools`. Same input/output shape; routes
 * through the gateway's `:streamGenerateContent` passthrough via @google/genai.
 *
 * Auth: Bearer JWT injected as a custom HTTP header on the pi-ai Model
 * overlay. The dummy `apiKey` we pass to pi-ai is ignored by the gateway —
 * the gateway re-injects the real central Gemini key before forwarding to
 * Google.
 */
export async function geminiGenerateWithToolsPI(
  request: LLMToolUseRequest,
  options?: { timeout_ms?: number }
): Promise<LLMToolUseResponse> {
  if (isMockLlmEnabled()) {
    // The mock backend doesn't model tool-use yet; fall back to the legacy
    // text-only mock so the e2e CLI tests don't need to know about this path.
    const mock = await mockChatCompletion({
      model: request.model,
      messages: [{ role: 'user', content: 'mock' }],
    });
    return {
      candidates: [
        {
          content: {
            role: 'model',
            parts: [{ text: mock.choices[0]?.message?.content ?? '' }],
          },
          finishReason: 'STOP',
          index: 0,
        },
      ],
      usageMetadata: {
        promptTokenCount: mock.usage.prompt_tokens,
        candidatesTokenCount: mock.usage.completion_tokens,
        totalTokenCount: mock.usage.total_tokens,
      },
    };
  }
  // S-700 (dev-only, never packaged): SAS_TRIAL_OFFLINE=1 throws TrialOfflineError before any network
  assertOnline('gateway geminiGenerateWithToolsPI');

  const token = await getValidAuthToken();
  if (!token) {
    // Missing token → inline "needs login", not a global session-expired broadcast.
    console.error('[GATEWAY_PROXY Main] No auth token available (geminiGenerateWithToolsPI)');
    throw new Error('No authentication token available. Please log in.');
  }

  // Lazy-load pi-ai via the loader shim — see top-of-section note.
  const { complete, getModel } = await loadPiAi();

  // Resolve the model in pi-ai's registry. If unknown, synthesize a minimal
  // Model so unfamiliar / preview ids still work — pi-ai's google provider
  // only needs id/api/baseUrl/headers/maxTokens to route a request.
  // It answers undefined for an id it does not list, whatever its types say.
  const listed = getModel('google', request.model) as Model<'google-generative-ai'> | undefined;
  const baseModel: Model<'google-generative-ai'> = listed ?? {
    id: request.model,
    name: request.model,
    api: 'google-generative-ai',
    provider: 'google',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    reasoning: true, // or a thinking level that the caller sets is left out
    input: ['text', 'image'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1_048_576,
    maxTokens: 8192,
  };

  // Overlay: route through the gateway, attach the user's JWT.
  const customHeaders: Record<string, string> = {
    Authorization: `Bearer ${token}`,
  };
  const funnelId = getFunnelId();
  if (funnelId) {
    customHeaders['X-Funnel-Id'] = funnelId;
  }

  const gatewayModel: Model<'google-generative-ai'> = {
    ...baseModel,
    // pi-ai sets `apiVersion=""` whenever a custom baseUrl is provided, so the
    // SDK constructs URLs as `<baseUrl>/models/<id>:streamGenerateContent` —
    // i.e. baseUrl must include `/v1beta` to land on the gateway's streaming
    // route.
    baseUrl: `${GATEWAY_URL}/v1/gemini/v1beta`,
    headers: { ...(baseModel.headers || {}), ...customHeaders },
  };

  // Registry tool names may contain characters Gemini's function-name
  // grammar rejects (e.g. `plugin:@scope/name:skill`); the shim rewrites
  // them on the way out and this mapping restores them on the way back.
  const nameMapping = buildFunctionNameMapping(request);
  const context = piContextFromToolUseRequest(request, request.model, nameMapping);
  // Context carries no generation settings — temperature / maxOutputTokens /
  // toolConfig are pi-ai OPTIONS, and are silently lost if not passed here.
  const callOptions = piOptionsFromToolUseRequest(request);

  console.log('[GATEWAY_PROXY Main] pi-ai generateContent (tool-use) request starting', {
    model: request.model,
    contentCount: request.contents.length,
    toolCount:
      request.tools?.reduce((acc, t) => acc + t.functionDeclarations.length, 0) ?? 0,
  });

  const startTime = Date.now();
  // Retry transient upstream failures (gemini-2.5-pro hits 503/UNAVAILABLE
  // under load — Errantry composites trip this several times per run). Bounded
  // attempts with exponential backoff so a sustained outage still surfaces.
  // Backoff schedule is shared with geminiChatCompletion (module scope).
  let lastErr: unknown = null;
  let transportRetries = 0;
  // Errors this loop already decided on (thrown from inside the try): the
  // catch below must not re-classify them, or a refused transport retry (output
  // had streamed) would be retried anyway.
  const decided = new WeakSet<object>();
  const stopped = generationSignal();
  for (let attempt = 0; attempt <= RETRY_BACKOFFS_MS.length; attempt++) {
    let observedStatus = 0;
    const attemptStart = Date.now();
    try {
      const message = await complete(gatewayModel, context, {
        ...callOptions,
        // pi-ai requires `apiKey` to construct GoogleGenAI; the gateway
        // overrides it with the real central key, so the value here is
        // intentionally a placeholder.
        apiKey: 'sas-gateway-injected',
        timeoutMs: options?.timeout_ms ?? 5 * 60 * 1000,
        ...(stopped ? { signal: stopped } : {}),
        onResponse: (resp: { status: number }) => {
          observedStatus = resp.status;
          // Surface 401/429 the same way the legacy fetch path does, so the UI
          // toast/login-redirect flows keep working. We don't have access to
          // the parsed body here, so the token-limit toast is fired with a
          // generic shape — better than no toast at all.
          if (resp.status === 401) {
            notifyAuthExpired();
          } else if (resp.status === 429) {
            try {
              const focusedWindow =
                BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];
              if (focusedWindow) {
                focusedWindow.webContents.send('token-limit-exceeded', {
                  tier: 'unknown',
                  tier_display_name: 'Unknown',
                  daily_used: 0,
                  daily_limit: 0,
                  daily_remaining: 0,
                  monthly_used: 0,
                  monthly_limit: 0,
                  monthly_remaining: 0,
                  daily_requests: 0,
                  monthly_requests: 0,
                } satisfies TokenUsageInfo);
              }
            } catch {
              // IPC errors are non-fatal — pi-ai will surface the 429 itself
              // via the AssistantMessage error path.
            }
          }
        },
      });

      stopped?.throwIfAborted(); // a request that was cut off answers a message of its own
      const duration = Date.now() - startTime;
      console.log('[GATEWAY_PROXY Main] pi-ai generateContent response', {
        duration_ms: duration,
        stopReason: message.stopReason,
        tokensUsed: message.usage.totalTokens,
        attempt: attempt + 1,
      });

      if (message.stopReason === 'error') {
        const errMsg = message.errorMessage || 'pi-ai returned an error';
        const lower = errMsg.toLowerCase();
        // Match both the HTTP-style markers pi-ai sometimes includes and the
        // gateway's body-only JWT-rejection messages (e.g. `{"detail":"Token has
        // expired"}`), which pi-ai surfaces verbatim with no status prefix.
        if (
          lower.includes('401') ||
          lower.includes('unauthorized') ||
          lower.includes('authentication') ||
          bodyLooksAuthExpired(errMsg)
        ) {
          notifyAuthExpired();
          trackGatewayRequest(false);
          throw new Error('Authentication expired. Please log in again.');
        }
        if (lower.includes('429') || lower.includes('quota') || lower.includes('limit')) {
          trackGatewayRequest(false);
          throw new Error('Token limit exceeded. Please try again later.');
        }
        if (isTransientUpstream(errMsg, observedStatus) && attempt < RETRY_BACKOFFS_MS.length) {
          const wait = RETRY_BACKOFFS_MS[attempt];
          console.warn(
            `[GATEWAY_PROXY Main] transient upstream failure (status=${observedStatus}, msg="${errMsg.slice(0, 120)}"); ` +
              `retrying in ${wait}ms (attempt ${attempt + 1}/${RETRY_BACKOFFS_MS.length})`,
          );
          await pauseGeneration(wait);
          lastErr = new Error(`Request failed: ${errMsg}`);
          continue;
        }
        // S-430: the connection dropped before any answer (fetch failed /
        // ECONNRESET / socket hang up / UND_ERR_SOCKET). ONE retry, and only
        // when nothing streamed: a replay after a token or a tool call could
        // duplicate side effects.
        if (isTransportFailure(errMsg, observedStatus)) {
          const streamed = piMessageStreamedOutput(message);
          if (!streamed && transportRetries < MAX_TRANSPORT_RETRIES && attempt < RETRY_BACKOFFS_MS.length) {
            transportRetries++;
            const wait = RETRY_BACKOFFS_MS[attempt];
            console.warn(
              `[GATEWAY_PROXY Main] pi-ai transport failure after ${Date.now() - attemptStart}ms with 0 tokens ` +
                `(msg="${errMsg.slice(0, 120)}"); retrying once in ${wait}ms ` +
                `(attempt ${attempt + 1}, transport retry ${transportRetries}/${MAX_TRANSPORT_RETRIES})`,
            );
            await pauseGeneration(wait);
            lastErr = new Error(`Request failed: ${errMsg}`);
            continue;
          }
          console.warn(
            `[GATEWAY_PROXY Main] pi-ai transport failure not retried ` +
              `(${streamed ? 'output had streamed' : 'transport retry already used'}; attempt ${attempt + 1}, ` +
              `msg="${errMsg.slice(0, 120)}")`,
          );
        }
        trackGatewayRequest(false);
        const failed = new Error(`Request failed: ${errMsg}`);
        decided.add(failed);
        throw failed;
      }

      trackGatewayRequest(true);
      return toolUseResponseFromPI(message, nameMapping);
    } catch (error: unknown) {
      stopped?.throwIfAborted();
      const errorMessage = error instanceof Error ? error.message : String(error);
      // Don't retry auth/quota errors — those need user intervention.
      if (/Authentication expired|Token limit exceeded/i.test(errorMessage)) {
        console.error('[GATEWAY_PROXY Main] pi-ai generateContent failed', { error: errorMessage });
        trackGatewayRequest(false);
        throw error;
      }
      if (isTransientUpstream(errorMessage, observedStatus) && attempt < RETRY_BACKOFFS_MS.length) {
        const wait = RETRY_BACKOFFS_MS[attempt];
        console.warn(
          `[GATEWAY_PROXY Main] transient upstream throw (status=${observedStatus}, msg="${errorMessage.slice(0, 120)}"); ` +
            `retrying in ${wait}ms (attempt ${attempt + 1}/${RETRY_BACKOFFS_MS.length})`,
        );
        await pauseGeneration(wait);
        lastErr = error;
        continue;
      }
      // S-430: complete() rejecting outright (nothing streamed, no message) on a
      // transport drop: same one retry. Never an abort, never an error this
      // loop already decided on.
      const isOwnDecision = typeof error === 'object' && error !== null && decided.has(error);
      const isAbort = error instanceof Error && error.name === 'AbortError';
      const causeCode = String((error as { cause?: { code?: unknown } } | null)?.cause?.code ?? '');
      if (
        !isOwnDecision &&
        !isAbort &&
        isTransportFailure(`${errorMessage} ${causeCode}`, observedStatus) &&
        transportRetries < MAX_TRANSPORT_RETRIES &&
        attempt < RETRY_BACKOFFS_MS.length
      ) {
        transportRetries++;
        const wait = RETRY_BACKOFFS_MS[attempt];
        console.warn(
          `[GATEWAY_PROXY Main] pi-ai transport failure (throw) after ${Date.now() - attemptStart}ms ` +
            `(msg="${errorMessage.slice(0, 120)}"); retrying once in ${wait}ms ` +
            `(attempt ${attempt + 1}, transport retry ${transportRetries}/${MAX_TRANSPORT_RETRIES})`,
        );
        await pauseGeneration(wait);
        lastErr = error;
        continue;
      }
      console.error('[GATEWAY_PROXY Main] pi-ai generateContent failed', { error: errorMessage });
      trackGatewayRequest(false);
      throw error;
    }
  }
  // Exhausted retries — surface the last transient error.
  trackGatewayRequest(false);
  throw lastErr instanceof Error
    ? lastErr
    : new Error('Upstream LLM unavailable after retries');
}

/**
 * Classify whether an upstream failure is worth retrying. Gemini's 503
 * "model is overloaded" responses and generic UNAVAILABLE / DEADLINE_EXCEEDED
 * faults are the common Pro-model transient failures we see on Errantry runs.
 */
function isTransientUpstream(msg: string, status: number): boolean {
  if (status === 503 || status === 502 || status === 504) return true;
  const lower = msg.toLowerCase();
  return (
    lower.includes('503') ||
    lower.includes('overload') ||
    lower.includes('unavailable') ||
    lower.includes('deadline') ||
    lower.includes('temporarily')
  );
}


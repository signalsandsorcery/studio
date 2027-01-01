/**
 * Retry behaviour for geminiChatCompletion.
 *
 * This path previously had NO retry at all (unlike the pi-ai tool-use path),
 * so a single transient Google 5xx surfaced as a hard "LLM generation failed"
 * and killed a panel's MIDI generation. Retryability is decided STRUCTURALLY —
 * from the gateway's `X-Upstream-Transient` header — because the response body
 * is redacted server-side and cannot carry the signal.
 *
 * Fake timers throughout: the real backoff schedule is 2s/5s/10s.
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

const mockWebContents = { send: jest.fn() };
const mockBrowserWindow = {
  getFocusedWindow: jest.fn().mockReturnValue({ webContents: mockWebContents }),
  getAllWindows: jest.fn().mockReturnValue([{ webContents: mockWebContents }]),
};
jest.mock('electron', () => ({ BrowserWindow: mockBrowserWindow }));

jest.mock('undici', () => ({ Agent: jest.fn().mockImplementation(() => ({})) }));

const mockGetToken = jest.fn();
jest.mock('../../auth/token-storage', () => ({ getToken: mockGetToken }));

const mockGetValidAuthToken = jest.fn();
const mockRefreshAccessToken = jest.fn();
jest.mock('../../auth/clerk-oauth', () => ({
  getValidAuthToken: mockGetValidAuthToken,
  refreshAccessToken: mockRefreshAccessToken,
}));

const mockGetFunnelId = jest.fn();
jest.mock('../../auth/funnel-id', () => ({ getFunnelId: mockGetFunnelId }));

const mockTrackGatewayRequest = jest.fn();
jest.mock('../analytics', () => ({
  trackGatewayRequest: mockTrackGatewayRequest,
  trackAuthMeFetchSuccess: jest.fn(),
  trackAuthMeFetchFailed: jest.fn(),
}));

jest.mock('../pi-ai-loader', () => ({
  loadPiAi: jest.fn(async () => ({ complete: jest.fn(), getModel: jest.fn() })),
  _resetPiAiCacheForTesting: jest.fn(),
}));

const mockFetch = jest.fn();
global.fetch = mockFetch as unknown as typeof fetch;

import { geminiChatCompletion, _resetAuthDebounce } from '../gateway-client';

const mockRequest = {
  model: 'gemini-2.0-flash',
  messages: [{ role: 'user' as const, content: 'Hello' }],
};

const successBody = {
  id: 'gemini-1',
  model: 'gemini-2.0-flash',
  choices: [{ message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop', index: 0 }],
  usage: { total_tokens: 10, prompt_tokens: 6, completion_tokens: 4 },
  usage_info: { daily_used: 10, daily_limit: 2_000_000 },
};

/** Response stub with a real Headers instance so header reads behave. */
function stubResponse(
  status: number,
  opts: { body?: unknown; text?: string; transient?: '1' | '0' } = {}
) {
  const headers = new Headers();
  if (opts.transient !== undefined) headers.set('X-Upstream-Transient', opts.transient);
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: String(status),
    headers,
    json: jest.fn(async () => opts.body ?? {}),
    text: jest.fn(async () => opts.text ?? ''),
  };
}

/**
 * Let every backoff wait elapse. Total schedule is 2s + 5s + 10s; advance in
 * slices so each awaited continuation gets a chance to schedule the next
 * timer. Callers MUST attach their handler/assertion to the call's promise
 * before draining, or a rejection lands as an unhandled rejection mid-drain.
 */
async function drainBackoff(): Promise<void> {
  for (let i = 0; i < 8; i++) {
    await jest.advanceTimersByTimeAsync(10_000);
  }
}

/** Resolve path: attach first (via the returned promise), then drain. */
async function resolveWithBackoff<T>(promise: Promise<T>): Promise<T> {
  const settled = promise.then(
    (v) => ({ ok: true as const, v }),
    (e) => ({ ok: false as const, e })
  );
  await drainBackoff();
  const outcome = await settled;
  if (!outcome.ok) throw outcome.e;
  return outcome.v;
}

/** Reject path: returns the caught error after the retries have played out. */
async function rejectWithBackoff(promise: Promise<unknown>): Promise<Error> {
  const settled = promise.then(
    () => null,
    (e: Error) => e
  );
  await drainBackoff();
  const err = await settled;
  if (!err) throw new Error('expected the call to reject, but it resolved');
  return err;
}

describe('geminiChatCompletion retry', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    mockGetToken.mockReturnValue('test-token-123');
    mockGetValidAuthToken.mockImplementation(async () => mockGetToken());
    mockRefreshAccessToken.mockRejectedValue(new Error('No refresh token available') as never);
    mockGetFunnelId.mockReturnValue(null);
    mockBrowserWindow.getFocusedWindow.mockReturnValue({ webContents: mockWebContents });
    mockBrowserWindow.getAllWindows.mockReturnValue([{ webContents: mockWebContents }]);
    _resetAuthDebounce();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('retries a transient upstream failure and returns the eventual success', async () => {
    mockFetch
      .mockResolvedValueOnce(stubResponse(503, { text: 'upstream', transient: '1' }) as never)
      .mockResolvedValueOnce(stubResponse(200, { body: successBody }) as never);

    const result = await resolveWithBackoff(geminiChatCompletion(mockRequest));

    expect(result).toEqual(successBody);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    // Only the terminal outcome is reported to analytics.
    expect(mockTrackGatewayRequest).toHaveBeenCalledWith(true);
    expect(mockTrackGatewayRequest).not.toHaveBeenCalledWith(false);
  });

  it('takes an answer that says nothing about usage, and does not ask (and pay) again', async () => {
    const { usage: _usage, usage_info: _info, ...bare } = successBody;
    mockFetch.mockResolvedValue(stubResponse(200, { body: bare }) as never);
    await expect(resolveWithBackoff(geminiChatCompletion(mockRequest))).resolves.toEqual(bare);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('retries an upstream 500 when the gateway marks it transient', async () => {
    // The exact shape of the reported bug: Google 500 surfaced through the
    // gateway. The header is what makes it retryable — 500 alone is not.
    mockFetch
      .mockResolvedValueOnce(stubResponse(500, { text: 'redacted', transient: '1' }) as never)
      .mockResolvedValueOnce(stubResponse(200, { body: successBody }) as never);

    const result = await resolveWithBackoff(geminiChatCompletion(mockRequest));

    expect(result).toEqual(successBody);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('does NOT retry a 500 the gateway marks deterministic', async () => {
    mockFetch.mockResolvedValue(
      stubResponse(500, { text: 'Failed to process Gemini request.', transient: '0' }) as never
    );

    const err = await rejectWithBackoff(geminiChatCompletion(mockRequest));
    expect(err.message).toContain('Request failed: 500');

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockTrackGatewayRequest).toHaveBeenCalledWith(false);
  });

  it('gives up after the bounded number of attempts', async () => {
    mockFetch.mockResolvedValue(
      stubResponse(503, { text: 'still down', transient: '1' }) as never
    );

    const err = await rejectWithBackoff(geminiChatCompletion(mockRequest));
    expect(err.message).toContain('Request failed: 503');

    // 1 initial + 3 retries; a sustained outage must still surface.
    expect(mockFetch).toHaveBeenCalledTimes(4);
    expect(mockTrackGatewayRequest).toHaveBeenCalledWith(false);
  });

  it('never retries auth or quota failures', async () => {
    mockFetch.mockResolvedValue(
      stubResponse(429, {
        body: { detail: { error: true, message: 'Token limit exceeded' } },
      }) as never
    );

    const err = await rejectWithBackoff(geminiChatCompletion(mockRequest));
    expect(err.message).toContain('Token limit exceeded');

    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('does not retry when our own abort fires', async () => {
    // A client-side timeout already consumed the full budget; retrying would
    // multiply a 5-minute wait by four.
    const abortErr = Object.assign(new Error('aborted'), { name: 'AbortError' });
    mockFetch.mockRejectedValue(abortErr as never);

    const err = await rejectWithBackoff(geminiChatCompletion(mockRequest));
    expect(err.message).toContain('aborted');

    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('retries connection-level faults (undici rejects with TypeError)', async () => {
    mockFetch
      .mockRejectedValueOnce(new TypeError('fetch failed') as never)
      .mockResolvedValueOnce(stubResponse(200, { body: successBody }) as never);

    const result = await resolveWithBackoff(geminiChatCompletion(mockRequest));

    expect(result).toEqual(successBody);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('falls back to status sniffing when the gateway sends no header', async () => {
    // Older gateway build: absence of the header must not be read as "transient".
    mockFetch
      .mockResolvedValueOnce(stubResponse(503, { text: 'overloaded' }) as never)
      .mockResolvedValueOnce(stubResponse(200, { body: successBody }) as never);

    const result = await resolveWithBackoff(geminiChatCompletion(mockRequest));

    expect(result).toEqual(successBody);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('does not retry a header-less 500 (pre-header gateway stays conservative)', async () => {
    mockFetch.mockResolvedValue(stubResponse(500, { text: 'Database connection lost' }) as never);

    const err = await rejectWithBackoff(geminiChatCompletion(mockRequest));
    expect(err.message).toContain('Request failed: 500');

    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});

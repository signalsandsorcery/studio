/**
 * A gateway 504 is the gateway's OWN upstream timeout: 240 s of Gemini time
 * already burned. It stays retryable (marked transient), but only ONCE —
 * the full three-retry schedule turned one MIDI click into a ~16-minute hang
 * (2026-09-04 diagnosis). Other transient statuses keep the full schedule.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

const mockWebContents = { send: jest.fn() };
jest.mock('electron', () => ({
  BrowserWindow: {
    getFocusedWindow: jest.fn().mockReturnValue({ webContents: mockWebContents }),
    getAllWindows: jest.fn().mockReturnValue([{ webContents: mockWebContents }]),
  },
}));
jest.mock('undici', () => ({ Agent: jest.fn().mockImplementation(() => ({})) }));
jest.mock('../../auth/token-storage', () => ({ getToken: jest.fn() }));
const mockGetValidAuthToken = jest.fn();
jest.mock('../../auth/clerk-oauth', () => ({
  getValidAuthToken: mockGetValidAuthToken,
  refreshAccessToken: jest.fn(),
}));
jest.mock('../../auth/funnel-id', () => ({ getFunnelId: jest.fn() }));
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

const request = { model: 'best', messages: [{ role: 'user' as const, content: 'Hello' }] };

function stub(status: number, transient: '0' | '1', body: unknown = 'redacted') {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: String(status),
    headers: new Headers({ 'x-upstream-transient': transient }),
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    json: async () => body,
  };
}

const success = {
  id: 'gemini-1',
  choices: [{ message: { content: 'ok' } }],
  usage: { total_tokens: 3, prompt_tokens: 2, completion_tokens: 1 },
  usage_info: { daily_used: 3, daily_limit: 100 },
};

/** Drive the promise through every backoff timer (2s/5s/10s) with fake time. */
async function settle<T>(p: Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: Error }> {
  const tracked = p.then(
    (value) => ({ ok: true as const, value }),
    (error: Error) => ({ ok: false as const, error }),
  );
  for (let i = 0; i < 6; i++) await jest.advanceTimersByTimeAsync(10_000);
  return tracked;
}

describe('geminiChatCompletion — 504 retry budget', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    _resetAuthDebounce();
    mockGetValidAuthToken.mockResolvedValue('tok' as never);
    delete process.env.MOCK_LLM_BACKEND;
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('retries a transient 504 exactly once', async () => {
    mockFetch.mockResolvedValue(stub(504, '1') as never);
    const r = await settle(geminiChatCompletion(request));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toContain('Request failed: 504');
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(mockTrackGatewayRequest).toHaveBeenCalledWith(false);
  });

  it('a single 504 followed by success still succeeds', async () => {
    mockFetch
      .mockResolvedValueOnce(stub(504, '1') as never)
      .mockResolvedValueOnce(stub(200, '0', success) as never);
    const r = await settle(geminiChatCompletion(request));
    expect(r.ok).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('keeps the full schedule for other transient statuses', async () => {
    mockFetch.mockResolvedValue(stub(503, '1') as never);
    const r = await settle(geminiChatCompletion(request));
    expect(r.ok).toBe(false);
    expect(mockFetch).toHaveBeenCalledTimes(4);
  });
});

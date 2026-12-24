/**
 * S-430: one bounded retry for TRANSPORT-level failures on the pi-ai
 * (tool-use) path.
 *
 * Seen 2026-10-28 20:37: a 44.7 s tool-use call ended with pi-ai stopReason
 * "error", errorMessage "fetch failed", 0 tokens, on attempt 1, and the panel
 * got LLM_UNAVAILABLE. The connection dropped before any byte of the answer
 * arrived, so a second attempt is safe. The retry is refused when:
 *   - the failure is not transport-level (an HTTP status, 4xx especially);
 *   - any token streamed or any tool call / text was emitted (a replay could
 *     duplicate side effects downstream);
 *   - the one transport retry was already spent.
 *
 * pi-ai is mocked at the loader boundary; no network, fake timers for the
 * shared 2 s / 5 s / 10 s backoff.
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
jest.mock('../../auth/clerk-oauth', () => ({
  getValidAuthToken: mockGetValidAuthToken,
  refreshAccessToken: jest.fn(),
}));

jest.mock('../../auth/funnel-id', () => ({ getFunnelId: jest.fn(() => null) }));

const mockTrackGatewayRequest = jest.fn();
jest.mock('../analytics', () => ({
  trackGatewayRequest: mockTrackGatewayRequest,
  trackAuthMeFetchSuccess: jest.fn(),
  trackAuthMeFetchFailed: jest.fn(),
}));

const mockPiComplete = jest.fn();
const mockPiGetModel = jest.fn();
jest.mock('../pi-ai-loader', () => ({
  loadPiAi: jest.fn(async () => ({ complete: mockPiComplete, getModel: mockPiGetModel })),
  _resetPiAiCacheForTesting: jest.fn(),
}));

import { execFileSync } from 'node:child_process';
import { resolveModelId } from '../../../shared/config/llm-models';
import { geminiGenerateWithToolsPI, isTransportFailure, _resetAuthDebounce } from '../gateway-client';
import type { LLMToolUseRequest } from '../../../shared/types/plugin-sdk.types';

// Not a registry id on purpose: the model is opaque to this path (unknown ids
// get a synthesized Model), and real ids live only in llm-models.ts.
const MODEL = 'test-tool-use-model';

const request: LLMToolUseRequest = {
  model: MODEL,
  contents: [{ role: 'user', parts: [{ text: 'Make a bassline' }] }],
  tools: [
    {
      functionDeclarations: [
        { name: 'add_notes', description: 'Add notes', parameters: { type: 'object', properties: {} } },
      ],
    },
  ],
};

type Block =
  | { type: 'text'; text: string }
  | { type: 'thinking'; thinking: string }
  | { type: 'toolCall'; id: string; name: string; arguments: Record<string, unknown> };

function piMessage(opts: {
  stopReason?: 'stop' | 'error' | 'toolUse';
  errorMessage?: string;
  content?: Block[];
  output?: number;
  totalTokens?: number;
}) {
  return {
    role: 'assistant' as const,
    api: 'google-generative-ai',
    provider: 'google',
    model: MODEL,
    content: opts.content ?? [],
    usage: {
      input: 0,
      output: opts.output ?? 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: opts.totalTokens ?? 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: opts.stopReason ?? 'stop',
    ...(opts.errorMessage ? { errorMessage: opts.errorMessage } : {}),
    timestamp: 0,
  };
}

const ok = () =>
  piMessage({ content: [{ type: 'text', text: 'done' }], output: 3, totalTokens: 10 });
const transportError = (msg = 'fetch failed', extra: Partial<Parameters<typeof piMessage>[0]> = {}) =>
  piMessage({ stopReason: 'error', errorMessage: msg, ...extra });

/** Run the call while advancing fake timers through every backoff. */
async function run() {
  const settled = geminiGenerateWithToolsPI(request).then(
    (value) => ({ ok: true as const, value }),
    (error: Error) => ({ ok: false as const, error }),
  );
  for (let i = 0; i < 10; i++) await jest.advanceTimersByTimeAsync(10_000);
  return settled;
}

describe('S-430 pi-ai transport retry', () => {
  let warn: jest.SpiedFunction<typeof console.warn>;

  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    mockPiComplete.mockReset();
    mockGetToken.mockReturnValue('tok');
    mockGetValidAuthToken.mockImplementation(async () => mockGetToken());
    mockPiGetModel.mockReturnValue(undefined);
    _resetAuthDebounce();
    warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it.each(['fetch failed', 'read ECONNRESET', 'socket hang up', 'SocketError: other side closed (UND_ERR_SOCKET)'])(
    'retries once after a 0-token "%s" and returns the second answer',
    async (msg) => {
      mockPiComplete.mockResolvedValueOnce(transportError(msg) as never).mockResolvedValueOnce(ok() as never);

      const r = await run();

      expect(r.ok).toBe(true);
      expect(mockPiComplete).toHaveBeenCalledTimes(2);
      expect(mockTrackGatewayRequest).toHaveBeenCalledTimes(1);
      expect(mockTrackGatewayRequest).toHaveBeenCalledWith(true);
      const logged = warn.mock.calls.map((c: unknown[]) => String(c[0])).join('\n');
      expect(logged).toMatch(/transport failure/);
      expect(logged).toMatch(/attempt 1/);
    },
  );

  it('a model that the library does not list, as the light one, is asked all the same, with the thinking level it was given', async () => {
    const light = resolveModelId('lightweight');
    const known = "import('@earendil-works/pi-ai').then((m) => console.log(typeof m.getModel('google', process.argv[1])))";
    expect(execFileSync(process.execPath, ['-e', known, 'no-such-model'], { encoding: 'utf8' }).trim()).toBe('undefined');
    mockPiComplete.mockResolvedValue(ok() as never);
    jest.useRealTimers();
    await geminiGenerateWithToolsPI({ ...request, model: light, generationConfig: { thinkingLevel: 'LOW' } });
    const [model, , options] = mockPiComplete.mock.calls[0] as [Record<string, unknown>, unknown, Record<string, unknown>];
    expect(model).toMatchObject({ id: light, api: 'google-generative-ai', provider: 'google', reasoning: true, baseUrl: expect.stringMatching(/\/v1\/gemini\/v1beta$/) });
    expect(options).toMatchObject({ thinking: { enabled: true, level: 'LOW' } });
  });

  it.each([
    [401, 'Not today.', 'SIGNED_OUT'], [429, 'Not today.', 'LIMIT'], [429, '{"error":"daily_limit_exceeded"}', 'DAILY_LIMIT'],
    [400, 'The input is over the token limit of this model.', undefined], [400, 'No authentication quota 401 429', undefined], [0, 'quota exceeded', 'LIMIT'],
  ])('a refusal is known by the status that came with it, and by words only without one: %i %s', async (status, words, code) => {
    mockPiComplete.mockImplementation((async (_model: unknown, _context: unknown, options: { onResponse(answer: { status: number }): void }) => {
      if (status) options.onResponse({ status });
      return piMessage({ stopReason: 'error', errorMessage: words });
    }) as never);
    const answer = await run();
    if (answer.ok) throw Error('it was not refused');
    expect((answer.error as { code?: string }).code).toBe(code);
  });

  it('retries at most ONCE for transport failures (a second drop surfaces)', async () => {
    mockPiComplete.mockResolvedValue(transportError() as never);

    const r = await run();

    expect(r.ok).toBe(false);
    expect(mockPiComplete).toHaveBeenCalledTimes(2);
    if (!r.ok) expect(r.error.message).toBe('Request failed: fetch failed');
  });

  it('waits the first shared backoff (2 s) before the retry', async () => {
    mockPiComplete.mockResolvedValueOnce(transportError() as never).mockResolvedValueOnce(ok() as never);

    const p = geminiGenerateWithToolsPI(request);
    await jest.advanceTimersByTimeAsync(1_900);
    expect(mockPiComplete).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(200);
    expect(mockPiComplete).toHaveBeenCalledTimes(2);
    await expect(p).resolves.toBeDefined();
  });

  it('does NOT retry once a tool call was emitted', async () => {
    mockPiComplete.mockResolvedValueOnce(
      transportError('fetch failed', {
        content: [{ type: 'toolCall', id: 't1', name: 'add_notes', arguments: {} }],
      }) as never,
    );

    const r = await run();

    expect(r.ok).toBe(false);
    expect(mockPiComplete).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['text streamed', { content: [{ type: 'text', text: 'Here is' } as Block] }],
    ['thinking streamed', { content: [{ type: 'thinking', thinking: 'hmm' } as Block] }],
    ['output tokens counted', { output: 5 }],
    ['total tokens counted', { totalTokens: 120 }],
  ])('does NOT retry once anything streamed (%s)', async (_label, extra) => {
    mockPiComplete.mockResolvedValueOnce(transportError('socket hang up', extra) as never);

    const r = await run();

    expect(r.ok).toBe(false);
    expect(mockPiComplete).toHaveBeenCalledTimes(1);
  });

  it('does NOT retry an HTTP 4xx', async () => {
    mockPiComplete.mockResolvedValueOnce(
      transportError('400 Bad Request: fetch failed to validate schema') as never,
    );

    const r = await run();

    expect(r.ok).toBe(false);
    expect(mockPiComplete).toHaveBeenCalledTimes(1);
  });

  it('does NOT retry a plain non-transport error', async () => {
    mockPiComplete.mockResolvedValueOnce(transportError('Invalid JSON payload received') as never);

    const r = await run();

    expect(r.ok).toBe(false);
    expect(mockPiComplete).toHaveBeenCalledTimes(1);
  });

  it('a transport drop does not eat the 5xx retry budget', async () => {
    mockPiComplete
      .mockResolvedValueOnce(transportError() as never)
      .mockResolvedValueOnce(transportError('503 UNAVAILABLE: model overloaded') as never)
      .mockResolvedValueOnce(ok() as never);

    const r = await run();

    expect(r.ok).toBe(true);
    expect(mockPiComplete).toHaveBeenCalledTimes(3);
  });

  it('retries once when complete() itself throws a 0-byte TypeError("fetch failed")', async () => {
    mockPiComplete
      .mockRejectedValueOnce(new TypeError('fetch failed') as never)
      .mockResolvedValueOnce(ok() as never);

    const r = await run();

    expect(r.ok).toBe(true);
    expect(mockPiComplete).toHaveBeenCalledTimes(2);
  });

  it('never retries an aborted call', async () => {
    const abort = Object.assign(new Error('fetch failed'), { name: 'AbortError' });
    mockPiComplete.mockRejectedValueOnce(abort as never);

    const r = await run();

    expect(r.ok).toBe(false);
    expect(mockPiComplete).toHaveBeenCalledTimes(1);
  });
});

describe('isTransportFailure', () => {
  it.each([
    ['fetch failed', 0, true],
    ['Request failed: fetch failed', 0, true],
    ['read ECONNRESET', 0, true],
    ['socket hang up', 0, true],
    ['UND_ERR_SOCKET', 0, true],
    ['fetch failed', 400, false],
    ['fetch failed', 429, false],
    ['got status: 404 Not Found. fetch failed', 0, false],
    ['503 UNAVAILABLE', 503, false],
    ['model is overloaded', 0, false],
    ['', 0, false],
  ])('%j (status %d) -> %s', (msg, status, expected) => {
    expect(isTransportFailure(msg as string, status as number)).toBe(expected);
  });
});

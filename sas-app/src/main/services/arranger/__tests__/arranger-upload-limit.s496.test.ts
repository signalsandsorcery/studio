/**
 * S-496 (doc 12 §8.2): a 429 that names a plan limit carries it on GatewayBusyError (`limit`), for the core push to
 * word. Legacy pin: the error's type and message are exactly as before (the legacy push still says "busy").
 */
jest.mock('../../../auth/clerk-oauth', () => ({
  getValidAuthToken: jest.fn(),
}));

import { getValidAuthToken } from '../../../auth/clerk-oauth';
import { GatewayBusyError, beginPush } from '../upload-client';

const mockToken = getValidAuthToken as jest.MockedFunction<typeof getValidAuthToken>;
const realFetch = global.fetch;
let fetchMock: jest.Mock;

function jsonResponse(status: number, body: unknown): Response {
  return { ok: status < 400, status, headers: new Headers(), text: async () => JSON.stringify(body) } as unknown as Response;
}

beforeEach(() => {
  fetchMock = jest.fn();
  global.fetch = fetchMock as unknown as typeof fetch;
  mockToken.mockResolvedValue('tok-123');
});

afterEach(() => {
  global.fetch = realFetch;
  jest.clearAllMocks();
});

describe('beginPush on a plan-limit 429', () => {
  it('is still GatewayBusyError with the legacy message, and carries the limit detail', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(429, { detail: { error: 'arranger_project_limit_exceeded', message: 'Project limit reached for your Free plan (3). Delete a project to connect a new one.', limit: 3 } })
    );
    const err = (await beginPush('doc', 'T', {} as Parameters<typeof beginPush>[2]).catch((e: unknown) => e)) as GatewayBusyError;
    expect(err).toBeInstanceOf(GatewayBusyError);
    expect(err.message).toBe('The cloud is busy (POST /v1/arranger/bundles): try again shortly.');
    expect(err.limit).toEqual({ error: 'arranger_project_limit_exceeded', message: 'Project limit reached for your Free plan (3). Delete a project to connect a new one.', limit: 3 });
  });

  it('a rate-limit 429 has no limit detail', async () => {
    fetchMock.mockResolvedValue(jsonResponse(429, { detail: 'busy' }));
    const err = (await beginPush('doc', 'T', {} as Parameters<typeof beginPush>[2]).catch((e: unknown) => e)) as GatewayBusyError;
    expect(err).toBeInstanceOf(GatewayBusyError);
    expect(err.limit).toBeNull();
  });
});

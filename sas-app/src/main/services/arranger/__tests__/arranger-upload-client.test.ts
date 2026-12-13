
jest.mock('../../../auth/clerk-oauth', () => ({
  getValidAuthToken: jest.fn(),
}));

import { getValidAuthToken } from '../../../auth/clerk-oauth';
import {
  ArrangerAuthError,
  GatewayBusyError,
  IncompletePushError,
  beginPush,
  finalizePush,
  putBlob,
} from '../upload-client';
import { BlobUploader } from '../sync/blob-uploader';

const mockToken = getValidAuthToken as jest.MockedFunction<typeof getValidAuthToken>;

const realFetch = global.fetch;
let fetchMock: jest.Mock;

beforeEach(() => {
  fetchMock = jest.fn();
  global.fetch = fetchMock as unknown as typeof fetch;
  mockToken.mockResolvedValue('tok-123');
});

afterEach(() => {
  global.fetch = realFetch;
  jest.clearAllMocks();
});

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

describe('beginPush', () => {
  it('POSTs the manifest with a bearer token and returns the plan', async () => {
    const plan = {
      bundle_id: 'b1', project_id: 'p1', state: 'uploading', bundle_hash: 'h',
      upload: [], skipped: [], expires_in_seconds: 3600,
    };
    fetchMock.mockResolvedValue(jsonResponse(200, plan));

    const result = await beginPush('doc-1', 'My Project', { fake: true } as never);
    expect(result).toEqual(plan);

    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toMatch(/\/v1\/arranger\/bundles$/);
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('Bearer tok-123');
    expect(JSON.parse(init.body)).toMatchObject({ document_id: 'doc-1', title: 'My Project' });
  });

  it('throws ArrangerAuthError when signed out or on 401', async () => {
    mockToken.mockResolvedValue(null);
    await expect(beginPush('d', 't', {} as never)).rejects.toBeInstanceOf(ArrangerAuthError);

    mockToken.mockResolvedValue('tok');
    fetchMock.mockResolvedValue(jsonResponse(401, {}));
    await expect(beginPush('d', 't', {} as never)).rejects.toBeInstanceOf(ArrangerAuthError);
  });
});

describe('finalizePush', () => {
  it('surfaces bundle_incomplete 409s as IncompletePushError with the missing list', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(409, {
        detail: {
          error: 'bundle_incomplete',
          missing: [{ sha256: 'x'.repeat(64), reason: 'not_uploaded' }],
        },
      })
    );
    const err = await finalizePush('b1').catch((e) => e);
    expect(err).toBeInstanceOf(IncompletePushError);
    expect((err as IncompletePushError).missing).toHaveLength(1);
  });

  it('D-089 2a: a 429 is GatewayBusyError (calm, retryable), with Retry-After when the gateway says', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 429, headers: new Headers({ 'retry-after': '7' }), text: async () => 'slow down' } as unknown as Response);
    const err = await finalizePush('b1', { sync: true }).catch((e) => e);
    expect(err).toBeInstanceOf(GatewayBusyError);
    expect((err as GatewayBusyError).retryAfterMs).toBe(7000);
    fetchMock.mockResolvedValue(jsonResponse(429, { detail: 'busy' }));
    const bare = await beginPush('doc', 'T', {} as Parameters<typeof beginPush>[2]).catch((e) => e);
    expect(bare).toBeInstanceOf(GatewayBusyError);
    expect((bare as GatewayBusyError).retryAfterMs).toBeNull();
  });
});

describe('putBlob (D-089 phase 1: delegated to the streaming upload process)', () => {
  // The HTTP behaviour (streaming, retries, 4xx, cap, abort) is covered against a real server in
  // sync/__tests__/blob-uploader.test.ts; here: putBlob hands the job to the shared uploader, as-is.
  it('hands the URL, the file and the pace to the shared uploader — never fetching in this process', async () => {
    const put = jest.spyOn(BlobUploader.prototype, 'put').mockResolvedValue(undefined);
    await putBlob('https://tigris.test/blob?sig=1', '/tmp/stem.wav');
    await putBlob('https://tigris.test/blob?sig=2', '/tmp/stem2.wav', { capBps: 1024 });
    expect(put.mock.calls[0]).toEqual(['https://tigris.test/blob?sig=1', '/tmp/stem.wav', {}]);
    expect(put.mock.calls[1]).toEqual(['https://tigris.test/blob?sig=2', '/tmp/stem2.wav', { capBps: 1024 }]);
    expect(fetchMock).not.toHaveBeenCalled();
    put.mockRestore();
  });
});

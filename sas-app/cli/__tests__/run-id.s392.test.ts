/**
 * @jest-environment node
 *
 * S-392: the in-tree `sas` CLI sends `X-SAS-Run-Id` from SAS_RUN_ID on every call, and nothing when it is unset
 * (exactly as before).
 */
import { ApiClient } from '../api-client';

describe('CLI run binding (S-392)', () => {
  const prev = process.env.SAS_RUN_ID;
  afterEach(() => {
    if (prev === undefined) delete process.env.SAS_RUN_ID;
    else process.env.SAS_RUN_ID = prev;
    jest.restoreAllMocks();
  });

  it('adds X-SAS-Run-Id only when SAS_RUN_ID is set', async () => {
    const calls: Headers[] = [];
    jest.spyOn(global, 'fetch').mockImplementation(async (_url: string | URL | Request, init?: RequestInit) => {
      calls.push(new Headers(init?.headers));
      return new Response(JSON.stringify({ success: true, data: { status: 'ok', timestamp: 't' } }), { status: 200 });
    });
    delete process.env.SAS_RUN_ID;
    await new ApiClient('http://127.0.0.1:1').execute('x', {});
    process.env.SAS_RUN_ID = ' run_abc ';
    await new ApiClient('http://127.0.0.1:1', 'sas_tok').execute('x', {});
    expect(calls[0].get('X-SAS-Run-Id')).toBeNull();
    expect(calls[1].get('X-SAS-Run-Id')).toBe('run_abc');
    expect(calls[1].get('Authorization')).toBe('Bearer sas_tok');
  });
});

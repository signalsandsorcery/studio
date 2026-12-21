/** @jest-environment jsdom */
import { recordDiagnostic, startDiagnostics } from '../browserDiagnostics';

describe('browser developer diagnostics', () => {
  const originalFetch = global.fetch;
  const originalUuid = crypto.randomUUID;
  const send = jest.fn();
  let dispose: () => void;

  beforeEach(() => {
    jest.useFakeTimers();
    send.mockReset();
    global.fetch = send;
    Object.defineProperty(crypto, 'randomUUID', { configurable: true, value: () => 'fixture' });
    window.__SAS_CLERK_GET_TOKEN__ = async () => 'test-only';
  });

  afterEach(() => {
    dispose();
    jest.useRealTimers();
    global.fetch = originalFetch;
    Object.defineProperty(crypto, 'randomUUID', { configurable: true, value: originalUuid });
    delete window.__SAS_CLERK_GET_TOKEN__;
  });

  it('drops the oldest entries under pressure and sends bounded, ordered batches', async () => {
    send.mockResolvedValue({ ok: true, status: 204 });
    dispose = startDiagnostics(jest.fn());
    for (let i = 0; i < 140; i++) recordDiagnostic('api_duration', i);
    await jest.advanceTimersByTimeAsync(6000);
    const batches = send.mock.calls.map(([, init]) => JSON.parse(init.body));
    expect(batches.map(batch => batch.events.length)).toEqual([32, 32, 32, 32]);
    expect(batches[0].events[0].seq).toBe(14);
    expect(batches[3].events[31].seq).toBe(141);
  });

  it('halts on rejected authorization and never transmits exception text', async () => {
    const report = jest.fn();
    send.mockResolvedValue({ ok: false, status: 403 });
    dispose = startDiagnostics(report);
    window.dispatchEvent(new ErrorEvent('error', { message: 'sensitive text' }));
    await jest.advanceTimersByTimeAsync(1500);
    expect(report).toHaveBeenCalledWith('unavailable');
    expect(send.mock.calls[0][1].body).toContain('window_error');
    expect(send.mock.calls[0][1].body).not.toContain('sensitive');
    recordDiagnostic('deck_play');
    await jest.advanceTimersByTimeAsync(5000);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('retries a stalled token lookup and ignores its late result', async () => {
    let late!: (token: string) => void;
    window.__SAS_CLERK_GET_TOKEN__ = () => new Promise(resolve => { late = resolve; });
    send.mockResolvedValue({ ok: true, status: 204 });
    const report = jest.fn();
    dispose = startDiagnostics(report);
    await jest.advanceTimersByTimeAsync(11000);
    expect(report).toHaveBeenCalledWith('retrying');
    window.__SAS_CLERK_GET_TOKEN__ = async () => 'fresh';
    await jest.advanceTimersByTimeAsync(2000);
    late('stale');
    await jest.advanceTimersByTimeAsync(1000);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][1].headers.Authorization).toBe('Bearer fresh');
  });

  it('prevents an upload if consent ends while authentication is pending', async () => {
    let provideToken!: (token: string) => void;
    window.__SAS_CLERK_GET_TOKEN__ = () => new Promise(resolve => { provideToken = resolve; });
    dispose = startDiagnostics(jest.fn());
    await jest.advanceTimersByTimeAsync(1000);
    dispose();
    provideToken('expired');
    await jest.advanceTimersByTimeAsync(5000);
    expect(send).not.toHaveBeenCalled();
  });
});

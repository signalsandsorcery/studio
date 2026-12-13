/**
 * S-610: auth:clerk-login — a double-click attaches to the in-flight attempt (one browser tab); a later
 * Sign in supersedes it (the old caller resolves AUTH_SUPERSEDED, not a failure); late callbacks reach
 * every window as `auth-late-callback`.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
const mockSend = jest.fn();
jest.mock('electron', () => ({
  ipcMain: { handle: (ch: string, fn: (...args: unknown[]) => Promise<unknown>) => handlers.set(ch, fn) },
  clipboard: { writeText: jest.fn() },
  BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: mockSend } }] },
}));
jest.mock('../../services/analytics', () => ({
  trackAuthLoginStarted: jest.fn(),
  trackAuthLoginSuccess: jest.fn(),
  trackAuthLoginFailed: jest.fn(),
  trackAuthLogout: jest.fn(),
}));

type Deferred = { promise: Promise<string>; resolve: (t: string) => void; reject: (e: Error) => void };
const flows: Deferred[] = [];
let lateListener: ((reason: string) => void) | null = null;
jest.mock('../../auth/clerk-oauth', () => ({
  startOAuthFlow: jest.fn(() => {
    let resolve!: (t: string) => void;
    let reject!: (e: Error) => void;
    const promise = new Promise<string>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    flows.push({ promise, resolve, reject });
    return promise;
  }),
  setLateCallbackListener: (fn: (reason: string) => void) => {
    lateListener = fn;
  },
  cancelOAuthFlow: jest.fn(),
}));
jest.mock('../../auth/token-storage', () => ({ storeToken: jest.fn() }));

import { registerAuthGatewayHandlers } from '../auth-gateway';

function ended(reason: string): Error {
  return Object.assign(new Error(`ended: ${reason}`), { reason });
}

describe('auth:clerk-login (S-610)', () => {
  let now = 1_000_000;
  let dateSpy: jest.SpiedFunction<typeof Date.now>;
  beforeEach(async () => {
    handlers.clear();
    flows.length = 0;
    mockSend.mockClear();
    dateSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    registerAuthGatewayHandlers();
    await new Promise((r) => setTimeout(r, 0)); // the late-listener registration (dynamic import)
  });
  afterEach(() => dateSpy.mockRestore());

  const login = (): Promise<unknown> => handlers.get('auth:clerk-login')!();

  it('a double-click (within 2 s) shares one attempt: one browser flow, same result', async () => {
    const a = login();
    now += 500;
    const b = login();
    await new Promise((r) => setTimeout(r, 0));
    expect(flows).toHaveLength(1);
    flows[0].resolve('tok');
    await expect(a).resolves.toMatchObject({ success: true });
    await expect(b).resolves.toMatchObject({ success: true });
  });

  it('a later Sign in starts a new flow; the old caller gets AUTH_SUPERSEDED', async () => {
    const a = login();
    await new Promise((r) => setTimeout(r, 0));
    now += 30_000;
    const b = login();
    await new Promise((r) => setTimeout(r, 0));
    expect(flows).toHaveLength(2);
    flows[0].reject(ended('superseded'));
    await expect(a).resolves.toMatchObject({ success: false, code: 'AUTH_SUPERSEDED' });
    flows[1].resolve('tok-2');
    await expect(b).resolves.toMatchObject({ success: true });
  });

  it('an expired flow is a real failure the renderer shows (AUTH_EXPIRED)', async () => {
    const a = login();
    await new Promise((r) => setTimeout(r, 0));
    flows[0].reject(ended('expired'));
    await expect(a).resolves.toMatchObject({ success: false, code: 'AUTH_EXPIRED' });
  });

  it('late callbacks are broadcast to the windows as auth-late-callback', () => {
    expect(lateListener).not.toBeNull();
    lateListener!('superseded');
    expect(mockSend).toHaveBeenCalledWith('auth-late-callback', { reason: 'superseded' });
  });
});

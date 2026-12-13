/**
 * @jest-environment node
 *
 * S-700: SAS_TRIAL_OFFLINE=1 (dev-only) keeps a trial app off the network: the gateway client and Clerk throw the
 * typed TrialOfflineError before any fetch, a pack download answers a refusal, one log line each. Unset or packaged:
 * inert. `fetch` is a spy that fails the test if reached while offline.
 */
import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';

const mockPackaged = { value: false };
jest.mock('electron', () => ({
  app: {
    get isPackaged(): boolean {
      return mockPackaged.value;
    },
    getPath: (): string => '/nonexistent-s700',
    getVersion: (): string => '0.0.0',
  },
  shell: { openExternal: jest.fn() },
  BrowserWindow: { getAllWindows: (): unknown[] => [] },
}));
jest.mock('../../auth/token-storage', () => ({
  storeToken: jest.fn(),
  storeRefreshToken: jest.fn(),
  getRefreshToken: (): string => 'refresh',
  getToken: (): string => 'token',
  getTokenExpiry: (): number => Math.floor(Date.now() / 1000) + 3600,
}));

import {
  TRIAL_OFFLINE,
  TRIAL_OFFLINE_BOOT_LINE,
  TRIAL_OFFLINE_ENV,
  TrialOfflineError,
  assertOnline,
  installOfflineSessionGuard,
  offlineRequestVerdict,
  type OfflineGuardSession,
  logTrialOfflineBootLine,
  refuseOffline,
  _resetTrialOfflineForTests,
} from '../trial-offline';
import { oneSwitch } from '../trial-dev-gate';
import { getUserProfile, embedText } from '../gateway-client';
import { refreshAccessToken, startOAuthFlow } from '../../auth/clerk-oauth';
import { PackDownloadService } from '../pack-download-service';

let warn: jest.SpiedFunction<typeof console.warn>;
let fetchSpy: jest.SpiedFunction<typeof fetch>;
beforeEach(() => {
  warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    throw new Error('network reached');
  });
  mockPackaged.value = false;
  delete process.env[TRIAL_OFFLINE_ENV];
  _resetTrialOfflineForTests();
});
afterEach(() => {
  delete process.env[TRIAL_OFFLINE_ENV];
  jest.restoreAllMocks();
});

describe('the switch', () => {
  it('pure: on only for 1, never packaged', () => {
    expect(oneSwitch(TRIAL_OFFLINE_ENV, undefined, false)).toEqual({ on: false, ignored: null });
    expect(oneSwitch(TRIAL_OFFLINE_ENV, '1', false)).toEqual({ on: true, ignored: null });
    expect(oneSwitch(TRIAL_OFFLINE_ENV, 'true', false).on).toBe(false);
    expect(oneSwitch(TRIAL_OFFLINE_ENV, '1', true)).toEqual({ on: false, ignored: `${TRIAL_OFFLINE_ENV} is ignored in a packaged app` });
  });

  it('unset: inert and silent; no boot line', () => {
    expect(refuseOffline('x')).toBe(false);
    expect(() => assertOnline('x')).not.toThrow();
    expect(logTrialOfflineBootLine()).toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });

  it('set: the typed error, one line per refusal, and the boot line', () => {
    process.env[TRIAL_OFFLINE_ENV] = '1';
    expect(logTrialOfflineBootLine()).toBe(TRIAL_OFFLINE_BOOT_LINE);
    let caught: unknown;
    try {
      assertOnline('the thing');
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(TrialOfflineError);
    expect((caught as TrialOfflineError).code).toBe(TRIAL_OFFLINE);
    expect(warn.mock.calls.filter((c) => String(c[0]).includes('the thing refused'))).toHaveLength(1);
  });

  it('packaged: refused, so inert', () => {
    process.env[TRIAL_OFFLINE_ENV] = '1';
    mockPackaged.value = true;
    expect(refuseOffline('x')).toBe(false);
    expect(logTrialOfflineBootLine()).toBeNull();
  });
});

describe('the guarded senders', () => {
  it('set: gateway and Clerk throw TrialOfflineError and never fetch', async () => {
    process.env[TRIAL_OFFLINE_ENV] = '1';
    await expect(getUserProfile()).rejects.toBeInstanceOf(TrialOfflineError);
    await expect(embedText({ text: 'x' } as unknown as Parameters<typeof embedText>[0])).rejects.toBeInstanceOf(TrialOfflineError);
    await expect(refreshAccessToken()).rejects.toBeInstanceOf(TrialOfflineError);
    await expect(startOAuthFlow()).rejects.toBeInstanceOf(TrialOfflineError);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('set: a pack download answers a refusal and never fetches', async () => {
    process.env[TRIAL_OFFLINE_ENV] = '1';
    const r = await PackDownloadService.startDownload('sas-patch-index-pack', null);
    expect(r.success).toBe(false);
    expect(r.error).toContain(TRIAL_OFFLINE_ENV);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('unset, or packaged: the sender reaches the network as before', async () => {
    await expect(refreshAccessToken()).rejects.toThrow();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    process.env[TRIAL_OFFLINE_ENV] = '1';
    mockPackaged.value = true;
    await expect(refreshAccessToken()).rejects.toThrow();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
});

describe('the renderer and every Electron session', () => {
  type Listener = (details: { url: string }, cb: (r: { cancel: boolean }) => void) => void;
  const fakeSession = (): { ses: OfflineGuardSession; listener: () => Listener | null } => {
    let l: Listener | null = null;
    return { ses: { webRequest: { onBeforeRequest: (_f, listener): void => { l = listener; } } }, listener: () => l };
  };
  const ask = (l: Listener, url: string): boolean => {
    let cancel: boolean | null = null;
    l({ url }, (r) => { cancel = r.cancel; });
    return cancel === true;
  };

  it('pure: local schemes and loopback pass; everything else is cancelled', () => {
    for (const u of ['file:///a/index.html', 'devtools://devtools/x', 'data:text/plain,x', 'blob:file:///abc', 'sas-plugin://drum/index.js',
      'chrome-extension://abc/x.js', 'http://localhost:5173/', 'http://127.0.0.1:7655/api', 'ws://localhost:5173/', 'http://[::1]:3000/']) {
      expect(offlineRequestVerdict(u).allow).toBe(true);
    }
    for (const u of ['https://fonts.googleapis.com/css2?family=Inter', 'https://fonts.gstatic.com/s/x.woff2', 'https://gateway.example/api',
      'http://192.168.1.4/', 'ftp://x/', 'not a url']) {
      expect(offlineRequestVerdict(u).allow).toBe(false);
    }
  });

  it('set: the default session and every later session cancel the Google Fonts loads; one line per host', () => {
    process.env[TRIAL_OFFLINE_ENV] = '1';
    const def = fakeSession();
    const later = fakeSession();
    let created: ((s: OfflineGuardSession) => void) | null = null;
    expect(installOfflineSessionGuard({ defaultSession: def.ses, onSessionCreated: (l) => { created = l; } })).toBe(true);
    const l = def.listener();
    expect(l).not.toBeNull();
    if (!l) return;
    expect(ask(l, 'https://fonts.googleapis.com/css2?family=Inter')).toBe(true);
    expect(ask(l, 'https://fonts.googleapis.com/css2?family=Mono')).toBe(true);
    expect(ask(l, 'https://fonts.gstatic.com/s/x.woff2')).toBe(true);
    expect(ask(l, 'file:///app/index.html')).toBe(false);
    const lines = warn.mock.calls.map((c) => String(c[0])).filter((x) => x.includes('web request to'));
    expect(lines).toEqual([
      `[TrialOffline] ${TRIAL_OFFLINE_ENV}=1: web request to fonts.googleapis.com cancelled (no network in a trial run)`,
      `[TrialOffline] ${TRIAL_OFFLINE_ENV}=1: web request to fonts.gstatic.com cancelled (no network in a trial run)`,
    ]);
    expect(created).not.toBeNull();
    (created as unknown as (s: OfflineGuardSession) => void)(later.ses);
    const l2 = later.listener();
    expect(l2 && ask(l2, 'https://example.com/')).toBe(true);
  });

  it('unset, or packaged: nothing is installed', () => {
    const def = fakeSession();
    const deps = { defaultSession: def.ses, onSessionCreated: jest.fn() };
    expect(installOfflineSessionGuard(deps)).toBe(false);
    process.env[TRIAL_OFFLINE_ENV] = '1';
    mockPackaged.value = true;
    expect(installOfflineSessionGuard(deps)).toBe(false);
    expect(def.listener()).toBeNull();
    expect(deps.onSessionCreated).not.toHaveBeenCalled();
  });
});

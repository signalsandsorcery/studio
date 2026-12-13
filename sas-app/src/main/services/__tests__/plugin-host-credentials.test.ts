/**
 * Tests for the SDK 3.7.0 credential-management mixin
 * (plugin-host-mixins/credentials.ts) and the hardened downloadFile contract:
 *
 * - credential profile CRUD + status derivation table
 * - oauth2Authorize capability gating (allowedHosts) + redirect validation
 * - token persistence, transparent refresh, refresh-failure → 'expired'
 * - OOB completion requires a pending flow
 * - downloadFile: allowedHosts gate, traversal rejection, overwrite
 *   semantics, subdirectory creation, header pass-through
 *
 * The oauth2 flow service is mocked (its real loopback behavior is covered by
 * plugin-oauth2-service.test.ts); secrets ride an in-memory plugin_secrets
 * store like plugin-host-capabilities.test.ts.
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type MockFn = jest.Mock<(...args: any[]) => any>;

// --- Secrets live in the settings store (pluginSecrets: plugin id → name → { value, method }) ---
// The legacy music DB is retired (D-672): it throws here as it does in the app, so nothing may lean on it.
const settingsData: Record<string, unknown> = {};
jest.mock('../../config-store', () => ({
  store: {
    get: (key: string): unknown => settingsData[key],
    set: (key: string, value: unknown): void => { settingsData[key] = value; },
  },
}));
function secretsStore(): Record<string, Record<string, unknown>> {
  return (settingsData.pluginSecrets ?? {}) as Record<string, Record<string, unknown>>;
}

jest.mock('uuid', () => ({ v4: jest.fn().mockReturnValue('test-uuid') }));

// safeStorage unavailable in tests → base64 fallback branch
jest.mock('electron', () => ({
  safeStorage: { isEncryptionAvailable: jest.fn().mockReturnValue(false) },
  BrowserWindow: { getAllWindows: jest.fn().mockReturnValue([]) },
  dialog: {},
  shell: { openExternal: (jest.fn() as MockFn).mockResolvedValue(undefined) },
}));

jest.mock('fs', () => ({
  existsSync: jest.fn().mockReturnValue(false),
  mkdirSync: jest.fn(),
}));

jest.mock('fs/promises', () => ({
  writeFile: (jest.fn() as MockFn).mockResolvedValue(undefined),
  copyFile: (jest.fn() as MockFn).mockResolvedValue(undefined),
  mkdir: (jest.fn() as MockFn).mockResolvedValue(undefined),
}));

jest.mock('../../../shared/paths', () => ({
  ...jest.requireActual<typeof import('../../../shared/paths')>('../../../shared/paths'),
  getConsistentUserDataPath: jest.fn().mockReturnValue('/tmp/test-data'),
}));

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn().mockImplementation(() => Promise.resolve({})),
  onSharedEngineEvent: jest.fn().mockImplementation(() => () => undefined),
}));

jest.mock('../plugin-preset-service', () => ({
  PluginPresetService: jest.fn().mockImplementation(() => ({})),
}));

jest.mock('../../toast-helper', () => ({ showToast: jest.fn() }));
jest.mock('../metrics-logger', () => ({ logMetricsEvent: jest.fn() }));

// Cuts the llm-service → gateway-client → clerk-oauth → electron-store chain,
// which the fs mock above would otherwise break (atomically promisifies real
// fs functions at import time).
jest.mock('../llm-service', () => ({
  LLMService: {
    getInstance: jest.fn().mockReturnValue({
      isAvailable: jest.fn().mockReturnValue(false),
    }),
  },
}));

// --- The oauth2 service: mocked; real behavior tested in its own file ---
const mockRunFlow = jest.fn() as MockFn;
const mockRefreshTokens = jest.fn() as MockFn;
const mockExchangeCode = jest.fn() as MockFn;
const mockGetPendingRequest = jest.fn() as MockFn;
const mockIsFlowActive = jest.fn() as MockFn;
const mockGetPendingAuthorizeUrl = jest.fn() as MockFn;
const mockCancelFlow = jest.fn() as MockFn;

jest.mock('../plugin-oauth2-service', () => ({
  runAuthorizationCodeFlow: mockRunFlow,
  refreshTokens: mockRefreshTokens,
  exchangeAuthorizationCode: mockExchangeCode,
  getPendingRequest: mockGetPendingRequest,
  isFlowActive: mockIsFlowActive,
  getPendingAuthorizeUrl: mockGetPendingAuthorizeUrl,
  cancelFlow: mockCancelFlow,
  parseLoopbackRedirect: jest.requireActual<typeof import('../plugin-oauth2-service')>(
    '../plugin-oauth2-service'
  ).parseLoopbackRedirect,
}));

// Import after mocks
import { PluginHostImpl } from '../plugin-host-impl';

const PROVIDER = 'freesound';

const authorizeReq = (overrides?: Record<string, unknown>): Parameters<NonNullable<PluginHostImpl['oauth2Authorize']>>[0] => ({
  providerId: PROVIDER,
  authorizeUrl: 'https://freesound.org/apiv2/oauth2/authorize/',
  tokenUrl: 'https://freesound.org/apiv2/oauth2/access_token/',
  redirectUri: 'http://localhost:43111/callback',
  ...overrides,
});

describe('PluginHostImpl credential management (SDK 3.7.0)', () => {
  let host: PluginHostImpl;

  beforeEach(() => {
    jest.clearAllMocks();
    // clearAllMocks does NOT drop queued mock*Once values — reset the flow
    // service mocks explicitly so they can't leak across tests. (A blanket
    // resetAllMocks would also wipe the module-scope DB mock implementations.)
    for (const m of [
      mockRunFlow, mockRefreshTokens, mockExchangeCode, mockGetPendingRequest,
      mockIsFlowActive, mockGetPendingAuthorizeUrl, mockCancelFlow,
    ]) {
      m.mockReset();
    }
    for (const k of Object.keys(settingsData)) delete settingsData[k];
    mockIsFlowActive.mockReturnValue(false);
    mockGetPendingAuthorizeUrl.mockReturnValue(null);
    mockGetPendingRequest.mockReturnValue(null);
    host = new PluginHostImpl('test-plugin', { maxTracks: 16 });
    host._setCapabilities({ network: { allowedHosts: ['freesound.org'] } });
  });

  // =========================================================================
  // Profile CRUD + status derivation
  // =========================================================================

  describe('credential profiles + status', () => {
    it('unconfigured → key-only → unconfigured round trip', async () => {
      expect((await host.credentialGetStatus(PROVIDER)).state).toBe('unconfigured');

      await host.credentialSetProfile(PROVIDER, { api_key: 'K', client_id: 'C' });
      const status = await host.credentialGetStatus(PROVIDER);
      expect(status.state).toBe('key-only');
      // Field NAMES only — never values.
      expect(status.profileFields.sort()).toEqual(['api_key', 'client_id']);
      expect(JSON.stringify(status)).not.toContain('K');

      expect(await host.credentialGetProfile(PROVIDER)).toEqual({ api_key: 'K', client_id: 'C' });

      await host.credentialDeleteProfile(PROVIDER);
      expect((await host.credentialGetStatus(PROVIDER)).state).toBe('unconfigured');
      expect(await host.credentialGetProfile(PROVIDER)).toBeNull();
      // Deleting the profile also cancels any pending flow.
      expect(mockCancelFlow).toHaveBeenCalledWith('test-plugin:freesound');
    });

    it('profiles are stored under the plugin\'s own secrets namespace', async () => {
      await host.credentialSetProfile(PROVIDER, { api_key: 'K' });
      expect(Object.keys(secretsStore()['test-plugin'])).toEqual(['cred:freesound:profile']);
    });

    it('rejects empty profiles, non-string fields, and bad provider ids', async () => {
      await expect(host.credentialSetProfile(PROVIDER, {})).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
      });
      await expect(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        host.credentialSetProfile(PROVIDER, { n: 42 as any })
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
      await expect(
        host.credentialSetProfile('bad provider!', { api_key: 'K' })
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    });

    it('reports authorizing (with copy-link URL) while a flow is in flight', async () => {
      await host.credentialSetProfile(PROVIDER, { client_id: 'C' });
      mockIsFlowActive.mockReturnValue(true);
      mockGetPendingAuthorizeUrl.mockReturnValue('https://freesound.org/authorize?x=1');

      const status = await host.credentialGetStatus(PROVIDER);
      expect(status.state).toBe('authorizing');
      expect(status.authorizeUrl).toBe('https://freesound.org/authorize?x=1');
    });
  });

  // =========================================================================
  // oauth2Authorize
  // =========================================================================

  describe('oauth2Authorize', () => {
    beforeEach(async () => {
      await host.credentialSetProfile(PROVIDER, { client_id: 'CID', client_secret: 'CSEC' });
    });

    it('runs the flow with profile credentials and persists tokens → connected', async () => {
      mockRunFlow.mockResolvedValueOnce({ access_token: 'AT', refresh_token: 'RT', expires_in: 3600 });

      const status = await host.oauth2Authorize(authorizeReq());
      expect(status.state).toBe('connected');
      expect(status.expiresAt).toBeGreaterThan(Date.now());

      expect(mockRunFlow).toHaveBeenCalledWith(
        expect.objectContaining({
          flowKey: 'test-plugin:freesound',
          clientId: 'CID',
          clientSecret: 'CSEC',
          redirectUri: 'http://localhost:43111/callback',
        })
      );
      expect(await host.oauth2GetAccessToken(PROVIDER)).toBe('AT');
    });

    it('CAPABILITY_DENIED when authorize/token hosts are off the allowlist', async () => {
      await expect(
        host.oauth2Authorize(authorizeReq({ authorizeUrl: 'https://evil.com/authorize' }))
      ).rejects.toMatchObject({ code: 'CAPABILITY_DENIED' });
      await expect(
        host.oauth2Authorize(authorizeReq({ tokenUrl: 'https://evil.com/token' }))
      ).rejects.toMatchObject({ code: 'CAPABILITY_DENIED' });
      expect(mockRunFlow).not.toHaveBeenCalled();
    });

    it('CAPABILITY_DENIED without any network capability', async () => {
      host._setCapabilities({});
      await expect(host.oauth2Authorize(authorizeReq())).rejects.toMatchObject({
        code: 'CAPABILITY_DENIED',
      });
    });

    it('VALIDATION_ERROR for non-loopback redirect URIs', async () => {
      await expect(
        host.oauth2Authorize(authorizeReq({ redirectUri: 'https://freesound.org/callback' }))
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    });

    it('VALIDATION_ERROR when the profile lacks the client id field', async () => {
      await host.credentialSetProfile(PROVIDER, { api_key: 'K' });
      await expect(host.oauth2Authorize(authorizeReq())).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
      });
    });

    it('flow failure surfaces as ENGINE_ERROR', async () => {
      mockRunFlow.mockRejectedValueOnce(new Error('Authorization flow timed out'));
      await expect(host.oauth2Authorize(authorizeReq())).rejects.toMatchObject({
        code: 'ENGINE_ERROR',
      });
    });
  });

  // =========================================================================
  // oauth2GetAccessToken — transparent refresh
  // =========================================================================

  describe('oauth2GetAccessToken', () => {
    beforeEach(async () => {
      await host.credentialSetProfile(PROVIDER, { client_id: 'CID', client_secret: 'CSEC' });
    });

    it('null when no tokens stored', async () => {
      expect(await host.oauth2GetAccessToken(PROVIDER)).toBeNull();
    });

    it('returns the stored token while fresh (no refresh call)', async () => {
      mockRunFlow.mockResolvedValueOnce({ access_token: 'AT', refresh_token: 'RT', expires_in: 3600 });
      await host.oauth2Authorize(authorizeReq());

      expect(await host.oauth2GetAccessToken(PROVIDER)).toBe('AT');
      expect(mockRefreshTokens).not.toHaveBeenCalled();
    });

    it('refreshes near expiry, persists rotation, keeps old refresh_token when omitted', async () => {
      // expires_in 10s < 30s skew → refresh path
      mockRunFlow.mockResolvedValueOnce({ access_token: 'AT', refresh_token: 'RT', expires_in: 10 });
      await host.oauth2Authorize(authorizeReq());

      mockRefreshTokens.mockResolvedValueOnce({ access_token: 'AT2', expires_in: 3600 });
      expect(await host.oauth2GetAccessToken(PROVIDER)).toBe('AT2');
      expect(mockRefreshTokens).toHaveBeenCalledWith(
        'test-plugin:freesound',
        expect.objectContaining({ clientId: 'CID', clientSecret: 'CSEC' }),
        'RT'
      );
      expect((await host.credentialGetStatus(PROVIDER)).state).toBe('connected');

      // The refreshed token is fresh → no second refresh call.
      expect(await host.oauth2GetAccessToken(PROVIDER)).toBe('AT2');
      expect(mockRefreshTokens).toHaveBeenCalledTimes(1);
    });

    it('refresh failure → null now, and status reports expired with the error', async () => {
      mockRunFlow.mockResolvedValueOnce({ access_token: 'AT', refresh_token: 'RT', expires_in: 5 });
      await host.oauth2Authorize(authorizeReq());

      mockRefreshTokens.mockRejectedValueOnce(new Error('invalid_grant'));
      expect(await host.oauth2GetAccessToken(PROVIDER)).toBeNull();

      const status = await host.credentialGetStatus(PROVIDER);
      expect(status.state).toBe('expired');
      expect(status.error).toContain('invalid_grant');
    });

    it('without a refresh_token, hands back the stale token (server decides via 401)', async () => {
      mockRunFlow.mockResolvedValueOnce({ access_token: 'AT', expires_in: 5 });
      await host.oauth2Authorize(authorizeReq());

      expect(await host.oauth2GetAccessToken(PROVIDER)).toBe('AT');
      expect(mockRefreshTokens).not.toHaveBeenCalled();
    });
  });

  // =========================================================================
  // oauth2CompleteWithCode (OOB) + oauth2Disconnect
  // =========================================================================

  describe('oauth2CompleteWithCode / oauth2Disconnect', () => {
    beforeEach(async () => {
      await host.credentialSetProfile(PROVIDER, { client_id: 'CID', client_secret: 'CSEC' });
    });

    it('VALIDATION_ERROR when no authorization is in progress', async () => {
      mockGetPendingRequest.mockReturnValue(null);
      await expect(host.oauth2CompleteWithCode(PROVIDER, 'CODE')).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
      });
    });

    it('completes a pending flow with the pasted code', async () => {
      const pending = {
        flowKey: 'test-plugin:freesound',
        authorizeUrl: 'https://freesound.org/apiv2/oauth2/authorize/',
        tokenUrl: 'https://freesound.org/apiv2/oauth2/access_token/',
        clientId: 'CID',
        clientSecret: 'CSEC',
        redirectUri: 'http://localhost:43111/callback',
      };
      mockGetPendingRequest.mockReturnValue(pending);
      mockExchangeCode.mockResolvedValueOnce({ access_token: 'AT', refresh_token: 'RT', expires_in: 3600 });

      const status = await host.oauth2CompleteWithCode(PROVIDER, '  CODE  ');
      expect(status.state).toBe('connected');
      expect(mockExchangeCode).toHaveBeenCalledWith(pending, 'CODE'); // trimmed
      expect(mockCancelFlow).toHaveBeenCalledWith('test-plugin:freesound');
      expect(await host.oauth2GetAccessToken(PROVIDER)).toBe('AT');
    });

    it('disconnect drops tokens but keeps the profile (key-only)', async () => {
      mockRunFlow.mockResolvedValueOnce({ access_token: 'AT', refresh_token: 'RT', expires_in: 3600 });
      await host.oauth2Authorize(authorizeReq());
      expect((await host.credentialGetStatus(PROVIDER)).state).toBe('connected');

      await host.oauth2Disconnect(PROVIDER);
      const status = await host.credentialGetStatus(PROVIDER);
      expect(status.state).toBe('key-only');
      expect(await host.credentialGetProfile(PROVIDER)).toEqual({ client_id: 'CID', client_secret: 'CSEC' });
      expect(await host.oauth2GetAccessToken(PROVIDER)).toBeNull();
    });
  });

  // =========================================================================
  // downloadFile hardening (SDK 3.7.0)
  // =========================================================================

  describe('downloadFile hardening', () => {
    const okDownload = (): void => {
      (global.fetch as MockFn).mockResolvedValueOnce({
        ok: true,
        status: 200,
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(4)),
      });
    };
    const originalFetch = global.fetch;

    beforeEach(() => {
      global.fetch = jest.fn() as unknown as typeof fetch;
    });

    afterEach(() => {
      global.fetch = originalFetch;
    });

    it('gates by allowedHosts exactly like httpRequest', async () => {
      await expect(
        host.downloadFile('https://evil.com/f.wav', 'f.wav')
      ).rejects.toMatchObject({ code: 'CAPABILITY_DENIED' });
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it('rejects traversal and absolute filenames', async () => {
      await expect(
        host.downloadFile('https://freesound.org/f.wav', '../escape.wav')
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
      await expect(
        host.downloadFile('https://freesound.org/f.wav', 'a/../../b.wav')
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
      await expect(
        host.downloadFile('https://freesound.org/f.wav', '/abs/path.wav')
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it('passes headers through and creates subdirectories', async () => {
      okDownload();
      const fsPromises = await import('fs/promises');

      const dest = await host.downloadFile(
        'https://freesound.org/apiv2/sounds/1/download/',
        'samples/1-kick.wav',
        { headers: { Authorization: 'Bearer AT' } }
      );

      expect(global.fetch).toHaveBeenCalledWith(
        'https://freesound.org/apiv2/sounds/1/download/',
        expect.objectContaining({ headers: { Authorization: 'Bearer AT' } })
      );
      expect(fsPromises.mkdir).toHaveBeenCalledWith(
        expect.stringContaining('samples'),
        { recursive: true }
      );
      expect(dest).toContain('1-kick.wav');
    });

    it('refuses to overwrite unless overwrite: true', async () => {
      const fsModule = await import('fs');
      // First existsSync = getDataDirectory's dir check; second = dest check.
      (fsModule.existsSync as jest.Mock)
        .mockReturnValueOnce(true)
        .mockReturnValueOnce(true);
      await expect(
        host.downloadFile('https://freesound.org/f.wav', 'f.wav')
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

      (fsModule.existsSync as jest.Mock)
        .mockReturnValueOnce(true)
        .mockReturnValueOnce(true);
      okDownload();
      await expect(
        host.downloadFile('https://freesound.org/f.wav', 'f.wav', { overwrite: true })
      ).resolves.toContain('f.wav');
    });

    it('maps aborts to TIMEOUT', async () => {
      (global.fetch as MockFn).mockRejectedValueOnce(new Error('This operation was aborted'));
      await expect(
        host.downloadFile('https://freesound.org/f.wav', 'f.wav', { timeoutMs: 1 })
      ).rejects.toMatchObject({ code: 'TIMEOUT' });
    });
  });
});
